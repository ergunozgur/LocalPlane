"""Disposition of an interrupted IPv4 Change. No planner, executor or write grant."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
import hmac
import secrets
from typing import Callable, Literal
from uuid import uuid4

from pydantic import AwareDatetime

from localplane.backend.db.database import to_json
from localplane.backend.db.repositories import write_lock_key
from localplane.backend.domain.changes import RunEvent
from localplane.backend.domain.profile import (
    Frozen, InspectedReading, IPv4Settings, PendingReading, PlannedProfile, Reading, Target,
)
from localplane.backend.domain.runs import plan_digest
from localplane.backend.operator_choice import RecoveryDecision
from localplane.backend.profile_operation import OPERATION
from localplane.backend.runs import RunRefused


@dataclass(frozen=True)
class Inspector:
    read: Callable[[Target], InspectedReading | PendingReading]
    key: bytes = field(default_factory=lambda: secrets.token_bytes(32), repr=False, init=False)


class ProfileInspection(Frozen):
    """Configured IPv4 only. Versions are decimal strings, not JS numbers."""
    change_id: str
    run_id: str
    preview_id: str
    host_id: str
    object_id: str
    interface: str
    profile_uuid: str
    reason: str
    revision: int
    prior: IPv4Settings
    requested: IPv4Settings
    prior_at: AwareDatetime
    prior_saved_version: str
    prior_applied_version: str
    prior_active: str
    checkpoint_expires_at: AwareDatetime
    saved: IPv4Settings | None
    applied: IPv4Settings | None
    saved_version: str | None
    applied_version: str | None
    active: str | None
    observed_at: AwareDatetime | None
    checkpoint: Literal["present", "absent", "unknown"]
    classification: Literal["restored", "requested", "diverged", "unverified"]
    writer_stopped: bool
    blockers: tuple[str, ...]
    live_route: Literal["unmeasured"] = "unmeasured"
    dns_answer: Literal["unmeasured"] = "unmeasured"
    access: Literal["unmeasured"] = "unmeasured"
    review_token: str | None = None
    review_expires_at: AwareDatetime | None = None


def _now():
    return datetime.now(timezone.utc)


def _require(condition):
    if not condition:
        raise RunRefused("profile_hold_mismatch", "Cannot match this interrupted Change to its original hold.")


def _held(service, change, decision):
    run = service._runs.runs.get(change.run_id)
    _require(run and change.operation == run.operation == run.preview.operation == OPERATION
             and run.preview.change_kind == change.change_kind == "profile"
             and change.preview_id == run.preview.preview_id
             and change.result == run.state == "recovery_required" and change.finished_at and run.finished_at
             and change.recovery_reason == decision.reason
             and (change.recovery_reason, change.mutation_outcome) in {
                 ("apply_write_unknown", "write_unknown"), ("apply_interrupted_after_write", "written"),
                 ("profile_unproven", "written"), ("guard_unreachable", "written")})
    service._check_recovery_revision(change, decision.revision)
    lock = service._require_open_hold(change, run, locked=True)
    _require(lock.field == "network.profile" and lock.host_id == change.host_id
             and lock.lock_key == write_lock_key(change.host_id, change.object_id, lock.field)
             and service.guards.for_run(run.run_id) is None)
    plan = service._runs.published_plan(run)
    profile = plan.change
    _require(isinstance(profile, PlannedProfile)
             and plan_digest(plan, run.preview.digest_version) == run.preview.preview_digest
             and profile.target.host == run.host_id == change.host_id
             and profile.target.object_id == run.object_id == change.object_id)
    # The checkpointed reading, not a reconstruction from today's inventory.
    markers = [e for e in service.events.for_change(change.change_id)
               if e.event == RunEvent.MUTATION_DISPATCHED and e.detail.get("stage") == "save"]
    _require(len(markers) == 1 and markers[0].detail.get("attempt_id") == change.apply_attempt_id)
    try:
        before = Reading.model_validate_json(to_json(markers[0].detail.get("expected")))
    except ValueError:
        raise RunRefused("profile_hold_mismatch", "The original profile reading is unavailable.") from None
    _require(before.target == profile.target and before.saved == before.applied == profile.before
             and (before.revision, before.generation) == (profile.revision, profile.generation)
             and before.checkpoint and before.checkpoint.model_dump(mode="json") == change.execution_correlation)
    return run, profile, before, lock


def _completion(service, change, before):
    """Every dispatch needs its own receiver's return + end-of-Apply evidence."""
    events = service.transcript(change.run_id)
    # A Keep claim can end in a recorded preflight refusal, before the
    # sender is invoked. Missing records, including a crash, never qualify.
    claims = [e for e in events if e.event == RunEvent.GUARD_CONNECTION_PROVED]
    refused = len(claims) == 1 and claims[0].change_id == change.change_id and any(
        e.event == RunEvent.RECOVERY_REQUIRED and e.sequence == claims[0].sequence + 1
        and e.change_id == change.change_id
        and e.detail == {"reason": "guard_unreachable", "stage": "keep_preflight"} for e in events)
    if (claims and not refused) or any(e.event in (
            RunEvent.GUARD_SETTLED, RunEvent.ROLLBACK_STARTED, RunEvent.ROLLBACK_MUTATION_DISPATCHED,
            RunEvent.RECOVERY_MUTATION_DISPATCHED) for e in events):
        return (), "A later operation is not covered by Apply completion evidence."
    calls = [e for e in events if e.event == RunEvent.MUTATION_DISPATCHED]
    leases = [e for e in events if e.event == RunEvent.GUARD_ARMED]
    holds = [e for e in events if e.event == RunEvent.GUARD_HOLD_STARTED]
    if (len(leases) != 1 or leases[0].detail != before.checkpoint.model_dump(mode="json")
            or holds and (len(holds) != 1 or len(calls) != 2 or holds[0].change_id != change.change_id
                          or holds[0].sequence <= calls[-1].sequence or change.verification_outcome != "verified")
            or [e.detail.get("stage") for e in calls] not in (["save"], ["save", "reapply"])
            or leases[0].sequence >= calls[0].sequence):
        return (), "Cannot account for the original checkpoint and dispatched profile calls."
    proof = []
    unknown = None
    for event, method in zip(calls, ("Update2", "Reapply")):
        receipt = service._db.query_one(
            "SELECT * FROM profile_call_receipts WHERE dispatch_id = ?", (event.event_id,))
        if (event.change_id != change.change_id or event.detail.get("attempt_id") != change.apply_attempt_id
                or not receipt or receipt["method"] != method):
            unknown = unknown or (f"{method} completion and writer shutdown are not confirmed for this Run. "
                                  "A pending or lost reply cannot be replaced by a settings check.")
        else:
            proof.append(dict(receipt))
    return tuple(proof), unknown


