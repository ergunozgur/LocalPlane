"""Plan one checkpointed device. No registration in the general Run registry."""
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from ipaddress import ip_interface

from localplane.backend import connectivity, profile_evidence, profile_plan
from localplane.backend.api.profile_schemas import ProfileDraft, ProfileFields
from localplane.backend.domain.management_path import ManagementPathReason, read_transport
from localplane.backend.domain.policy import (
    OperationDefinition, assess_guard, assess_protection, assess_risk, effective_confirmation, ownership_gate,
)
from localplane.backend.domain.profile import IPv4Settings, PlannedProfile, Reading, Target
from localplane.backend.domain.protection import ManagementPathVerdict
from localplane.backend.domain.runs import (
    ExecutionAssessment, ExecutionAvailability, ExecutionEligibility, OperationType,
    OwnershipAssessment, PlanEvidence, PlanRefused, PublishedClaim, RecoveryMode, RecoveryPlan,
    RiskTier, RunPlan, VerificationPlan,
)
from localplane.backend.domain.states import ManagementState
from localplane.protocol.capabilities import CAPABILITY_NETWORK_ROUTE_OBSERVE
from localplane.protocol.providers import PROVIDER_NETWORKMANAGER


OPERATION = OperationType.NETWORK_PROFILE_IPV4_STATIC
DEFINITION = OperationDefinition(
    operation=OPERATION, target_kind="network.interface", base_risk=RiskTier.HIGH,
    summary="Replace automatic IPv4 with one static address, default route and manual DNS.",
    destructive=False, can_affect_management_path=True, protection_uses_resource_relation=True,
    acts_through_provider=PROVIDER_NETWORKMANAGER, required_capability=OPERATION,
    recovery_mode=RecoveryMode.OPERATOR, rollback_possible=True,
    verification_condition="Read back saved and applied IPv4; prove the new endpoint before Keep.",
)


def _settings(fields):
    return IPv4Settings(method=fields.method, address=fields.addresses[0] if fields.addresses else None,
                        gateway=fields.gateway, metric=fields.route_metric,
                        manual_dns=fields.ignore_auto_dns, dns=tuple(fields.dns_servers))


def _target(context, record, snapshot):
    p = snapshot.profile.value
    return Target(host=record.host_id, object_id=record.object_id,
                  agent=snapshot.profile.evidence.agent_instance_id,
                  namespace=snapshot.profile.evidence.vantage.removeprefix("agent network namespace "),
                  boot=context.ingestor.hosts.get(record.host_id).boot_id,
                  interface=p.bound_interface, index=p.device_ifindex, owner=p.daemon_owner,
                  device=p.device_identity, active=p.active_connection_identity,
                  settings=p.settings_identity, uuid=p.uuid)


def bind(context, record, policy, draft: ProfileDraft, *, baseline: Reading | None = None) -> PlannedProfile:
    """Rebuild the editor comparison from stored evidence, never trust submitted ends."""
    snapshot = connectivity.snapshot(context, record, policy)
    editor = snapshot.profile_editor
    plan = profile_plan.preview(editor, draft)
    family = next(f for f in editor.families if f.family == plan.family)
    before, after = plan.before, plan.after
    p = snapshot.profile.value
    target = _target(context, record, snapshot)
    if baseline is not None:
        # Only the internal provider has BOTH full 1.46 property maps. The
        # passive editor alone cannot distinguish default omission from a gap.
        if (baseline.target != target or baseline.checkpoint is not None
                or baseline.revision != int(p.version)
                or baseline.generation != int(snapshot.applied.value.version)
                or baseline.saved != baseline.applied or baseline.saved.method != "auto"
                or family.never_default is True or not family.dns_editable):
            raise profile_plan.InvalidDraft("The complete provider baseline changed.")
        values = baseline.saved
        before = before.model_copy(update={
            key: value for key, value in (("route_metric", values.metric),
                                          ("dns_servers", list(values.dns)),
                                          ("ignore_auto_dns", values.manual_dns))
            if getattr(before, key) is None
        })
    if (plan.family != "ipv4" or (baseline is None and family.never_default is not False)
            or before.method != "auto" or before.addresses != [] or before.gateway is not None
            or before.route_metric != -1 or before.ignore_auto_dns is not False
            or before.dns_servers != [] or before.routes != [] or after.routes != []
            or after.method != "manual" or len(after.addresses or []) != 1
            or not after.gateway or after.route_metric is None or after.route_metric < 0
            or not after.dns_servers or after.ignore_auto_dns is not True):
        raise profile_plan.InvalidDraft("An explicit DHCP-to-static IPv4 change is required.")
    return PlannedProfile(target=target, digest=plan.digest, expires_at=plan.expires_at,
                          revision=int(p.version), generation=int(snapshot.applied.value.version),
                          before=_settings(before), after=_settings(after))


