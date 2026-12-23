"""Offline Docker lifecycle gates. A published plan is not permission to dispatch."""

from dataclasses import replace
from unittest.mock import Mock

import pytest

from localplane.agent.providers.docker import DockerProvider
from localplane.backend.agent_client import AgentClient, AgentError
from localplane.backend.container_operations import OPERATIONS, ContainerLifecycleExecutor
from localplane.backend.db.repositories import ObjectRecord, ObservationRecord
from localplane.backend.domain.changes import MutationOutcome, MutationRequest
from localplane.backend.domain.docker import OBJECT_KIND_DOCKER_CONTAINER, LifecycleAction
from localplane.backend.domain.identity import identify_container
from localplane.backend.domain.protection import ManagementPathVerdict
from localplane.backend.domain.provenance import EMPTY_EVIDENCE, derive_container_provenance
from localplane.backend.domain.runs import (
    ExecutionEligibility,
    OperationType,
    PlanRefused,
    RunPlan,
    assess_validity,
    plan_digest,
)
from localplane.backend.runs import PlanningContext
from localplane.protocol.capabilities import (
    CAPABILITY_DOCKER_CONTAINER_LIFECYCLE,
    CAPABILITY_DOCKER_CONTAINERS_OBSERVE,
)

NOW = "2026-08-20T10:00:00+00:00"
CONTAINER_ID = "c" * 64


def _context(state: str) -> PlanningContext:
    identity = identify_container("host_test", CONTAINER_ID)
    facts = {"container_id": CONTAINER_ID, "name": "web", "state": state,
             "running": state == "running", "started_at": "2026-08-19T10:00:00Z"}
    observation = ObservationRecord(
        observation_id="obs_test", sweep_id="sweep_test",
        capability=CAPABILITY_DOCKER_CONTAINERS_OBSERVE, provider="docker",
        provider_version="29", method="unix_socket_http", fidelity="complete",
        observed_at=NOW, received_at=NOW, health_state="unknown",
        health_reason="no_healthcheck", gaps=[], facts=facts,
    )
    record = ObjectRecord(
        object_id=identity.object_id, host_id="host_test", kind=OBJECT_KIND_DOCKER_CONTAINER,
        identity_basis=identity.basis, identity_value=identity.value,
        identity_confidence=identity.confidence, display_name="web",
        management_state="observed", management_reason="container_lifecycle_candidate",
        active_intent_id=None, first_seen_at=NOW, last_seen_at=NOW, observation=observation,
    )
    return PlanningContext(
        now=NOW, freshness_ttl_s=60, object=record, intent=None,
        provenance=derive_container_provenance(facts, EMPTY_EVIDENCE),
        provider_readings={}, open_drift={},
        evidence_sources=frozenset({
            CAPABILITY_DOCKER_CONTAINERS_OBSERVE, CAPABILITY_DOCKER_CONTAINER_LIFECYCLE,
        }),
        management_path=ManagementPathVerdict(None, "management_path_unobserved"),
    )


@pytest.mark.parametrize("operation,state", [
    (OperationType.DOCKER_CONTAINER_START, "exited"),
    (OperationType.DOCKER_CONTAINER_STOP, "running"),
    (OperationType.DOCKER_CONTAINER_RESTART, "running"),
])
def test_read_access_cannot_keep_a_preview_current_after_lifecycle_access_is_lost(
    operation, state
):
    context = _context(state)
    plan = OPERATIONS[operation].plan
    published = plan(context)
    assert isinstance(published, RunPlan)
    read_only = replace(context, evidence_sources=frozenset({CAPABILITY_DOCKER_CONTAINERS_OBSERVE}))
    current = plan(read_only)
    assert isinstance(current, RunPlan)
    assert current.execution.eligibility is ExecutionEligibility.BLOCKED
    assert "required_capability_undeclared" in current.execution.blockers
    validity = assess_validity(published, plan_digest(published), current)
    assert validity.stale
    assert "execution_changed" in {reason.code for reason in validity.reasons}


def test_docker_ownership_does_not_exempt_a_conflicting_owner_or_an_evidence_gap():
    context = _context("running")
    owner = context.provenance
    claim = owner.claims[0]
    other = replace(claim, owner=replace(claim.owner, provider="other"))
    conflict = replace(owner, claims=(*owner.claims, other))
    incomplete = replace(owner, sources=(replace(owner.sources[0], gap=True),))
    for provenance, blocker in (
        (conflict, "conflicting_ownership_claims"),
        (incomplete, "ownership_evidence_incomplete"),
    ):
        plan = OPERATIONS[OperationType.DOCKER_CONTAINER_STOP].plan(
            replace(context, provenance=provenance)
        )
        assert isinstance(plan, RunPlan)
        assert plan.execution.eligibility is ExecutionEligibility.BLOCKED
        assert blocker in plan.execution.blockers


def test_restart_refuses_stale_facts():
    context = _context("running")
    plan = OPERATIONS[OperationType.DOCKER_CONTAINER_RESTART].plan
    stale = plan(replace(context, now="2026-08-20T10:01:01+00:00"))
    assert isinstance(stale, PlanRefused)
    assert stale.code == "observation_stale"


def test_restart_never_substitutes_a_name_for_missing_identity():
    context = _context("running")
    observation = context.object.observation
    assert observation is not None
    missing = replace(observation, facts={**observation.facts, "container_id": None})
    result = OPERATIONS[OperationType.DOCKER_CONTAINER_RESTART].plan(
        replace(context, object=replace(context.object, observation=missing))
    )
    assert isinstance(result, PlanRefused)
    assert result.code == "container_id_unreadable"


@pytest.mark.parametrize("status", [401, 403, 405])
def test_denied_lifecycle_post_is_never_an_acknowledgement_or_replayed(monkeypatch, status):
    provider = DockerProvider("unused.sock")
    post = Mock(return_value=(status, b'{"message":"refused"}'))
    monkeypatch.setattr(provider, "_post", post)
    result = provider.lifecycle(CONTAINER_ID, "stop")
    assert result.outcome in {"not_written", "write_unknown"}
    assert result.http_status == status
    post.assert_called_once()


@pytest.mark.parametrize("dispatched,expected", [
    (False, MutationOutcome.NOT_WRITTEN),
    (True, MutationOutcome.WRITE_UNKNOWN),
])
def test_lost_agent_connection_does_not_replay_restart(dispatched, expected):
    client = Mock(spec=AgentClient)
    client.container_lifecycle.side_effect = AgentError("timeout", "lost", dispatched=dispatched)
    executor = ContainerLifecycleExecutor(LifecycleAction.RESTART, client, None, None)
    report = executor.mutate(MutationRequest(
        kind="action", action="restart", attempt_id="att_test",
        correlation={"container_id": CONTAINER_ID},
    ))
    assert report.outcome is expected
    client.container_lifecycle.assert_called_once_with(
        attempt_id="att_test", container_id=CONTAINER_ID, action="restart",
    )
