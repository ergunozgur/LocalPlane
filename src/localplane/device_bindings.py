"""One-shot Linux network and block ancestry report. No persistent device identities."""

from __future__ import annotations

import argparse
import os
import re
import stat
from collections import Counter
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import datetime, timezone
from itertools import islice
from pathlib import Path

_LIMIT = 256  # per class
_DEPTH = 48
_NAME = re.compile(r"[a-zA-Z0-9_!+.-]{1,128}")
_PCI = re.compile(r"[0-9a-f]{4,8}:[0-9a-f]{2}:[01][0-9a-f]\.[0-7]")
_USB = re.compile(r"(?:usb[0-9]+|[0-9]+-[0-9]+(?:\.[0-9]+)*)(?::[0-9]+\.[0-9]+)?")
_DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_PATH


def _directory(stack: ExitStack, parent: int | None, name: str) -> int:
    fd = os.open(name, _DIR, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def _root(stack: ExitStack, path: Path) -> int:
    path = path.absolute()
    if ".." in path.parts or len(path.parts) > 128:
        raise ValueError
    fd = _directory(stack, None, "/")
    for part in path.parts[1:]:
        fd = _directory(stack, fd, part)
    return fd


def _target(fd: int, name: str, depth: int) -> tuple[str, ...]:
    # Kernel class, subsystem and driver links go up to the sysfs root and
    # straight down. Interpret that grammar; never ask the VFS to follow a link.
    parts = os.readlink(name, dir_fd=fd).split("/")
    tail = parts[depth:]
    if (parts[:depth] != [".."] * depth or not 1 <= len(tail) <= _DEPTH
            or any(p in {"", ".", ".."} or len(p) > 255 for p in tail)):
        raise ValueError
    return tuple(tail)


def _number(fd: int, name: str, pattern: str) -> str:
    """Only single, short, allowlisted numeric attributes; no uevents or descriptors."""
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError
    attr = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    try:
        if not os.path.samestat(info, os.fstat(attr)):
            raise ValueError
        raw = os.read(attr, 65)
    finally:
        os.close(attr)
    value = raw.decode("ascii").removesuffix("\n")
    if len(raw) > 64 or not re.fullmatch(pattern, value):
        raise ValueError
    return value


def _optional(fd: int, name: str, pattern: str) -> str:
    try:
        return _number(fd, name, pattern)
    except (OSError, ValueError):
        return "unknown"


def _identity(fd: int, kind: str) -> str:
    try:
        if kind == "net":
            value = _number(fd, "ifindex", r"[1-9][0-9]{0,9}")
            return value if int(value) < 2**31 else "invalid"
        value = _number(fd, "dev", r"[1-9][0-9]{0,3}:(?:0|[1-9][0-9]{0,6})")
        major, minor = map(int, value.split(":"))
        if major < 2**12 and minor < 2**20:
            return value
    except FileNotFoundError:
        return "missing"
    except OSError:
        return "unreadable"
    except ValueError:
        pass
    return "invalid"


def _driver(fd: int, depth: int, bus: str, root: int) -> str:
    try:
        target = _target(fd, "driver", depth)
        if (len(target) == 4 and target[:3] == ("bus", bus, "drivers")
                and _NAME.fullmatch(target[-1])):
            with ExitStack() as stack:
                for part in target:
                    root = _directory(stack, root, part)
            return target[-1]
    except (OSError, ValueError):
        pass
    return "unknown"


@dataclass(frozen=True)
class _Parent:
    label: str
    fields: dict[str, str]


def _hardware(root: int, fd: int, depth: int, bus: str, name: str) -> _Parent:
    if not (_PCI if bus == "pci" else _USB).fullmatch(name):
        raise ValueError
    fields = {"driver": _driver(fd, depth, bus, root)}
    if bus == "pci":
        for key in ("vendor", "device"):
            fields[key] = _optional(fd, key, r"0x[0-9a-fA-F]{4}")
        return _Parent(f"PCI function {name}", fields)
    if ":" in name:
        return _Parent(f"USB interface {name}", fields)
    fields["vendor"] = _optional(fd, "idVendor", r"[0-9a-fA-F]{4}")
    fields["product"] = _optional(fd, "idProduct", r"[0-9a-fA-F]{4}")
    if name.startswith("usb"):
        return _Parent(f"USB root hub {name}", fields)
    speed = _optional(fd, "speed", r"[1-9][0-9]{0,6}(?:\.[0-9]{1,3})?")
    fields["upstream USB connection"] = "unknown" if speed == "unknown" else f"{speed} Mb/s"
    return _Parent(f"USB device {name}", fields)


@dataclass(frozen=True)
class _Sample:
    path: tuple[str, ...]
    nodes: tuple[tuple[int, int], ...]
    identity: str
    parents: dict[int, _Parent]
    gap: str


def _snapshot(stack: ExitStack, root: int, kind: str, name: str) -> _Sample:
    classes = _directory(stack, root, "class")
    index = _directory(stack, classes, kind)
    link = os.stat(name, dir_fd=index, follow_symlinks=False)
    path = _target(index, name, 2)
    if len(path) < 3 or path[0] != "devices" or path[-1] != name:
        raise ValueError

    fds = [root]
    nodes = [(link.st_dev, link.st_ino)]
    for part in path:
        fd = _directory(stack, fds[-1], part)
        info = os.fstat(fd)
        nodes.append((info.st_dev, info.st_ino))
        fds.append(fd)

    endpoint = fds[-1]
    if _target(endpoint, "subsystem", len(path)) != ("class", kind):
        raise ValueError
    identity = _identity(endpoint, kind)
    parents = {}
    other_bus = False
    partial = False
    for depth in range(len(path) - 1, 1, -1):
        fd = fds[depth]
        try:
            subsystem = _target(fd, "subsystem", depth)
        except FileNotFoundError:
            continue  # glue directory, e.g. net/ or block/
        except (OSError, ValueError):
            partial = True
            continue
        if len(subsystem) != 2 or subsystem[0] not in {"bus", "class"}:
            partial = True
            continue
        if subsystem[0] == "class":
            continue
        try:
            with ExitStack() as check:
                _directory(check, _directory(check, root, "bus"), subsystem[1])
            if subsystem[1] in {"usb", "pci"}:
                parents[depth] = _hardware(root, fd, depth, subsystem[1], path[depth - 1])
            else:
                other_bus = True
        except (ValueError, OSError):
            partial = True

    gap = ""
    if partial:
        gap = "unknown (incomplete parent evidence)"
    elif not parents:
        if path[1] == "virtual":
            gap = "unsupported (virtual path; no PCI/USB ancestry shown)"
        elif other_bus:
            gap = "unsupported (other bus; no PCI/USB ancestry shown)"
        else:
            gap = "unknown (no verified PCI/USB parent)"

    # Check the namespace again after reading attributes, including each
    # intermediate directory. A port, BDF, name or device number can be reused.
    if _identity(endpoint, kind) != identity:
        raise ValueError
    for parent, part, child in zip(fds[:-1], path, fds[1:], strict=True):
        current = os.stat(part, dir_fd=parent, follow_symlinks=False)
        if not os.path.samestat(current, os.fstat(child)):
            raise ValueError
    for parent, part, child in ((root, "class", classes), (classes, kind, index)):
        if not os.path.samestat(os.stat(part, dir_fd=parent, follow_symlinks=False), os.fstat(child)):
            raise ValueError
    if not os.path.samestat(link, os.stat(name, dir_fd=index, follow_symlinks=False)):
        raise ValueError
    return _Sample(path, tuple(nodes), identity, parents, gap)


@dataclass(frozen=True)
class _Observation:
    identity: str
    ancestors: list[str]


def _agree(first: _Sample, second: _Sample) -> _Observation | None:
    if (first.path != second.path or first.nodes != second.nodes
            or first.identity != second.identity):
        return None
    # At equal paths and pinned nodes, depth identifies the same directory.
    # Require agreement separately for each subsystem and optional attribute.
    changing = first.parents.keys() != second.parents.keys() or first.gap != second.gap
    lines = []
    for depth, parent in first.parents.items():
        other = second.parents.get(depth)
        if other is None or parent.label != other.label:
            changing = True
            continue
        fields = [parent.label]
        for key, value in parent.fields.items():
            stable = value if value == other.fields.get(key) else "unknown"
            fields.append(f"{key}={stable}")
        lines.append("  ".join(fields))
    if changing:
        lines.append("unknown (changing parent evidence; resample)")
    elif first.gap:
        lines.append(first.gap)
    return _Observation(first.identity, lines)


def _observe(root: int, kind: str, name: str) -> _Observation | None:
    try:
        with ExitStack() as stack:
            # Keep the first objects pinned through the independent second walk.
            first = _snapshot(stack, root, kind, name)
            return _agree(first, _snapshot(stack, root, kind, name))
    except (OSError, ValueError):
        pass
    return None


def _rows(root: int, kind: str) -> list[str]:
    label = "ifindex" if kind == "net" else "dev"
    try:
        with ExitStack() as stack:
            classes = _directory(stack, root, "class")
            index = os.open(kind, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=classes)
            stack.callback(os.close, index)
            with os.scandir(index) as entries:
                names = [entry.name for entry in islice(entries, _LIMIT + 1)]
    except FileNotFoundError:
        return [f"{kind}: unknown (class missing)"]
    except OSError:
        return [f"{kind}: unknown (class unreadable)"]
    if not names:
        return [f"{kind}: no entries observed"]

    rows = []
    if len(names) > _LIMIT:
        rows.append(f"{kind}: partial (first {_LIMIT} entries only)")
    samples = {}
    for name in sorted(names[:_LIMIT]):
        if not _NAME.fullmatch(name):
            rows.append(f"{kind}: unknown (unrecognized name)")
            continue
        samples[name] = _observe(root, kind, name)
    counts = Counter(s.identity for s in samples.values() if s)
    for name, sample in samples.items():
        prefix = f"{kind} {name}"
        if sample is None:
            rows.append(f"{prefix}: unknown (changed, unreadable or invalid; resample)")
        elif sample.identity in {"missing", "invalid", "unreadable"}:
            rows.append(f"{prefix}: {label}=unknown ({sample.identity}; no binding)")
        elif counts[sample.identity] != 1:
            rows.append(f"{prefix}: {label}=unknown (ambiguous; no binding)")
        else:
            rows.append(f"{prefix}  {label}={sample.identity}")
            rows.extend(f"  {ancestor}" for ancestor in sample.ancestors)
    return rows


def report(sysfs: Path) -> str:
    started = datetime.now(timezone.utc).isoformat(timespec="seconds")
    source = "/sys" if sysfs == Path("/sys") else "alternate root"
    rows = [
        f"Linux sysfs | read-only scan started {started} | {source}",
        "Per-device samples; observed PCI/PCIe and USB ancestors, nearest first.",
        "USB connection is not Ethernet speed or throughput.",
    ]
    with ExitStack() as stack:
        try:
            root = _root(stack, sysfs)
        except (OSError, ValueError):
            return "\n".join([*rows, "unknown (sysfs root unavailable)"])
        for bus in ("pci", "usb"):
            try:
                with ExitStack() as check:
                    _directory(check, _directory(check, root, "bus"), bus)
                state = "visible"
            except FileNotFoundError:
                state = "not exposed"
            except OSError:
                state = "unknown (unreadable)"
            rows.append(f"bus/{bus}: {state}")
        for kind in ("net", "block"):
            rows.extend(_rows(root, kind))
    return "\n".join(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description="Trace Linux interfaces and block devices to PCI/USB parents.")
    parser.add_argument("--sysfs", type=Path, default=Path("/sys"), help="sysfs root (default: /sys)")
    args = parser.parse_args()
    print(report(args.sysfs))


if __name__ == "__main__":
    main()
