"""Synthetic only: no files outside the fixture, machine clock or provider calls."""

import inspect
import json
import os
from pathlib import Path
import struct
import subprocess
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from localplane.agent.providers import system_clock as provider
from localplane.backend.api.system_clock import ClockReport


FIXTURE = Path(__file__).parents[1] / "web/src/routes/system/clock.test.json"
NOW = datetime(2026, 1, 1, 12, tzinfo=UTC)
T1 = int((NOW - timedelta(minutes=30)).timestamp()) * 1_000_000
MESSAGE = [0, 4, 4, 2, -20, 1, 1, [1, 2, 3, 4],
           T1, T1 + 3000, T1 + 4200, T1 + 10000, False, 32, 1]
TZIF = (b"TZif" + bytes(16) + struct.pack(">6I", 0, 0, 0, 0, 1, 4)
        + struct.pack(">lBB", 3600, 0, 0) + b"CET\0")


class Host:
    linux = True

    def __init__(self):
        self.instants = iter((NOW, NOW + timedelta(seconds=1)))
        self.files = {
            "/usr/share/zoneinfo/Europe/Paris": TZIF,
            "/sys/class/rtc/rtc0/since_epoch": str(int(NOW.timestamp()) - 1).encode(),
            "/etc/adjtime": b"0 0 0\n0\nUTC\n",
            "/etc/locale.conf": b'LANG="fr_FR.UTF-8"\nPRIVATE=do-not-return\n',
            "/etc/vconsole.conf": b"KEYMAP=fr\n",
            "/etc/default/keyboard": b'XKBLAYOUT="fr,us"\n',
        }
        self.links = {"/etc/localtime": "../usr/share/zoneinfo/Europe/Paris"}
        self.props = {
            "CanNTP": True, "NTP": True, "NTPSynchronized": False,
            "systemd-timesyncd": "active", "chrony": "inactive",
            "SystemNTPServers": ["private.example"], "LinkNTPServers": [],
            "RuntimeNTPServers": [], "FallbackNTPServers": ["192.0.2.1", "2001:db8::1"],
            "ServerName": "private.example", "NTPMessage": MESSAGE,
        }

    def link(self, path):
        if path not in self.links:
            raise OSError
        return self.links[path]

    def now(self):
        return next(self.instants)

    def monotonic(self):
        return 0

    def kernel(self):
        return "error"

    def prop(self, key, remaining):
        assert 0 < remaining <= 1.8
        return self.props.get(key)

    def read(self, path, limit):
        assert limit <= 65536
        if path not in self.files:
            raise FileNotFoundError
        value = self.files[path]
        if isinstance(value, Exception):
            raise value
        if len(value) > limit:
            raise ValueError
        return value


def report(host):
    data = provider.collect(host=host)
    assert len(json.dumps(data).encode()) < 256 * 1024
    assert ClockReport.model_validate(data).model_dump(mode="json") == data
    return data


def test_wire_fixture_matches_client():
    inspect.signature(provider.collect).bind()
    assert report(Host()) == json.loads(FIXTURE.read_text())


def test_missing_optional_providers_and_rtc():
    host = Host()
    host.files.clear()
    host.links.clear()
    host.props.clear()
    host.kernel = lambda: None
    data = report(host)
    assert data["status"] == "partial"
    clock = data["clock"]
    assert clock["local"] is clock["zone"] is None
    assert clock["rtc"] == {"status": "not_exposed", "reading": None, "mode": None}
    assert clock["sync"] == {
        "can_ntp": None, "ntp": None, "synchronized": None, "kernel": None,
        "services": [], "timesyncd_lists": [], "server_named": None, "sample": None,
        "sample_status": "unavailable", "timed_out": False,
    }


def test_missing_one_list_keeps_known_zero_and_is_partial():
    host = Host()
    del host.props["SystemNTPServers"]
    result = report(host)
    assert result["status"] == "partial"
    sync = result["clock"]["sync"]
    assert sync["timesyncd_lists"][0] == {"list": "LinkNTPServers", "count": 0, "matches_name": False}
    assert not sync["timed_out"]


