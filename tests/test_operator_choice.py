"""Synthetic, session-authorized decisions at the service boundary (no live provider)."""

from contextlib import closing, contextmanager
from dataclasses import replace
import shutil
import sqlite3

import pytest

from localplane.agent.guard import GuardRefusal
from localplane.backend.agent_client import AgentError
from localplane.backend.db.database import MIGRATIONS_DIR, apply_migrations, open_database
from localplane.backend.domain.guard import GuardPhase, GuardRefused, GuardReport
from localplane.backend.domain.systemd_lifecycle import SystemdServiceAction as Action
from localplane.backend.operations import CAPABILITY_MTU_GUARD
from localplane.backend.runs import RunRefused
from localplane.helper.mtu import NetlinkFailure
from tests.test_connection_guard import (
    _proof_over_target, _typed, _unknown_path, guarded, guarded_apply, guarded_estate,
)
from tests.test_profile_migration import _schema
from tests.test_recovery import authorise, into_recovery, links, ready
from tests.test_systemd_dispatch import _error_reply
from tests.test_systemd_lifecycle import _runtime_owner
from tests.test_systemd_write import TARGET, _restarted, _stopped, estate


def apply(service, run, path, context=None, **changes):
    review = dict(preview_id=run.preview.preview_id,
                  expected_preview_digest=run.preview.preview_digest,
                  systemd_lifecycle_context=context)
    return service.operator_apply(run, path, **(review | changes))


def review(service, change):
    return dict(recovery_revision=service.recovery_revision(change),
                expected_recovery_reason=change.recovery_reason)


def test_unknown_path_stays_unknown_and_cannot_be_replayed(ready):
    ready.management_path = _unknown_path(ready)
    run = ready.plan().run
    with pytest.raises(RunRefused):
        ready.apply(run)
    service = ready.changes
    result = apply(service, run, ready.management_path)
    assert result.change.result == "succeeded"
    assert service.checkpoint_for(run.run_id).protection_management_path == "unknown"
    assert not service.guards.for_run(run.run_id)
    grant = service.confirmation_for(run.run_id)
    assert grant.policy == "operator-choice/1" and grant.source == "authenticated_request"
    assert grant.purpose == "apply" and grant.preview_id == run.preview.preview_id
    assert grant.method == grant.required_method == "acknowledge"
    assert grant.typed_statement is None and grant.consumed
    assert grant.consumed_by_attempt_id == result.change.apply_attempt_id
    with pytest.raises(RunRefused):
        apply(service, run, ready.management_path)
    assert ready.kernel.mutations == [(2, 1500)]


def test_decisions_during_dispatch_cannot_spend_another_grant(ready, monkeypatch):
    service = ready.changes
    run, other = ready.plan().run, ready.plan().run
    executor = service._executor(run)
    mutate = executor.mutate

    def competing(request):
        for candidate, code in ((run, "run_not_appliable"), (other, "object_write_locked")):
            with pytest.raises(RunRefused) as exc:
                apply(service, candidate, ready.management_path)
            assert exc.value.code == code
        assert not service.confirmation_for(other.run_id)
        return mutate(request)

    monkeypatch.setattr(executor, "mutate", competing)
    result = apply(service, run, ready.management_path)
    assert result.change.result == "succeeded"
    assert ready.kernel.mutations == [(2, 1500)]


def test_same_digest_other_preview_stale_inputs_and_absent_provider(ready):
    run, other = ready.plan().run, ready.plan().run
    assert run.preview.preview_digest == other.preview.preview_digest
    for bad, code in [({"preview_id": other.preview.preview_id}, "confirmation_preview_mismatch"),
                      ({"expected_preview_digest": None}, "preview_digest_mismatch")]:
        with pytest.raises(RunRefused) as exc:
            apply(ready.changes, run, ready.management_path, **bad)
        assert exc.value.code == code
    ready.database.execute("UPDATE agent_capabilities SET status='unavailable' "
                           "WHERE capability='network.interface.set_mtu'")
    for candidate, code in [(run, "preview_stale"), (ready.plan().run, "preview_not_executable")]:
        with pytest.raises(RunRefused) as exc:
            apply(ready.changes, candidate, ready.management_path)
        assert exc.value.code == code
        assert not ready.changes.confirmation_for(candidate.run_id)
        assert not ready.changes.lock_for(candidate.run_id)
    assert not ready.kernel.mutations


