"""On-demand Linux clock evidence. No discovery, sampling or imports of host state at startup."""

from __future__ import annotations

import ctypes
import io
import json
import os
import re
import stat
import struct
import subprocess
import sys
import time
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo


_UNITS = ("systemd-timesyncd", "chronyd", "chrony", "ntpd", "ntp", "ntpsec")
_TIMEDATE = ("CanNTP", "NTP", "NTPSynchronized")
_SERVERS = ("SystemNTPServers", "LinkNTPServers", "RuntimeNTPServers", "FallbackNTPServers")
_MESSAGE = "(uuuuittayttttbtt)"
_ZONE = r"[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z][A-Za-z0-9_+-]*){0,3}"
_LANG = r"(?:C|POSIX|[a-z]{2,3}(?:_[A-Z]{2})?)(?:\.[A-Za-z0-9-]{1,12})?(?:@[a-z]{1,12})?"
_KEYMAP = r"[a-z][a-z0-9_-]{0,31}"
_LAYOUT = r"[a-z]{2,4}(?:,[a-z]{2,4}){0,3}"


def _read(path: str, limit: int) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError
        return data
    finally:
        os.close(fd)


def _kernel_state() -> str | None:
    # glibc ntp_gettimex is a pure query (no timex modes or write API).
    if ctypes.sizeof(ctypes.c_long) != 8:
        return None
    try:
        query = ctypes.CDLL(None).ntp_gettimex
    except (AttributeError, OSError):
        return None
    query.argtypes = [ctypes.c_void_p]
    query.restype = ctypes.c_int
    # ntptimeval: timeval, maxerror, esterror, tai, four reserved longs.
    state = query((ctypes.c_long * 9)())
    return {0: "ok", 1: "insert", 2: "delete", 3: "leap", 4: "wait", 5: "error"}.get(state)


def _property(name: str, remaining: float) -> object:
    """Only these Properties.Get calls; no discovery, activation or environment-selected bus."""
    if name in _UNITS:
        service = "org.freedesktop.systemd1"
        unit = name.replace("-", "_2d") + "_2eservice"
        path = f"/org/freedesktop/systemd1/unit/{unit}"
        interface, prop, signature = service + ".Unit", "ActiveState", "s"
    elif name in _TIMEDATE:
        service = interface = "org.freedesktop.timedate1"
        path, prop, signature = "/org/freedesktop/timedate1", name, "b"
    elif name in (*_SERVERS, "ServerName", "NTPMessage"):
        service = "org.freedesktop.timesync1"
        interface = service + ".Manager"
        path, prop = "/org/freedesktop/timesync1", name
        signature = {"ServerName": "s", "NTPMessage": _MESSAGE}.get(name, "as")
    else:
        raise ValueError
    argv = (
        "/usr/bin/busctl", "--address=unix:path=/run/dbus/system_bus_socket",
        "--auto-start=no", "--allow-interactive-authorization=no", "--no-pager",
        "--timeout=250ms", "--json=short", "call", service, path,
        "org.freedesktop.DBus.Properties", "Get", "ss", interface, prop,
    )
    # Scalar/small tuple replies only. A full pipe fails the write instead of
    # blocking or buffering unbounded stdout in the worker.
    read_fd, write_fd = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(read_fd, "rb", buffering=0) as reader, os.fdopen(write_fd, "wb") as writer:
        result = subprocess.run(
            argv, shell=False, stdin=subprocess.DEVNULL, stdout=writer, stderr=subprocess.DEVNULL,
            env={"LC_ALL": "C"}, timeout=min(remaining, 0.4), check=False,
        )
        raw = reader.read(4097)
    if result.returncode or not raw or len(raw) > 4096:
        return None
    match json.loads(raw):
        case {"type": "v", "data": [{"type": kind, "data": value}]} if kind == signature:
            return value
    return None