def test_expired_budget_keeps_other_evidence():
    host = Host()
    ticks = iter([0, 0])
    host.monotonic = lambda: next(ticks, 2)
    result = report(host)
    assert result["status"] == "partial"
    sync = result["clock"]["sync"]
    assert sync["can_ntp"] is True and sync["ntp"] is None and sync["timed_out"]
    assert result["clock"]["local"] is not None


def test_unsupported_no_probes():
    assert report(SimpleNamespace(linux=False, now=lambda: NOW)) == {
        "observed_at": NOW.isoformat(), "status": "unavailable", "clock": None,
    }


def test_missing_kernel_query_preserves_service_evidence(monkeypatch):
    def missing(_):
        raise OSError

    monkeypatch.setattr(provider.ctypes, "CDLL", missing)
    host = Host()
    host.kernel = provider._kernel_state
    result = report(host)
    assert result["status"] == "partial"
    assert result["clock"]["sync"]["kernel"] is None
    assert result["clock"]["sync"]["services"]


def test_other_service_not_assigned_timesyncd_or_inferred_sync():
    host = Host()
    host.props = {"CanNTP": True, "NTP": False, "chronyd": "active", "ntpsec": "failed"}
    host.files["/etc/adjtime"] = b"0\n0\nLOCAL\n"
    host.files["/sys/class/rtc/rtc0/since_epoch"] = PermissionError("hidden")
    host.files["/etc/default/locale"] = b"LANG=C.UTF-8\n"
    data = report(host)
    assert data["status"] == "partial"
    clock = data["clock"]
    assert clock["rtc"] == {"mode": "LOCAL", "status": "denied", "reading": None}
    assert clock["config"]["default_locale"] == "C.UTF-8"
    assert clock["sync"]["ntp"] is False
    assert clock["sync"]["synchronized"] is None
    assert clock["sync"]["sample"] is None
    assert clock["sync"]["services"] == [
        {"unit": "chronyd", "state": "active"}, {"unit": "ntpsec", "state": "failed"},
    ]


def test_untrusted_or_ambiguous_values_do_not_escape():
    host = Host()
    host.files.update({
        "/etc/locale.conf": b"LANG=fr\nLANG=en\n", "/etc/default/locale": b"LANG=$(private)\n",
        "/etc/vconsole.conf": b"KEYMAP=/private\n", "/etc/default/keyboard": b"x" * 8193,
        "/sys/class/rtc/rtc0/since_epoch": b"-1",
    })
    host.links["/etc/localtime"] = "/usr/share/zoneinfo/../../private"
    host.props = {"CanNTP": 0, "NTP": "yes", "NTPSynchronized": 1,
                  "chronyd": "private", "SystemNTPServers": ["a"] * 129}
    clock = report(host)["clock"]
    assert not any(clock["config"].values())
    assert clock["zone"] is clock["local"] is None
    assert clock["rtc"]["status"] == "unavailable"
    assert not clock["sync"]["services"] and not clock["sync"]["timesyncd_lists"]
    assert clock["sync"]["synchronized"] is None
    assert "private" not in json.dumps(clock)


@pytest.mark.parametrize("data,expected", [(TZIF, "2026-01-01T13:00:00+01:00"), (b"TZif", None)])
def test_copied_localtime_is_not_a_named_zone(data, expected):
    host = Host()
    host.links.clear()
    host.files["/etc/localtime"] = data
    clock = report(host)["clock"]
    assert clock["zone"] is None and clock["local"] == expected


def test_incomplete_tzif_footer_does_not_consume_the_observation():
    host = Host()
    version_two = TZIF[:4] + b"2" + TZIF[5:]
    host.files["/usr/share/zoneinfo/Europe/Paris"] = version_two * 2 + b"\n"
    clock = report(host)["clock"]
    assert clock["local"] is None
    assert clock["sync"]["can_ntp"] is True


@pytest.mark.parametrize("index,value,status", [(0, 3, "server_alarm"), (3, 0, "stratum_zero"),
                                                 (12, True, "ignored")])
