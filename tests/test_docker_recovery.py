"""Docker recovery through the real store and Change Engine, without opening a socket."""

from unittest.mock import Mock

import pytest

from localplane.agent.capabilities import _probe_docker
from localplane.agent.providers.docker import DockerFailure, DockerProvider
from localplane.backend.agent_client import AgentClient, AgentError
from localplane.backend.changes import ChangeService
from localplane.backend.domain.runs import OperationType
from localplane.backend.ingest import Ingestor, ObservationCoordinator
from localplane.backend.operations import OPERATIONS, build_executors
from localplane.backend.provenance import ProvenanceService
from localplane.backend.runs import RunRefused, RunService
from localplane.protocol.providers import ProviderStatus
from tests.conftest import docker_container
from tests.test_docker import Estate, StatefulDockerDaemon

START = OperationType.DOCKER_CONTAINER_START
RESTART = OperationType.DOCKER_CONTAINER_RESTART
TARGET = "c" * 64
BEFORE = "2026-08-20T10:00:00Z"
AFTER = "2026-08-20T10:00:01Z"


@pytest.fixture
def estate(database, tmp_path, monkeypatch):
    # Only the existing fake's in-memory answer table, not its HTTP server.
    daemon = StatefulDockerDaemon(tmp_path, {
        TARGET: docker_container(TARGET, "web", state="exited", started_at=BEFORE),
    })
    provider = DockerProvider(tmp_path)
    monkeypatch.setattr(provider, "_request", lambda verb, path, *args, **kwargs:
                        (*daemon.answer(verb, path), False))
    client = Mock(spec=AgentClient)
    client.hello.return_value = {
        "host": {"host_id": "host_test", "identity_basis": "machine_id",
                 "identity_confidence": "high"},
        "agent": {"agent_instance_id": "agent_test", "agent_version": "test",
                  "transport": "test", "process_isolated": True, "privilege": "unprivileged",
                  "started_at": BEFORE},
        "capabilities": [cap.as_dict() for cap in _probe_docker(tmp_path, provider)],
    }
    client.observe_containers.side_effect = lambda: {
        "agent_instance_id": "agent_test", "host_id": "host_test",
        "containers": provider.observe_containers().as_dict(),
    }
    client.container_lifecycle.side_effect = lambda attempt_id, container_id, action: {
        "agent_instance_id": "agent_test", "host_id": "host_test",
        "mutation": {**provider.lifecycle(container_id, action).as_dict(), "attempt_id": attempt_id},
    }
    ingestor = Ingestor(database)
    coordinator = ObservationCoordinator(client, ingestor)
    provenance = ProvenanceService(database)
    runs = RunService(database, 60, OPERATIONS, provenance)
    changes = ChangeService(database, runs, build_executors(client, coordinator, ingestor.objects))
    result = Estate(database, daemon, client, ingestor, coordinator, provenance, runs, changes)
    result.observe()
    return result


def _hold(estate, operation=START, status=500):
    # The daemon finished answering, but its response did not establish the effect.
    estate.daemon.lifecycle_status = {"start": status, "restart": status}
    outcome = estate.apply(operation)
    estate.daemon.lifecycle_status = {}
    assert outcome.run.state == "recovery_required"
    assert estate.client.container_lifecycle.call_count == 1
    return outcome.change


def _grant(estate, change):
    return estate.changes.recovery_confirm(
        change, acknowledge=True, expected_recovery_reason=change.recovery_reason,
        management_path=estate.management_path,
    )


def _refused_without_dispatch(estate, change, grant, count):
    with pytest.raises(RunRefused) as refused:
        estate.changes.recovery_retry(change, estate.management_path,
                                      confirmation_id=grant.confirmation_id)
    assert estate.client.container_lifecycle.call_count == count
    assert estate.changes.recovery_confirmation_for(change) == grant
    assert estate.changes.lock_for(change.run_id) is not None
    attempt = estate.changes.recovery_history(change)[-1]
    assert attempt.outcome == "refused" and attempt.refusal_code == refused.value.code
    assert attempt.dispatch_began_at is None and attempt.host_effect == "none"
    return attempt


@pytest.mark.parametrize("failure", ["unavailable", "denied", "absent", "superseded", "after_plan"])
def test_retry_requires_its_own_fresh_target_even_with_a_grant(estate, failure, monkeypatch):
    change = _hold(estate, RESTART, status=403) if failure == "denied" else _hold(estate)
    grant = _grant(estate, change)
    if failure in ("unavailable", "denied"):
        estate.client.observe_containers.side_effect = AgentError("provider_error", "unavailable")
    elif failure == "absent":
        del estate.daemon.containers[TARGET]
    else:
        step = "_recovery_evidence" if failure == "superseded" else "_recovery_request"
        original = getattr(estate.changes, step)

        def supersede(*args):
            result = original(*args)
            estate.observe()
            return result

        monkeypatch.setattr(estate.changes, step, supersede)
    attempt = _refused_without_dispatch(estate, change, grant, 1)
    assert attempt.refusal_code == "recovery_observation_unavailable"


