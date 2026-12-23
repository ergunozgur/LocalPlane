"""The console's narrow composition root. Never installed on the general Run executor."""
from __future__ import annotations

from datetime import datetime, timezone
import hmac
from ipaddress import ip_interface
import socket
from uuid import uuid4

from pydantic import AwareDatetime

from localplane.agent.providers import profile_nm as nm
from localplane.backend import profile_execution, profile_nm, profile_recovery
from localplane.backend.api.profile_schemas import ProfileDraft, ProfileFields
from localplane.backend.api.schemas import Model, OperatorApplyRequest
from localplane.backend.auth import app_authentication
from localplane.backend.db.database import to_json
from localplane.backend.domain.changes import RecoveryReason, RunEvent
from localplane.backend.domain.profile import Checkpoint, Digest, IPv4Settings, Reading
from localplane.backend.domain.runs import RunState, plan_digest
from localplane.backend.operator_choice import ApplyDecision
from localplane.backend.profile_operation import OPERATION, path_matches
from localplane.backend.runs import RunRefused


class Decision(OperatorApplyRequest):
    review_token: Digest


class Keep(Decision):
    change_id: str


class Status(Model):
    run_id: str
    change_id: str | None
    preview_id: str
    preview_digest: str
    object_id: str
    interface: str
    profile_uuid: str
    prior_saved_version: str
    prior_applied_version: str
    prior: IPv4Settings
    requested: IPv4Settings
    ownership_gaps: list[str]
    state: str
    result: str | None
    reason: str | None
    locked: bool
    plan_expires_at: AwareDatetime
    checkpoint_expires_at: AwareDatetime | None
    seconds_left: int | None
    blocker: str | None
    review_token: str | None


def _check(condition, message="The reviewed profile, target or Run changed. Read the Run again."):
    if not condition:
        raise RunRefused("profile_decision_unavailable", message)


def _now():
    return datetime.now(timezone.utc)


def _connection(request, target, *, after=0):
    """Only stock h11's accepted TLS socket. Never trust a forwarded path."""
    settings = request.app.state.context.settings
    evidence = request.scope.get("state", {}).get("profile_connection")
    _check(settings.profile_interface == target.interface and evidence,
           "Use the device-bound TLS console. Enable the same Ethernet interface on the agent and backend.")
    started, transport = evidence
    _check(started > after and not transport.is_closing(),
           "Reconnect after Apply and reopen this Run at the new address.")
    sock = transport.get_extra_info("socket")
    _check(sock and sock.family == socket.AF_INET and sock.type == socket.SOCK_STREAM
           and sock.getsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, 16).rstrip(b"\0") == target.interface.encode()
           and socket.if_nametoindex(target.interface) == target.index
           and sock.getpeername() == request.scope["client"] and sock.getsockname() == request.scope["server"],
           "Cannot prove the accepted connection arrived through the selected Ethernet device.")
    return sock


def _held(service, change):
    events = service.events.for_change(change.change_id)
    held, = [e for e in events if e.event == RunEvent.GUARD_HOLD_STARTED]
    return held.detail


def _remaining(change, held):
    lease = Checkpoint.model_validate_json(to_json(change.execution_correlation))
    seconds = (lease.expires - _now()).total_seconds()
    created = held.get("created_boot_ms")
    if created:
        seconds = min(seconds, lease.seconds - (nm.boot_ms() - created) / 1000)
    return max(0, int(seconds))


def expire(context):
    """Only close the local Keep window. NM owns restoration, not this clock."""
    service = context.changes
    for row in context.database.query("SELECT run_id FROM runs WHERE operation = ? AND state = 'guarded'",
                                      (OPERATION,)):
        run = context.runs.get(row["run_id"])
        change = service.change_for_run(run.run_id)
        if _remaining(change, _held(service, change)):
            continue
        with context.database.transaction():
            if service._reread(run).state != RunState.GUARDED:
                continue
            context.runs.runs.set_state(run_id=run.run_id, state=RunState.VERIFYING)
            service._append(run.run_id, RunEvent.VERIFICATION_RESULT, change_id=change.change_id,
                            state_from=RunState.GUARDED, state_to=RunState.VERIFYING,
                            detail={"stage": "keep_window_closed", "verified": False})
        service._recover(service._reread(run), change, RecoveryReason.GUARD_UNREACHABLE,
                         {"stage": "keep_window_closed"})


