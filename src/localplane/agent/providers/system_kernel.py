"""One bounded Linux kernel observation. No startup reads or external tools."""

from contextlib import contextmanager
from datetime import datetime, timezone
import os
from pathlib import Path
import re
import stat


_KEYS = (
    "net.ipv4.ip_forward", "net.ipv6.conf.all.forwarding",
    "net.ipv4.conf.all.rp_filter", "net.core.rmem_max", "net.core.somaxconn",
    "vm.swappiness", "vm.overcommit_memory", "fs.inotify.max_user_watches",
    "fs.file-max", "kernel.dmesg_restrict", "kernel.kptr_restrict",
)
_FLAGS = ("ro", "rw", "quiet", "debug", "nosmp", "noapic", "nomodeset", "rootwait")
_MODULES = ("overlay", "bridge", "br_netfilter", "nf_tables", "wireguard", "kvm", "xfs")
_DIRS = ("/etc/sysctl.d", "/run/sysctl.d", "/usr/local/lib/sysctl.d", "/usr/lib/sysctl.d")
_LEGACY = "/etc/sysctl.conf"
_MAX_FILES = 96
_MAX_HITS = 16


@contextmanager
def _directory(root: Path, path: str):
    """Walk below the supplied root without following directory symlinks."""
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    fd = os.open(root, flags)
    try:
        for part in path.strip("/").split("/"):
            if part:
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
        yield fd
    finally:
        os.close(fd)


def _read(root: Path, path: str, limit: int) -> str:
    directory, name = path.rsplit("/", 1)
    with _directory(root, directory) as parent:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            if not os.path.samestat(info, os.fstat(fd)):
                raise ValueError
            data = stream.read(limit + 1)
    if len(data) > limit or b"\0" in data:
        raise ValueError
    return data.decode("utf-8")


def _proc(root: Path, name: str, limit: int = 128) -> str | None:
    try:
        return _read(root, "/proc/" + name, limit).strip(" \t\r\n")
    except (OSError, ValueError):
        return None


def _number(text: str | None) -> str | None:
    # Keep counters such as fs.file-max exact in JavaScript. No base inference.
    return text if re.fullmatch(r"0|[1-9][0-9]{0,19}", text or "") else None


def _counter(root: Path, name: str) -> int | None:
    value = _number(_proc(root, "sys/kernel/" + name))
    return int(value) if value and int(value) < 2**32 else None


def _flags(text: str | None) -> list[str] | None:
    # Never tokenize inside a quoted value or report init's arguments as kernel flags.
    if (text is None or not re.fullmatch(r"[\t -~]*", text) or any(c in text for c in "'\\")
            or text.count('"') % 2 or '"--"' in text):
        return None
    words = re.split(r"[ \t]+", re.sub(r'"[^"]*"', "@", text))
    if "--" in words:
        words = words[:words.index("--")]
    return [flag for flag in _FLAGS if flag in words]


def _modules(text: str | None) -> dict | None:
    if text is None:
        return None
    names = set()
    for line in text.splitlines():
        fields = line.split()
        if (len(fields) < 6 or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", fields[0])
                or fields[4] != "Live" or fields[0] in names):
            return None
        names.add(fields[0])
    return {"count": len(names), "selected": [name for name in _MODULES if name in names]}


