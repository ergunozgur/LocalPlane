"""Metadata only. No target root, source pathname, namespace entry or process list."""

from contextlib import ExitStack
import os
import re
import select

from localplane.agent.providers.storage_worker import (
    EvidenceError, KernelEvidence, Mount, SUPPORTED, counters, parse_mountinfo,
)


class Gap(Exception):
    pass


def require(condition, reason="generation_changed"):
    if not condition:
        raise Gap(reason)


def components(path):
    parts = path.split("/")[1:]
    require(path.startswith("/") and len(path) <= 4096 and parts
            and all(part not in ("", ".", "..") for part in parts)
            and not re.search(r"[\x00-\x1f]", path), "ambiguous_mount")
    return parts


def visible(table: list[Mount], destination: str) -> Mount:
    """Require one unstacked chain all the way from the visible root."""
    parts = components(destination)
    parent = None
    for depth in range(len(parts) + 1):
        prefix = "/" + "/".join(parts[:depth])
        rows = [row for row in table if row.path == prefix]
        if not rows:
            require(depth not in (0, len(parts)), "ambiguous_mount")
            continue
        require(len(rows) == 1, "ambiguous_mount")
        row = rows[0]
        if parent is None:
            require(not any(m.mount_id == row.parent_id for m in table), "ambiguous_mount")
        else:
            require(row.parent_id == parent.mount_id, "ambiguous_mount")
        parent = row
    return parent


def match_filesystem(target: Mount, table: list[Mount]) -> Mount:
    require(target.filesystem in SUPPORTED and not target.device.startswith("0:"),
            "unsupported_filesystem")
    # mountinfo does not identify a regular file bind. A filesystem root is a
    # directory; a subpath cannot be proven to be one by inspecting Docker Source.
    require(target.root == "/", "directory_unproven")
    matches = [row for row in table if row.device == target.device
               and row.filesystem == target.filesystem and row.root == "/"]
    require(matches, "sample_unavailable")
    return min(matches, key=lambda row: len(row.path))


def check_pid_view(info: str, pid: int):
    # fdinfo is rendered in the PID view of the procfs superblock. One NSpid
    # element for BOTH self and peer proves neither is nested below that view.
    for field in ("Pid", "NSpid"):
        require(len(re.findall(rf"^{field}:(.*)$", info, re.M)) == 1, "pid_view")
        require(re.search(rf"^{field}:[ \t]+{pid}$", info, re.M), "pid_view")


class Budget:
    remaining = 512 * 1024

    def check(self, size):
        require(0 <= size <= self.remaining, "budget")

    def consume(self, size):
        self.check(size)
        self.remaining -= size

    def read(self, path, limit=4096, *, dir_fd=None):
        def relative(name, flags):
            return os.open(name, flags | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dir_fd)

        with open(path, "rb", buffering=0, opener=relative if dir_fd is not None else None) as stream:
            chunks = bytearray()
            maximum = min(self.remaining, limit)
            while chunk := stream.read(min(8192, maximum + 1 - len(chunks))):
                chunks.extend(chunk)
                require(len(chunks) <= maximum, "budget")
            self.consume(len(chunks))
            return bytes(chunks)


