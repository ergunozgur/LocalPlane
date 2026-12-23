"""One-shot Linux mount → block graph. No path lookup on the mounted filesystem."""

from __future__ import annotations

import argparse
import os
import re
import stat
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import datetime, timezone
from itertools import islice
from pathlib import Path
from time import CLOCK_BOOTTIME, clock_gettime

from localplane import device_bindings as bindings
from localplane.agent.providers.storage_worker import (
    METADATA_BYTES, SUPPORTED, EvidenceError, Mount, parse_mountinfo,
)

_BLOCKS = 16
_LEGS = 16
_SECONDS = 5
_UINT = r"(?:0|[1-9][0-9]{0,19})"
_Path = tuple[str, ...]


def _now() -> float:
    return clock_gettime(CLOCK_BOOTTIME)  # includes Linux suspend time


def _key(info: os.stat_result) -> tuple[int, int]:
    return info.st_dev, info.st_ino


def _descend(stack: ExitStack, fd: int, path: _Path) -> int:
    for part in path:
        fd = bindings._directory(stack, fd, part)
    return fd


@dataclass(frozen=True)
class _Scope:
    namespace: str
    table: bytes
    roots: tuple[tuple[int, int], ...]


def _thread(stack: ExitStack, procfs: Path) -> int:
    # The procfs-visible IDs can differ from getpid() in a PID namespace.
    root = bindings._root(stack, procfs)
    target = os.readlink("thread-self", dir_fd=root)
    if not re.fullmatch(r"[1-9][0-9]{0,9}/task/[1-9][0-9]{0,9}", target):
        raise ValueError
    return _descend(stack, root, tuple(target.split("/")))


def _scope(stack: ExitStack, mountinfo: Path | None) -> _Scope:
    if mountinfo is None:
        proc = _thread(stack, Path("/proc"))
        name = "mountinfo"
    else:
        proc = bindings._root(stack, mountinfo.parent)
        name = mountinfo.name
    ns = bindings._directory(stack, proc, "ns")
    namespace = os.readlink("mnt", dir_fd=ns)
    if not re.fullmatch(r"mnt:\[[1-9][0-9]{0,9}\]", namespace):
        raise ValueError
    if name in {"", ".", ".."}:
        raise ValueError
    info = os.stat(name, dir_fd=proc, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=proc)
    with os.fdopen(fd, "rb") as stream:
        if not os.path.samestat(info, os.fstat(fd)):
            raise ValueError
        data = stream.read(METADATA_BYTES + 1)
    if len(data) > METADATA_BYTES or namespace != os.readlink("mnt", dir_fd=ns):
        raise ValueError
    keys = tuple(_key(os.fstat(f)) for f in (proc, ns)) + (_key(info),)
    return _Scope(namespace, data, keys)


def _select(data: bytes, mount_id: int, device: str) -> tuple[Mount, str | None]:
    mounts = parse_mountinfo(data)
    if len(mounts) != data.count(b"\n"):
        raise ValueError
    # Never use masked sysfs branches in the live view. A mount row itself
    # can still be reported without any usable backing evidence.
    roots = [m for m in mounts if m.path == "/sys"]
    sys_device = None
    if (len(roots) == 1 and roots[0].filesystem == "sysfs" and roots[0].root == "/"
            and not any(m.path.startswith("/sys/") and m.path.split("/", 3)[2]
                        in {"dev", "devices", "class", "bus"} for m in mounts)):
        sys_device = roots[0].device
    for mount in mounts:
        if mount.mount_id == mount_id and mount.device == device:
            return mount, sys_device
    raise ValueError


def _relative(path: _Path, fd: int, name: str) -> _Path:
    """Interpret a relative link without following it, including shared prefixes."""
    parts = os.readlink(name, dir_fd=fd).split("/")
    base = list(path)
    while parts and parts[0] == ".." and base:
        base.pop()
        parts.pop(0)
    target = (*base, *parts)
    if (not 3 <= len(target) <= bindings._DEPTH or target[0] != "devices"
            or any(p in {"", ".", ".."} for p in parts)):
        raise ValueError
    return target


