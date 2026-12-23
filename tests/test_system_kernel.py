"""Synthetic trees only. The same complete wire fixture drives the UI suite."""

from datetime import datetime, timezone
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from localplane.agent.providers import system_kernel as provider
from localplane.backend.api.system_kernel import KernelReport


NOW = datetime(2026, 3, 2, 4, 5, 6, tzinfo=timezone.utc)
FIXTURE = Path(__file__).parents[1] / "web/src/test/fixtures/system-kernel.json"
FORWARD = "net.ipv4.ip_forward"
LIVE = "/proc/sys/net/ipv4/ip_forward"
DROPIN = "/etc/sysctl.d/50-example.conf"


def put(root, path, text):
    file = root / path.lstrip("/")
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text)
    return file


def observe(root):
    data = provider.collect(root=root, now=NOW)
    wire = json.dumps(data)
    assert len(wire.encode()) <= 256 * 1024
    assert "PRIVATE" not in wire
    assert KernelReport.model_validate(json.loads(wire)).model_dump() == data
    return data


def parameter(data, key=FORWARD):
    return next(row for row in data["rows"] if row["key"] == key)


def test_wire_fixture_precedence_privacy_and_evidence(tmp_path):
    put(tmp_path, "proc/sys/kernel/osrelease", "6.8.0-17-generic\n")
    put(tmp_path, "proc/sys/kernel/version", "#17 SMP PREEMPT_DYNAMIC\n")
    put(tmp_path, "proc/sys/kernel/tainted", "4096")
    put(tmp_path, "proc/sys/kernel/random/entropy_avail", "256")
    put(tmp_path, "proc/cmdline", 'ro quiet root=PRIVATE x="a debug PRIVATE" rw=PRIVATE -- nosmp')
    put(tmp_path, "proc/modules", "bridge 42 0 - Live 0x1234\nPRIVATE 33 0 - Live 0x9876\n")
    put(tmp_path, "run/reboot-required", "PRIVATE")
    for key, value in zip(provider._KEYS, [
        "1", None, "2", "212992", "4096", "60", "0", "524288", "9223372036854775807", "1", "2",
    ], strict=True):
        if value is not None:
            put(tmp_path, "proc/sys/" + key.replace(".", "/"), value)
    put(tmp_path, "etc/sysctl.d/10-base.conf",
        "# PRIVATE\nnet/ipv4/ip_forward = 1\nvm.swappiness=20\nfs.inotify.max_user_watches=524288")
    put(tmp_path, "usr/lib/sysctl.d/10-base.conf", "net.ipv4.ip_forward=0")
    put(tmp_path, "usr/lib/sysctl.d/20-disabled.conf", "vm.overcommit_memory=2")
    (tmp_path / "etc/sysctl.d/20-disabled.conf").symlink_to("/dev/null")
    (tmp_path / "lib").symlink_to("usr/lib")
    put(tmp_path, "usr/lib/sysctl.d/50-network.conf", "net.ipv4.ip_forward=0\nnet.ipv4.conf.*.rp_filter=1")
    put(tmp_path, "run/sysctl.d/70-runtime.conf", "net.core.somaxconn=1024")
    put(tmp_path, "etc/sysctl.conf", "vm.swappiness = 60\nkernel.core_pattern=PRIVATE")
    assert observe(tmp_path) == json.loads(FIXTURE.read_text())


def test_empty_partial_and_complete(tmp_path):
    assert observe(tmp_path)["status"] == "unavailable"
    put(tmp_path, LIVE, "0")
    result = observe(tmp_path)
    assert result["status"] == "partial"
    assert result["kernel"]["reboot_marker"] == "unknown"
    assert parameter(result)["comparison"] == "runtime"
    for key in provider._KEYS:
        put(tmp_path, "proc/sys/" + key.replace(".", "/"), "0")
    put(tmp_path, "proc/sys/kernel/osrelease", "6.1")
    put(tmp_path, "proc/sys/kernel/version", "#1")
    put(tmp_path, "proc/sys/kernel/tainted", "0")
    put(tmp_path, "proc/sys/kernel/random/entropy_avail", "0")
    put(tmp_path, "proc/cmdline", "root=PRIVATE")
    put(tmp_path, "proc/modules", "")
    (tmp_path / "run").mkdir()
    result = observe(tmp_path)
    assert result["status"] == "complete"
    assert result["kernel"]["reboot_marker"] == "not_seen"
    assert result["kernel"]["boot_flags"] == []
    assert result["kernel"]["modules"] == {"count": 0, "selected": []}
    put(tmp_path, "run/sysctl.d/90-generated.conf", f"{FORWARD}=1")
    assert observe(tmp_path)["status"] == "partial"