class _Host:
    linux = sys.platform == "linux"
    now = staticmethod(lambda: datetime.now(UTC))
    monotonic = staticmethod(time.monotonic)
    read = staticmethod(_read)
    link = staticmethod(os.readlink)
    kernel = staticmethod(_kernel_state)
    prop = staticmethod(_property)


def _setting(host, path, key, pattern):
    try:
        text = host.read(path, 8192).decode("ascii")
    except (OSError, ValueError):
        return None
    lines = [line.strip() for line in text.splitlines()
             if re.match(rf"^\s*{key}\s*=", line)]
    if len(lines) == 1:
        match = re.fullmatch(rf"""{key}\s*=\s*(["']?)({pattern})\1""", lines[0])
        if match:
            return match[2]
    return None


class _ZoneFile(io.BytesIO):
    def read(self, size=-1):
        # Some zoneinfo parsers read until a second footer newline, even at EOF.
        data = super().read(size)
        if size >= 0 and len(data) != size:
            raise EOFError
        return data


def _zone(host, instant):
    # A copied TZif still gives a local reading, but doesn't prove a zone name.
    path, zone = "/etc/localtime", None
    try:
        target = host.link(path)
    except OSError:
        pass
    else:
        match = re.fullmatch(rf"(?:/|\.\./)usr/share/zoneinfo/({_ZONE})", target)
        if not match or len(match[1]) > 64:
            return None, None
        zone = match[1]
        path = "/usr/share/zoneinfo/" + zone
        # Common aliases such as UTC -> Etc/UTC. Never follow arbitrary links.
        try:
            alias = host.link(path)
        except OSError:
            pass
        else:
            if "/" in zone or not re.fullmatch(_ZONE, alias) or len(alias) > 64:
                return None, None
            path = "/usr/share/zoneinfo/" + alias
    try:
        data = host.read(path, 65536)
        if not data.startswith(b"TZif") or (data[4:5] != b"\0" and not data.endswith(b"\n")):
            return None, None
        rules = ZoneInfo.from_file(_ZoneFile(data))
        return zone, instant.astimezone(rules).isoformat(timespec="seconds")
    except (OSError, ValueError, OverflowError, EOFError, struct.error, AssertionError, IndexError):
        return None, None


def _rtc(host):
    try:
        mode = host.read("/etc/adjtime", 1024).decode("ascii").splitlines()[2].strip()
    except (OSError, ValueError, IndexError):
        mode = None
    try:
        raw = host.read("/sys/class/rtc/rtc0/since_epoch", 32).strip()
        if not re.fullmatch(rb"[0-9]{1,12}", raw):
            raise ValueError
        # A civil RTC reading is not necessarily UTC, whatever the file name.
        reading = (datetime(1970, 1, 1) + timedelta(seconds=int(raw))).isoformat()
        status = "read"
    except FileNotFoundError:
        status, reading = "not_exposed", None
    except PermissionError:
        status, reading = "denied", None
    except (OSError, ValueError, OverflowError):
        status, reading = "unavailable", None
    return {"status": status, "reading": reading, "mode": mode if mode in ("UTC", "LOCAL") else None}


def _sample(message):
    # timesync1 Manager.NTPMessage. Never export the reference ID or server.
    if message is None:
        return "unavailable", None
    if not isinstance(message, list) or len(message) != 15:
        return "invalid", None
    # ay is one byte array. The four following t fields are the host send,
    # server receive, server send and host receive timestamps in microseconds.
    leap, version, mode, stratum, _, _, _, ref, t1, t2, t3, t4, ignored, count, _ = message
    if (not isinstance(ref, list) or len(ref) != 4
            or any(type(n) is not int or not 0 <= n <= 255 for n in ref)
            or any(type(n) is not int for n in message[:7] + message[8:12] + message[13:])
            or type(ignored) is not bool or version not in (3, 4) or mode != 4 or count < 1):
        return "invalid", None
    if leap == 3:
        return "server_alarm", None
    if stratum == 0:
        return "stratum_zero", None
    if ignored:
        return "ignored", None
    if (leap not in (0, 1, 2) or not 1 <= stratum <= 15
            or not 0 < t1 <= t4 or not 0 < t2 <= t3 or t4 - t1 > 60_000_000
            or t3 - t2 > t4 - t1):
        return "invalid", None
    offset_ns = ((t2 - t1) + (t3 - t4)) * 500
    if abs(offset_ns) > 86_400_000_000_000:
        return "invalid", None
    try:
        received = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(microseconds=t4)
    except OverflowError:
        return "invalid", None
    return "usable", {"received_at": received.isoformat(timespec="microseconds"),
                      "server_minus_host_ns": offset_ns, "stratum": stratum}


