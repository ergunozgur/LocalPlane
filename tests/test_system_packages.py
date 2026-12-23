"""Synthetic trees only. The same wire example is consumed by the console test."""

import gzip
import json
import lzma
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from localplane.agent.providers import system_packages as provider
from localplane.agent.providers import system_packages_codec as codec
from localplane.backend.api.system_packages import PackageReport

NOW = datetime(2026, 1, 3, tzinfo=timezone.utc)
INDEX = "var/lib/apt/lists/mirror.example_ubuntu_dists_noble-security_main_binary-amd64_Packages"
STATUS = "var/lib/dpkg/status"
POLICY = "etc/apt/apt.conf.d/20auto-upgrades"
STAMP = "var/lib/apt/periodic/upgrade-stamp"
REBOOT = "run/reboot-required"
FIXTURE = Path(__file__).parents[1] / "web/src/routes/system/package-report.fixture.json"


def write(root, path, text="", *, days=2):
    dest = root / path
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(text, encoding="utf-8")
    when = (NOW - timedelta(days=days)).timestamp()
    os.utime(dest, (when, when))
    return dest


def stanza(name="test", version="1", arch="amd64", selection="install"):
    return (f"Package: {name}\nStatus: {selection} ok installed\nArchitecture: {arch}\n"
            f"Version: {version}\nDescription: example\n Version: 9000\n\n")


def check(root):
    raw = provider.collect(root=root, now=NOW)
    assert len(json.dumps(raw).encode()) <= 256 * 1024
    assert PackageReport.model_validate(raw).model_dump(mode="json") == raw
    return raw


