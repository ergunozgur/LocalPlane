"""A bounded tail of recorded network readings, not a sampling service."""

import json
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime
from sqlite3 import Row
from typing import Any

from localplane.backend.api.schemas import Model
from localplane.backend.db.database import Database
from localplane.backend.domain.identity import OBJECT_KIND_NETWORK_INTERFACE, IdentityBasis, identify_interface
from localplane.protocol.capabilities import CAPABILITY_NETWORK_OBSERVE

MAX_SWEEPS = 24
MAX_ROWS = 1024


class TrafficReading(Model):
    object_id: str
    observation_id: str
    observed_at: datetime
    rx_bytes: int | None
    tx_bytes: int | None
    carrier: bool | None
    operstate: str | None
    # Conditional only: there is no per-observation boot or device generation ID.
    comparable_to_previous: bool


class TrafficSweep(Model):
    sweep_id: str
    complete_inventory: bool
    readings: list[TrafficReading]


class TrafficHistory(Model):
    host_id: str
    limited: bool
    sweeps: list[TrafficSweep]


@dataclass(frozen=True)
class _Candidate:
    source: tuple
    identity: tuple
    at: datetime
    received: datetime
    values: dict[str, int | None]

    def follows(self, earlier: "_Candidate") -> bool:
        if (self.source != earlier.source or self.identity != earlier.identity
                or self.at <= earlier.at or self.received <= earlier.received):
            return False
        for key, value in self.values.items():
            before = earlier.values[key]
            if before is not None and value is not None and value < before:
                return False
        return True


def _time(value: str) -> datetime | None:
    if not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)", value):
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


def _safe_integer(value: Any) -> int | None:
    return value if type(value) is int and 0 <= value < 2**53 else None


def _fingerprint(row: Row, facts: dict[str, Any]) -> tuple | None:
    """Same physical identity and source checks as the manual inventory comparison."""
    mac = facts.get("mac_address")
    permanent = facts.get("mac_is_permanent")
    path = facts.get("device_path")
    if (
        row["fidelity"] != "complete" or facts.get("is_physical") is not True
        or not _safe_integer(facts.get("ifindex")) or type(permanent) is not bool
        or not isinstance(mac, str) or not re.fullmatch(r"(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}", mac)
        or mac.lower() in ("00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff")
        or (not permanent and not path) or not row["first_seen_at"].strip()
    ):
        return None
    return (mac.lower(), permanent, path, facts["ifindex"], facts.get("kind"),
            facts.get("link_kind"), facts.get("arphrd_type"), row["method"])


def _facts(row: Row, host: str) -> dict[str, Any] | None:
    if not row["facts"]:
        return None
    try:
        facts = json.loads(row["facts"])
    except (ValueError, RecursionError):
        return None
    if not isinstance(facts, dict) or not isinstance(facts.get("name"), str) or not facts["name"]:
        return None
    for key in ("mac_address", "device_path"):
        if facts.get(key) is not None and not isinstance(facts[key], str):
            return None
    identity = identify_interface(host, facts["name"], facts.get("mac_address"),
                                  facts.get("mac_is_permanent"), facts.get("device_path"))
    if (identity.object_id, identity.basis, identity.value, identity.confidence) != (
        row["object_id"], row["identity_basis"], row["identity_value"], row["identity_confidence"]
    ):
        return None
    return facts