def _entries(fd: int, limit: int) -> list[str]:
    # O_PATH descriptors cannot be enumerated.
    directory = os.open(".", os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=fd)
    try:
        with os.scandir(directory) as entries:
            return sorted(entry.name for entry in islice(entries, limit + 1))
    finally:
        os.close(directory)


def _optional_number(fd: int, name: str) -> int | None:
    value = bindings._optional(fd, name, _UINT)
    if value == "unknown" or int(value) >= 2**64:
        return None
    return int(value)


def _raid(fd: int) -> tuple[int | None, int | None]:
    try:
        with ExitStack() as stack:
            md = bindings._directory(stack, fd, "md")
            return _optional_number(md, "degraded"), _optional_number(md, "raid_disks")
    except OSError:
        return None, None


@dataclass(frozen=True)
class _Temperature:
    sensor: tuple[int, int]
    channel: str
    evidence: str


def _temperature(controller: int, path: _Path) -> _Temperature | None:
    """Only the Composite channel of the namespace's own NVMe controller."""
    try:
        with ExitStack() as stack:
            if bindings._target(controller, "subsystem", len(path)) != ("class", "nvme"):
                return None
            names = _entries(controller, 128)
            if len(names) > 128:
                return None
            sensors = [n for n in names if re.fullmatch(r"hwmon[0-9]+", n)]
            if len(sensors) != 1:
                return None
            sensor = bindings._directory(stack, controller, sensors[0])
            if (bindings._target(sensor, "subsystem", len(path) + 1) != ("class", "hwmon")
                    or _relative((*path, sensors[0]), sensor, "device") != path
                    or bindings._optional(sensor, "name", "nvme") != "nvme"):
                return None
            fields = _entries(sensor, 128)
            if len(fields) > 128:
                return None
            channels = [n.removesuffix("_label") for n in fields
                        if re.fullmatch(r"temp[0-9]+_label", n)
                        and bindings._optional(sensor, n, "Composite") == "Composite"]
            if len(channels) != 1:
                return None
            channel = channels[0]
            identity = _key(os.fstat(sensor))
            if (channel + "_fault" in fields
                    and bindings._number(sensor, channel + "_fault", "[01]") == "1"):
                return _Temperature(identity, channel, "temperature=unknown (NVMe Composite sensor fault=1)")
            if (channel + "_enable" in fields
                    and bindings._number(sensor, channel + "_enable", "[01]") == "0"):
                return _Temperature(identity, channel, "temperature=unknown (NVMe Composite sensor disabled)")
            value = int(bindings._number(sensor, channel + "_input", r"-?[0-9]{1,6}"))
            if value <= -273150:
                return None
            return _Temperature(identity, channel, f"NVMe controller Composite={value / 1000:g} °C")
    except (OSError, ValueError):
        return None


@dataclass(frozen=True)
class _Block:
    prefix: str
    sample: bindings._Sample
    link: tuple[int, int]
    sequence: int | None
    partition: int | None
    sectors: int | None
    raid: tuple[int | None, int | None]
    temperature: _Temperature | None

    def render(self, other: _Block) -> list[str]:
        agreed = bindings._agree(self.sample, other.sample)
        if (not agreed or self.prefix != other.prefix or self.link != other.link
                or self.sequence != other.sequence or self.partition != other.partition):
            raise ValueError
        kind = f"partition {self.partition}" if self.partition else "block"
        size = "unknown"
        if self.sectors is not None and self.sectors == other.sectors:
            size = f"{self.sectors * 512} B"
        label = f"{kind} {self.sample.path[-1]} dev={agreed.identity} size={size}"
        if self.partition:
            return [self.prefix + label]
        if self.sequence is not None:
            label += f" diskseq={self.sequence}"
        if self.raid == other.raid and self.raid != (None, None):
            degraded, disks = self.raid
            label += f" md/degraded={degraded if degraded is not None else 'unknown'}"
            label += f" md/raid_disks={disks if disks is not None else 'unknown'}"
        if self.temperature is not None and self.temperature == other.temperature:
            label += f" {self.temperature.evidence}"
        elif self.temperature != other.temperature:
            label += " temperature=unknown (changing sensor evidence)"
        else:
            label += " temperature=unknown (no verified reading)"
        indent = " " * len(self.prefix)
        return [self.prefix + label, *(indent + line for line in agreed.ancestors)]