class Kernel(KernelEvidence):
    """The same Storage path guard, with a shared aggregate input budget."""

    def __init__(self, stack: ExitStack, budget: Budget):
        self.stack, self.budget = stack, budget
        self.init_namespaces: dict[str, int] = {}
        self.original = self.table()
        proc = visible(self.original, "/proc")
        require(proc.filesystem == "proc" and proc.root == "/", "pid_view")
        self.proc_mount_id = proc.mount_id
        self.peer_proc = None
        # A procfs mount alone is insufficient if one of the task trees or
        # descriptor directories can actually resolve through a replacement.
        require(not any(re.match(r"^/proc/(?:[0-9]+|self|thread-self)(?:/|$)", row.path)
                        for row in self.original), "pid_view")
        self.cg = visible(self.original, "/sys/fs/cgroup")
        require(self.cg.filesystem == "cgroup2" and self.cg.root == "/", "cgroup")
        self.root = self.hold(os.open("/sys/fs/cgroup", os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW))
        require(self.mount_id(self.root) == self.cg.mount_id, "cgroup")
        self.self_pidfd = self.hold(os.pidfd_open(os.getpid()))

    def hold(self, fd):
        self.stack.callback(os.close, fd)
        return fd

    def table(self, proc_fd=None):
        if proc_fd is None:
            return parse_mountinfo(self.budget.read("/proc/self/mountinfo", 512 * 1024))
        return parse_mountinfo(self.budget.read("mountinfo", 512 * 1024, dir_fd=proc_fd))

    def fdinfo(self, fd):
        return self.budget.read(f"/proc/self/fdinfo/{fd}").decode("ascii")

    def mount_id(self, fd):
        ids = re.findall(r"^mnt_id:[ \t]+([0-9]+)$", self.fdinfo(fd), re.M)
        require(len(ids) == 1, "mount_changed")
        return int(ids[0])

    def check_live(self, pid, pidfd):
        poll = select.poll()
        poll.register(pidfd, select.POLLIN)
        require(not poll.poll(0))
        require(re.findall(r"^Pid:[ \t]+([0-9]+)$", self.fdinfo(pidfd), re.M) == [str(pid)],
                "pid_view")
        require(not poll.poll(0))

    def pin_process(self, pid, pidfd):
        # A pidfd alone does not stop /proc/<number> from being reused. Only
        # acquire this directory by number; all task reads stay relative to it.
        self.check_live(pid, pidfd)
        fd = self.hold(os.open(f"/proc/{pid}", os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC))
        require(self.mount_id(fd) == self.proc_mount_id, "pid_view")
        self.check_live(pid, pidfd)
        return fd

    def peer_view(self, peer):
        check_pid_view(self.fdinfo(self.self_pidfd), os.getpid())
        check_pid_view(self.fdinfo(peer.pidfd), peer.pid)
        observer = os.readlink("/proc/self")
        self.budget.consume(len(observer))
        require(observer == str(os.getpid()), "pid_view")
        if self.peer_proc is None:
            self.peer_proc = self.pin_process(peer.pid, peer.pidfd)
        return self.cgroup(self.peer_proc)

    def cgroup(self, proc_fd):
        value = self.budget.read("cgroup", dir_fd=proc_fd).decode()
        require(re.fullmatch(r"0::/[^\x00-\x1f]+\n", value)
                and not value.endswith(" (deleted)\n"), "cgroup")
        path = value[3:-1]
        require(all(p not in ("", ".", "..") for p in path[1:].split("/")), "cgroup")
        return path

    def process(self, pid, pidfd, proc_fd):
        self.check_live(pid, pidfd)
        raw = self.budget.read("stat", dir_fd=proc_fd)
        # comm can contain spaces, parentheses and even newlines. Never project it.
        require(raw.startswith(f"{pid} (".encode()) and b") " in raw)
        fields = raw.rsplit(b") ", 1)[1].split()
        require(len(fields) >= 20 and fields[0] not in (b"Z", b"X", b"x")
                and fields[19].isdigit() and int(fields[19]) > 0)
        identity = dict(pid=pid, start_ticks=fields[19].decode(), cgroup_path=self.cgroup(proc_fd))
        for directory, prefix in ((proc_fd, ""), (None, "observer_")):
            for name in ("pid", "mnt", "cgroup"):
                path = f"ns/{name}" if directory is not None else f"/proc/self/ns/{name}"
                try:
                    value = os.readlink(path, dir_fd=directory)
                    if directory is not None:
                        # Follow only these fixed namespace links to nsfs. O_PATH
                        # holds the namespace, not the proc symlink, until ExitStack
                        # closes after the final generation and liveness checks.
                        fd = self.hold(os.open(path, os.O_PATH | os.O_CLOEXEC, dir_fd=directory))
                        pinned = self.init_namespaces.setdefault(name, fd)
                        current = os.fstat(fd)
                        require(value == f"{name}:[{current.st_ino}]", "namespace")
                        require(os.path.samestat(os.fstat(pinned), current))
                except OSError:
                    raise Gap("namespace") from None
                self.budget.consume(len(value))
                require(re.fullmatch(rf"{name}:\[[0-9]+\]", value), "namespace")
                key = "mount" if name == "mnt" else name
                identity[f"{prefix}{key}_namespace"] = value
        self.check_live(pid, pidfd)
        return identity

    def pin_levels(self, path):
        parts = components(path)
        require(len(parts) <= 64, "cgroup")
        current = self.root
        levels = []
        for i, part in enumerate(parts):
            current = self.hold(os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW,
                                        dir_fd=current))
            require(self.mount_id(current) == self.cg.mount_id, "cgroup")
            levels.append(("/" + "/".join(parts[:i + 1]), current))
        return levels

    def read_field(self, fd, name):
        # Validate before reading. A file bind over a cgroup attribute must not
        # turn an allowlisted read into access to another filesystem.
        handle = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=fd)
        try:
            require(self.mount_id(handle) == self.cg.mount_id, "cgroup")
            raw = self.budget.read(f"/proc/self/fd/{handle}")
            if not raw.endswith(b"\n"):
                raise ValueError()
            return raw[:-1].decode("ascii")
        finally:
            os.close(handle)

    def pin_identity(self, process):
        levels = self.pin_levels(process["cgroup_path"])
        leaf = levels[-1][1]
        return levels, dict(cgroup_mount_id=self.cg.mount_id,
                            cgroup_root_inode=str(os.fstat(self.root).st_ino),
                            cgroup_inode=str(os.fstat(leaf).st_ino))

    def capacity(self, proc_fd, destination, work):
        work()
        try:
            table = self.table(proc_fd)
            target = visible(table, destination)
            sample = match_filesystem(target, self.original)
            fd = self.hold(self.pin(sample.path, self.original))
            require(self.validate(fd, self.original, SUPPORTED) == sample, "mount_changed")
            usage = os.fstatvfs(fd)
            require(self.validate(fd, self.original, SUPPORTED) == sample, "mount_changed")
            require(self.table(proc_fd) == table, "mount_changed")
        except EvidenceError:
            raise Gap("mount_changed") from None
        size = counters(usage.f_blocks, usage.f_bfree, usage.f_bavail, usage.f_frsize)
        require(size is not None, "sample_unavailable")
        inode_fields = usage.f_files, usage.f_ffree, usage.f_favail
        nodes = counters(*inode_fields) if usage.f_files and 2**32 - 1 not in inode_fields else None
        return dict(destination=destination, target_mount_id=target.mount_id,
                    target_read_only=target.read_only, sample_mount_id=sample.mount_id,
                    sample_mountpoint=sample.path, device=sample.device, filesystem=sample.filesystem,
                    bytes=vars(size), inodes=vars(nodes) if nodes else None)