class Console:
    def __init__(self, request):
        self.request = request
        self.context = request.app.state.context
        self.policy = request.app.state.diagnostic_policy
        self.service = self.context.changes
        self.token = request.state.authentication.session_token

    def _active(self):
        return app_authentication(self.request).sessions.lookup(self.token) is not None

    def _session(self, target, authorized, *, after=0):
        def connection():
            sock = _connection(self.request, target, after=after)
            _check(self._active(), "Sign in again and refresh this Run.")
            return sock

        def authority(profile):
            return (authorized == profile and connection() is not None
                    and session.runs._resolve(OPERATION).permits(target))

        connection()
        session = profile_nm._Session(self.context, self.policy, target, authority)
        session._provider.check_request = connection
        session._provider.console_path = lambda: session.path(connection())
        return session

    def plan(self, record, draft: ProfileDraft):
        target = profile_nm.target_from(self.context, record, self.policy)
        session = self._session(target, None)
        profile = session.bind(draft)
        session._provider._identity_check(mutating=True)
        path = session._provider.console_path()
        _check(self._active())
        run = session.runs.create(OPERATION, record, path, profile=profile).run
        return self.status(run)

    def _published(self, run):
        _check(run.operation == run.preview.operation == OPERATION and run.preview.change_kind == "profile")
        plan = self.context.runs.published_plan(run)
        _check(plan_digest(plan, run.preview.digest_version) == run.preview.preview_digest
               and plan.change.target.object_id == run.object_id and plan.change.target.host == run.host_id)
        return plan

    def _review(self, run, change):
        inspector = self.service.profile_inspector
        _check(inspector and self._active())
        data = to_json(["profile-console", self.token, run.run_id, run.state, run.preview.preview_id,
                        run.preview.preview_digest, change.change_id if change else None])
        return hmac.digest(inspector.key, data.encode(), "sha256").hex()

    def _endpoint(self, profile, change):
        after = _held(self.service, change)["held_ns"] if change else 0
        sock = _connection(self.request, profile.target, after=after)
        new = str(ip_interface(profile.after.address).ip)
        if change:
            _check(sock.getsockname()[0] == new, f"Reconnect to {new} to Keep this Change.")
        else:
            _check(sock.getsockname()[0] != new, "Choose a new static address, not the current endpoint.")
        return after

    def _verified_apply(self, change):
        events = self.service.events.for_change(change.change_id)
        proof, = [e for e in events if e.event == RunEvent.VERIFICATION_RESULT and e.detail.get("verified")]
        expected = Reading.model_validate_json(to_json(proof.detail["reading"]))
        receipts, missing = profile_recovery._completion(self.service, change, expected)
        _check(not missing and len(receipts) == 2 and receipts[0]["binding_digest"] == receipts[1]["binding_digest"],
               "Both matching provider replies and the end of Apply must be confirmed before Keep. Refresh this Run.")
        return expected, datetime.fromisoformat(proof.occurred_at), receipts[0]["binding_digest"]

    def status(self, run):
        plan = self._published(run)
        p = plan.change
        change = self.service.change_for_run(run.run_id)
        blocker = token = left = expires = None
        if change:
            expires = Checkpoint.model_validate_json(to_json(change.execution_correlation)).expires
        if run.state in (RunState.PREVIEW, RunState.GUARDED):
            try:
                if run.state == RunState.GUARDED:
                    left = _remaining(change, _held(self.service, change))
                    _check(left > 2, "Keep window closed. Restoration has not been verified.")
                else:
                    _check(not change and _now() < p.expires_at, "Preview expired. Refresh inventory and connectivity.")
                self._endpoint(p, change)
                if change:
                    self._verified_apply(change)
                token = self._review(run, change)
            except RunRefused as exc:
                blocker = exc.message
            except (OSError, KeyError):
                blocker = "Reconnect through the affected device and reopen this Run."
        return Status(run_id=run.run_id, change_id=change.change_id if change else None,
                      preview_id=run.preview.preview_id, preview_digest=run.preview.preview_digest,
                      interface=p.target.interface, object_id=run.object_id, profile_uuid=p.target.uuid,
                      prior_saved_version=str(p.revision), prior_applied_version=str(p.generation),
                      prior=p.before, requested=p.after, ownership_gaps=list(plan.ownership.gaps),
                      state=run.state, result=change.result if change else None,
                      reason=change.recovery_reason if change else None,
                      locked=self.service.lock_for(run.run_id) is not None, plan_expires_at=p.expires_at,
                      checkpoint_expires_at=expires, seconds_left=left, blocker=blocker, review_token=token)

    def decide(self, run, body: Decision):
        keep = isinstance(body, Keep)
        p = self._published(run).change
        change = self.service.change_for_run(run.run_id)
        _check((keep and run.state == RunState.GUARDED and change and change.change_id == body.change_id)
               or (not keep and run.state == RunState.PREVIEW and not change))
        _check(body.preview_id == run.preview.preview_id and body.expected_preview_digest == run.preview.preview_digest
               and hmac.compare_digest(self._review(run, change), body.review_token))
        after = self._endpoint(p, change)
        session = self._session(p.target, p, after=after)
        if keep:
            self._keep(session, p, run, change)
        else:
            self._apply(session, p, run, body)
        return self.status(self.context.runs.get(run.run_id))

    def _apply(self, session, p, run, body):
        a = p.after
        draft = ProfileDraft(digest=p.digest, family="ipv4", changes=ProfileFields(
            method=a.method, addresses=[a.address], gateway=a.gateway, route_metric=a.metric,
            ignore_auto_dns=a.manual_dns, dns_servers=list(a.dns)))
        _check(_now() < p.expires_at and session.bind(draft) == p)
        provider, service = session._provider, session.changes
        profile_execution.authorize(provider, p)
        path = provider.console_path()
        decision = ApplyDecision(body.preview_id, body.expected_preview_digest, path, None, f"apl_{uuid4().hex}")
        with service._acquiring(run) as current:
            decision.check(current)
            _check(current.state == RunState.PREVIEW and not service.confirmation_for(run.run_id))
            service._require_executable_preview(current)
            _check(service._plan_now(current, path).change == p and self._active())
            armed = service._consume_operator_apply(current, decision)
        profile_execution.apply(service, provider, armed, p, path)

    def _keep(self, session, p, run, change):
        held = _held(self.service, change)
        _check(_remaining(change, held) > 2, "Too late to Keep. Inspect the Change after restoration.")
        expected, since, binding = self._verified_apply(change)
        self.context.coordinator.refresh_network()
        path = session._provider.console_path()
        _check(path_matches(self.context, path, p, since=since),
               "The new address, device and return route do not agree. Reconnect through the affected device.")
        session.resume_keep(p, expected, held["created_boot_ms"], binding, path, since)
        session.changes.guard_keep(run, path, acknowledge=True, expected_preview_digest=run.preview.preview_digest)