class _Walk:
    def __init__(self, stack: ExitStack, root: int, deadline: float):
        self.stack = stack
        self.root = root
        self.deadline = deadline
        self.rows: list[_Block | str] = []
        self.seen: set[str] = set()
        self.attempts = 0

    def visit(self, prefix: str, device: str, expected: _Path | None = None) -> None:
        if self.attempts >= _BLOCKS or _now() > self.deadline:
            self.rows.append(prefix + "unknown (traversal limit)")
            return
        self.attempts += 1
        try:
            with ExitStack() as local:
                if expected:
                    child = _descend(local, self.root, expected)
                    device = bindings._identity(child, "block")
                if not re.fullmatch(r"[1-9][0-9]{0,3}:[0-9]{1,7}", device):
                    raise ValueError
                index = _descend(local, self.root, ("dev", "block"))
                link = os.stat(device, dir_fd=index, follow_symlinks=False)
                path = bindings._target(index, device, 2)
                if not bindings._NAME.fullmatch(path[-1]) or (expected and path != expected):
                    raise ValueError
                if device in self.seen:
                    self.rows.append(prefix + f"dev={device} (shared or cyclic; not expanded again)")
                    return
                # Reuse the standalone reader's class/block check, pinned ancestry
                # and PCI/USB subsystem evidence, not its separately timed report.
                sample = bindings._snapshot(self.stack, self.root, "block", path[-1])
                if sample.path != path or sample.identity != device:
                    raise ValueError
                parent = _descend(local, self.root, path[:-1])
                fd = bindings._directory(local, parent, path[-1])
                if _key(os.fstat(fd)) != sample.nodes[-1]:
                    raise ValueError
                try:
                    partition = int(bindings._number(fd, "partition", r"[1-9][0-9]{0,9}"))
                except FileNotFoundError:
                    partition = None
                    try:
                        subsystem = bindings._target(parent, "subsystem", len(path) - 1)
                    except FileNotFoundError:
                        subsystem = None
                    if subsystem == ("class", "block"):
                        raise ValueError  # nested block with no verified partition number
                self.seen.add(device)
                self.rows.append(_Block(
                    prefix, sample, _key(link), _optional_number(fd, "diskseq"),
                    partition, _optional_number(fd, "size"), _raid(fd),
                    None if partition else _temperature(parent, path[:-1]),
                ))
                indent = " " * len(prefix)
                if partition:
                    self.visit(indent + "parent → ", "", path[:-1])
                else:
                    self._legs(indent, path, fd)
        except (OSError, ValueError):
            self.rows.append(prefix + "unknown (missing, unreadable or conflicting block evidence)")

    def _legs(self, indent: str, path: _Path, fd: int) -> None:
        try:
            with ExitStack() as local:
                slaves = bindings._directory(local, fd, "slaves")
                names = _entries(slaves, _LEGS)
                if not names:
                    self.rows.append(indent + "No lower links exposed; physical backing not proven.")
                for name in names[:_LEGS]:
                    try:
                        if not bindings._NAME.fullmatch(name):
                            raise ValueError
                        target = _relative((*path, "slaves"), slaves, name)
                        if target[-1] != name:
                            raise ValueError
                        self.visit(indent + "leg → ", "", target)
                    except (OSError, ValueError):
                        self.rows.append(indent + "leg → unknown (invalid or unreadable link)")
                if len(names) > _LEGS:
                    self.rows.append(indent + "unknown (additional legs beyond limit)")
        except OSError:
            self.rows.append(indent + "Lower links unknown (slaves unavailable)")


