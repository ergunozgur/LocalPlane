"""Operation-specific steps of ChangeService. No default provider or retry path."""
from __future__ import annotations

from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
import time
from typing import Callable, ContextManager, Protocol
from uuid import uuid4

from localplane.backend.db.database import to_json
from localplane.backend.domain.changes import (
    ChangeResult, MutationOutcome, MutationReport, RecoveryReason, RunEvent, VerificationOutcome,
)
from localplane.backend.domain.profile import Checkpoint, PlannedProfile, Reading, Target, WINDOW
from localplane.backend.domain.runs import RunState, plan_digest
from localplane.backend.profile_operation import OPERATION, ProfileOperation, ProfilePath, path_matches
from localplane.backend.profile_observer import Dispatch
from localplane.backend.runs import RunRefused


class ProfileTransport(Protocol):
    """Trusted, bounded calls, not a D-Bus passthrough.

    The provider must fence the exact owner, single-device association, lease
    and expected state at each mutation. Update2 must preserve unedited
    settings and use the saved version; Reapply uses the independent applied
    generation. An adapter unable to enforce these conditions must not grant
    permission. The adapter is scoped to one request and target.
    """
    def authorized(self, profile: PlannedProfile) -> bool: ...
    def read(self, target: Target) -> Reading: ...
    def checkpoint(self, expected: Reading, seconds: int) -> Checkpoint: ...
    def save(self, expected: Reading, profile: PlannedProfile, path: ProfilePath, dispatch: Dispatch) -> bool: ...
    def reapply(self, expected: Reading, profile: PlannedProfile, path: ProfilePath, dispatch: Dispatch) -> bool: ...
    def prepare_destroy(self, expected: Reading) -> ContextManager[Callable[[], bool]]: ...
    def rollback(self, expected: Reading) -> dict[str, int]: ...


def _now():
    return datetime.now(timezone.utc)


def _require(condition):
    if not condition:
        raise RunRefused("profile_evidence_unproven", "Profile transaction evidence is incomplete or changed.")


def _call(method, *args):
    try:
        return method(*args)
    except Exception:
        # Do not log or persist raw provider exceptions or settings.
        raise RunRefused("profile_provider_uncertain", "Provider reply unavailable.") from None


def _validated(model, value):
    _require(type(value) is model)
    try:
        return model.model_validate(value)
    except ValueError:
        raise RunRefused("profile_provider_uncertain", "Malformed provider evidence.") from None


def authorize(provider, profile):
    _require(isinstance(profile, PlannedProfile) and _call(provider.authorized, profile) is True)


def require_free_target(db, run):
    """A device checkpoint also conflicts with MTU and a rebound UUID."""
    profile = run.operation == OPERATION
    uuid = PlannedProfile.model_validate_json(run.preview.profile_plan).target.uuid if profile else None
    conflict = db.query_one("""
        SELECT l.run_id FROM object_write_locks l JOIN runs r USING(run_id)
        JOIN run_previews p USING(preview_id)
        WHERE l.host_id = ? AND (
          (l.object_id = ? AND (? OR p.change_kind = 'profile')) OR
          (p.change_kind = 'profile' AND json_extract(p.profile_plan, '$.target.uuid') = ?))
        """, (run.host_id, run.object_id, profile, uuid))
    if conflict:
        raise RunRefused("object_write_locked", "The interface or profile is held.",
                         {"held_by_run_id": conflict["run_id"]})


def _read(provider, profile, lease=None):
    start = _now()
    value = _validated(Reading, _call(provider.read, profile.target))
    _require(value.target == profile.target and start <= value.observed_at <= _now()
             and (_now() - start).total_seconds() <= 5 and value.checkpoint == lease)
    if lease is not None:
        _require(lease.created <= start and _now() < lease.expires)
    return value


def _same(actual, expected, **updates):
    return actual == expected.model_copy(update={"observed_at": actual.observed_at, **updates})


def _lock(service, run):
    lock = service.lock_for(run.run_id)
    _require(lock and lock.host_id == run.host_id and lock.object_id == run.object_id
             and lock.field == "network.profile")


def _before_write(service, provider, run, profile, path):
    _lock(service, run)
    authorize(provider, profile)
    _require(service._plan_now(run, path).change == profile and _now() < profile.expires_at)


def _arming_failed(service, run, uncertain):
    service._step(run.run_id, RunEvent.GUARD_ARMING_FAILED, state=RunState.FAILED,
                  state_from=run.state, finished_at=_now().isoformat(), release=not uncertain,
                  detail={"checkpoint_unresolved": uncertain, "profile_dispatched": False})


