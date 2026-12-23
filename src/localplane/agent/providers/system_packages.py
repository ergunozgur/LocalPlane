"""Passive dpkg and APT evidence. No package manager, config interpreter or solver."""

from __future__ import annotations

import os
import re
import stat
from contextlib import contextmanager
from datetime import datetime, timezone
from itertools import islice
from pathlib import Path

from .system_packages_codec import UnsupportedCodec, decode

_MIB = 1024 * 1024
_LISTS = "var/lib/apt/lists"
_STATUS = "var/lib/dpkg/status"
_ROWS = 256
_NAME = re.compile(r"[a-z0-9][a-z0-9+.-]{1,127}")
_ARCH = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")
_INDEX = re.compile(
    r".+_dists_([a-z0-9][a-z0-9.-]{0,39})_([a-z0-9][a-z0-9.-]{0,23})"
    r"_binary-([a-z0-9][a-z0-9-]{0,31})_Packages(\.[a-z0-9]+)?"
)


@contextmanager
def _directory(root: Path, relative: str):
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    fd = os.open(root, flags)
    try:
        for part in relative.split("/"):
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


class _ReadFailure(OSError):
    """The file passed preflight, so a failed read may have used its allowance."""


def _file(root: Path, path: str, limit: int | None = None):
    """Stat only for markers. Refuse links, special files, oversized or changing data."""
    directory, name = path.rsplit("/", 1)
    with _directory(root, directory) as parent:
        before = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode):
            raise OSError("not regular")
        if limit is None:
            return b"", before.st_mtime
        if before.st_size > limit:
            raise OverflowError
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_NOCTTY,
                     dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            if os.fstat(fd) != before:
                raise OSError("replaced")
            try:
                data = stream.read(before.st_size)
                after = os.stat(name, dir_fd=parent, follow_symlinks=False)
            except OSError as exc:
                raise _ReadFailure from exc
            if (len(data) != before.st_size or after.st_size != before.st_size
                    or after.st_ino != before.st_ino or after.st_dev != before.st_dev
                    or after.st_ctime_ns != before.st_ctime_ns
                    or after.st_mtime_ns != before.st_mtime_ns):
                raise _ReadFailure("changed")
            return data, after.st_mtime


def _parts(version: str) -> tuple[int, str, str]:
    # Debian Policy 5.6.12: the first colon and *last* hyphen are separators.
    epoch, colon, rest = version.partition(":")
    if not colon:
        epoch, rest = "0", version
    upstream, dash, revision = rest.rpartition("-")
    if not dash:
        upstream, revision = rest, "0"
    if (len(version) > 128 or not re.fullmatch(r"[0-9]{1,10}", epoch)
            or int(epoch) > 2147483647
            or not re.fullmatch(r"[0-9][0-9a-zA-Z.+:~-]*", upstream)
            or not re.fullmatch(r"[0-9a-zA-Z.+~]+", revision)):
        raise ValueError
    return int(epoch), upstream, revision


def _compare(left: str, right: str) -> int:
    """Alternating modified lexical and numeric runs, not string or semver order."""
    def weight(char: str) -> int:
        if not char or char.isdigit():
            return 0
        if char == "~":
            return -1
        return ord(char) + (0 if char.isalpha() else 256)

    le, lu, lr = _parts(left)
    re_, ru, rr = _parts(right)
    if le != re_:
        return le - re_
    for a, b in ((lu, ru), (lr, rr)):
        while a or b:
            while (a and not a[0].isdigit()) or (b and not b[0].isdigit()):
                delta = weight(a[:1]) - weight(b[:1])
                if delta:
                    return delta
                a, b = a[1:], b[1:]
            at, bt = a.lstrip("0123456789"), b.lstrip("0123456789")
            delta = int(a[:len(a)-len(at)] or "0") - int(b[:len(b)-len(bt)] or "0")
            if delta:
                return delta
            a, b = at, bt
    return 0


_FIELDS = re.compile(rb"^(Package|Architecture|Version|Status):[ \t]*([^\n]*)", re.M | re.I)


def _records(data: bytes | bytearray, issues: set[str], *, status: bool, limit: int):
    """Consume complete control paragraphs, projecting only the identity and state."""
    start = 0
    for _ in range(limit):
        if start >= len(data):
            return
        end = data.find(b"\n\n", start)
        if end == -1:
            end = len(data)
        size = end - start
        block = data[start:end] if size <= 256 * 1024 else b""
        start = end + 2
        try:
            if not block or b"\0" in block:
                raise ValueError
            fields = {}
            for match in _FIELDS.finditer(block):
                key = match[1].lower()
                if key in fields or block[match.end()+1:match.end()+2] in (b" ", b"\t"):
                    raise ValueError
                fields[key] = match[2].decode("ascii").strip(" \t")
            held = False
            if status:
                selection, error, state = fields[b"status"].split()
                if state in ("config-files", "not-installed"):
                    continue
                if (state != "installed" or error != "ok"
                        or selection not in ("hold", "install", "deinstall", "purge")):
                    raise ValueError
                held = selection == "hold"
            name, arch = fields[b"package"], fields[b"architecture"]
            if not _NAME.fullmatch(name) or not _ARCH.fullmatch(arch):
                raise ValueError
            version = fields[b"version"]
            _parts(version)
            yield (name, arch), version, held
        except (KeyError, ValueError):
            issues.add("status_records" if status else "index_records")
    if start < len(data):
        issues.add("input_limit")


