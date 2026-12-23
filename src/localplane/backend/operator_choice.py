"""The reviewed documents accepted by interactive decisions, never by automation."""

from dataclasses import dataclass
from datetime import datetime, timezone

from localplane.backend.db.repositories import (
    CONFIRMATION_PURPOSE_SELF_IMPACT_OVERRIDE,
    CONFIRMATION_SOURCE_AUTHENTICATED,
    ConfirmationRecord,
    ObjectRecord,
    ObjectRepository,
    RunRecord,
    RunGuardRecord,
)
from localplane.backend.domain.guard import GuardPhase, GuardRefused, GuardReport
from localplane.backend.domain.protection import ManagementPathVerdict
from localplane.backend.domain.systemd_lifecycle import SystemdLifecycleContext
from localplane.backend.domain.runs import (
    PLAN_DIGEST_VERSION,
    ConfirmationMethod,
    ExecutionAvailability,
    ExecutionEligibility,
    OperationType,
    RunPlan,
)
from localplane.backend.runs import RunRefused

POLICY = "operator-choice/1"

# Closed lists, not a bypass for a new eligibility, capability or blocker. The
# planner still evaluates the actual path, effect graph and containment evidence.
_NETWORK_WARNINGS = {
    "conflicting_ownership_claims", "externally_configured", "externally_created",
    "ownership_evidence_incomplete", "target_is_management_path", "management_path_unproven",
}
_SERVICE_WARNINGS = {
    "protected:management_path", "protection_unresolved:management_path",
    "protected:localplane_agent", "protection_unresolved:localplane_agent",
}
_WARNINGS = {
    OperationType.NETWORK_INTERFACE_RECONCILE_MTU: _NETWORK_WARNINGS,
    OperationType.SYSTEMD_SERVICE_START: _SERVICE_WARNINGS,
    OperationType.SYSTEMD_SERVICE_STOP: _SERVICE_WARNINGS,
    OperationType.SYSTEMD_SERVICE_RESTART: _SERVICE_WARNINGS,
}


@dataclass(frozen=True)
class ApplyDecision:
    preview_id: str
    expected_preview_digest: str
    path: ManagementPathVerdict
    context: SystemdLifecycleContext | None
    attempt_id: str

    def check(self, run: RunRecord) -> None:
        if self.preview_id != run.preview.preview_id:
            raise RunRefused("confirmation_preview_mismatch", "Review this run's own preview.")
        if self.expected_preview_digest != run.preview.preview_digest:
            raise RunRefused("preview_digest_mismatch", "The reviewed plan does not match this run.")
        if run.preview.digest_version != PLAN_DIGEST_VERSION:
            raise RunRefused("preview_stale", "Publish a current preview before applying.")


@dataclass(frozen=True)
class RecoveryDecision:
    revision: int
    reason: str

    def evidence(self) -> dict:
        return {"policy": POLICY, "source": CONFIRMATION_SOURCE_AUTHENTICATED,
                "method": "acknowledge", "reviewed_revision": self.revision,
                "recovery_reason": self.reason}


def require_supported(run: RunRecord) -> None:
    if run.operation not in _WARNINGS or run.preview.operation != run.operation:
        raise RunRefused("unsupported_operation", "This operation does not support operator choice.")


def supports_guard_refresh(run: RunRecord) -> bool:
    """Only this operator decision can leave a late connection-guard receipt."""
    return run.operation == run.preview.operation == OperationType.NETWORK_INTERFACE_RECONCILE_MTU


def guard_current(guard: RunGuardRecord | None) -> bool:
    if not guard or not guard.armed or guard.settled or not guard.expires_at:
        return False
    try:
        expires = datetime.fromisoformat(guard.expires_at)
    except ValueError:
        return False
    return expires.tzinfo is not None and expires > datetime.now(timezone.utc)