def test_wire_example_and_untrusted_security(tmp_path):
    write(tmp_path, STATUS, stanza("curl", "1:8.5.0-2ubuntu10.3")
          + stanza("libssl3", "3.0.13-0ubuntu3.4", selection="hold")
          + stanza("libssl3", "3.0.13-0ubuntu3.4", "i386"))
    write(tmp_path, INDEX,
          "Package: curl\nArchitecture: amd64\nVersion: 1:8.5.0-2ubuntu10.4\n"
          "Security: yes\nOrigin: trusted-vendor\n\n"
          "Package: libssl3\nVersion: 3.0.13-0ubuntu3.10\nArchitecture: amd64\n\n")
    write(tmp_path, STAMP)
    write(tmp_path, REBOOT)
    write(tmp_path, POLICY, 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n')
    assert check(tmp_path) == json.loads(FIXTURE.read_text())


@pytest.mark.parametrize("a,b,sign", [
    ("2.9", "2.10", -1), ("1:0.1", "99", 1), ("1.0~rc1", "1.0", -1),
    ("1.0~~", "1.0~", -1), ("1", "1-0", 0), ("1:3:4-1", "1:3:4-01", 0),
    ("3.2-rc-1+b9", "3.2-rc-1+b10", -1), ("1a", "1+", -1), ("1.0", "1.0+deb12u1", -1),
    ("2.4-1", "2.4a-1", -1), ("1.007", "1.7", 0), ("9:99", "10:1", -1),
    ("1.99999999999999999999", "1.100000000000000000000", -1),
])
def test_version_order(a, b, sign):
    for left, right, expected in ((a, b, sign), (b, a, -sign)):
        delta = provider._compare(left, right)
        assert (delta > 0) - (delta < 0) == expected


def test_missing_provider_retains_independent_signals(tmp_path):
    write(tmp_path, REBOOT)
    write(tmp_path, STAMP, days=-1)
    report = check(tmp_path)
    assert report["status"] == "unavailable" and report["issues"] == ["status"]
    assert report["rows"] == [] and report["oldest_index_age_seconds"] is None
    assert report["reboot_marker"] == "present" and report["upgrade_stamp"] is None


@pytest.mark.parametrize("data", ["bad metadata", stanza("other"), stanza(arch="i386")])
def test_list_read_does_not_imply_comparable_versions(tmp_path, data):
    write(tmp_path, STATUS, stanza())
    write(tmp_path, INDEX, data)
    report = check(tmp_path)
    assert report["index_count"] == 1 and report["compared_count"] == 0
    assert report["rows"][0]["comparison"] == "unknown"


def test_preflight_refusals_do_not_consume_read_budget(tmp_path):
    write(tmp_path, STATUS, stanza())
    valid = write(tmp_path, INDEX, stanza(version="2"))
    (tmp_path / INDEX.replace("mirror", "aa")).symlink_to(valid)
    os.mkfifo(tmp_path / INDEX.replace("mirror", "bb"))
    report = check(tmp_path)
    assert report["issues"] == ["indexes"] and not report["truncated"]
    assert report["available_count"] == report["compared_count"] == 1


def test_no_execution_or_following_links(tmp_path):
    write(tmp_path, STATUS, stanza())
    target = write(tmp_path, "elsewhere/target", stanza(version="2"))
    (tmp_path / REBOOT).parent.mkdir()
    (tmp_path / REBOOT).symlink_to(target)
    (tmp_path / INDEX).parent.mkdir(parents=True)
    (tmp_path / INDEX).symlink_to(target)
    os.mkfifo(tmp_path / INDEX.replace("main", "extra"))
    write(tmp_path, INDEX + ".other", "unsupported")
    write(tmp_path, POLICY, '#include "private";\nAPT::Periodic::Unattended-Upgrade "0";')
    report = check(tmp_path)
    assert report["issues"] == ["index_format", "indexes"]
    assert report["unattended_interval_days"] is None and report["reboot_marker"] == "unknown"
    assert report["rows"][0]["comparison"] == "unknown"
    (tmp_path / "var/lib/dpkg/status").unlink()
    (tmp_path / "var/lib/dpkg").rmdir()
    (tmp_path / "var/lib/dpkg").symlink_to(tmp_path / "elsewhere")
    write(tmp_path, "elsewhere/status", stanza())
    assert check(tmp_path)["status"] == "unavailable"


def lz4_frame(data):
    # One stored block in an independent-block LZ4 frame (no content checksum).
    return bytes.fromhex("04224d18604082") + (len(data) | 2**31).to_bytes(4, "little") + data + bytes(4)


@pytest.mark.parametrize("ext,encode", [
    (".gz", lambda data: gzip.compress(data, mtime=0)), (".xz", lzma.compress), (".lz4", lz4_frame),
])
def test_compressed_indexes(tmp_path, ext, encode):
    write(tmp_path, STATUS, stanza())
    frame = encode(stanza(version="2").encode())
    index = write(tmp_path, INDEX + ext)
    index.write_bytes(frame)
    report = check(tmp_path)
    if "lz4_unavailable" in report["issues"]:
        pytest.skip("optional system LZ4 frame library unavailable")
    assert report["available_count"] == 1
    with pytest.raises(OverflowError):
        codec.decode(frame, ext, 8)
    for bad in (frame[:-1], frame + b"bad", b"broken"):
        index.write_bytes(bad)
        report = check(tmp_path)
        assert report["issues"] == ["index_corrupt", "indexes"]
        assert report["installed_count"] == 1 and report["rows"][0]["candidate"] is None


def test_lz4_unavailable(tmp_path, monkeypatch):
    def missing():
        raise codec.UnsupportedCodec
    monkeypatch.setattr(codec, "_library", missing)
    write(tmp_path, STATUS, stanza())
    write(tmp_path, INDEX + ".lz4")
    assert check(tmp_path)["issues"] == ["indexes", "lz4_unavailable"]


def test_streaming_lz4_compressed_blocks_without_content_size():
    try:
        c, lib = codec._library()
    except codec.UnsupportedCodec:
        pytest.skip("optional system LZ4 frame library unavailable")
    data = stanza().encode() * 4000
    encode = lib.LZ4F_compressFrame
    encode.argtypes = [c.c_void_p, c.c_size_t, c.c_char_p, c.c_size_t, c.c_void_p]
    encode.restype = c.c_size_t
    dest = c.create_string_buffer(len(data) * 2)
    length = encode(dest, len(dest), data, len(data), None)
    assert 0 < length < len(data) and not lib.LZ4F_isError(length)
    frame = dest[:length]
    assert not frame[4] & 8  # no content size
    assert codec.decode(frame, ".lz4", len(data) + 1) == data
    with pytest.raises(OverflowError):
        codec.decode(frame, ".lz4", len(data) - 1)


def test_multiarch_bad_records_and_tied_sources(tmp_path):
    write(tmp_path, STATUS, stanza() + stanza("manual", "4", "all")
          + stanza("equal", "1") + stanza("duplicate") * 2
          + stanza("erased").replace("ok installed", "ok config-files")
          + stanza("broken").replace("installed", "unpacked"))
    write(tmp_path, INDEX, stanza(version="4") + stanza(version="5", arch="arm64")
          + stanza(version="6:bad") + stanza("equal") + stanza("manual", "3", "all")
          + stanza(version="99").replace("Version: 99", "Version: 99\nVersion: 100"))
    write(tmp_path, INDEX.replace("security", "updates"), stanza(version="4"), days=-1)
    report = check(tmp_path)
    assert report["issues"] == ["index_records", "status_records"]
    assert report["oldest_index_age_seconds"] is None and report["reboot_marker"] == "not_seen"
    first, same, older = report["rows"]
    assert first["candidate"] == "4" and first["origin"] is None
    assert same["comparison"] == "same" and older["comparison"] == "older"
    assert report["available_count"] == 1


def test_input_limits_preserve_other_sources(tmp_path):
    write(tmp_path, STATUS, stanza())
    write(tmp_path, INDEX, stanza(version="2"))
    large = write(tmp_path, INDEX.replace("security", "updates"))
    with large.open("wb") as stream:
        stream.truncate(65 * 1024 * 1024)
    report = check(tmp_path)
    assert report["issues"] == ["input_limit"] and report["truncated"]
    assert report["index_count"] == 1 and report["available_count"] == 1


def test_maximal_rows_prioritize_holds_and_newer(tmp_path):
    names = ["x" * 125 + str(i) for i in range(100, 400)]
    arch = "a" * 32
    write(tmp_path, STATUS, "".join(stanza(name, "1" * 128, arch, "hold" if name == names[-1] else "install")
                                   for name in names))
    index = INDEX.replace("amd64", arch).replace("noble-security_main", "s" * 40 + "_" + "m" * 24)
    write(tmp_path, index, "".join(stanza(name, ("2" if name == names[-2] else "1") * 128, arch)
                                   for name in names))
    report = check(tmp_path)
    assert report["truncated"] and report["installed_count"] == 300 and len(report["rows"]) == 256
    assert [row["name"] for row in report["rows"][:2]] == names[-2:][::-1]


@pytest.mark.parametrize("changes", [
    {"observed_at": "2026-01-03"}, {"observed_at": "2026-02-31T12:00:00+00:00"},
    {"index_count": True}, {"installed_count": "3"}, {"truncated": 1}, {"extra": "value"},
    {"advisories": "safe"}, {"available_count": 2}, {"compared_count": 0}, {"issues": ["anything"]},
    {"oldest_index_age_seconds": -1}, {"status": "complete"}, {"rows": [None] * 257},
])
def test_strict_contract(changes):
    with pytest.raises(ValidationError):
        PackageReport.model_validate(json.loads(FIXTURE.read_text()) | changes)


@pytest.mark.parametrize("changes", [
    {"held": "false"}, {"name": "x" * 129}, {"origin": "https://example.test/"},
    {"security": True}, {"candidate": None}, {"comparison": "installed"},
])
def test_closed_row(changes):
    raw = json.loads(FIXTURE.read_text())
    raw["rows"][0].update(changes)
    with pytest.raises(ValidationError):
        PackageReport.model_validate(raw)
