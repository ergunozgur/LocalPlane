"""Compare saved service settings and runtime observations, not boot outcomes."""

from collections import defaultdict
from datetime import datetime, timezone
import re
from typing import Any, Literal

from fastapi import HTTPException

from localplane.backend.api.schemas import Model
from localplane.backend.context import AppContext
from localplane.backend.db.repositories import ObjectRecord
from localplane.backend.domain.identity import OBJECT_KIND_SYSTEMD_UNIT
from localplane.backend.domain.states import Freshness, derive_freshness
from localplane.protocol.capabilities import CAPABILITY_SYSTEMD_UNITS_OBSERVE
from localplane.protocol.providers import PROVIDER_SYSTEMD


class StartupInventory(Model):
    sweep_id: str
    status: str
    freshness: Freshness
    age_seconds: float
    missing_count: int
    issue_count: int


class StartupTrigger(Model):
    object_id: str
    canonical_id: str
    age_seconds: float | None
    freshness: Freshness


Comparison = Literal[
    "active_masked", "active_disabled", "enabled_inactive", "enabled_failed",
    "enabled_exited", "runtime_only", "unknown", "unsupported",
]


class StartupService(Model):
    """Newest recorded facts for a member of the inventory, possibly a targeted read."""

    object_id: str
    canonical_id: str
    observation_sweep_id: str
    freshness: Freshness
    age_seconds: float | None
    fidelity: str
    gap_count: int
    comparison: Comparison
    unit_file_state: str | None
    unit_file_preset: str | None
    transient: bool | None
    load_state: str | None
    active_state: str | None
    sub_state: str | None
    service_type: str | None
    result: str | None
    inventory_triggers: list[StartupTrigger]
    trigger_count: int


class StartupAudit(Model):
    """Recorded loaded units only. Differences are not failures or reboot predictions."""

    host_id: str
    inventory: StartupInventory | None
    service_count: int
    comparison_count: int
    next_offset: int | None
    services: list[StartupService]


def _token(value: Any) -> str | None:
    # Keep unfamiliar systemd states visible, but never project free-form text.
    return value if isinstance(value, str) and re.fullmatch(r"[a-z0-9_-]{1,64}", value) else None


def _compare(
    state: str | None, active: str | None, sub: str | None, transient: bool | None,
) -> Comparison | None:
    if transient or state in ("enabled-runtime", "masked-runtime", "linked-runtime", "transient"):
        return "runtime_only"
    if state in ("static", "indirect", "generated", "alias", "linked"):
        return "unsupported"
    if state not in ("enabled", "disabled", "masked") or active not in (
        "active", "inactive", "failed"
    ):
        return "unknown"
    if active == "active":
        if state == "masked":
            return "active_masked"
        if state == "disabled":
            return "active_disabled"
        if sub == "exited":
            return "enabled_exited"
        if sub != "running":
            return "unknown"
    elif state == "enabled":
        return "enabled_inactive" if active == "inactive" else "enabled_failed"
    return None


def _triggers(
    inventory: dict[str, dict[str, Any]], records: list[ObjectRecord], sweep_id: str,
    ttl: float, now: datetime,
) -> dict[str, dict[str, StartupTrigger]]:
    """Only positive typed links with both ends still on this inventory observation."""
    owners: dict[str, set[str]] = defaultdict(set)
    for key, facts in inventory.items():
        for name in [facts.get("canonical_id"), *(facts.get("names") or [])]:
            if isinstance(name, str):
                owners[name].add(key)

    current = {
        r.object_id: r.observation for r in records
        if r.observation and r.observation.sweep_id == sweep_id
    }
    found: dict[str, dict[str, StartupTrigger]] = defaultdict(dict)
    for key, observation in current.items():
        for edge in observation.facts.get("relationships") or []:
            if (edge.get("group") != "activation" or edge.get("resolution") != "resolved"
                    or edge.get("estate_state") != "current"):
                continue
            target = edge.get("target_object_id")
            if target not in current or owners.get(edge.get("target_unit")) != {target}:
                continue
            if edge.get("kind") == "Triggers":
                source, service = key, target
            elif edge.get("kind") == "TriggeredBy":
                source, service = target, key
            else:
                continue
            trigger = current[source]
            facts = trigger.facts
            if facts.get("active_state") != "active" or (
                facts.get("unit_type"), facts.get("sub_state")
            ) not in (("socket", "listening"), ("socket", "running"), ("timer", "waiting")):
                continue
            freshness, age = derive_freshness(trigger.observed_at_dt, ttl, now)
            found[service][source] = StartupTrigger(
                object_id=source, canonical_id=facts["canonical_id"],
                freshness=freshness, age_seconds=age,
            )
    return found