def _sync(host):
    deadline = host.monotonic() + 1.8
    timed_out = False

    def get(key):
        nonlocal timed_out
        remaining = deadline - host.monotonic()
        if remaining <= 0:
            timed_out = True
            return None
        try:
            return host.prop(key, remaining)
        except (subprocess.TimeoutExpired, TimeoutError):
            timed_out = True
        except (OSError, ValueError, RecursionError):
            pass
        return None

    signals = {}
    for key in _TIMEDATE:
        value = get(key)
        signals[key] = value if isinstance(value, bool) else None
    services = []
    for unit in _UNITS:
        state = get(unit)
        if state in ("active", "inactive", "failed", "activating", "deactivating",
                     "reloading", "maintenance", "refreshing"):
            services.append({"unit": unit, "state": state})
    sample_status, sample = _sample(get("NTPMessage"))
    selected = get("ServerName")
    counts = []
    for key in _SERVERS:
        names = get(key)
        if (isinstance(names, list) and len(names) <= 128
                and all(isinstance(n, str) and n.strip() for n in names)):
            matches = selected in names if isinstance(selected, str) and selected.strip() else None
            counts.append({"list": key, "count": len(names), "matches_name": matches})
    return {
        "can_ntp": signals["CanNTP"], "ntp": signals["NTP"], "synchronized": signals["NTPSynchronized"],
        "kernel": host.kernel(), "services": services, "timesyncd_lists": counts,
        "server_named": bool(selected.strip()) if isinstance(selected, str) else None,
        "timed_out": timed_out, "sample_status": sample_status, "sample": sample,
    }


def collect(*, host=None) -> dict:
    """One bounded snapshot; host is an internal test seam, not a request option."""
    if host is None:
        host = _Host()
    if not host.linux:
        return {"observed_at": host.now().isoformat(), "status": "unavailable", "clock": None}

    sync = _sync(host)
    rtc = _rtc(host)
    config = {
        "locale_conf": _setting(host, "/etc/locale.conf", "LANG", _LANG),
        "default_locale": _setting(host, "/etc/default/locale", "LANG", _LANG),
        "keymap": _setting(host, "/etc/vconsole.conf", "KEYMAP", _KEYMAP),
        "layout": _setting(host, "/etc/default/keyboard", "XKBLAYOUT", _LAYOUT),
    }
    instant = host.now()
    zone, local = _zone(host, instant)
    complete = all((
        zone, local, rtc["reading"], rtc["mode"], sync["sample"], sync["services"],
        config["locale_conf"] or config["default_locale"], config["keymap"] or config["layout"],
        sync["synchronized"] is not None, sync["can_ntp"] is not None, sync["ntp"] is not None,
        sync["server_named"] is not None, len(sync["timesyncd_lists"]) == len(_SERVERS),
        sync["kernel"] is not None, not sync["timed_out"],
    ))
    return {
        "observed_at": host.now().isoformat(), "status": "ok" if complete else "partial",
        "clock": {"host_utc": instant.isoformat(), "local": local, "zone": zone,
                  "config": config, "rtc": rtc, "sync": sync},
    }