def _render(first: _Walk, second: _Walk) -> list[str]:
    rows = []
    for a, b in zip(first.rows, second.rows, strict=True):
        if isinstance(a, _Block) and isinstance(b, _Block):
            rows.extend(a.render(b))
        elif isinstance(a, str) and a == b:
            rows.append(a)
        else:
            raise ValueError
    return rows


def _sys_root(stack: ExitStack, sysfs: Path | None, sys_device: str | None) -> int | None:
    if sysfs is None and sys_device is None:
        return None
    try:
        root = bindings._root(stack, sysfs if sysfs is not None else Path("/sys"))
        dev = os.fstat(root).st_dev
        if sysfs is None and f"{os.major(dev)}:{os.minor(dev)}" != sys_device:
            return None
        return root
    except (OSError, ValueError):
        return None


def report(mount_id: int, device: str, *, mountinfo: Path | None = None,
           sysfs: Path | None = None) -> str:
    if (mountinfo is None) != (sysfs is None):
        raise ValueError("Supply both alternate inputs together")
    deadline = _now() + _SECONDS
    source = ("current thread" if mountinfo is None
              else "alternate inputs; capture time unverified; namespace supplied by fixture")
    started = datetime.now(timezone.utc).isoformat(timespec="seconds")
    header = f"Linux mountinfo + sysfs | read-only scan started {started} | {source}"
    try:
        with ExitStack() as stack:
            scope = _scope(stack, mountinfo)
            mount, sys_device = _select(scope.table, mount_id, device)
            selected = (f"{scope.namespace} mount={mount_id} dev={device} {mount.filesystem} "
                        f"point={ascii(mount.path)} root={ascii(mount.root)}")
            if mount.filesystem not in SUPPORTED:
                rows = ["Backing unknown (unsupported filesystem; only ext4/xfs traced)"]
            elif (root := _sys_root(stack, sysfs, sys_device)) is None:
                rows = ["Backing unknown (sysfs unavailable, masked or unverified)"]
            else:
                first = _Walk(stack, root, deadline)
                first.visit("→ ", device)
                if _scope(stack, mountinfo) != scope:
                    raise ValueError
                current = _sys_root(stack, sysfs, sys_device)
                if current is None or not os.path.samestat(os.fstat(root), os.fstat(current)):
                    raise ValueError
                second = _Walk(stack, current, deadline)
                second.visit("→ ", device)
                rows = _render(first, second)
                final = _sys_root(stack, sysfs, sys_device)
                if final is None or not os.path.samestat(os.fstat(root), os.fstat(final)):
                    raise ValueError
            if _scope(stack, mountinfo) != scope or _now() > deadline:
                raise ValueError
            return "\n".join([header, selected,
                              "Sample only; health unknown. Links may be partial, not unique disks.",
                              *rows])
    except (OSError, ValueError, EvidenceError):
        return header + "\nTopology unknown (selection or evidence missing, changed, expired or invalid; resample)"


def main() -> None:
    parser = argparse.ArgumentParser(description="Trace a current Linux mountinfo row to block ancestry.")
    parser.add_argument("mount_id", type=int)
    parser.add_argument("device", help="expected major:minor")
    parser.add_argument("--mountinfo", type=Path, help="alternate mountinfo with adjacent ns/mnt")
    parser.add_argument("--sysfs", type=Path, help="matching alternate sysfs root")
    args = parser.parse_args()
    if (args.mountinfo is None) != (args.sysfs is None):
        parser.error("Supply both alternate inputs together")
    print(report(**vars(args)))


if __name__ == "__main__":
    main()
