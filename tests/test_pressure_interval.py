"""Synthetic pressure responses only. No live agent, backend or provider."""

import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from localplane.backend.domain.identity import identify_container
from localplane.pressure_interval import MAX_BYTES, compare


def sample(n):
    host = "host_" + "b" * 32
    container = "c" * 64
    path = "/private-leaf"
    identity = dict(
        boot_id="12345678-1234-1234-1234-123456789012", engine_id="private-engine",
        engine_pid=12345, engine_service="private.service", engine_invocation="d" * 32,
        pid=24680, started_at="2026-01-01T00:00:00.123456789Z", start_ticks="13579",
        pid_namespace="pid:[1]", mount_namespace="mnt:[2]", cgroup_namespace="cgroup:[3]",
        observer_pid_namespace="pid:[4]", observer_mount_namespace="mnt:[5]",
        observer_cgroup_namespace="cgroup:[6]", cgroup_path=path,
        cgroup_mount_id=98765, cgroup_root_inode="1", cgroup_inode="123456",
    )
    pressure = dict(
        controllers=["cpu", "memory", "io", "pids"], reached_visible_root=True, gaps=[],
        limits=[dict(path=path, cpu_quota_us="max", cpu_period_us="100000",
                     memory_high="max", memory_max="max", pids_max="50")],
        cpu_usage_us=str(2**64 - 2 + n), cpu_periods=str(80 + 10*n),
        cpu_throttled_periods=str(7 + n), cpu_throttled_us=str(100 + 23*n),
        memory_current=str(400 - 50*n), memory_high_events=str(1 + n),
        memory_max_events=str(2*n), oom_events=str(n), oom_kill_events="0",
        pids_current=str(7 + n), pids_max_events=str(3 + 2*n),
        stalls=[
            dict(resource=resource, scope=scope, avg10=2.0, avg60=1.0, avg300=0.0,
                 total_us=str(2**53 + 1 + (2*i + 2-j)*n))
            for i, resource in enumerate(("cpu", "memory", "io"))
            for j, scope in enumerate(("some", "full"))
        ],
    )
    return dict(
        host_id=host, container_id=container, object_id=identify_container(host, container).object_id,
        inventory_observation_id="obs_" + "a"*32, observation_id=str(n + 1)*32,
        read_started_at=f"2026-01-01T00:00:0{1+2*n}Z",
        read_finished_at=f"2026-01-01T00:00:0{2+2*n}+00:00",
        section="pressure", method="direct_engine.pidfd.cgroup2", mount_index=None,
        status="observed", reason=None, capacity=None, identity=identity, pressure=pressure,
    )


def encode(*items):
    return json.dumps(items).encode()


def command(raw, code=0):
    root = Path(__file__).resolve().parents[1]
    run = subprocess.run(
        [sys.executable, "-B", "-m", "localplane.pressure_interval"], cwd=root,
        env={**os.environ, "PYTHONPATH": str(root / "src")}, input=raw,
        capture_output=True, timeout=15,
    )
    assert run.returncode == code and run.stderr == b""
    for private in (b"private", b"host_", b"obj_", b"obs_", b"12345", b"24680", b"98765"):
        assert private not in run.stdout
    return json.loads(run.stdout)


def test_command_exact_deltas_and_separate_gauges():
    last = sample(1)
    last["pressure"]["stalls"].reverse()
    assert command(encode(sample(0), last)) == {
        "status": "compared", "coverage": ["observed", "observed"],
        "gauges": {"memory_current_bytes": ["400", "350"], "pids_current": ["7", "8"]},
        "counter_deltas": {
            "cpu_usage_us": "1", "cpu_periods": "10", "cpu_throttled_periods": "1",
            "cpu_throttled_us": "23", "memory_high_events": "1", "memory_max_events": "2",
            "oom_events": "1", "oom_kill_events": "0", "pids_max_events": "2",
            "cpu_some_stall_us": "2", "cpu_full_stall_us": "1",
            "memory_some_stall_us": "4", "memory_full_stall_us": "3",
            "io_some_stall_us": "6", "io_full_stall_us": "5",
        },
    }


def test_command_same_pid_reused():
    last = sample(1)
    last["identity"]["start_ticks"] = "13580"
    assert command(encode(sample(0), last)) == {"status": "unknown", "reason": "identity_changed"}


def test_command_reset_does_not_wrap_or_hide_other_counters():
    first, last = sample(0), sample(1)
    first["pressure"]["cpu_usage_us"] = "0"
    last["pressure"]["cpu_throttled_us"] = "5"
    last["pressure"]["stalls"][0]["total_us"] = "0"
    deltas = command(encode(first, last))["counter_deltas"]
    assert deltas["cpu_throttled_us"] == deltas["cpu_some_stall_us"] == {"unknown": "reset"}
    assert deltas["cpu_usage_us"] == "18446744073709551615"