def startup_audit(context: AppContext, limit: int, offset: int) -> StartupAudit:
    store = context.ingestor
    host = store.hosts.most_recent()
    if host is None:
        raise HTTPException(404, detail={"code": "host_unknown", "message": "No recorded host"})
    host_id = host.host_id
    sweep = store.sweeps.latest(host_id, CAPABILITY_SYSTEMD_UNITS_OBSERVE, scope="inventory")
    if sweep is None or sweep.provider != PROVIDER_SYSTEMD:
        return StartupAudit(host_id=host_id, inventory=None, service_count=0,
                            comparison_count=0, next_offset=None, services=[])

    members = store.objects.sweep_members(host_id, OBJECT_KIND_SYSTEMD_UNIT, sweep.sweep_id)
    # Each query is atomic, but an inventory can land between selection and reading
    # the latest per-object facts. Don't present that inventory as targeted updates.
    latest = store.sweeps.latest(host_id, CAPABILITY_SYSTEMD_UNITS_OBSERVE, scope="inventory")
    if latest is None or latest.sweep_id != sweep.sweep_id:
        raise HTTPException(409, detail={
            "code": "inventory_changed", "message": "Inventory changed; restart the audit."
        })

    inventory = store.sweeps.facts_by_object(sweep.sweep_id)
    records = []
    for record in members:
        obs = record.observation
        if not obs or obs.provider != PROVIDER_SYSTEMD or obs.capability != sweep.capability:
            continue
        name = record.identity_value
        kind = obs.facts.get("unit_type")
        if (kind in ("service", "timer", "socket") and name.endswith("." + kind)
                and re.fullmatch(r"[a-zA-Z0-9_.:@\\-]{1,255}", name)
                and obs.facts.get("canonical_id") == name):
            records.append(record)

    now = datetime.now(timezone.utc)
    ttl = context.settings.freshness_ttl_s
    triggers = _triggers(inventory, records, sweep.sweep_id, ttl, now)
    rows = []
    count = 0
    for record in records:
        obs = record.observation
        if obs is None or obs.facts["unit_type"] != "service":
            continue
        count += 1
        facts = obs.facts
        state = _token(facts.get("unit_file_state"))
        active = _token(facts.get("active_state"))
        sub = _token(facts.get("sub_state"))
        transient = facts.get("transient")
        if not isinstance(transient, bool):
            transient = None
        comparison = _compare(state, active, sub, transient)
        if comparison is None:
            continue
        service = facts.get("service") or {}
        sources = sorted(triggers[record.object_id].values(), key=lambda t: t.canonical_id)
        freshness, age = derive_freshness(obs.observed_at_dt, ttl, now)
        rows.append(StartupService(
            object_id=record.object_id, canonical_id=record.identity_value,
            observation_sweep_id=obs.sweep_id, freshness=freshness, age_seconds=age,
            fidelity=obs.fidelity, gap_count=len(obs.gaps), comparison=comparison,
            unit_file_state=state, transient=transient, load_state=_token(facts.get("load_state")),
            unit_file_preset=_token(facts.get("unit_file_preset")), active_state=active,
            sub_state=sub, service_type=_token(service.get("type")),
            result=_token(service.get("result")), inventory_triggers=sources[:4],
            trigger_count=len(sources),
        ))

    rows.sort(key=lambda row: (row.comparison in ("unknown", "unsupported"),
                               row.comparison, row.canonical_id, row.object_id))
    freshness, age = derive_freshness(datetime.fromisoformat(sweep.completed_at), ttl, now)
    return StartupAudit(
        host_id=host_id, service_count=count, comparison_count=len(rows),
        inventory=StartupInventory(
            sweep_id=sweep.sweep_id, status=sweep.status, freshness=freshness,
            age_seconds=age, missing_count=len(sweep.missing), issue_count=len(sweep.issues),
        ),
        next_offset=offset + limit if offset + limit < len(rows) else None,
        services=rows[offset:offset + limit],
    )