@dataclass(frozen=True, kw_only=True)
class ProfilePath(ManagementPathVerdict):
    """Request-scoped origin of the route, not recoverable from the stored row.

    The ordinary path store records the requested host. The internal acquisition
    seam must also retain the identity from the same agent reply, not infer it
    from the request or allow a later store-only assessment to stand in.
    """
    reply_host: str | None
    reply_agent: str | None

    @classmethod
    def from_reply(cls, paths, verdict: ManagementPathVerdict, reply: dict) -> ManagementPathVerdict:
        """Bind only the reply that supplied the recorded route, not a separate identity lookup."""
        if type(verdict) is not ManagementPathVerdict:
            raise ValueError("A fresh management path verdict is required.")
        row = paths.evidence(verdict)
        route = reply.get("route")
        if not row or not isinstance(route, dict) or not isinstance(route.get("route"), dict):
            return verdict
        facts = route["route"]
        recorded = row.route
        if (row.agent_instance_id != reply.get("agent_instance_id")
                or (row.provider, row.provider_version, row.method) != (
                    route.get("provider"), route.get("provider_version"), route.get("method"))
                or (recorded.status, recorded.reason, recorded.error) != (
                    route.get("status"), route.get("reason"), route.get("error"))
                or route.get("destination") != row.transport_peer_address
                or route.get("family") != recorded.family
                or route.get("observed_at") != row.observed_at
                or recorded.route_type != facts.get("route_type")
                or any(getattr(recorded, key) != facts.get(key) for key in (
                    "family", "destination", "destination_prefix_length", "preferred_source",
                    "gateway", "oif_index", "table", "scope", "protocol", "priority",
                ))):
            return verdict
        return cls(**vars(verdict), reply_host=reply.get("host_id"),
                   reply_agent=reply.get("agent_instance_id"))


def path_matches(context, verdict, profile, *, since=None):
    """The trusted request verdict plus the actual endpoint and kernel route it cites."""
    target = profile.target
    if (not isinstance(verdict, ProfilePath)
            or verdict.reply_host != target.host or verdict.reply_agent != target.agent
            or verdict.resource_id != target.object_id or not verdict.evidence_id
            or verdict.reason != ManagementPathReason.CONFIRMED or verdict.missing_evidence):
        return False
    paths = context.management_path
    row = paths.evidence(verdict)
    if not row or not row.observed_at_dt or not row.observed_at_dt.tzinfo:
        return False
    transport = read_transport(row.transport_peer_address, row.local_endpoint_address)
    if not transport.usable or paths.assess(target.host, transport) != ManagementPathVerdict(
            verdict.resource_id, verdict.reason, verdict.evidence_id, verdict.observed_at,
            verdict.missing_evidence):
        return False
    route = row.route
    record = context.ingestor.objects.get(target.object_id)
    if not record or not record.observation or not record.observation.observed_at_dt:
        return False
    obs = record.observation
    return (row.host_id == target.host and row.agent_instance_id == target.agent
            and row.observed_at == verdict.observed_at
            and 0 <= (datetime.now(timezone.utc) - row.observed_at_dt).total_seconds() <= 5
            and row.capability == CAPABILITY_NETWORK_ROUTE_OBSERVE and row.local_endpoint_family == "inet"
            and route.status == "resolved" and route.family == "inet" and route.oif_index == target.index
            and route.destination == row.transport_peer_address
            and (since is None or (
                since < obs.observed_at_dt <= row.observed_at_dt
                and row.local_endpoint_address == str(ip_interface(profile.after.address).ip)
                and route.preferred_source == row.local_endpoint_address
                and any(a.get("address") == row.local_endpoint_address
                        and a.get("prefix_length") == ip_interface(profile.after.address).network.prefixlen
                        for a in obs.facts.get("addresses", []) if isinstance(a, dict))
            )))