def test_same_name_and_value_but_replaced_execution_target(ready):
    run = ready.plan().run
    ready.write("eth0", "ifindex", "44")
    ready.observe()
    with pytest.raises(RunRefused) as exc:
        apply(ready.changes, run, ready.management_path)
    assert exc.value.code == "preview_stale"
    assert not ready.kernel.mutations and not ready.changes.confirmation_for(run.run_id)


def test_blocked_owner_still_gets_offered_guard_and_verified_reversal(guarded):
    guarded.networkmanager_takes_over_eth0()
    guarded.observe()
    run = guarded.plan().run
    assert "externally_configured" in run.preview.execution_blockers
    assert run.preview.execution_eligibility == "blocked"
    outcome = apply(guarded.changes, run, guarded.management_path)
    assert outcome.run.state == "guarded"
    assert guarded.mtu_of("eth0") == 1500
    assert guarded.timers.fire() == 1
    result = guarded.changes.guard_keep(outcome.run, _proof_over_target(guarded), acknowledge=True)
    assert result.change.result == "rolled_back"
    assert result.change.rollback_verification_observed_value == 1400


def test_disclosed_absence_is_not_an_arming_failure(guarded):
    guarded.database.execute("UPDATE agent_capabilities SET status='unavailable' WHERE capability=?",
                             (CAPABILITY_MTU_GUARD,))
    run = guarded.plan().run
    assert run.preview.guard_reason == "guard_capability_undeclared"
    result = apply(guarded.changes, run, guarded.management_path)
    assert result.change.result == "succeeded" and result.change.checkpoint_id
    assert not guarded.changes.guards.for_run(run.run_id)


def test_arming_refusal_does_not_fall_back_or_leave_unspent_authority(guarded, monkeypatch):
    run = guarded.plan().run

    def refuse(**kwargs):
        raise GuardRefusal("guard_window_out_of_range", {})

    monkeypatch.setattr(guarded.service._guards, "arm", refuse)
    with pytest.raises(RunRefused):
        apply(guarded.changes, run, guarded.management_path)
    assert guarded.changes.confirmation_for(run.run_id).consumed
    assert not guarded.changes.change_for_run(run.run_id)
    assert not guarded.changes.lock_for(run.run_id)
    with pytest.raises(RunRefused):
        guarded.apply(run)
    assert not guarded.kernel.mutations


def test_lost_status_cannot_overtake_a_delayed_arm(guarded, monkeypatch):
    service = guarded.changes
    run = guarded.plan().run
    pending = []

    def delayed(**params):
        pending.append(params)
        raise AgentError("timeout", "arm still pending", dispatched=True)

    with monkeypatch.context() as patch:
        patch.setattr(guarded.client, "arm_mtu_guard", delayed)
        with pytest.raises(RunRefused) as exc:
            apply(service, run, guarded.management_path)
        assert exc.value.code == "timeout"
    # Both disarm and startup status reached the holder before arm registered.
    assert not service.settle_interrupted_guards()
    service.settle_interrupted()
    assert not service.guards.for_run(run.run_id).settled
    assert service.lock_for(run.run_id) and not service.change_for_run(run.run_id)
    guarded.client.arm_mtu_guard(**pending.pop())
    with monkeypatch.context() as patch:
        # A guard row alone cannot authorize a read against another operation.
        current = service._runs.runs.get(run.run_id)
        patch.setattr(service._runs.runs, "get", lambda _: replace(
            current, preview=replace(current.preview, operation="systemd.service.restart")))
        patch.setattr(guarded.client, "mtu_guard_status", lambda *_: pytest.fail("wrong operation"))
        service.refresh_operator_guards(run.host_id)
        assert not service.guards.for_run(run.run_id).settled
    service.refresh_operator_guards(run.host_id)
    with pytest.raises(RunRefused) as exc:
        apply(service, guarded.plan().run, guarded.management_path)
    assert exc.value.code == "object_write_locked"
    assert guarded.timers.fire() == 1 and not guarded.kernel.mutations
    service.refresh_operator_guards(run.host_id)
    assert not service.lock_for(run.run_id)
    assert apply(service, guarded.plan().run, guarded.management_path).run.state == "guarded"
    assert guarded.timers.fire() == 1 and guarded.timers.fire() == 0
    assert guarded.kernel.mutations == [(2, 1500), (2, 1400)]