def _read(inspector, target):
    start = _now()
    try:
        raw = inspector.read(target)
        if type(raw) not in (InspectedReading, PendingReading):
            return None
        current = type(raw).model_validate(raw)
        end = _now()
        if (start <= current.observed_at <= end <= start + timedelta(seconds=5)
                and current.target == target.model_copy(update={"active": current.target.active})):
            return current
    except Exception:
        # Provider exceptions may contain arbitrary settings. Never return/log them.
        pass
    return None


def _review_token(inspector, session, held, change, decision, current, proof, stamp):
    run, _, before, lock = held
    # The observation time necessarily changes on recheck. All configuration,
    # versions, binding and the opaque remainder must still match.
    payload = to_json([session, stamp, change.change_id, change.apply_attempt_id, run.run_id,
                       run.preview.preview_id, run.preview.preview_digest, before.model_dump(mode="json"),
                       asdict(lock), decision.evidence(), proof,
                       current.model_dump(mode="json", exclude={"observed_at"})])
    return stamp + "." + hmac.digest(inspector.key, payload.encode(), "sha256").hex()


def review(service, change, decision: RecoveryDecision, session: str, *, authorized: Callable[[], bool],
           release_token: str | None = None) -> ProfileInspection:
    """Both actions use the same check. Only a signed, still-current decision can release."""
    held = _held(service, change, decision)
    run, profile, before, _ = held
    target = profile.target
    inspector = service.profile_inspector
    # Check before sampling: a receipt arriving during the read requires a
    # new inspection. A pre-completion observation cannot authorize release.
    proof, unknown = _completion(service, change, before)
    current = _read(inspector, target) if inspector else None
    blockers = []
    checkpoint = "unknown"
    classification = "unverified"
    if current is not None and any(r["binding_digest"] != current.binding_digest for r in proof):
        current = None
        blockers.append("The original D-Bus instance or device identity changed.")
    if not inspector:
        blockers.append("No trusted profile inspector is configured.")
    elif current is None:
        blockers.append("Could not verify the original device, active profile and both settings layers. "
                        "The hold stays locked. Check again when the original profile is active and stable. "
                        "A different agent instance or host boot cannot substitute for the original.")
    else:
        checkpoint = "present" if current.checkpoint is not None else "absent"
        if checkpoint == "present":
            blockers.append("A device checkpoint is still present. NetworkManager may reverse the settings.")
        if current.saved == current.applied == profile.before:
            classification = "restored"
        elif current.saved == current.applied == profile.after:
            classification = "requested"
        else:
            classification = "diverged"
    if unknown:
        blockers.append(unknown)
    report = ProfileInspection(
        change_id=change.change_id, run_id=run.run_id, preview_id=change.preview_id,
        host_id=change.host_id, object_id=change.object_id, interface=target.interface,
        profile_uuid=target.uuid, reason=decision.reason, revision=decision.revision,
        prior=profile.before, requested=profile.after, prior_at=before.observed_at,
        prior_saved_version=str(before.revision), prior_applied_version=str(before.generation),
        prior_active=target.active, checkpoint_expires_at=before.checkpoint.expires,
        saved=current.saved if current else None, applied=current.applied if current else None,
        saved_version=str(current.revision) if current else None,
        applied_version=str(current.generation) if current else None, active=current.target.active if current else None,
        observed_at=current.observed_at if current else None, checkpoint=checkpoint,
        classification=classification, writer_stopped=unknown is None, blockers=tuple(blockers))
    # Never wait for provider I/O under SQLite's writer lock.
    with service._db.transaction():
        latest = service._require_change(change.change_id)
        _require(latest == change and _held(service, latest, decision) == held
                 and service.profile_inspector is inspector)
        if not session or authorized() is not True:
            raise RunRefused("session_invalid", "The reviewing session ended.")
        if blockers and release_token is None:
            return report
        now = _now()
        if (blockers or current is None or inspector is None or _completion(service, latest, before) != (proof, None)
                or not current.observed_at <= now <= current.observed_at + timedelta(seconds=5)):
            raise RunRefused("profile_review_stale", "The writer, target or checkpoint is no longer clear.")
        if release_token is None:
            expiry = now.replace(microsecond=0) + timedelta(minutes=2)
            token = _review_token(inspector, session, held, change, decision, current, proof, str(int(expiry.timestamp())))
            return report.model_copy(update={"review_token": token, "review_expires_at": expiry})
        stamp = release_token.partition(".")[0]
        expected = _review_token(inspector, session, held, change, decision, current, proof, stamp)
        if (not release_token.isascii() or not hmac.compare_digest(expected, release_token)
                or not now.timestamp() < int(stamp) <= now.timestamp() + 120):
            raise RunRefused("profile_review_stale", "The review expired or the evidence changed. Check again.")
        _release(service, change, decision, report, now.isoformat())
        return report


def _release(service, change, decision, report, now):
    attempt = f"rcv_{uuid4().hex}"
    cid, rid = change.change_id, change.run_id
    service._append(rid, RunEvent.RECOVERY_RESOLVED, change_id=cid, occurred_at=now, detail={
        **decision.evidence(), "attempt_id": attempt, "host_effect": "none", "host_mutated": False,
        "profile": report.model_dump(mode="json", exclude={"review_token", "review_expires_at"})})
    service.recovery_attempts.insert({
        "attempt_id": attempt, "change_id": cid, "run_id": rid, "host_id": change.host_id,
        "object_id": change.object_id, "sequence": service.recovery_attempts.next_sequence(cid),
        "kind": "resolve", "started_at": now, "finished_at": now, "protection_management_path": "unknown",
        "outcome": "resolved", "releases_hold": 1})
    service._append(rid, RunEvent.RECOVERY_HOLD_RELEASED, change_id=cid, occurred_at=now, detail={
        "attempt_id": attempt, "released_by": "resolve", "object_id": change.object_id,
        "field": "network.profile", "host_effect": "none"})
    _require(service.locks.release(rid) == 1)