def _installed(root: Path, issues: set[str]):
    packages = {}
    duplicates = set()
    try:
        data, _ = _file(root, _STATUS, 16 * _MIB)
    except OverflowError:
        issues.add("input_limit")
        issues.add("status")
        return packages
    except OSError:
        issues.add("status")
        return packages
    for key, installed, held in _records(data, issues, status=True, limit=20000):
        if key in packages:
            duplicates.add(key)
            issues.add("status_records")
        packages[key] = dict(name=key[0], architecture=key[1], installed=installed,
                             held=held, candidate=None, origin=None, comparison="unknown")
    for key in duplicates:
        del packages[key]
    return packages


def _indexes(root: Path, packages: dict, issues: set[str]) -> list[float]:
    times: list[float] = []
    try:
        with _directory(root, _LISTS) as fd, os.scandir(fd) as entries:
            names = [entry.name for entry in islice(entries, 513)]
    except OSError:
        issues.add("indexes")
        return times
    if len(names) > 512:
        issues.add("input_limit")
    indexes = sorted(name for name in names[:512] if "_Packages" in name)
    if len(indexes) > 48:
        issues.add("input_limit")
    budget = decoded = 128 * _MIB
    for name in indexes[:48]:
        match = _INDEX.fullmatch(name)
        if not match:
            issues.add("index_format")
            continue
        suite, component, binary, extension = match.groups()
        if extension not in (None, ".lz4", ".xz", ".gz"):
            issues.add("index_format")
            continue
        # Don't return repository URIs, filenames or package-supplied Origin fields.
        origin = f"{suite}/{component}"
        allowance = min(decoded, 64 * _MIB)
        read_limit = min(budget, 32 * _MIB if extension else allowance)
        if not read_limit or not allowance:
            issues.add("input_limit")
            break
        try:
            data, mtime = _file(root, f"{_LISTS}/{name}", read_limit)
        except OSError as error:
            if isinstance(error, _ReadFailure):
                budget -= read_limit
            issues.add("indexes")
            continue
        except OverflowError:
            issues.add("input_limit")
            continue
        budget -= len(data)
        if extension:
            try:
                data = decode(data, extension, allowance)
            except UnsupportedCodec:
                issues.add("lz4_unavailable" if extension == ".lz4" else "index_format")
                continue
            except (ValueError, OverflowError) as error:
                # Even a failed stream could have expanded to its full allowance.
                decoded -= allowance
                issues.add("input_limit" if isinstance(error, OverflowError) else "index_corrupt")
                continue
        decoded -= len(data)
        if not data:
            issues.add("index_records")
            continue
        times.append(mtime)
        for key, version, _ in _records(data, issues, status=False, limit=100000):
            if key[1] not in ("all", binary):
                issues.add("index_records")
                continue
            row = packages.get(key)
            if not row:
                continue
            current = row["candidate"]
            order = 1 if current is None else _compare(version, current)
            if order > 0:
                row.update(candidate=version, origin=origin)
                delta = _compare(version, row["installed"])
                row["comparison"] = "newer" if delta > 0 else "older" if delta < 0 else "same"
            elif order == 0 and row["origin"] != origin:
                row["origin"] = None
    if not times:
        issues.add("indexes")
    return times


def _stamp(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat(timespec="seconds")


def _policy(root: Path) -> int | None:
    # Report a literal fragment only. Even a well-formed setting can be overridden.
    try:
        data, _ = _file(root, "etc/apt/apt.conf.d/20auto-upgrades", 4096)
    except (OSError, OverflowError):
        return None
    values = []
    for raw in data.splitlines():
        line = raw.strip()
        if not line or line.startswith(b"//"):
            continue
        match = re.fullmatch(rb'APT::Periodic::(Unattended-Upgrade|Update-Package-Lists)\s+"([0-9]{1,3})";', line)
        if not match:
            return None
        if match[1] == b"Unattended-Upgrade":
            values.append(int(match[2]))
    return values[0] if len(values) == 1 else None


def collect(*, root: Path = Path("/"), now: datetime | None = None) -> dict:
    """Observe once in the bounded worker. ``root`` and ``now`` are test seams only."""
    observed = (now or datetime.now(timezone.utc)).timestamp()
    issues: set[str] = set()
    packages = _installed(root, issues)
    times = _indexes(root, packages, issues) if packages else []
    age = None
    if times and min(times) > 0 and max(times) <= observed:
        age = int(observed - min(times))
    try:
        _, stamp = _file(root, "var/lib/apt/periodic/upgrade-stamp")
        last = _stamp(stamp) if 0 < stamp <= observed else None
    except OSError:
        last = None
    try:
        _file(root, "run/reboot-required")
        reboot = "present"
    except FileNotFoundError:
        reboot = "not_seen"
    except OSError:
        reboot = "unknown"
    rows = sorted(packages.values(), key=lambda row: (
        not row["held"], row["comparison"] != "newer", row["name"], row["architecture"],
    ))
    return {
        "observed_at": _stamp(observed),
        "status": "partial" if rows else "unavailable",
        "issues": sorted(issues),
        "advisories": "unknown",
        "index_count": len(times),
        "oldest_index_age_seconds": age,
        "unattended_interval_days": _policy(root),
        "upgrade_stamp": last,
        "reboot_marker": reboot,
        "installed_count": len(rows),
        "held_count": sum(row["held"] for row in rows),
        "compared_count": sum(row["candidate"] is not None for row in rows),
        "available_count": sum(not row["held"] and row["comparison"] == "newer" for row in rows),
        "truncated": len(rows) > _ROWS or "input_limit" in issues,
        "rows": rows[:_ROWS],
    }