def matches_guard(
    guard: RunGuardRecord, report: GuardReport, *, arm_refusal: GuardRefused | None = None,
) -> bool:
    """The addressed guard ID is not evidence of which guard actually answered."""
    evidence = report.detail
    if (evidence.get("host_id") != guard.host_id
            or evidence.get("reported_guard_id") != guard.guard_id
            or not report.holder_id or evidence.get("reported_holder_id") != report.holder_id
            or (guard.holder_id and guard.holder_id != report.holder_id)):
        return False
    # A status/disarm request can overtake a delayed arm handler. LOST alone
    # cannot prove completion, even before an arm acknowledgement is stored.
    # Only the original registry's explicit pre-registration rejection can.
    if report.phase is GuardPhase.LOST:
        return (not guard.armed and arm_refusal is not None
                and arm_refusal.code == "invalid_params"
                and arm_refusal.detail.get("agent_error", {}).get("message") in (
                    "guard_window_out_of_range", "guard_reversal_would_change_nothing",
                    "guard_already_armed_for_target"))
    if evidence.get("reversal_attempt_id") != guard.reversal_attempt_id:
        return False
    return report.phase is not GuardPhase.FIRED or (
        report.mutation is not None and report.mutation.attempt_id == guard.reversal_attempt_id
    )


def matches_target(objects: ObjectRepository, run: RunRecord, record: ObjectRecord) -> bool:
    if (record.object_id != run.object_id or record.host_id != run.host_id
            or record.observation is None):
        return False
    facts = record.observation.facts
    if run.operation == OperationType.NETWORK_INTERFACE_RECONCILE_MTU:
        original = objects.observation_facts(run.object_id, run.preview.observation_id)
        return (bool(original.get("ifindex")) and original["ifindex"] == facts.get("ifindex")
                and original.get("name") == facts.get("name"))
    return facts.get("canonical_id") == record.identity_value


def require_current_target(
    objects: ObjectRepository, run: RunRecord, record: ObjectRecord, plan: RunPlan,
) -> None:
    """Uncertain effects are distinct from an unavailable or superseded unit read."""
    context = plan.lifecycle_context
    observation = record.observation
    if not matches_target(objects, run, record):
        raise RunRefused("preview_stale", "The reviewed target identity changed.")
    if plan.operation == OperationType.NETWORK_INTERFACE_RECONCILE_MTU:
        return
    if (context is None or context.evidence.get("context_read", {}).get("status") == "unavailable"
            or observation is None or observation.facts.get("current_job_state") != "none"
            or any(context.target_facts.get(key) != observation.facts.get(key)
                   for key in ("canonical_id", "active_state", "sub_state", "invocation_id",
                               "can_start", "can_stop", "refuse_manual_start", "refuse_manual_stop"))):
        raise RunRefused("preview_stale", "A current, idle service target could not be established.")


def require_executable(run: RunRecord, plan: RunPlan, *, published: bool = False) -> None:
    require_supported(run)
    execution = plan.execution
    if (plan.operation != run.operation or plan.host_id != run.host_id
            or plan.object_id != run.object_id
            or execution.availability != ExecutionAvailability.AVAILABLE
            or not execution.capability_declared_by_agent
            or not execution.provider
            or not plan.confirmation.required
            or plan.confirmation.method not in (ConfirmationMethod.TYPED, ConfirmationMethod.ACKNOWLEDGE)
            or execution.eligibility not in (
                ExecutionEligibility.ELIGIBLE, ExecutionEligibility.GUARDED,
                ExecutionEligibility.SELF_IMPACT_OVERRIDE_REQUIRED, ExecutionEligibility.BLOCKED)
            or (execution.eligibility == ExecutionEligibility.BLOCKED and not execution.blockers)
            or not _WARNINGS[run.operation].issuperset(execution.blockers)):
        raise RunRefused("preview_not_executable" if published else "execution_blocked",
                         "The operation's technical prerequisites are not met.",
                         {"run_id": run.run_id, "blockers": list(execution.blockers),
                          "availability": str(execution.availability)})


def require_reusable(run: RunRecord, grant: ConfirmationRecord, purpose: str) -> None:
    """Only spend a genuine, matching, unspent grant. Never relabel its method."""
    preview = run.preview
    expected = ("acknowledge" if purpose == CONFIRMATION_PURPOSE_SELF_IMPACT_OVERRIDE
                else preview.confirmation_method)
    if (grant.run_id != run.run_id or grant.purpose != purpose or grant.consumed
            or grant.consumed_by_attempt_id is not None
            or grant.preview_id != preview.preview_id or grant.preview_digest != preview.preview_digest
            or grant.digest_version != preview.digest_version or grant.policy != preview.confirmation_policy
            or grant.source != CONFIRMATION_SOURCE_AUTHENTICATED
            or grant.required_method != expected or grant.method != expected):
        raise RunRefused("confirmation_mismatch", "This grant cannot authorize the reviewed attempt.")