def stored_traffic(db: Database, host: str, limit: int, ttl: float) -> TrafficHistory:
    # Append order, not observed_at or received_at: sorting by either wall clock
    # would silently turn a reversal into a plausible increasing series.
    sweeps = db.query(
        """
        SELECT tail.*, a.host_id AS agent_host FROM (
            SELECT rowid AS seq, sweep_id, host_id, capability, scope, status, missing = '[]' AS whole,
                   object_count, started_at, completed_at, received_at, agent_instance_id,
                   provider, provider_version
            FROM observation_sweeps ORDER BY rowid DESC LIMIT 512
        ) tail LEFT JOIN agent_instances a ON a.agent_instance_id = tail.agent_instance_id
        WHERE tail.host_id = ? AND capability = ? ORDER BY seq DESC LIMIT ?
        """, (host, CAPABILITY_NETWORK_OBSERVE, limit + 1),
    )
    ids = []
    budget = MAX_ROWS
    for sweep in sweeps[:limit]:
        if not 0 <= sweep["object_count"] <= budget:
            break
        budget -= sweep["object_count"]
        ids.append(sweep["sweep_id"])
    if not ids:
        return TrafficHistory(host_id=host, limited=bool(sweeps), sweeps=[])
    rows = db.query(
        f"""
        SELECT r.sweep_id, r.object_id, r.observation_id, r.observed_at, r.received_at,
               r.provider, r.provider_version, r.method, r.fidelity,
               CASE WHEN length(CAST(r.facts AS BLOB)) <= 32768 THEN r.facts END AS facts,
               o.identity_basis, o.identity_value, o.identity_confidence, o.first_seen_at
        FROM observations r JOIN objects o ON o.object_id = r.object_id
        WHERE r.sweep_id IN ({','.join('?' for _ in ids)}) AND r.host_id = ?
          AND o.host_id = r.host_id AND o.kind = ? AND r.capability = ? LIMIT ?
        """, (*ids, host, OBJECT_KIND_NETWORK_INTERFACE, CAPABILITY_NETWORK_OBSERVE, MAX_ROWS + 1),
    )
    if len(rows) > MAX_ROWS:
        return TrafficHistory(host_id=host, limited=True, sweeps=[])
    batches = defaultdict(list)
    for row in rows:
        batches[row["sweep_id"]].append(row)

    previous: dict[str, _Candidate] = {}
    history = []
    for sweep in reversed(sweeps[:len(ids)]):
        batch = batches[sweep["sweep_id"]]
        start, end, received = (_time(sweep[k]) for k in ("started_at", "completed_at", "received_at"))
        source = (sweep["agent_instance_id"], sweep["provider"], sweep["provider_version"])
        complete = bool(
            sweep["scope"] == "inventory" and sweep["status"] == "ok" and sweep["whole"]
            and len(batch) == sweep["object_count"] and sweep["agent_host"] == host
            and all(part and part.strip() for part in source)
            and start and end and received and start <= end <= received
        )
        members = Counter(r["object_id"] for r in batch)
        names, indices, permanent_macs = set(), set(), set()
        readings = []
        current = {}
        for row in batch:
            key = row["object_id"]
            facts = _facts(row, host)
            at = _time(row["observed_at"])
            if (not facts or not at or members[key] != 1 or row["received_at"] != sweep["received_at"]
                    or (row["provider"], row["provider_version"]) != source[1:]):
                complete = False
                continue
            index = _safe_integer(facts.get("ifindex"))
            # Use the verified identity, not placeholder addresses shared by
            # unrelated links. Name- and path-based IDs are not permanent MACs.
            mac = row["identity_value"] if row["identity_basis"] == IdentityBasis.PERMANENT_MAC else None
            if facts["name"] in names or (index and index in indices) or (mac and mac in permanent_macs):
                complete = False
            names.add(facts["name"])
            indices.add(index)
            permanent_macs.add(mac)
            stats = facts.get("statistics")
            stats = stats if isinstance(stats, dict) else {}
            # Keep full-width integers for reset detection even when a value
            # cannot safely cross the JSON/JavaScript boundary.
            values = {k: stats[k] if type(stats.get(k)) is int and stats[k] >= 0 else None for k in (
                "rx_bytes", "tx_bytes", "rx_errors", "tx_errors", "rx_dropped", "tx_dropped",
                "rx_packets", "tx_packets",
            )}
            state = facts.get("operstate")
            readings.append(TrafficReading(
                object_id=key, observation_id=row["observation_id"], observed_at=at,
                rx_bytes=_safe_integer(values["rx_bytes"]), tx_bytes=_safe_integer(values["tx_bytes"]),
                carrier=facts.get("carrier") if type(facts.get("carrier")) is bool else None,
                operstate=state if isinstance(state, str) and len(state) <= 32 else None,
                comparable_to_previous=False,
            ))
            fingerprint = _fingerprint(row, facts)
            # Fresh at receipt, not necessarily fresh now. Don't attach current
            # inventory metadata or today's host boot ID to an earlier reading.
            if (complete and fingerprint and start and end and received and start <= at <= end
                    and 0 <= (received - at).total_seconds() <= ttl):
                current[key] = _Candidate(source, fingerprint, at, received, values)

        if not complete:
            current.clear()
        for i, reading in enumerate(readings):
            key = reading.object_id
            if key in previous and key in current and current[key].follows(previous[key]):
                readings[i] = reading.model_copy(update={"comparable_to_previous": True})
        history.append(TrafficSweep(
            sweep_id=sweep["sweep_id"], complete_inventory=complete, readings=readings,
        ))
        previous = current
    return TrafficHistory(host_id=host, limited=len(ids) < len(sweeps), sweeps=history)