def test_guard_expires_before_boundary(guarded, monkeypatch):
    run = guarded.plan().run
    executor = guarded.changes._executor(run)
    arm = executor.arm_guard
    monkeypatch.setattr(executor, "arm_guard", lambda request: replace(
        arm(request), expires_at="2000-01-01T00:00:00+00:00"))
    with pytest.raises(RunRefused) as exc:
        apply(guarded.changes, run, guarded.management_path)
    assert exc.value.code == "guard_expired"
    assert not guarded.changes.change_for_run(run.run_id)
    assert not guarded.kernel.mutations and not guarded.timers.live


def test_guard_firing_between_boundary_and_dispatch_prevents_write(guarded, monkeypatch):
    service = guarded.changes
    cross = service._cross

    def lapse(*args, **kwargs):
        change = cross(*args, **kwargs)
        assert guarded.timers.fire() == 1
        return change

    monkeypatch.setattr(service, "_cross", lapse)
    result = apply(service, guarded.plan().run, guarded.management_path)
    assert result.change.mutation_outcome == "not_written"
    assert result.change.mutation_reason == "guard_not_armed" and result.run.state == "failed"
    assert not result.change.dispatch_began and not guarded.kernel.mutations
    assert not service.lock_for(result.run.run_id)


def test_fired_after_crash_before_arm_receipt_recovers_holder_evidence(guarded, monkeypatch):
    service = guarded.changes
    run = guarded.plan().run
    executor = service._executor(run)
    arm = executor.arm_guard

    def interrupt(request):
        arm(request)
        raise InterruptedError

    monkeypatch.setattr(executor, "arm_guard", interrupt)
    with pytest.raises(InterruptedError):
        apply(service, run, guarded.management_path)
    guard = service.guards.for_run(run.run_id)
    assert not guard.armed and guarded.timers.fire() == 1
    report = executor.guard_status(guard.guard_id)
    settled, = service.settle_interrupted_guards()
    assert settled.settled_phase == "fired" and settled.reversal_outcome == "not_written"
    assert settled.armed_at == report.detail["armed_at"] and settled.holder_id == report.holder_id
    assert settled.expires_at == report.detail["expires_at"]
    service.settle_interrupted()
    assert not service.lock_for(run.run_id) and not service.change_for_run(run.run_id)
    assert not guarded.kernel.mutations


@pytest.mark.parametrize("stage", ["arm", "boundary", "dispatch"])
def test_unreachable_reversal_holds_lock_until_terminal_report(guarded, monkeypatch, stage):
    service = guarded.changes
    run = guarded.plan().run
    executor = service._executor(run)
    arm = executor.arm_guard

    def uncertain(request):
        receipt = arm(request)
        if stage == "arm":
            raise GuardRefused("lost_reply", {})
        if stage == "boundary":
            return replace(receipt, expires_at="2000-01-01T00:00:00+00:00")
        return receipt

    with monkeypatch.context() as m:
        m.setattr(executor, "arm_guard", uncertain)
        for name in ("guard_status", "disarm_guard"):
            m.setattr(executor, name, lambda _: GuardReport(GuardPhase.UNREACHABLE))
        if stage == "dispatch":
            result = apply(service, run, guarded.management_path)
            assert result.change.mutation_outcome == "not_written"
        else:
            with pytest.raises(RunRefused):
                apply(service, run, guarded.management_path)
            assert not service.change_for_run(run.run_id)
        assert not service.settle_interrupted_guards()
        service.settle_interrupted()
    assert service.lock_for(run.run_id) and not service.guards.for_run(run.run_id).settled
    with pytest.raises(RunRefused) as exc:
        apply(service, guarded.plan().run, guarded.management_path)
    assert exc.value.code == "object_write_locked"
    assert not service.settle_interrupted_guards()  # reachable again, still armed
    assert guarded.timers.fire() == 1
    settled, = service.settle_interrupted_guards()
    assert settled.settled_phase == "fired" and not service.lock_for(run.run_id)
    assert not guarded.kernel.mutations
    assert apply(service, guarded.plan().run, guarded.management_path).run.state == "guarded"