@pytest.mark.parametrize("where", ["apply", "retry", "buffered_write", "daemon_transport", "wrong_attempt"])
def test_unknown_completion_blocks_another_dispatch_but_not_manual_resolution(estate, where):
    dispatch = estate.client.container_lifecycle
    on_retry = where in ("retry", "buffered_write")
    if on_retry:
        change = _hold(estate)
        _grant(estate, change)
    if where == "daemon_transport":
        answer = estate.daemon.answer

        def timeout(verb, path):
            if verb == "POST":
                raise DockerFailure(ProviderStatus.UNAVAILABLE, "daemon_not_answering", dispatched=True)
            return answer(verb, path)

        estate.daemon.answer = timeout
    elif where == "wrong_attempt":
        original = dispatch.side_effect
        dispatch.side_effect = lambda **kw: original(**{**kw, "attempt_id": "other"})
    else:
        # A buffered IPC write can fail before the transport sets dispatched.
        dispatch.side_effect = AgentError("timeout", "lost", dispatched=where != "buffered_write")
    if on_retry:
        retry = estate.changes.recovery_retry(change, estate.management_path)
        assert retry.attempt.outcome == ("not_written" if where == "buffered_write" else "write_unknown")
    else:
        change = _hold(estate)
    count = 2 if on_retry else 1
    attempt = _refused_without_dispatch(estate, change, _grant(estate, change), count)
    assert attempt.refusal_code == "recovery_executor_completion_unknown"
    resolved = estate.changes.recovery_resolve(
        change, acknowledge=True, operator_statement="web", object_name="web",
        note=None, expected_recovery_reason=change.recovery_reason,
    )
    assert resolved.attempt.outcome == "resolved" and not resolved.hold.object_write_locked
    assert resolved.change == change and dispatch.call_count == count


def test_provider_proof_of_no_dispatch_allows_a_later_authorized_retry(estate, monkeypatch):
    change = _hold(estate)
    _grant(estate, change)
    original = estate.daemon.answer

    def disconnected(verb, path):
        if verb == "POST":
            raise DockerFailure(ProviderStatus.UNAVAILABLE, "daemon_not_answering", dispatched=False)
        return original(verb, path)

    with monkeypatch.context() as patch:
        patch.setattr(estate.daemon, "answer", disconnected)
        failed = estate.changes.recovery_retry(change, estate.management_path)
    assert failed.attempt.outcome == "not_written" and failed.hold.object_write_locked
    assert estate.client.container_lifecycle.call_count == 2
    assert estate.changes.recovery_confirmation_for(change) is None
    _grant(estate, change)
    result = estate.changes.recovery_retry(change, estate.management_path)
    assert result.attempt.outcome == "verified" and not result.hold.object_write_locked
    assert estate.client.container_lifecycle.call_count == 3


def test_completed_error_then_fresh_mismatch_and_grant_permit_one_verified_retry(estate):
    change = _hold(estate)
    grant = _grant(estate, change)
    result = estate.changes.recovery_retry(change, estate.management_path,
                                           confirmation_id=grant.confirmation_id)
    assert result.attempt.outcome == "verified" and not result.hold.object_write_locked
    assert result.change == change
    assert estate.changes.recovery_confirmation_for(change) is None
    assert estate.client.container_lifecycle.call_count == 2


@pytest.mark.parametrize("before,after", [
    (None, AFTER), ("bad", AFTER), (BEFORE, None), (BEFORE, "bad"),
    (BEFORE, "2026-08-21"), (BEFORE, "2026-08-21T10:00:00"),
    (BEFORE, "0001-01-01T00:00:00Z"), (BEFORE, BEFORE),
    (BEFORE, "2026-08-20T11:00:00+01:00"), (AFTER, BEFORE),
])
def test_running_restart_needs_a_strictly_later_valid_instant(estate, before, after):
    state = estate.daemon.containers[TARGET]["State"]
    state.update(Status="running", Running=True, StartedAt=before)
    estate.observe()
    change = _hold(estate, RESTART)
    state["StartedAt"] = after
    result = estate.changes.recovery_assess(change, estate.management_path)
    assert result.hold.object_write_locked and result.attempt.outcome == "refused"
    assert result.attempt.evidence_outcome != "verified"
    assert estate.client.container_lifecycle.call_count == 1


def test_invalid_restart_read_does_not_spend_grant_and_later_proof_needs_no_write(estate):
    change = _hold(estate, RESTART)
    grant = _grant(estate, change)
    state = estate.daemon.containers[TARGET]["State"]
    state.update(Status="running", Running=True, StartedAt="not-a-time")
    _refused_without_dispatch(estate, change, grant, 1)
    state["StartedAt"] = "2026-08-20T10:00:00.000000001Z"
    result = estate.changes.recovery_retry(change, estate.management_path)
    assert result.attempt.outcome == "proven" and not result.hold.object_write_locked
    assert result.change == change and estate.client.container_lifecycle.call_count == 1


def test_acknowledged_restart_with_unchanged_start_keeps_hold_until_verified_retry(estate):
    estate.daemon.freeze_started_at = True
    outcome = estate.apply(RESTART)
    assert outcome.run.state == "recovery_required"
    assert outcome.change.verification_outcome == "mismatch"
    estate.daemon.freeze_started_at = False
    _grant(estate, outcome.change)
    result = estate.changes.recovery_retry(outcome.change, estate.management_path)
    assert result.attempt.outcome == "verified" and not result.hold.object_write_locked
    assert estate.client.container_lifecycle.call_count == 2


def test_restart_of_never_started_container_can_prove_the_first_start(estate):
    state = estate.daemon.containers[TARGET]["State"]
    state.update(Status="created", StartedAt="0001-01-01T00:00:00Z")
    estate.observe()
    result = estate.apply(RESTART)
    assert result.run.state == "succeeded"
    assert result.change.verification_outcome == "verified"
    assert estate.client.container_lifecycle.call_count == 1