def _marker(root: Path) -> str:
    try:
        with _directory(root, "/run") as directory:
            try:
                info = os.stat("reboot-required", dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                return "not_seen"
            if stat.S_ISREG(info.st_mode):
                return "present"
    except OSError:
        pass
    return "unknown"


def _kernel(root: Path) -> dict:
    release = _proc(root, "sys/kernel/osrelease")
    build = _proc(root, "sys/kernel/version")
    return {
        "release": release if re.fullmatch(r"[0-9][A-Za-z0-9._+~-]{0,63}", release or "") else None,
        "build": build if re.fullmatch(r"#[A-Za-z0-9._+~:/(), -]{1,63}", build or "") else None,
        "boot_flags": _flags(_proc(root, "cmdline", 16384)),
        "modules": _modules(_proc(root, "modules", 262144)),
        "entropy_bits": _counter(root, "random/entropy_avail"),
        "taint": _counter(root, "tainted"),
        "reboot_marker": _marker(root),
    }


def _link(root: Path, path: str) -> str | None:
    directory, name = path.rsplit("/", 1)
    with _directory(root, directory) as parent:
        if stat.S_ISLNK(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
            return os.readlink(name, dir_fd=parent)
    return None


def _scan(root: Path) -> tuple[list[dict], dict[str, list[dict]], bool]:
    sources = []
    hits = {key: [] for key in _KEYS}
    complete = True
    names = set()
    entries = 0
    # A separate /lib can supply additional declarations to other loaders.
    directories = list(_DIRS)
    try:
        if _link(root, "/lib") not in ("usr/lib", "/usr/lib"):
            directories.append("/lib/sysctl.d")
    except FileNotFoundError:
        pass
    except OSError:
        directories.append("/lib/sysctl.d")
    for directory in directories:
        try:
            with _directory(root, directory) as parent, os.scandir(parent) as listing:
                for entry in listing:
                    entries += 1
                    if entries > 512 or len(sources) >= _MAX_FILES:
                        sources.append({"path": directory, "state": "limit"})
                        complete = False
                        break
                    if not entry.name.endswith(".conf"):
                        continue
                    if not re.fullmatch(r"[A-Za-z0-9_.+-]{1,91}\.conf", entry.name):
                        raise ValueError
                    path = directory + "/" + entry.name
                    state = "shadowed" if entry.name in names else "dropin"
                    names.add(entry.name)
                    sources.append({"path": path, "state": state})
            if sources and sources[-1]["state"] == "limit":
                break
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            sources.append({"path": directory, "state": "unreadable"})
            complete = False

    sources.sort(key=lambda item: item["path"].split("/")[-1])
    sources.append({"path": _LEGACY, "state": "legacy"})
    budget = 1024 * 1024
    for source in sources:
        if source["state"] not in ("dropin", "legacy"):
            continue
        path = source["path"]
        try:
            target = _link(root, path)
            if target:
                if target == "/dev/null":
                    source["state"] = "masked"
                    continue
                if path.startswith("/etc/sysctl.d/") and target in ("../sysctl.conf", _LEGACY):
                    path = _LEGACY
                    source["state"] = "linked"
                else:
                    raise ValueError
            if budget <= 1:
                source["state"] = "limit"
                complete = False
                continue
            # Reserve the full attempted read, including the oversize probe.
            # Failed reads and undecodable bytes do not refund the reservation.
            reserved = min(65537, budget)
            budget -= reserved
            text = _read(root, path, reserved - 1)
            budget += reserved - len(text.encode())
            _parse(text, source["path"], hits)
        except FileNotFoundError:
            if source["state"] == "legacy":
                sources.pop()
                break
            source["state"] = "unreadable"
            complete = False
        except (OSError, ValueError):
            source["state"] = "unreadable"
            complete = False
    return sources, hits, complete


def _parse(text: str, path: str, hits: dict[str, list[dict]]) -> None:
    for line, raw in enumerate(text.split("\n"), 1):
        if len(raw) > 4096:
            raise ValueError
        raw = raw.strip()
        if not raw or raw.startswith(("#", ";")):
            continue
        left, equal, right = raw.partition("=")
        lhs = left.removeprefix("-").strip()
        if not lhs or raw.endswith("\\") or ".." in lhs.split("/"):
            raise ValueError
        token = lhs.split()[0]
        # Match aliases conservatively; only the two canonical spellings
        # below qualify for exact comparison.
        key = re.sub(r"[./]+", ".", token).strip(".").removeprefix("proc.sys.")
        # A glob or exclusion is evidence of more complex loader semantics, not
        # a scalar assignment. Conservatively include every possible suffix.
        prefix = re.split(r"[*?\[\\]", key, maxsplit=1)[0]
        if prefix != key:
            targets = [name for name in hits if name.startswith(prefix)]
            kind = "pattern"
        else:
            targets = [key] if key in hits else []
            kind = "optional" if left.startswith("-") else "exact"
            # With mixed separators the first one decides which is literal.
            if lhs not in (key, key.replace(".", "/")):
                kind = "invalid"
            elif not equal and left.startswith("-"):
                kind = "exclusion"
        value = _number(right.strip()) if kind in ("exact", "optional") else None
        if value is None and kind in ("exact", "optional"):
            kind = "invalid"
        for name in targets:
            if len(hits[name]) >= _MAX_HITS:
                raise ValueError
            hits[name].append({"path": path, "line": line, "kind": kind, "value": value})


def _live(root: Path) -> dict[str, str | None]:
    return {key: _number(_proc(root, "sys/" + key.replace(".", "/"))) for key in _KEYS}


def _compare(live: str | None, origins: list[dict], coverage: str, changed: bool) -> str:
    if changed or coverage == "changed":
        return "changed"
    if coverage != "complete":
        return "incomplete"
    if live is None:
        return "missing"
    if not origins:
        return "runtime"
    if any(item["kind"] != "exact" or item["path"].startswith("/lib/") for item in origins):
        return "ambiguous"
    dropins = [item for item in origins if item["path"] != _LEGACY]
    if not dropins:
        return "ambiguous"
    last = dropins[-1]
    if last["path"].startswith("/run/"):
        return "generated"
    if origins[-1]["value"] != last["value"]:
        return "ambiguous"
    return "match" if last["value"] == live else "different"


def collect(*, root: Path = Path("/"), now: datetime | None = None) -> dict:
    """Called only by an explicit disposable observation worker."""
    stamp = now if now is not None else datetime.now(timezone.utc)
    kernel = _kernel(root)
    before = _scan(root)
    initial = _live(root)
    sources, hits, complete = _scan(root)
    live = _live(root)
    coverage = "complete" if complete else "incomplete"
    if before != (sources, hits, complete):
        coverage = "changed"
    rows = []
    for key, value in live.items():
        changed = initial[key] != value
        rows.append({
            "key": key, "live": value, "origins": hits[key],
            "comparison": _compare(value, hits[key], coverage, changed),
        })
    status = "complete"
    if (None in kernel.values() or kernel["reboot_marker"] == "unknown"
            or any(row["comparison"] not in ("match", "different", "runtime") for row in rows)):
        status = "partial"
    if (not any(value is not None for value in live.values()) and not any(hits.values())
            and all(value is None or value == "unknown" for value in kernel.values())):
        status = "unavailable"
    return {
        "observed_at": stamp.astimezone(timezone.utc).isoformat(timespec="seconds"),
        "status": status, "kernel": kernel, "coverage": coverage, "sources": sources, "rows": rows,
    }