def interrupted_arming(service, host_id):
    """Startup only. A lost checkpoint reply is not proof no lease exists."""
    rows = service._db.query("""
        SELECT r.run_id FROM runs r JOIN object_write_locks l USING(run_id)
        WHERE r.operation = ? AND r.state IN ('preview', 'awaiting_confirmation', 'arming')
        AND (? IS NULL OR r.host_id = ?)
        """, (OPERATION, host_id, host_id))
    for row in rows:
        run = service._runs.get(row["run_id"])
        attempted = any(e.event == RunEvent.TARGET_CORRELATED for e in service.transcript(run.run_id))
        _arming_failed(service, run, attempted)


def apply(service, provider, run, profile, path):
    """Entered only after the Run lock, exact consumed confirmation and replan."""
    with ExitStack() as writer:
        return _apply(service, provider, run, profile, path, writer)


def _dispatch(service, writer, change, stage):
    marker = service.events.for_change(change.change_id)[-1]
    _require(marker.run_id == change.run_id and marker.event == RunEvent.MUTATION_DISPATCHED
             and marker.detail["stage"] == stage and marker.detail["attempt_id"] == change.apply_attempt_id)
    return Dispatch(writer, service._db.path, marker.event_id)


def _apply(service, provider, run, profile, path, writer):
    arming = False
    try:
        _require(run.state == RunState.ARMING and service.confirmation_for(run.run_id).consumed)
        before = _read(provider, profile)
        _require(before.saved == before.applied == profile.before
                 and before.revision == profile.revision and before.generation == profile.generation)
        _before_write(service, provider, run, profile, path)
        service._step(run.run_id, RunEvent.TARGET_CORRELATED, detail={
            "checkpoint_requested": True, "seconds": WINDOW, "baseline": before.model_dump(mode="json")})
        arming = True
        start = _now()
        lease = _validated(Checkpoint, _call(provider.checkpoint, before, WINDOW))
        _require(lease.seconds == WINDOW
                 and lease.device == profile.target.device and lease.owner == profile.target.owner
                 and start <= lease.created <= _now() < lease.expires
                 and lease.expires == lease.created + timedelta(seconds=WINDOW))
        checkpoint = lease.model_dump(mode="json")
        service._step(run.run_id, RunEvent.GUARD_ARMED, detail=checkpoint)
        armed = _read(provider, profile, lease)
        _require(_same(armed, before, checkpoint=lease))
        _before_write(service, provider, run, profile, path)
    except RunRefused:
        _arming_failed(service, run, arming)
        raise

    change = service._cross(run, None, checkpoint, profile_baseline=armed)
    run = service._reread(run)
    cid = change.change_id
    try:
        _before_write(service, provider, run, profile, path)
        _require(_now() < lease.expires)
    except RunRefused:
        change = service._settle(run, change, MutationReport(
            MutationOutcome.NOT_WRITTEN, "save_not_dispatched", change.apply_attempt_id))
        return service._finish(run, change, RunState.FAILED, ChangeResult.FAILED,
                               detail={"checkpoint_unresolved": True})
    try:
        _require(_call(provider.save, armed, profile, path, _dispatch(service, writer, change, "save")) is True)
    except RunRefused:
        service._settle(run, change, MutationReport(
            MutationOutcome.WRITE_UNKNOWN, "save_unconfirmed", change.apply_attempt_id))
        return service._recover(run, service._require_change(cid), RecoveryReason.APPLY_WRITE_UNKNOWN,
                                {"stage": "save"})

    # Save alone establishes a host write, not the applied outcome. Never
    # downgrade this fact on a lost Reapply reply or a process interruption.
    change = service._settle(run, change, MutationReport(
        MutationOutcome.WRITTEN, "saved", change.apply_attempt_id, "NetworkManager", "1.46.0", "Update2"))
    stage = "saved_readback"
    mismatch = None
    try:
        saved = _read(provider, profile, lease)
        matches = (saved.revision > armed.revision
                   and _same(saved, armed, saved=profile.after, revision=saved.revision))
        if not matches:
            mismatch = saved
            raise RunRefused("profile_save_mismatch", "The saved profile could not be verified.")
        stage = "reapply_preconditions"
        # A disk ACK may take longer than the route proof. Observe again
        # through the same still-open request. Never renew the lease or plan.
        refresh = getattr(provider, "console_path", None)
        if refresh:
            path = _call(refresh)
        _before_write(service, provider, run, profile, path)
        stage = "reapply"
        service._step(run.run_id, RunEvent.MUTATION_DISPATCHED, change_id=cid,
                      detail={"stage": stage, "attempt_id": change.apply_attempt_id,
                              "expected": saved.model_dump(mode="json")})
        _require(_now() < lease.expires and _call(
            provider.reapply, saved, profile, path, _dispatch(service, writer, change, stage)) is True)
        stage = "applied_readback"
        service._step(run.run_id, RunEvent.VERIFICATION_STARTED, change_id=cid,
                      state=RunState.VERIFYING, state_from=RunState.APPLYING,
                      detail={"reapply_acknowledged": True})
        applied = _read(provider, profile, lease)
        verified = (applied.generation > saved.generation
                    and _same(applied, saved, applied=profile.after, generation=applied.generation))
        if not verified:
            mismatch = applied
        _require(verified)
    except RunRefused:
        verification = (VerificationOutcome.MISMATCH if mismatch else
                        VerificationOutcome.NOT_ATTEMPTED if stage.startswith("reapply") else
                        VerificationOutcome.OBSERVATION_UNAVAILABLE)
        service._step(run.run_id, RunEvent.VERIFICATION_RESULT, change_id=cid,
                      change={"verification_outcome": verification, "verification_reason": stage},
                      detail={"stage": stage, "verified": False,
                              "reading": mismatch.model_dump(mode="json") if mismatch else None})
        return service._recover(service._reread(run), change, RecoveryReason.PROFILE_UNPROVEN,
                                {"unproven_stage": stage})
    service._step(run.run_id, RunEvent.VERIFICATION_RESULT, change_id=cid,
                  detail={"verified": True, "reading": applied.model_dump(mode="json")})
    lease_identity = getattr(provider, "_raw_lease", None)
    service._step(run.run_id, RunEvent.GUARD_HOLD_STARTED, change_id=cid,
                  detail={"held_ns": time.monotonic_ns(),
                          "created_boot_ms": lease_identity[1] if lease_identity else None},
                  state=RunState.GUARDED, state_from=RunState.VERIFYING,
                  change={"verification_outcome": VerificationOutcome.VERIFIED})
    return service._reread(run), service._require_change(cid)


