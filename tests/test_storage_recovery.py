"""Exercise the forked collector with synthetic mount evidence only."""

import os
import select
import signal
import time
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from localplane.agent.providers import storage
from localplane.backend.config import Settings
from tests.conftest import AuthenticatedTestClient, create_authenticated_app
from tests.test_storage import Kernel, line


@pytest.fixture
def supervisor(monkeypatch):
    clock = SimpleNamespace(now=0.0)
    selector = Mock()
    reader = Mock()
    monkeypatch.setattr(storage, "selectors", SimpleNamespace(
        DefaultSelector=lambda: nullcontext(selector), EVENT_READ=1))
    monkeypatch.setattr(storage, "time", SimpleNamespace(monotonic=lambda: clock.now))
    monkeypatch.setattr(storage, "os", SimpleNamespace(set_blocking=Mock(), read=reader))
    collector = storage.StorageCollector()
    monkeypatch.setattr(collector, "_spawn", Mock)
    return collector, clock, selector, reader


@pytest.mark.parametrize(("work_at", "checked_at", "expected"), [
    (None, 3.0, "3000 ms overall limit"),
    (0.25, 0.75, "500 ms work limit"),
    (2.75, 3.0, "3000 ms overall limit"),
    (2.5, 3.0, "both limits"),
    (0.25, 3.1, "both limits"),
    (0.25, 0.5, "no limit was confirmed"),
])
def test_deadline_reason_requires_observed_expiry(supervisor, work_at, checked_at, expected):
    collector, clock, selector, reader = supervisor
    events = iter([work_at, None])

    def select_next(timeout):
        event = next(events)
        if event is not None:
            assert timeout == 3.0
            clock.now = event
            return [True]
        assert timeout == (3.0 if work_at is None else min(0.5, 3.0 - work_at))
        clock.now = checked_at
        return []

    selector.select.side_effect = select_next
    reader.return_value = b'{"event":"work"}\n'
    result = collector.observe()
    assert result["status"] == "unavailable"
    assert result["mounts"] == [] and result["namespace"] is None
    assert expected in result["reason"]
    if expected in ("both limits", "no limit was confirmed"):
        assert "500 ms" not in result["reason"] and "3000 ms" not in result["reason"]


@pytest.mark.parametrize("late_chunk", [b'{"event":"work"}\n', b""])
def test_ready_child_cannot_renew_or_publish_after_work_expiry(supervisor, late_chunk):
    collector, clock, selector, reader = supervisor
    selector.select.return_value = [True]
    first = b'{"event":"work"}\n'
    if not late_chunk:
        first += b'{"result":{"mounts":["/private"]}}\n'
    chunks = iter([(0.0, first), (0.5, late_chunk)])

    def read(*_):
        clock.now, chunk = next(chunks)
        return chunk

    reader.side_effect = read
    result = collector.observe()
    assert result["status"] == "unavailable" and "500 ms work limit" in result["reason"]
    assert result["mounts"] == [] and "/private" not in str(result)


def test_concurrent_request_does_not_claim_a_stuck_child(monkeypatch):
    collector = storage.StorageCollector()
    monkeypatch.setattr(collector, "_spawn", lambda: pytest.fail("unexpected child"))
    with collector._lock:
        busy = collector.observe()
    assert busy["status"] == "busy" and busy["mounts"] == []
    assert "request is in progress" in busy["reason"]


def wait_for_exit(child):
    # Leave waitpid to the supervisor on the next explicit observation.
    fd = os.pidfd_open(child.pid)
    try:
        poller = select.poll()
        poller.register(fd, select.POLLIN)
        assert poller.poll(2000)
    finally:
        os.close(fd)


def test_timeout_busy_then_fresh_partial_observation(monkeypatch, tmp_path, database):
    stalled = tmp_path / "second-sample"

    class SlowKernel(Kernel):
        def sample(self, mount, table):
            if mount.mount_id == 2:
                stalled.touch()  # The first row already has counters in the child.
                time.sleep(10)
            return super().sample(mount, table)

    collector = storage.StorageCollector()
    rows = line() + line(2, "/data") + line(3, "/ns", "nsfs", "net:[42]", "0:3")
    monkeypatch.setattr(storage, "KernelEvidence", lambda: SlowKernel(rows))
    children = []
    kill_requests = []
    real_spawn = collector._spawn

    def spawn():
        if children:
            assert children[-1].returncode is not None, "replacement before reap"
        child = real_spawn()
        children.append(child)
        if len(children) == 1:
            # Defer just the signal, not poll(), to keep a real child in the slot.
            child.kill = lambda: kill_requests.append(child)
        return child

    monkeypatch.setattr(collector, "_spawn", spawn)
    try:
        timeout = collector.observe()
        assert stalled.exists()
        assert timeout["status"] == "unavailable" and "timed out" in timeout["reason"]
        assert "500 ms work limit" in timeout["reason"]
        assert timeout["mounts"] == [] and timeout["namespace"] is None
        assert kill_requests == children and len(children) == 1

        busy = collector.observe()
        assert busy["status"] == "busy" and busy["mounts"] == []
        assert "previous collector" in busy["reason"] and "reaped" in busy["reason"]
        assert len(children) == 1
        first = children[0]
        storage.CollectionChild.kill(first)
        wait_for_exit(first)

        monkeypatch.setattr(storage, "KernelEvidence", lambda: Kernel(rows))
        recovered = collector.observe()
        assert first.returncode == -signal.SIGKILL and len(children) == 2
        assert recovered["status"] == "partial"
        assert len({r["observation_id"] for r in (timeout, busy, recovered)}) == 3
        root, data, ns = recovered["mounts"]
        for row in (root, data):
            assert row["status"] == "observed" and row["bytes"]["total"] == "409600"
        assert ns["status"] == "unsupported" and ns["bytes"] is ns["inodes"] is None
    finally:
        for child in children:
            if child.poll() is None:
                storage.CollectionChild.kill(child)
                wait_for_exit(child)
                assert child.poll() is not None

    # Replay the actual results at the client boundary, without forking in HTTP threads.
    settings = Settings(database.path, tmp_path / "unused.sock", 5, 60, "WARNING", False)
    app = create_authenticated_app(settings, database)
    results = (timeout, busy, recovered)
    with AuthenticatedTestClient(app) as client:
        monkeypatch.setattr(app.state.context.client, "observe_filesystems", iter(results).__next__)
        for expected in results:
            response = client.post("/api/v1/storage/filesystems/observe")
            assert response.status_code == 200
            assert response.json() == expected