def test_unreachable_keep_does_not_allow_release_until_reversal_finished(guarded, monkeypatch):
    service = guarded.changes
    result = apply(service, guarded.plan().run, guarded.management_path)
    executor = service._executor(result.run)
    monkeypatch.setattr(executor, "disarm_guard", lambda _: GuardReport(GuardPhase.UNREACHABLE))
    change = service.guard_keep(result.run, _proof_over_target(guarded), acknowledge=True).change
    decision = review(service, change)
    with pytest.raises(RunRefused) as exc:
        service.operator_release(change, **decision)
    assert exc.value.code == "recovery_executor_completion_unknown"
    assert guarded.timers.fire() == 1
    service.settle_interrupted_guards()
    assert service.lock_for(change.run_id)
    assert service.operator_release(change, **decision).attempt.outcome == "resolved"


def test_typed_grant_reused_without_rewriting_history_and_keep_is_separate(guarded):
    run = guarded.plan().run
    grant = _typed(guarded, run)
    result = apply(guarded.changes, run, guarded.management_path)
    consumed = guarded.changes.confirmation_for(run.run_id)
    assert consumed.confirmation_id == grant.confirmation_id and consumed.typed_statement == "eth0"
    assert consumed.policy == grant.policy and consumed.consumed_by_attempt_id == result.change.apply_attempt_id
    assert result.run.state == "guarded"
    kept = guarded.changes.guard_keep(result.run, _proof_over_target(guarded), acknowledge=True)
    assert kept.run.state == "succeeded" and guarded.timers.fire() == 0


def test_same_target_during_dispatch_has_no_second_choice(ready, monkeypatch):
    first, second = ready.plan().run, ready.plan().run
    service = ready.changes
    executor = service._executor(first)
    mutate = executor.mutate

    def race(request):
        for competing in (first, second):
            with pytest.raises(RunRefused) as exc:
                apply(service, competing, ready.management_path)
            assert exc.value.code in {"run_not_appliable", "object_write_locked"}
        return mutate(request)

    monkeypatch.setattr(executor, "mutate", race)
    assert apply(service, first, ready.management_path).run.state == "succeeded"
    assert not service.confirmation_for(second.run_id)
    assert ready.kernel.mutations == [(2, 1500)]


def test_crash_after_decision_before_dispatch_cannot_fund_automation(ready, monkeypatch):
    run = ready.plan().run
    service = ready.changes

    def interrupted(*args):
        raise InterruptedError

    monkeypatch.setattr(service, "_prepare", interrupted)
    with pytest.raises(InterruptedError):
        apply(service, run, ready.management_path)
    assert service.confirmation_for(run.run_id).consumed
    service.settle_interrupted()
    with pytest.raises(RunRefused):
        ready.apply(run)
    assert not ready.kernel.mutations and not service.change_for_run(run.run_id)
    assert not service.lock_for(run.run_id)
    monkeypatch.undo()
    assert apply(service, ready.plan().run, ready.management_path).run.state == "succeeded"


def test_crash_before_boundary_preserves_lock_until_guard_settles(guarded, monkeypatch):
    service = guarded.changes
    run = guarded.plan().run

    def interrupt(*args, **kwargs):
        raise InterruptedError

    monkeypatch.setattr(service, "_cross", interrupt)
    with pytest.raises(InterruptedError):
        apply(service, run, guarded.management_path)
    service.settle_interrupted_guards()
    service.settle_interrupted()
    assert service.lock_for(run.run_id) and not service.change_for_run(run.run_id)
    assert guarded.timers.fire() == 1
    service.settle_interrupted_guards()
    service.settle_interrupted()
    assert not service.lock_for(run.run_id) and not guarded.kernel.mutations


@pytest.mark.parametrize("existing", [False, True])
def test_exact_retry_reads_before_rewriting_and_reuses_only_retry_authority(ready, existing):
    service = ready.changes
    change = into_recovery(ready)
    grant = authorise(ready, change) if existing else None
    decision = review(service, change)
    result = service.operator_retry(change, _unknown_path(ready), **decision)
    assert result.attempt.evidence_observed_value == 9000
    assert result.attempt.verification_observed_value == 1500 and result.attempt.outcome == "verified"
    assert result.attempt.protection_management_path == "unknown"
    row = ready.database.query_one("SELECT * FROM run_confirmations WHERE confirmation_id=?",
                                   (result.attempt.confirmation_id,))
    assert row["purpose"] == "recovery_retry" and row["typed_statement"] is None
    assert row["consumed_by_attempt_id"] == result.attempt.mutation_attempt_id
    assert row["policy"] == (grant.policy if existing else "operator-choice/1")
    if existing:
        assert row["confirmation_id"] == grant.confirmation_id
    assert result.change == change and not result.hold.object_write_locked
    with pytest.raises(RunRefused):
        service.operator_retry(change, ready.management_path, **decision)