@dataclass(frozen=True)
class ProfileOperation:
    """An operation-scoped management grant, independent of provider permission.

    Only an explicitly composed engine may supply this. Neither observation,
    interface adoption nor the preview endpoint supplies such a grant.
    """
    context: object
    policy: object
    grant: Target
    baseline: Reading | None = None
    definition = DEFINITION

    def permits(self, target):
        ingestor = self.context.ingestor
        host = ingestor.hosts.get(target.host)
        agent = ingestor.agents.most_recent(target.host)
        record = ingestor.objects.get(target.object_id)
        if not record:
            return False
        try:
            record, sweep, index = connectivity._inventory(self.context, record)
            nm, assessment = profile_evidence.ownership(
                self.context, record, sweep, target.interface, target.uuid, "1.46.0")
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(nm.observed_at)).total_seconds()
        except (ValueError, TypeError):
            return False
        blocked, _ = ownership_gate(DEFINITION, assessment)
        return (target == self.grant and host and host.boot_id == target.boot
                and not blocked and 0 <= age < self.context.settings.freshness_ttl_s
                and agent and agent.agent_instance_id == target.agent
                and record.host_id == target.host and index == target.index
                and record.management_state != ManagementState.OBSERVE_ONLY
                and record.observation.facts.get("name") == target.interface
                and sweep.agent_instance_id == target.agent
                and any(c.capability == OPERATION and c.mutating and c.status == "available"
                        and c.version == 1 for c in ingestor.agents.capabilities(target.agent)))

    def plan(self, context):
        record, profile = context.object, context.profile
        if not profile or not self.permits(profile.target):
            return PlanRefused("profile_not_authorized", {})
        blocked, _ = ownership_gate(DEFINITION, context.provenance)
        if blocked:
            return PlanRefused(blocked, {})
        after = profile.after
        try:
            draft = ProfileDraft(digest=profile.digest, family="ipv4", changes=ProfileFields(
                method=after.method, addresses=[after.address], gateway=after.gateway,
                route_metric=after.metric, ignore_auto_dns=after.manual_dns, dns_servers=list(after.dns)))
            if bind(self.context, record, self.policy, draft, baseline=self.baseline) != profile:
                return PlanRefused("profile_changed", {})
        except ValueError:
            return PlanRefused("profile_unavailable", {})
        if not path_matches(self.context, context.management_path, profile):
            return PlanRefused("management_path_unproven", {})
        protection = assess_protection(DEFINITION, management_path=context.management_path,
                                       resource_id=record.object_id)
        risk = assess_risk(DEFINITION, ownership_block_reason=None, ownership_gaps=context.provenance.gaps,
                           protection=protection)
        obs = record.observation
        return RunPlan(
            operation=OPERATION, host_id=record.host_id, object_id=record.object_id, change=profile,
            evidence=PlanEvidence(obs.observation_id, obs.sweep_id, obs.observed_at),
            ownership=OwnershipAssessment(
                state=str(context.provenance.state), reason=context.provenance.reason,
                claims=tuple(PublishedClaim(str(c.relation), c.owner.provider, c.owner.instance,
                                            c.owner.label, str(c.confidence), c.owner.external)
                             for c in context.provenance.claims),
                gaps=context.provenance.gaps, readings=dict(context.provider_readings)),
            protection=protection, risk=risk,
            confirmation=effective_confirmation(DEFINITION, risk=risk, protection=protection,
                                                execution_available=True),
            execution=ExecutionAssessment(ExecutionAvailability.AVAILABLE, ExecutionEligibility.PROFILE_CHECKPOINT,
                                          (), PROVIDER_NETWORKMANAGER, OPERATION, True),
            guard=replace(assess_guard(DEFINITION, protection=protection, guard_capability_declared=False),
                          window_s=0, guarantee="No unattended inverse. A device checkpoint alone cannot "
                                                "guarantee restoration of saved settings."),
            recovery=RecoveryPlan(RecoveryMode.OPERATOR, True, False, "none",
                                  "Both layers must be proved restored or the hold remains."),
            verification=VerificationPlan(False, OPERATION, PROVIDER_NETWORKMANAGER,
                                          DEFINITION.verification_condition),
        )