@pytest.mark.parametrize("extra", [
    "-net.ipv4.ip_forward", "-net.ipv4.ip_forward = 1", "net.ipv4.*=1", "net/ipv4/ip_?orward=1",
    "net.ipv4.ip_forward=", "net.ipv4.ip_forward 1", "net.ipv4.ip_forward = PRIVATE",
    "net.ipv4.ip_forward=0001", "net.ipv4.ip_forward=1 # PRIVATE", "net/ipv4.ip_forward=1",
    "net/ipv4//ip_forward=1", "net/ipv4/./ip_forward=1", "net.ipv4..ip_forward=1",
])
def test_uncertain_syntax_never_becomes_a_difference(tmp_path, extra):
    put(tmp_path, LIVE, "1")
    put(tmp_path, DROPIN, f"{FORWARD}=0\n{extra}")
    result = observe(tmp_path)
    assert result["status"] == "partial"
    assert parameter(result)["comparison"] == "ambiguous"


def test_legacy_only_and_known_link(tmp_path):
    put(tmp_path, LIVE, "1")
    put(tmp_path, "etc/sysctl.conf", f"{FORWARD}=1\n{FORWARD}=0")
    assert parameter(observe(tmp_path))["comparison"] == "ambiguous"
    (tmp_path / "etc/sysctl.d").mkdir()
    (tmp_path / "etc/sysctl.d/99-local.conf").symlink_to("../sysctl.conf")
    result = observe(tmp_path)
    assert result["sources"][0]["state"] == "linked"
    assert parameter(result)["comparison"] == "different"
    put(tmp_path, LIVE, "0")
    assert parameter(observe(tmp_path))["comparison"] == "match"


@pytest.mark.parametrize("problem", ["directory", "link", "oversize", "many", "bytes", "continuation"])
def test_partial_reads_preserve_facts_not_comparison(tmp_path, problem):
    put(tmp_path, LIVE, "1")
    put(tmp_path, DROPIN, f"{FORWARD}=0")
    file = tmp_path / "etc/sysctl.d/90-incomplete.conf"
    if problem == "directory":
        file.mkdir()
    elif problem == "link":
        file.symlink_to("PRIVATE")
    elif problem == "oversize":
        file.write_text("#" * 65537)
    elif problem == "many":
        file.write_text(f"{FORWARD}=1\n" * 17)
    elif problem == "bytes":
        file.write_bytes(b"\xff")
    else:
        file.write_text("vm.swappiness=10\\\n")
    report = observe(tmp_path)
    assert report["coverage"] == "incomplete"
    assert parameter(report)["live"] == "1"
    assert parameter(report)["comparison"] == "incomplete"


@pytest.mark.parametrize("replace", [LIVE, DROPIN])
def test_evidence_changes_within_observation(tmp_path, monkeypatch, replace):
    put(tmp_path, LIVE, "1")
    put(tmp_path, DROPIN, f"{FORWARD}=0")
    read = provider._read

    def changing(root, path, limit):
        result = read(root, path, limit)
        if path == replace:
            put(root, path, "0" if path == LIVE else f"{FORWARD}=1")
        return result

    monkeypatch.setattr(provider, "_read", changing)
    result = observe(tmp_path)
    assert result["coverage"] == ("changed" if replace == DROPIN else "complete")
    assert parameter(result)["comparison"] == "changed"


def test_reject_unsafe_and_truncated_facts(tmp_path):
    put(tmp_path, "proc/cmdline", 'foo="PRIVATE quiet')
    put(tmp_path, "proc/sys/kernel/version", "PRIVATE=oops")
    put(tmp_path, "proc/sys/kernel/random/entropy_avail", "-1")
    put(tmp_path, "proc/modules", "PRIVATE" * 40000)
    put(tmp_path, LIVE, "1 PRIVATE")
    put(tmp_path, "proc/sys/kernel/tainted", "1")
    report = observe(tmp_path)
    for key in ("boot_flags", "modules", "build", "entropy_bits"):
        assert report["kernel"][key] is None
    assert parameter(report)["live"] is None