def test_command_partial_source_at_either_end():
    first, last = sample(0), sample(1)
    first["status"] = last["status"] = "partial"
    first["pressure"].update(gaps=["memory.events.local", "pids.current"],
                             memory_high_events=None, pids_current=None)
    last["pressure"].update(gaps=["io.pressure", "limits"])
    last["pressure"]["stalls"].pop()
    result = command(encode(first, last))
    assert result["coverage"] == ["partial", "partial"]
    assert result["gauges"]["pids_current"] == [{"unknown": "missing"}, "8"]
    deltas = result["counter_deltas"]
    assert deltas["memory_high_events"] == deltas["io_full_stall_us"] == {"unknown": "missing"}
    assert deltas["oom_events"] == deltas["io_some_stall_us"] == {"unknown": "partial"}
    assert deltas["cpu_throttled_us"] == "23"


def test_ambiguous_stall_scope_and_bad_counter_are_not_measurements():
    first, last = sample(0), sample(1)
    stalls = first["pressure"]["stalls"]
    stalls[1] = stalls[0]
    last["pressure"].update(pids_max_events=str(2**64), cpu_periods=None)
    deltas = compare(encode(first, last))["counter_deltas"]
    assert deltas["cpu_some_stall_us"] == {"unknown": "ambiguous"}
    assert deltas["cpu_full_stall_us"] == deltas["cpu_periods"] == {"unknown": "missing"}
    assert deltas["pids_max_events"] == {"unknown": "out_of_range"}
    assert deltas["memory_some_stall_us"] == "4"


@pytest.mark.parametrize("key,value", [
    ("host_id", "host_" + "1"*32), ("object_id", "obj_" + "2"*32), ("container_id", "e"*64),
    ("boot_id", "22345678-1234-1234-1234-123456789012"), ("engine_invocation", "e"*32),
    ("engine_id", "other"), ("engine_service", "other.service"), ("engine_pid", 333),
    ("pid", 444), ("started_at", "2026-01-01T00:00:00.123456788Z"),
    ("pid_namespace", "pid:[2]"), ("observer_mount_namespace", "mnt:[9]"),
    ("cgroup_namespace", "cgroup:[9]"), ("cgroup_inode", "2"),
    ("cgroup_root_inode", "2"), ("cgroup_mount_id", 9),
])
def test_changed_generation(key, value):
    last = sample(1)
    target = last if key in last else last["identity"]
    target[key] = value
    assert compare(encode(sample(0), last)) == {"status": "unknown", "reason": "identity_changed"}


def test_unproven_or_unavailable():
    first, last = sample(0), sample(1)
    last.update(status="unavailable", reason="denied", pressure=None, identity=None)
    assert compare(encode(first, last)) == {"status": "unknown", "reason": "unavailable"}
    last = sample(1)
    first["object_id"] = last["object_id"] = "obj_" + "1"*32
    assert compare(encode(first, last))["reason"] == "identity_unproven"
    first, last = sample(0), sample(1)
    first["identity"]["start_ticks"] = last["identity"]["start_ticks"] = "0"
    assert compare(encode(first, last))["reason"] == "identity_unproven"


def test_replay_and_ordered_distinct_windows():
    first, last = sample(0), sample(1)
    assert compare(encode(last, first))["reason"] == "invalid_windows"
    assert compare(encode(first, last | {"observation_id": first["observation_id"]})) == {
        "status": "unknown", "reason": "repeated_observation",
    }
    for start in ("01:00:01.9+01:00", "00:00:02Z", "00:00:04Z", "00:00:05Z", "00:00:03-00:00"):
        last["read_started_at"] = "2026-01-01T" + start
        assert compare(encode(first, last)) == {"status": "unknown", "reason": "invalid_windows"}
    last["read_started_at"] = "2026-01-01T01:00:02.000000001+01:00"
    last["inventory_observation_id"] = "obs_" + "b"*32
    assert compare(encode(first, last))["status"] == "compared"


def test_bounded_strict_input_and_redacted_failure():
    first, last = sample(0), sample(1)
    raw = encode(first, last)
    assert command(encode(first, last | {"private-extra": True}), 2) == {
        "status": "unknown", "reason": "invalid_input",
    }
    assert command(raw.ljust(MAX_BYTES + 1), 2)["reason"] == "invalid_input"
    capacity = last | dict(section="capacity", mount_index=0, status="unavailable",
                           method="direct_engine.pidfd.mountinfo.fstatvfs", reason="denied",
                           pressure=None, identity=None)
    for bad in (b"\xff", b"[]", encode(first), raw + b"{}", encode(first, capacity),
                raw.replace(b'"pid":', b'"pid": 42, "pid":', 1),
                raw.replace(b'"avg10": 2.0', b'"avg10": NaN', 1),
                raw.replace(b'"cpu_periods": "80"', b'"cpu_periods": 80', 1)):
        with pytest.raises(ValueError):
            compare(bad)