def test_server_rejection_does_not_change_local_sync(index, value, status):
    host = Host()
    message = MESSAGE.copy()
    message[index] = value
    host.props.update({"NTPMessage": message, "NTPSynchronized": True})
    sync = report(host)["clock"]["sync"]
    assert sync["synchronized"] is True and sync["sample_status"] == status
    assert sync["sample"] is None


@pytest.mark.parametrize("index,value", [
    (0, 3), (2, 3), (3, 16), (8, 0), (9, False), (10, T1), (11, T1 - 5),
    (12, True), (13, 0), (11, T1 + 61_000_000),
])
def test_rejected_messages_cannot_supply_an_offset(index, value):
    host = Host()
    message = MESSAGE.copy()
    message[index] = value
    host.props["NTPMessage"] = message
    assert report(host)["clock"]["sync"]["sample"] is None


def test_measured_zero_is_not_a_missing_offset():
    host = Host()
    message = MESSAGE.copy()
    message[10] = T1 + 7000
    host.props["NTPMessage"] = message
    assert report(host)["clock"]["sync"]["sample"]["server_minus_host_ns"] == 0


def test_bounded_fixed_local_properties_no_service_activation(monkeypatch):
    def fake(argv, **kwargs):
        assert argv[0] == "/usr/bin/busctl"
        assert "--auto-start=no" in argv and "--allow-interactive-authorization=no" in argv
        assert "--address=unix:path=/run/dbus/system_bus_socket" in argv
        assert argv[-5:-2] == ("org.freedesktop.DBus.Properties", "Get", "ss")
        assert kwargs["shell"] is False and kwargs["timeout"] <= 0.4
        assert kwargs["env"] == {"LC_ALL": "C"}
        if argv[-1] == "NTP":
            raise subprocess.TimeoutExpired(argv, 1)
        if argv[-1] == "NTPMessage":
            raw = json.dumps({"type": "v", "data": [
                {"type": "(uuuuittayttttbtt)", "data": MESSAGE},
            ]}).encode()
        elif argv[-1] == "ServerName":
            raw = b"x" * 4097
        else:
            raw = b'{"type":"v","data":[{"type":"b","data":false}]}'
        os.write(kwargs["stdout"].fileno(), raw)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(subprocess, "run", fake)
    host = Host()
    host.prop = provider._property
    sync = report(host)["clock"]["sync"]
    assert sync["ntp"] is sync["server_named"] is None
    assert sync["timed_out"] and sync["sample"]["server_minus_host_ns"] == -1_400_000
    assert sync["synchronized"] is False and not sync["services"]
    with pytest.raises(ValueError):
        provider._property("arbitrary", 1)


@pytest.mark.parametrize("path,value", [
    ("observed_at", "2026-01-01T00:00:00"), ("status", "unavailable"),
    ("clock.host_utc", "2026-02-31T12:00:00+00:00"), ("clock.local", "2026-01-01T12:00:00+02:00"),
    ("clock.zone", "../private"), ("clock.config.keymap", "x" * 33),
    ("clock.rtc.status", "denied"), ("clock.sync.ntp", 0), ("clock.sync.sample.stratum", True),
    ("clock.sync.ntp", None), ("clock.sync.sample_status", "ignored"),
    ("clock.sync.sample.private", "secret"), ("clock.sync.sample.server_minus_host_ns", 1.2),
    ("clock.sync.services", [{"unit": "chrony", "state": "active"}] * 7),
    ("clock.sync.timesyncd_lists", [{"list": "LinkNTPServers", "count": 1, "matches_name": True}] * 2),
    ("clock.sync.timesyncd_lists", [{"list": "LinkNTPServers", "count": 0, "matches_name": True}]),
])
def test_closed_contract(path, value):
    data = json.loads(FIXTURE.read_text())
    parent = data
    *keys, field = path.split(".")
    for key in keys:
        parent = parent[key]
    parent[field] = value
    with pytest.raises(ValidationError):
        ClockReport.model_validate(data)