@pytest.mark.parametrize("after_write", [False, True])
def test_value_on_replacement_does_not_prove_retry(ready, monkeypatch, after_write):
    service = ready.changes
    change = into_recovery(ready)
    executor = service._executor(ready.runs.get(change.run_id))
    observe = executor.observe
    reads = []

    def replace_before_proof(record):
        if bool(reads) == after_write:
            ready.write("eth0", "ifindex", "44")
            ready.write("eth0", "mtu", "1500")
        reads.append(record)
        return observe(record)

    monkeypatch.setattr(executor, "observe", replace_before_proof)
    if after_write:
        result = service.operator_retry(change, ready.management_path, **review(service, change))
        assert result.attempt.outcome == "not_proven"
        assert result.attempt.verification_outcome == "target_absent"
    else:
        with pytest.raises(RunRefused):
            service.operator_retry(change, ready.management_path, **review(service, change))
        assert not service.recovery_history(change)[0].dispatch_began
    assert service.lock_for(change.run_id)


def test_retry_discloses_no_new_guard_even_when_fresh_apply_would_offer_one(ready):
    service = ready.changes
    change = into_recovery(ready)
    result = service.operator_retry(change, _proof_over_target(ready), **review(service, change))
    assert result.attempt.outcome == "verified" and result.attempt.verification_observed_value == 1500
    assert not service.guards.for_run(change.run_id)
    event = next(e for e in service.transcript(change.run_id) if e.event == "recovery_retry_started")
    assert event.detail["guard_armed"] is False and event.detail["automatic_rollback"] is False


def test_lost_retry_reply_keeps_hold_and_stale_click_never_writes_twice(ready, monkeypatch):
    service = ready.changes
    change = into_recovery(ready)
    review_before = review(service, change)
    mutate = ready.kernel.mutate

    def lost(frame):
        mutate(frame)
        raise NetlinkFailure("acknowledgement_timeout", {}, True)

    monkeypatch.setattr(ready.kernel, "mutate", lost)
    count = len(ready.kernel.mutations)
    result = service.operator_retry(change, ready.management_path, **review_before)
    assert result.attempt.outcome == "write_unknown" and result.hold.object_write_locked
    assert not service.recovery_confirmation_for(change)
    with pytest.raises(RunRefused) as exc:
        service.operator_retry(change, ready.management_path, **review_before)
    assert exc.value.code == "recovery_revision_mismatch"
    proof = service.operator_retry(change, ready.management_path, **review(service, change))
    assert proof.attempt.outcome == "proven" and len(ready.kernel.mutations) == count + 1


def test_recovery_revision_reason_and_release_do_not_assert_success(ready):
    change = into_recovery(ready)
    service = ready.changes
    decision = review(service, change)
    for action, args in [(service.operator_retry, [ready.management_path]), (service.operator_release, [])]:
        for wrong in [dict(expected_recovery_reason="other"), dict(recovery_revision=None),
                      dict(recovery_revision=decision["recovery_revision"] - 1)]:
            with pytest.raises(RunRefused):
                action(change, *args, **(decision | wrong))
    assert not service.recovery_history(change)
    before = list(ready.kernel.mutations)
    result = service.operator_release(change, **decision, note="Reviewed separately")
    assert result.change == change and change.result == "recovery_required"
    assert not result.hold.object_write_locked and result.attempt.outcome == "resolved"
    assert result.attempt.operator_statement is None and result.attempt.note == "Reviewed separately"
    assert result.attempt.host_effect == "none" and result.attempt.confirmation_id is None
    assert ready.kernel.mutations == before
    with pytest.raises(RunRefused):
        service.operator_release(change, **decision)


def test_missing_capability_cannot_leave_implicit_retry_grant(ready, monkeypatch):
    change = into_recovery(ready)
    service = ready.changes
    # Retry refreshes the handshake along with its read, replacing cached capabilities.
    hello = ready.client.hello()
    hello["capabilities"] = [c for c in hello["capabilities"]
                             if c["capability"] != "network.interface.set_mtu"]
    monkeypatch.setattr(ready.client, "hello", lambda: hello)
    before = list(ready.kernel.mutations)
    with pytest.raises(RunRefused):
        service.operator_retry(change, ready.management_path, **review(service, change))
    assert not service.recovery_confirmation_for(change)
    assert service.lock_for(change.run_id) and ready.kernel.mutations == before


