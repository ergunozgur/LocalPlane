"""Administrator diagnostic safety checks; no host bus, service or rule changes."""

import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest


ROOT = Path(__file__).parents[1]
SPEC = importlib.util.spec_from_file_location("restart_check", ROOT / "scripts/check_restart_policy.py")
policy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(policy)


@pytest.fixture
def gio(monkeypatch):
    glib = SimpleNamespace(Variant=lambda _, value: value, VariantType=SimpleNamespace(new=str))
    monkeypatch.setitem(sys.modules, "gi.repository", SimpleNamespace(GLib=glib))


def test_missing_processfd_is_unsupported(gio, monkeypatch):
    monkeypatch.setattr(policy.subprocess, "check_output", lambda *a, **k: ":1.37 123 agent")
    reply = SimpleNamespace(unpack=lambda: ({"ProcessID": 123, "UnixUserID": 982},))
    bus = SimpleNamespace(call_with_unix_fd_list_sync=lambda *a: (reply, None))
    with pytest.raises(SystemExit, match="ProcessFD"):
        policy.agent_connection(bus, 123, 982)


@pytest.mark.parametrize(("expected", "answer"), [
    (True, (False, False, {})), (False, (True, False, {})), (False, (False, True, {})),
])
def test_checks_are_noninteractive_and_fail_closed(gio, expected, answer):
    subject = ("system-bus-name", {"name": ":1.37"})

    def call(destination, path, interface, method, args, *_):
        assert destination == "org.freedesktop.PolicyKit1"
        assert method == "CheckAuthorization"
        assert args == (subject, "org.freedesktop.systemd1.manage-units",
                        {"unit": "example-worker.service", "verb": "restart"}, 0, "")
        return SimpleNamespace(unpack=lambda: (answer,)), None

    with pytest.raises(SystemExit, match="polkit result"):
        policy.check(SimpleNamespace(call_with_unix_fd_list_sync=call), subject,
                     "example-worker.service", "restart", expected, strict=True)
