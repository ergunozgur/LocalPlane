"""Compare two existing WorkloadEvidence pressure responses offline."""

from datetime import datetime, timezone
import json
import re
import sys

from localplane.backend.api.workload_schemas import CgroupPressure, InitIdentity, WorkloadEvidence
from localplane.backend.domain.identity import identify_container

MAX_BYTES = 512 * 1024
COUNTERS = {
    "cpu.stat": ("cpu_usage_us", "cpu_periods", "cpu_throttled_periods", "cpu_throttled_us"),
    "memory.events.local": ("memory_high_events", "memory_max_events", "oom_events", "oom_kill_events"),
    "pids.events.local": ("pids_max_events",),
}


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _reject_constant(_):
    raise ValueError


def _instant(value: str) -> tuple[datetime, int]:
    # fromisoformat alone accepts arbitrary separators, normalizes invalid offsets
    # and truncates fractional seconds. Preserve even Docker's nanoseconds.
    match = re.fullmatch(
        r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})"
        r"(?:\.([0-9]{1,9}))?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])", value,
    )
    if not match or match[3] == "-00:00":
        raise ValueError
    second = datetime.fromisoformat(match[1] + match[3]).astimezone(timezone.utc)
    return second, int((match[2] or "").ljust(9, "0"))


def _generation_known(identity: InitIdentity) -> bool:
    parts = identity.cgroup_path[1:].split("/")
    return (
        int(identity.engine_invocation, 16) != 0
        and int(identity.boot_id.replace("-", ""), 16) != 0
        and all(0 < int(n) < 2**64 for n in (
            identity.start_ticks, identity.cgroup_root_inode, identity.cgroup_inode,
        ))
        and identity.cgroup_inode != identity.cgroup_root_inode
        and all(part not in ("", ".", "..") for part in parts)
        and not identity.cgroup_path.endswith(" (deleted)")
        and all(re.search(r"\[[1-9][0-9]*\]$", ns) for ns in (
            identity.pid_namespace, identity.mount_namespace, identity.cgroup_namespace,
            identity.observer_pid_namespace, identity.observer_mount_namespace,
            identity.observer_cgroup_namespace,
        ))
    )


def _pair_gap(first: WorkloadEvidence, last: WorkloadEvidence) -> str | None:
    if first.observation_id == last.observation_id:
        return "repeated_observation"
    try:
        start = _instant(first.read_started_at)
        if not (start < _instant(first.read_finished_at)
                < _instant(last.read_started_at) < _instant(last.read_finished_at)):
            return "invalid_windows"
    except (ValueError, OverflowError):
        return "invalid_windows"
    if first.pressure is None or last.pressure is None:
        return "unavailable"
    if (first.host_id != last.host_id or first.object_id != last.object_id
            or first.container_id != last.container_id or first.identity != last.identity):
        return "identity_changed"
    identity = first.identity
    if (not re.fullmatch(r"host_[a-f0-9]{32}", first.host_id)
            or first.object_id != identify_container(first.host_id, first.container_id).object_id
            or not identity or not _generation_known(identity)):
        return "identity_unproven"
    try:
        if _instant(identity.started_at) > start or identity.started_at.startswith("0001-"):
            return "identity_unproven"
    except (ValueError, OverflowError):
        return "identity_unproven"
    return None


def _reading(sample: CgroupPressure, source: str, value: str | None) -> str | dict:
    if value is None:
        return {"unknown": "missing"}
    if source in sample.gaps:
        return {"unknown": "partial"}
    if int(value) >= 2**64:
        return {"unknown": "out_of_range"}
    return value


def _stall(sample: CgroupPressure, resource: str, scope: str) -> str | dict:
    totals = [s.total_us for s in sample.stalls if (s.resource, s.scope) == (resource, scope)]
    if len(totals) > 1:
        return {"unknown": "ambiguous"}
    return _reading(sample, resource + ".pressure", totals[0] if totals else None)


def _delta(before: str | dict, after: str | dict) -> str | dict:
    if isinstance(before, dict):
        return before
    if isinstance(after, dict):
        return after
    change = int(after) - int(before)
    return str(change) if change >= 0 else {"unknown": "reset"}


def compare(raw: bytes) -> dict:
    """Parse one bounded UTF-8 pair; no input fields are used as output labels."""
    if len(raw) > MAX_BYTES:
        raise ValueError
    pair = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_reject_constant)
    if not isinstance(pair, list) or len(pair) != 2:
        raise ValueError
    first, last = (WorkloadEvidence.model_validate(item) for item in pair)
    if first.section != "pressure" or last.section != "pressure":
        raise ValueError
    if reason := _pair_gap(first, last):
        return {"status": "unknown", "reason": reason}

    samples = first.pressure, last.pressure
    deltas = {}
    for source, names in COUNTERS.items():
        for name in names:
            deltas[name] = _delta(*(_reading(s, source, getattr(s, name)) for s in samples))
    for resource in ("cpu", "memory", "io"):
        for scope in ("some", "full"):
            deltas[f"{resource}_{scope}_stall_us"] = _delta(*(
                _stall(s, resource, scope) for s in samples
            ))
    gauges = {
        "memory_current_bytes": [_reading(s, "memory.current", s.memory_current) for s in samples],
        "pids_current": [_reading(s, "pids.current", s.pids_current) for s in samples],
    }
    return {"status": "compared", "coverage": [first.status, last.status],
            "counter_deltas": deltas, "gauges": gauges}


def main() -> int:
    try:
        result = compare(sys.stdin.buffer.read(MAX_BYTES + 1))
    except (ValueError, OverflowError, RecursionError, OSError):
        print('{"status":"unknown","reason":"invalid_input"}')
        return 2
    print(json.dumps(result, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