def test_directory_and_report_limits(tmp_path):
    for i in range(97):
        put(tmp_path, f"etc/sysctl.d/{i}.conf", "")
    report = observe(tmp_path)
    assert report["coverage"] == "incomplete"
    assert report["sources"][-1]["state"] == "limit"


def test_failed_decode_and_oversize_charge_total_budget(tmp_path, monkeypatch):
    for i in range(24):
        put(tmp_path, f"etc/sysctl.d/{i:02}.conf", "").write_bytes(
            b"\xff" * 65536 if i % 2 else b"x" * 65537)
    attempts = []
    read = provider._read

    def measured(root, path, limit):
        if path.endswith(".conf"):
            attempts.append(limit + 1)
        return read(root, path, limit)

    monkeypatch.setattr(provider, "_read", measured)
    result = observe(tmp_path)
    assert 0 < sum(attempts) <= 2 * 1024 * 1024  # two scans
    assert result["coverage"] == "incomplete"
    assert result["sources"][-1]["state"] == "limit"


def test_ascii_boot_boundaries_and_build_timestamp(tmp_path):
    build = "#1 SMP PREEMPT_DYNAMIC Thu, 05 Sep 2024 10:52:50 +0000"
    put(tmp_path, "proc/sys/kernel/version", build)
    put(tmp_path, "proc/cmdline", "option=PRIVATE\u00a0debug -- quiet")
    facts = observe(tmp_path)["kernel"]
    assert facts["boot_flags"] is None
    assert facts["build"] == build
    put(tmp_path, "proc/cmdline", "option=PRIVATE\x1fdebug")
    assert observe(tmp_path)["kernel"]["boot_flags"] is None
    put(tmp_path, "proc/cmdline", "quiet\t-- debug")
    assert observe(tmp_path)["kernel"]["boot_flags"] == ["quiet"]


def test_missing_live_and_separate_loader_keep_evidence(tmp_path):
    put(tmp_path, DROPIN, f"{FORWARD}=0")
    row = parameter(observe(tmp_path))
    assert row["comparison"] == "missing" and row["origins"][0]["value"] == "0"
    put(tmp_path, LIVE, "1")
    put(tmp_path, "lib/sysctl.d/60-extra.conf", f"{FORWARD}=1")
    assert parameter(observe(tmp_path))["comparison"] == "ambiguous"


@pytest.mark.parametrize(("field", "bad"), [
    ("boot_flags", ["root=PRIVATE"]), ("taint", True), ("entropy_bits", "256"),
    ("release", "a" * 65), ("modules", {"count": 0, "selected": ["bridge"]}),
    ("cmdline", "PRIVATE"),
])
def test_strict_facts(field, bad):
    report = json.loads(FIXTURE.read_text())
    report["kernel"][field] = bad
    with pytest.raises(ValidationError):
        KernelReport.model_validate(report)


@pytest.mark.parametrize("case", [
    "top", "time", "rows", "origins", "nested", "comparison", "key", "value",
    "reordered", "runtime_declared", "runtime_missing", "masked",
])
def test_closed_contract(case):
    report = json.loads(FIXTURE.read_text())
    row = report["rows"][0]
    if case == "top":
        report["raw"] = "PRIVATE"
    elif case == "time":
        report["observed_at"] = "2026-01-02T00:00:00"
    elif case == "rows":
        report["rows"].append(row)
    elif case == "origins":
        row["origins"] *= 9
    elif case == "nested":
        row["origins"][0]["extra"] = "PRIVATE"
    elif case == "comparison":
        row["comparison"] = "match"
    elif case == "reordered":
        row["origins"].reverse()
        row["comparison"] = "match"
    elif case == "runtime_declared":
        row["comparison"] = "runtime"
    elif case == "runtime_missing":
        report["rows"][1]["comparison"] = "runtime"
    elif case == "masked":
        report["sources"].insert(4, {"path": "/etc/sysctl.d/50-network.conf", "state": "masked"})
    elif case == "key":
        row["key"] = "kernel.core_pattern"
    else:
        row["live"] = 1
    with pytest.raises(ValidationError):
        KernelReport.model_validate(report)