def test_retry_cannot_follow_a_new_intent_or_replay_a_failed_revision(ready):
    change = into_recovery(ready)
    service = ready.changes
    record = ready.object_named("eth0")
    ready.management.revise_intent(record, expected_intent_id=record.active_intent_id, fields={"mtu": 1400})
    decision = review(service, change)
    for code in ("recovery_intent_changed", "recovery_revision_mismatch"):
        with pytest.raises(RunRefused) as exc:
            service.operator_retry(change, ready.management_path, **decision)
        assert exc.value.code == code
    assert not service.recovery_confirmation_for(change) and ready.mtu_of("eth0") == 9000


def test_recovery_release_cannot_race_a_retry(ready, monkeypatch):
    service = ready.changes
    change = into_recovery(ready)
    read = service._observe_for_recovery

    def competing(run, held, **kwargs):
        observation = read(run, held, **kwargs)
        service.recovery_assess(held, ready.management_path)
        return observation

    monkeypatch.setattr(service, "_observe_for_recovery", competing)
    with pytest.raises(RunRefused) as exc:
        service.operator_release(change, **review(service, change))
    assert exc.value.code == "recovery_revision_mismatch"
    assert service.lock_for(change.run_id)


@pytest.mark.parametrize("context", [{"effect_units": (TARGET, "backend.service")}, {"clear": False}])
def test_interruption_is_a_warning_only_on_the_explicit_path(estate, context):
    estate.state.on_dispatch = _stopped
    run = estate.plan(Action.STOP, **context).run
    assert run.preview.execution_eligibility == "blocked"
    with pytest.raises(RunRefused):
        estate.apply(run, Action.STOP)
    result = apply(estate.changes, run, estate.path(), estate.context(Action.STOP, **context))
    assert result.change.result == "succeeded" and result.change.checkpoint_id is None
    assert result.run.preview == run.preview and estate.changes.confirmation_for(run.run_id).typed_statement is None


def test_current_service_permission_and_fresh_evidence_still_required(estate):
    run = estate.plan(Action.STOP).run
    with pytest.raises(RunRefused) as exc:
        apply(estate.changes, run, estate.path(), estate.context(Action.STOP, clear=False))
    assert exc.value.code == "preview_stale" and not estate.rows("run_confirmations")
    estate.state.dispatch_error = _error_reply("org.freedesktop.DBus.Error.AccessDenied")
    result = apply(estate.changes, run, estate.path(), estate.context(Action.STOP))
    assert result.change.mutation_outcome == "not_written"
    assert result.change.mutation_reason == "authorization_denied" and result.run.state == "failed"


def test_one_decision_spends_both_required_purposes_on_the_same_attempt(estate):
    evidence = dict(runtime_owner=_runtime_owner(), connection_unit="backend.scope",
                    connection_unit_type="scope", management_units=("backend.scope", "docker-engine.service"),
                    effect_units=(TARGET, "docker-engine.service"))
    run = estate.plan(Action.RESTART, **evidence).run
    assert run.preview.execution_eligibility == "self_impact_override_required"
    estate.state.on_dispatch = _restarted
    result = apply(estate.changes, run, estate.path(), estate.context(Action.RESTART, **evidence))
    grants = estate.rows("run_confirmations")
    assert {row["purpose"] for row in grants} == {"apply", "self_impact_override"}
    assert all(row["consumed_by_attempt_id"] == result.change.apply_attempt_id
               and row["policy"] == "operator-choice/1" and row["typed_statement"] is None
               for row in grants)


def test_service_retry_pursues_the_original_outcome_with_fresh_authority(estate):
    run = estate.plan(Action.STOP).run
    change = apply(estate.changes, run, estate.path(), estate.context(Action.STOP)).change
    assert change.result == "recovery_required"
    estate.state.on_dispatch = _stopped
    result = estate.changes.operator_retry(
        change, estate.path(), **review(estate.changes, change),
        systemd_lifecycle_context=estate.context(Action.STOP))
    assert result.attempt.outcome == "verified" and result.attempt.verification_observed_state == "inactive"
    assert result.attempt.confirmation_id != estate.changes.confirmation_for(run.run_id).confirmation_id