def _held(service, provider, run, change):
    _lock(service, run)
    plan = service._runs.published_plan(run)
    profile = plan.change
    _require(plan_digest(plan, run.preview.digest_version) == run.preview.preview_digest
             and change and change.run_id == run.run_id and change.preview_id == run.preview.preview_id
             and change.result == ChangeResult.IN_FLIGHT and change.verification_outcome == "verified")
    events = service.events.for_change(change.change_id)
    proof, = [e for e in events if e.event == RunEvent.VERIFICATION_RESULT and e.detail["verified"]]
    expected = Reading.model_validate_json(to_json(proof.detail["reading"]))
    lease = expected.checkpoint
    _require(lease and lease.model_dump(mode="json") == change.execution_correlation)
    current = _read(provider, profile, lease)
    _require(_same(current, expected) and current.saved == current.applied == profile.after)
    return profile, current, datetime.fromisoformat(proof.occurred_at)


def still_held(service, provider, run, change):
    try:
        if provider is None:
            return False
        _held(service, provider, run, change)
        return True
    except (RunRefused, KeyError, ValueError):
        return False


def settle(service, provider, run, digest, *, keep, path=None):
    """Claim the guarded Run once, before any provider release or rollback."""
    run = service._reread(run)
    _require(run.operation == OPERATION and run.state == RunState.GUARDED
             and run.preview.preview_digest == digest)
    change = service.change_for_run(run.run_id)
    handler = service._runs._resolve(OPERATION)
    _require(isinstance(handler, ProfileOperation))
    current = None
    try:
        profile, current, since = _held(service, provider, run, change)
        authorize(provider, profile)
        # Never hold the database's writer lock over provider I/O. Recheck
        # the claim and lease after authorization and writer contention.
        with service._db.transaction():
            run = service._reread(run)
            _lock(service, run)
            _require(run.state == RunState.GUARDED and handler.permits(profile.target))
            if keep:
                _require(path_matches(handler.context, path, profile, since=since))
            _require(current.observed_at <= _now() < current.checkpoint.expires)
            state = RunState.VERIFYING if keep else RunState.ROLLING_BACK
            service._runs.runs.set_state(run_id=run.run_id, state=state)
            service._append(run.run_id, RunEvent.GUARD_CONNECTION_PROVED if keep else RunEvent.ROLLBACK_STARTED,
                            change_id=change.change_id, state_from=run.state, state_to=state,
                            detail={"digest": digest, "evidence_id": path.evidence_id if keep else None,
                                    "reading": current.model_dump(mode="json")})
    except (RunRefused, KeyError, ValueError):
        if current is not None and current.observed_at <= _now() < current.checkpoint.expires:
            # A refusal of authority or path proof alone does not lose a lease.
            raise
        # A concurrent settlement may have won while the read was in flight.
        # Never overwrite its claim; never leave an unproved lease looking live.
        with service._db.transaction():
            _require(service._reread(run).state == RunState.GUARDED)
            service._runs.runs.set_state(run_id=run.run_id, state=RunState.VERIFYING)
            service._append(run.run_id, RunEvent.VERIFICATION_RESULT, change_id=change.change_id,
                            state_from=RunState.GUARDED, state_to=RunState.VERIFYING,
                            detail={"stage": "checkpoint_recheck", "verified": False})
        return service._recover(service._reread(run), change, RecoveryReason.PROFILE_UNPROVEN,
                                {"stage": "checkpoint_recheck"})
    run = service._reread(run)
    if not keep:
        return _rollback(service, provider, run, change, profile, current)
    # A claim prevents a second Keep. It is not proof that Destroy was
    # dispatched. Only a live caller that never entered the send can record
    # a preflight refusal; a crash without that record remains uncertain.
    stage = "keep_preflight"
    try:
        with provider.prepare_destroy(current) as destroy:
            _require(_now() < current.checkpoint.expires)
            stage = "keep"
            _require(destroy() is True)
        final = _read(provider, profile)
        _require(_same(final, current, checkpoint=None))
    except Exception:
        return service._recover(run, change, RecoveryReason.GUARD_UNREACHABLE, {"stage": stage})
    service._step(run.run_id, RunEvent.GUARD_SETTLED, change_id=change.change_id,
                  detail={"kept": True, "reading": final.model_dump(mode="json")})
    return service._finish(run, change, RunState.SUCCEEDED, ChangeResult.SUCCEEDED)


