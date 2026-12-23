"""Administrator diagnostic only. No installation, interaction or systemd jobs."""

import argparse
import os
from pathlib import Path
import pwd
import re
import subprocess
import time


AGENT = "localplane-agent.service"
BACKEND = "localplane-backend.service"
ACTION = "org.freedesktop.systemd1.manage-units"


def require(condition, message):
    if not condition:
        raise SystemExit(f"Unsupported or unexpected policy: {message}")


def main_pid(unit, uid):
    pid = int(subprocess.check_output(
        ["/usr/bin/systemctl", "show", "--property=MainPID", "--value", unit],
        text=True, timeout=5,
    ))
    require(pid > 1, f"{unit} is not running")
    status = Path(f"/proc/{pid}/status").read_text()
    require(re.search(r"^NoNewPrivs:\s+1$", status, re.M), f"{unit} lacks NoNewPrivileges")
    require(re.search(rf"^Uid:\s+{uid}\s+{uid}\s+{uid}\s+{uid}$", status, re.M),
            f"{unit} has unexpected credentials")
    return pid


def check(bus, subject, target, verb, expected, *, fds=None, strict=False):
    from gi.repository import GLib

    # These are hypothetical action details, not evidence about the subject.
    args = GLib.Variant("((sa{sv})sa{ss}us)", (
        subject, ACTION, {"unit": target, "verb": verb}, 0, "",
    ))
    reply, _ = bus.call_with_unix_fd_list_sync(
        "org.freedesktop.PolicyKit1", "/org/freedesktop/PolicyKit1/Authority",
        "org.freedesktop.PolicyKit1.Authority", "CheckAuthorization", args,
        GLib.VariantType.new("((bba{ss}))"), 0, 5000, fds,
    )
    allowed, challenge, _ = reply.unpack()[0]
    print(f"{subject[0]} {verb} {target}: authorized={allowed} challenge={challenge}")
    require(allowed is expected and not (strict and challenge), "unexpected polkit result")


def agent_connection(bus, pid, uid):
    from gi.repository import GLib

    print("Waiting up to 60s: observe systemd inventory in the console now.", flush=True)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        rows = subprocess.check_output(
            ["/usr/bin/busctl", "--system", "--unique", "--no-legend", "list"],
            text=True, timeout=5,
        )
        for line in rows.splitlines():
            name, owner, *_ = line.split()
            if owner != str(pid) or not name.startswith(":"):
                continue
            reply, files = bus.call_with_unix_fd_list_sync(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                "GetConnectionCredentials", GLib.Variant("(s)", (name,)),
                GLib.VariantType.new("(a{sv})"), 0, 5000, None,
            )
            creds = reply.unpack()[0]
            require(creds.get("ProcessID") == pid and creds.get("UnixUserID") == uid,
                    "Agent bus credentials mismatch")
            require(files and "ProcessFD" in creds, "system bus did not supply ProcessFD")
            fd = files.get(creds["ProcessFD"])
            try:
                info = Path(f"/proc/self/fdinfo/{fd}").read_text()
                require(re.search(rf"^Pid:\s+{pid}$", info, re.M), "wrong or dead ProcessFD")
            finally:
                os.close(fd)
            print(f"Agent bus name {name}, ProcessFD verified for PID {pid}")
            return ("system-bus-name", {"name": GLib.Variant("s", name)})
        time.sleep(0.1)
    raise SystemExit("No live Agent bus connection observed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("baseline", "enabled"))
    parser.add_argument("target")
    args = parser.parse_args()
    require(re.fullmatch(r"[a-zA-Z0-9_-]+\.service", args.target)
            and args.target not in (AGENT, BACKEND), "expected a separate literal service")
    require(os.geteuid() == 0, "administrator required to query another process")
    from gi.repository import Gio, GLib

    uid = pwd.getpwnam("localplane").pw_uid
    require(uid != 0, "service account must be unprivileged")
    bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
    enabled = args.phase == "enabled"
    pids = {unit: main_pid(unit, uid) for unit in (BACKEND, AGENT)}
    for unit, pid in pids.items():
        print(f"{unit} PID {pid}, UID {uid}, NoNewPrivileges")
        fds = Gio.UnixFDList.new()
        fd = os.pidfd_open(pid)
        try:
            index = fds.append(fd)
            subject = ("unix-process", {
                "pidfd": GLib.Variant("h", index), "uid": GLib.Variant("i", uid),
            })
            check(bus, subject, args.target, "restart", enabled and unit == AGENT,
                  fds=fds, strict=enabled)
        finally:
            os.close(fd)
    caller = agent_connection(bus, pids[AGENT], uid)
    for target, verb in [(args.target, "start"), (args.target, "stop"),
                         (args.target, "reload"), (BACKEND, "restart"), (AGENT, "restart")]:
        check(bus, caller, target, verb, False, strict=enabled)
    check(bus, caller, args.target, "restart", enabled, strict=enabled)
    for unit, pid in pids.items():
        require(main_pid(unit, uid) == pid, f"{unit} changed during checks")
    print(f"{args.phase}: policy checks matched; no systemd dispatch tested")


if __name__ == "__main__":
    main()