def test_service_cannot_be_cancelled_mid_decision(estate, monkeypatch):
    run = estate.plan(Action.STOP).run
    prepare = estate.changes._prepare

    def during(*args):
        with pytest.raises(RunRefused) as exc:
            estate.runs.cancel(run)
        assert exc.value.code == "run_not_cancellable"
        return prepare(*args)

    monkeypatch.setattr(estate.changes, "_prepare", during)
    estate.state.on_dispatch = _stopped
    assert apply(estate.changes, run, estate.path(), estate.context(Action.STOP)).run.state == "succeeded"


def test_lost_reply_is_not_replayed_and_prior_handler_must_finish(estate, monkeypatch):
    service = estate.changes
    run = estate.plan(Action.RESTART).run
    estate.state.on_dispatch = _restarted
    dispatch = estate.client.systemd_service_lifecycle

    def lost(**kwargs):
        dispatch(**kwargs)
        raise AgentError("timeout", "lost reply", dispatched=True)

    monkeypatch.setattr(estate.client, "systemd_service_lifecycle", lost)
    change = apply(service, run, estate.path(), estate.context(Action.RESTART)).change
    assert change.mutation_outcome == "write_unknown"
    with pytest.raises(RunRefused):
        apply(service, run, estate.path(), estate.context(Action.RESTART))
    with monkeypatch.context() as paused:
        paused.setattr(service._executor(run), "lifecycle_attempt_completed", lambda *_: False)
        with pytest.raises(RunRefused, match="prior lifecycle handler"):
            service.operator_retry(change, estate.path(), **review(service, change))
        with pytest.raises(RunRefused, match="prior lifecycle handler"):
            service.operator_release(change, **review(service, change))
    assert service.lock_for(run.run_id) and not service.recovery_confirmation_for(change)
    outcome = service.operator_retry(change, estate.path(), **review(service, change),
                                     systemd_lifecycle_context=estate.context(Action.RESTART))
    assert outcome.attempt.outcome == "proven" and outcome.attempt.confirmation_id is None
    assert sum(c[0] == "unit_lifecycle" for c in estate.state.calls) == 1


def test_upgrade_preserves_typed_guard_and_release_and_still_reverses(tmp_path, fake_root, sysfs_net):
    staged = tmp_path / "migrations"
    staged.mkdir()
    for file in MIGRATIONS_DIR.glob("*.sql"):
        if int(file.name[:4]) <= 17:
            shutil.copy(file, staged)
    fixture = contextmanager(guarded_estate.__wrapped__)
    with closing(open_database(tmp_path / "upgrade.db", staged)) as db, \
            fixture(db, fake_root, sysfs_net, tmp_path) as host:
        guarded.__wrapped__(host)
        original = guarded_apply(host)
        host.adopt("eth1")
        host.drift("eth1", "1400")
        held = into_recovery(host, "eth1")
        host.changes.recovery_resolve(held, acknowledge=True, object_name="eth1",
                                      operator_statement="eth1", note=None, expected_recovery_reason=None)
        tables = ("runs", "changes", "run_confirmations", "run_guards", "run_checkpoints",
                  "change_recovery_attempts", "object_write_locks", "run_events")

        def records():
            return {t: db.query(f"SELECT * FROM {t} ORDER BY 1") for t in tables}

        previous, schema = records(), _schema(db)
        assert [m.version for m in apply_migrations(db, MIGRATIONS_DIR)] == [18, 19, 20, 21]
        assert records() == previous and not db.query("PRAGMA foreign_key_check")
        assert db.query_one("PRAGMA integrity_check")[0] == "ok"
        after = _schema(db)
        for key, definition in schema.items():
            if key[0] in ("index", "trigger") and key[1] not in (
                    "profile_change_requires_checkpoint", "run_guards_require_the_typed_authority",
                    "changes_on_the_management_path_require_an_armed_guard"):
                assert after[key] == definition
        with closing(open_database(tmp_path / "fresh.db")) as fresh:
            assert after == _schema(fresh)
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("UPDATE run_confirmations SET policy='operator-choice/1'")
        assert host.timers.fire() == 1
        result = host.changes.guard_keep(original.run, _proof_over_target(host), acknowledge=True)
        assert result.change.result == "rolled_back" and host.mtu_of("eth0") == 1400