def _rollback(service, provider, run, change, profile, current):
    cid = change.change_id
    service._step(run.run_id, RunEvent.ROLLBACK_MUTATION_DISPATCHED, change_id=cid,
                  change={"rollback_required": 1, "rollback_attempt_id": f"rb_{uuid4().hex}",
                          "rollback_dispatch_began_at": _now().isoformat()})
    if not current.observed_at <= _now() < current.checkpoint.expires:
        service._step(run.run_id, RunEvent.ROLLBACK_MUTATION_RESULT, change_id=cid,
                      change={"rollback_outcome": MutationOutcome.NOT_WRITTEN},
                      detail={"reason": "lease_unproven_before_dispatch"})
        return service._recover(run, change, RecoveryReason.ROLLBACK_NOT_DISPATCHED, {})
    try:
        result = _call(provider.rollback, current)
        _require(type(result) is dict and set(result) == {profile.target.device}
                 and type(result[profile.target.device]) is int and result[profile.target.device] == 0)
    except RunRefused:
        service._step(run.run_id, RunEvent.ROLLBACK_MUTATION_RESULT, change_id=cid,
                      change={"rollback_outcome": MutationOutcome.WRITE_UNKNOWN})
        return service._recover(run, change, RecoveryReason.ROLLBACK_WRITE_UNKNOWN, {})
    service._step(run.run_id, RunEvent.ROLLBACK_MUTATION_RESULT, change_id=cid,
                  state=RunState.ROLLBACK_VERIFYING, state_from=run.state,
                  change={"rollback_outcome": MutationOutcome.WRITTEN}, detail={"device_result": 0})
    run = service._reread(run)
    final = None
    try:
        final = _read(provider, profile)
        restored = (final.saved == final.applied == profile.before and final.remainder == current.remainder
                    and final.revision > current.revision and final.generation > current.generation)
        _require(restored)
    except RunRefused:
        outcome = VerificationOutcome.MISMATCH if final else VerificationOutcome.OBSERVATION_UNAVAILABLE
        service._step(run.run_id, RunEvent.ROLLBACK_VERIFICATION_RESULT, change_id=cid,
                      change={"rollback_verification_outcome": outcome},
                      detail={"verified": False, "reading": final.model_dump(mode="json") if final else None})
        reason = (RecoveryReason.ROLLBACK_VERIFICATION_FAILED if final
                  else RecoveryReason.ROLLBACK_VERIFICATION_UNAVAILABLE)
        return service._recover(run, change, reason, {})
    service._step(run.run_id, RunEvent.ROLLBACK_VERIFICATION_RESULT, change_id=cid,
                  detail={"verified": True, "reading": final.model_dump(mode="json")})
    service._step(run.run_id, RunEvent.GUARD_SETTLED, change_id=cid,
                  change={"rollback_verification_outcome": VerificationOutcome.VERIFIED})
    return service._finish(run, change, RunState.ROLLED_BACK, ChangeResult.ROLLED_BACK)
