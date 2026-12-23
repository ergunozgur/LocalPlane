"""Synthetic-only selected init, mount and pressure evidence."""

from contextlib import ExitStack, nullcontext
import asyncio
from dataclasses import replace
import json
import os
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from localplane.agent.identity import machine_host_id
from localplane.agent.providers import storage, systemd, workload
from localplane.agent.providers.docker import _container_observation, _stats, InvalidContainerId, WorkloadSession
from localplane.agent.providers.storage_worker import parse_mountinfo
from localplane.agent.providers.workload_kernel import (
    Budget, Gap, Kernel, check_pid_view, match_filesystem, visible,
)
from localplane.agent.providers.workload_pressure import project
from localplane.backend.api.workload_schemas import WorkloadEvidence
from localplane.protocol.workload import selection_digest
from tests.conftest import docker_container

CID = "a" * 64
HOST = machine_host_id("b" * 32)
BOOT = "12345678-1234-1234-1234-123456789012"
PSI = "some avg10=1.02 avg60=2.05 avg300=0.00 total=9007199254740993"
DATA = {
    "cgroup.type": "domain", "cgroup.controllers": "pids cpu memory io",
    "cpu.max": "max 100000", "memory.high": "max", "memory.max": "500", "pids.max": "50",
    "cpu.stat": "usage_usec 125\nnr_periods 1\nnr_throttled 0\nthrottled_usec 0",
    "memory.current": "400", "memory.events.local": "high 1\nmax 0\noom 0\noom_kill 0",
    "pids.current": "8", "pids.events.local": "max 0",
    **{f"{name}.pressure": PSI + "\n" + PSI.replace("some", "full")
       for name in ("cpu", "memory", "io")},
}
AGENT = parse_mountinfo(b"1 0 8:1 / / rw - ext4 ignored rw\n"
                        b"2 1 8:2 / /sample rw - ext4 ignored rw\n")
TARGET = parse_mountinfo(b"4 0 0:80 / / rw - overlay ignored rw\n"
                         b"1 4 8:2 / /data ro - ext4 ignored ro\n")


def test_stalled_workload_body_is_cut_off_before_dispatch(tmp_path, monkeypatch):
    import httpx
    from localplane.backend import app
    from tests.conftest import TEST_AUTHORIZATION, TEST_MASTER_SECRET

    monkeypatch.setattr(app, "WORKLOAD_BODY_SECONDS", 0.03)
    settings = app.Settings(tmp_path / "unused.db", tmp_path / "unused.sock", 1, 60, "WARNING", False)
    application = app.create_app(settings)
    application.state.authentication = app.Authentication(TEST_MASTER_SECRET)

    async def stalled():
        yield b'{"private":'
        await asyncio.Event().wait()

    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application),
                                     base_url="http://testserver") as client:
            request = client.build_request("POST", "/api/v1/docker/containers/one/evidence",
                                           headers={**TEST_AUTHORIZATION, "content-type": "application/json",
                                                    "content-length": "25"}, content=stalled())
            request.headers.pop("transfer-encoding", None)
            response = await asyncio.wait_for(client.send(request), timeout=2)
            assert response.status_code == 408 and response.headers["cache-control"] == "no-store"
            assert "private" not in response.text

    asyncio.run(check())


@pytest.mark.parametrize("cache", [True, -1, 21, "3", 1.5, None])
def test_invalid_cache_never_shows_negative_or_raw_as_adjusted(cache):
    sample = _stats(CID, {"memory_stats": {"usage": 20, "limit": 50,
                                           "stats": {"inactive_file": cache, "cache": 1}}})
    assert sample["memory_usage_raw_bytes"] == 20
    assert sample["memory_usage_bytes"] is sample["memory_percent"] is None
    assert "memory_usage" in sample["gaps"]


def test_pressure_exact_counters_optional_gaps_and_depth():
    fields = DATA | {"memory.current": "-1", "io.pressure": PSI, "cpu.pressure": PSI * 2}
    del fields["pids.events.local"]
    calls = []

    def read(fd, name):
        calls.append((fd, name))
        if name not in fields:
            raise FileNotFoundError("never publish")
        return "50000 100000" if name == "cpu.max" and fd == 32 else fields[name]

    result = project(read, [(f"/{n}", n) for n in range(34)])
    assert len(result["limits"]) == 32 and not result["reached_visible_root"]
    assert [row["cpu_quota_us"] for row in result["limits"][:2]] == ["max", "50000"]
    assert result["memory_current"] is result["pids_max_events"] is None
    assert result["stalls"][0]["total_us"] == "9007199254740993"
    assert set(result["gaps"]) == {"ancestry", "memory.current", "io.pressure",
                                   "cpu.pressure", "pids.events.local"}
    assert all(fd >= 2 and (fd == 33 or name in {"cpu.max", "memory.max", "memory.high", "pids.max"})
               for fd, name in calls)


def test_mount_requires_root_directory_unstacked_chain_and_device_not_id():
    root, target = TARGET
    assert match_filesystem(visible(TARGET, "/data"), AGENT) == AGENT[1]
    for table in ([root, target, replace(target, mount_id=6)],
                  [root, replace(target, parent_id=3)], [target],
                  [root, target, replace(target, path="/", mount_id=6)]):
        with pytest.raises(Gap):
            visible(table, "/data")
    for row in (replace(target, root="/maybe-file"), replace(target, device="8:3"),
                replace(target, filesystem="btrfs"), replace(target, filesystem="overlay")):
        with pytest.raises(Gap):
            match_filesystem(row, AGENT)


def test_budget_and_pid_view(tmp_path):
    check_pid_view("Pid:\t27\nNSpid:\t27\n", 27)
    for suffix in ("", "NSpid:\t27\t1\n", "NSpid:\t1\n", "NSpid:\t27\nNSpid:\t27\n"):
        with pytest.raises(Gap, match="pid_view"):
            check_pid_view("Pid:\t27\n" + suffix, 27)
    path = tmp_path / "synthetic"
    path.write_bytes(b"a" * 4097)
    with pytest.raises(Gap, match="budget"):
        Budget().read(path)
    budget = Budget()
    budget.consume(512 * 1024 - 4096)
    with pytest.raises(Gap, match="budget"):
        budget.read(path, 8192)


def test_closed_transport_and_selection():
    params = dict(host_id=HOST, container_id=CID, selection="c"*64 + ":" + "d"*64, mount_index=0)
    assert workload.valid(params)
    assert workload.valid(params | {"mount_index": None, "selection": "c"*64})
    assert not workload.valid(params | {"selection": "c"*64})
    assert not workload.valid(params | {"mount_index": None})
    for update in ({"pid": 42}, {"mount_index": True}, {"mount_index": 128},
                   {"socket": "/bad"}, {"container_id": CID[:12]}, {"selection": "/path"}):
        assert not workload.valid(params | update)
    session = WorkloadSession(NS(), Budget(), timeout_s=1)
    session._get_json = Mock()
    session.inspect_selected(CID)
    session._get_json.assert_called_once_with(f"/containers/{CID}/json", versioned=True)
    for value in (CID + "/json", CID[:12], CID + "\n"):
        with pytest.raises(InvalidContainerId):
            session.inspect_selected(value)


def test_workload_peer_fdinfo_is_charged_and_bounded(monkeypatch, tmp_path):
    path = tmp_path / "fdinfo"
    raw = b"Pid:\t27\nNSpid:\t27\n"
    path.write_bytes(raw)
    budget = Budget()
    session = WorkloadSession(NS(), budget, timeout_s=1)
    read = budget.read

    def synthetic(name):
        assert name == "/proc/self/fdinfo/9"
        return read(path)

    monkeypatch.setattr(budget, "read", synthetic)
    initial = budget.remaining
    assert session._peer_visible_pid(9) == 27
    assert initial - budget.remaining == len(raw) + len("anon_inode:[pidfd]")
    path.write_bytes(raw + b"Pid:\t27\n")
    with pytest.raises(ValueError, match="duplicate"):
        session._peer_visible_pid(9)
    path.write_bytes(raw + b"X" * 4096)
    with pytest.raises(Gap, match="budget"):
        session._peer_visible_pid(9)


@pytest.fixture
def peer_bus(monkeypatch):
    """Run the real Jeepney reply parser and budget on scripted in-memory frames."""
    from jeepney.low_level import HeaderFields
    from jeepney.wrappers import new_error, new_method_return

    invocation = bytes.fromhex("ff" * 16)
    state = NS(calls=[], received=0, deny=None, pending=b"", invocation=invocation,
               properties={
                   "Id": ("s", "engine.service"), "LoadState": ("s", "loaded"),
                   "ActiveState": ("s", "active"), "SubState": ("s", "running"),
                   "Transient": ("b", False), "Job": ("(uo)", (0, "/")),
                   "MainPID": ("u", 27), "ControlGroup": ("s", "/engine.service"),
                   "InvocationID": ("ay", invocation),
               })

    def send(self, message, serial):
        message.header.serial = serial
        member = message.header.fields[HeaderFields.member]
        state.calls.append((member, message.body))
        if member == "Hello":
            reply = new_method_return(message, "s", (":1.27",))
        elif member == "GetUnitByPIDFD":
            reply = new_method_return(message, "osay", (
                "/org/freedesktop/systemd1/unit/engine_2eservice", "engine.service", state.invocation))
        else:
            assert member == "Get"
            name = message.body[1]
            if name == state.deny:
                reply = new_error(message, "org.freedesktop.DBus.Error.AccessDenied", "s", ("private",))
            else:
                reply = new_method_return(message, "v", (state.properties[name],))
        state.pending = reply.serialise(serial=serial)

    def receive(size, _):
        chunk, state.pending = state.pending[:size], state.pending[size:]
        state.received += len(chunk)
        return chunk, [], 0, None

    selector = Mock()
    selector.select.return_value = [(selector.register.return_value, 1)]
    monkeypatch.setattr("jeepney.io.blocking.DefaultSelector", lambda: selector)
    monkeypatch.setattr(systemd, "get_bus", lambda _: "synthetic")
    monkeypatch.setattr(systemd, "prep_socket", lambda *a, **k: NS(recvmsg=receive, close=Mock()))
    monkeypatch.setattr(systemd._WorkloadBus, "send_message", send)
    return state


def test_workload_peer_exact_dbus_calls_and_aggregate_budget(peer_bus):
    provider = systemd.SystemdProvider(runtime_path=None)
    budget = Budget()
    initial = budget.remaining
    result = provider.resolve_workload_peer_pidfd(9, "engine.service", budget)
    assert result.invocation_id == "ff" * 16
    unit, service = systemd.SYSTEMD_UNIT_INTERFACE, systemd.SYSTEMD_SERVICE_INTERFACE
    assert peer_bus.calls == [
        ("Hello", ()), ("GetUnitByPIDFD", (9,)), ("Get", (unit, "Id")),
        ("Get", (unit, "LoadState")), ("Get", (unit, "ActiveState")),
        ("Get", (unit, "SubState")), ("Get", (unit, "Transient")), ("Get", (unit, "Job")),
        ("Get", (service, "MainPID")), ("Get", (service, "ControlGroup")),
        ("Get", (unit, "InvocationID")),
    ]
    assert initial - budget.remaining == peer_bus.received > 0
    budget.consume(budget.remaining - 16)
    before = peer_bus.received
    with pytest.raises(Gap, match="budget"):
        provider.resolve_workload_peer_pidfd(9, "engine.service", budget)
    assert peer_bus.received - before == 16  # reject the declared body before recvmsg


@pytest.mark.parametrize("change", ["denied", "invocation", "zero", "alias", "job", "malformed",
                                    "wrong_type", "main_pid", "control_group"])
def test_workload_systemd_denial_and_changed_identity_fail_closed(snapshot, peer_bus, change):
    service, kernel, session, params = snapshot
    service._systemd = systemd.SystemdProvider(runtime_path=None)
    if change == "denied":
        peer_bus.deny = "MainPID"
    elif change == "zero":
        peer_bus.invocation = bytes(16)
    else:
        peer_bus.properties.update({
            "invocation": {"InvocationID": ("ay", b"a" * 16)},
            "alias": {"Id": ("s", "alias.service")},
            "job": {"Job": ("(uo)", (5, "/org/freedesktop/systemd1/job/5"))},
            "malformed": {"Job": ("(uo)", (0, "/other"))},
            "wrong_type": {"Job": ("s", "none")},
            "main_pid": {"MainPID": ("u", 28)},
            "control_group": {"ControlGroup": ("s", "/elsewhere")},
        }[change])
    assert workload.protected_read(service, params(None), None) == {"reason": "direct_engine"}
    session.read_version.assert_not_called()
    kernel.process.assert_not_called()


def test_changed_invocation_between_two_valid_peer_reads(snapshot, peer_bus):
    service, kernel, session, params = snapshot
    service._systemd = systemd.SystemdProvider(runtime_path=None)

    def rotate(fd, name):
        peer_bus.invocation = b"a" * 16
        peer_bus.properties["InvocationID"] = ("ay", peer_bus.invocation)
        return DATA[name]

    kernel.read_field.side_effect = rotate
    assert workload.protected_read(service, params(None), None) == {"reason": "generation_changed"}
    assert peer_bus.calls.count(("GetUnitByPIDFD", (9,))) == 2
    assert session.inspect_selected.call_count == 3


def test_reused_pid_cannot_redirect_pinned_task_reads(tmp_path, monkeypatch):
    task = Kernel.__new__(Kernel)
    task.budget = Budget()
    task.proc_mount_id = 12
    task.fdinfo = lambda _: "Pid:\t27\nNSpid:\t27\nmnt_id:\t12\n"
    poll = Mock()
    poll.poll.return_value = []
    monkeypatch.setattr("localplane.agent.providers.workload_kernel.select", NS(poll=lambda: poll, POLLIN=1))
    current = tmp_path / "27"
    current.mkdir()
    (current / "cgroup").write_bytes(b"0::/original\n")
    (current / "mountinfo").write_bytes(b"1 0 8:1 / / rw - ext4 ignored rw\n")
    opens = []

    def open_task(path, flags, **kwargs):
        if path == "/proc/27":
            opens.append(path)
            assert flags == os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            return os.open(current, flags)
        assert path in ("cgroup", "mountinfo") and kwargs["dir_fd"] == proc_fd
        return os.open(path, flags, **kwargs)

    monkeypatch.setattr("localplane.agent.providers.workload_kernel.os", NS(
        open=open_task, close=os.close, O_PATH=os.O_PATH, O_DIRECTORY=os.O_DIRECTORY,
        O_NOFOLLOW=os.O_NOFOLLOW, O_CLOEXEC=os.O_CLOEXEC,
    ))
    with ExitStack() as task.stack:
        proc_fd = task.pin_process(27, 8)
        current.rename(tmp_path / "retired")
        current.mkdir()
        (current / "cgroup").write_bytes(b"0::/replacement\n")
        (current / "mountinfo").write_bytes(b"2 0 8:2 / / rw - ext4 ignored rw\n")
        assert task.cgroup(proc_fd) == "/original"
        assert task.table(proc_fd)[0].device == "8:1"
        assert opens == ["/proc/27"]
        poll.poll.side_effect = [[], [], [(8, 1)]]
        with pytest.raises(Gap, match="generation_changed"):
            task.pin_process(27, 8)
        poll.poll.side_effect = None
        task.proc_mount_id = 13
        with pytest.raises(Gap, match="pid_view"):
            task.pin_process(27, 8)


def test_peer_cgroup_reuses_the_original_proc_directory(monkeypatch):
    task = Kernel.__new__(Kernel)
    task.peer_proc = None
    task.self_pidfd = 4
    task.fdinfo = lambda fd: f"Pid:\t{fd}\nNSpid:\t{fd}\n"
    task.pin_process = Mock(return_value=55)
    task.budget = Budget()
    task.budget.read = Mock(return_value=b"0::/engine.service\n")
    monkeypatch.setattr("localplane.agent.providers.workload_kernel.os",
                        NS(getpid=lambda: 4, readlink=lambda _: "4"))
    peer = NS(pid=27, pidfd=27)
    assert task.peer_view(peer) == task.peer_view(peer) == "/engine.service"
    task.pin_process.assert_called_once_with(27, 27)
    assert task.budget.read.call_count == 2
    for call in task.budget.read.call_args_list:
        assert call.args == ("cgroup",) and call.kwargs == {"dir_fd": 55}


def test_process_projection_discards_comm_and_checks_namespace_access(monkeypatch):
    task = Kernel.__new__(Kernel)
    task.fdinfo = lambda _: "Pid:\t27\nNSpid:\t27\t1\n"
    task.budget = Budget()
    task.stack = ExitStack()
    task.init_namespaces = {}
    files = {
        ("cgroup", 55): b"0::/group\n",
        ("stat", 55): b"27 (private) name\n)) S " + b"0 " * 18 + b"9876\n",
    }
    task.budget.read = lambda path, *, dir_fd: files[path, dir_fd]
    poll = Mock()
    poll.poll.return_value = []
    monkeypatch.setattr("localplane.agent.providers.workload_kernel.select", NS(poll=lambda: poll, POLLIN=1))
    def readlink(path, *, dir_fd):
        assert (dir_fd == 55 and path.startswith("ns/")) or (
            dir_fd is None and path.startswith("/proc/self/ns/"))
        return path.rsplit("/", 1)[1] + ":[123]"

    links = Mock(side_effect=readlink)
    opened = []
    closed = []

    def pin(path, flags, *, dir_fd):
        assert dir_fd == 55
        assert flags == os.O_PATH | os.O_CLOEXEC
        opened.append(path)
        return len(opened)

    fake = NS(readlink=links, open=pin, close=closed.append, path=os.path,
              O_PATH=os.O_PATH, O_CLOEXEC=os.O_CLOEXEC,
              fstat=lambda fd: NS(st_dev=7, st_ino=123))
    monkeypatch.setattr("localplane.agent.providers.workload_kernel.os", fake)
    result = task.process(27, 8, 55)
    assert result["start_ticks"] == "9876" and "private" not in json.dumps(result)
    assert opened == [f"ns/{name}" for name in ("pid", "mnt", "cgroup")]
    assert task.process(27, 8, 55) == result and not closed
    # Identical textual links and inode, but the new mount namespace handle
    # is on another device. Neither an inode nor a string alone is sufficient.
    fake.fstat = lambda fd: NS(st_dev=8 if fd == 8 else 7, st_ino=123)
    with pytest.raises(Gap, match="generation_changed"):
        task.process(27, 8, 55)
    assert not closed
    fake.open = Mock(side_effect=PermissionError("private"))
    with pytest.raises(Gap, match="namespace"):
        task.process(27, 8, 55)
    task.stack.close()
    assert closed == list(range(8, 0, -1))
    links.side_effect = PermissionError("private")
    with pytest.raises(Gap, match="namespace"):
        task.process(27, 8, 55)
    files["cgroup", 55] = b"0::/../escape\n"
    with pytest.raises(Gap, match="cgroup"):
        task.process(27, 8, 55)


@pytest.mark.parametrize("stage", ["late_read", "late_parse", "late_eof"])
def test_ready_collector_cannot_publish_after_deadline(monkeypatch, stage):
    clock = NS(now=0.0)
    selector = Mock()
    selector.select.return_value = [True]
    monkeypatch.setattr(storage, "selectors", NS(DefaultSelector=lambda: nullcontext(selector),
                                                 EVENT_READ=1))
    monkeypatch.setattr(storage, "time", NS(monotonic=lambda: clock.now))
    chunks = iter((b'{"result":{"status":"observed"}}\n', b""))

    def read(*_):
        chunk = next(chunks)
        if stage == "late_read" or (stage == "late_eof" and not chunk):
            clock.now = 3.0
        return chunk

    def parse(line):
        if stage == "late_parse":
            clock.now = 3.0
        return json.loads(line)

    monkeypatch.setattr(storage, "os", NS(set_blocking=Mock(), read=read))
    monkeypatch.setattr(storage, "json", NS(loads=parse))
    with pytest.raises(storage.CollectionTimeout):
        storage.CollectionSlot._receive(Mock(), deadline=3.0)


def test_change_in_mount_tuple_rejects_stored_selector():
    container = docker_container(CID, "selected", mounts=[{
        "Type": "bind", "RW": False, "Source": "/a", "Destination": "/data",
    }])
    facts = _container_observation(container).facts
    params = dict(container_id=CID, selection=selection_digest(facts, 0), mount_index=0)
    assert workload.selection(container, params)[2] == "/data"
    for change in ({"Source": "/b"}, {"RW": True}, {"Destination": "/other"}, {"Type": "volume"}):
        with pytest.raises(Gap):
            workload.selection(container | {"Mounts": [container["Mounts"][0] | change]}, params)


def test_stored_mount_index_resolves_unique_fresh_tuple_not_position():
    selected = {"Type": "bind", "RW": False, "Source": "/a", "Destination": "/data"}
    other = {"Type": "bind", "RW": True, "Source": "/b", "Destination": "/other"}
    container = docker_container(CID, "selected", mounts=[other, selected])
    facts = _container_observation(container).facts
    params = dict(container_id=CID, selection=selection_digest(facts, 1), mount_index=1)
    for rows in ([selected, other], [selected]):
        assert workload.selection(container | {"Mounts": rows}, params)[2] == "/data"
    for rows in ([other], [], [selected, selected], [selected, other | {"Destination": "/data"}],
                 [selected, selected | {"Type": "volume"}], [other] * 128 + [selected]):
        with pytest.raises(Gap, match="mount_changed"):
            workload.selection(container | {"Mounts": rows}, params)
    with pytest.raises(Gap, match="generation_changed"):
        workload.selection(container | {"RestartCount": 1}, params)


@pytest.fixture
def snapshot(monkeypatch):
    container = docker_container(CID, "selected", mounts=[{
        "Type": "bind", "RW": False, "Source": "/do-not-open", "Destination": "/data",
    }])
    facts = _container_observation(container).facts
    trust = NS(trusted=True, attestation=NS(engine_endpoint="/synthetic", engine_unit_id="engine.service"))
    session = Mock(peer=NS(pid=27, pidfd=9))
    session.read_version.return_value = NS(engine_version="28")
    session.read_info.return_value = NS(engine_id="engine-id", server_version="28")
    session.inspect_selected.return_value = container
    unit = NS(status="resolved", canonical_id="engine.service", invocation_id="f" * 32,
              unit=NS(facts=dict(unit_type="service", canonical_id="engine.service",
                                 load_state="loaded", active_state="active", transient=False,
                                 current_job=None, invocation_id="f" * 32,
                                 service=dict(main_pid=27, control_group="/engine.service"))))
    service = NS(_runtime_attestation=NS(read=lambda: trust),
                 _docker=NS(socket_path="/synthetic", open_workload_snapshot=lambda *_: nullcontext(session)),
                 _systemd=NS(resolve_workload_peer_pidfd=lambda *_: unit))
    kernel = Mock(spec=Kernel)
    kernel.original = AGENT
    kernel.table.return_value = AGENT
    kernel.peer_view.return_value = "/engine.service"
    kernel.hold.side_effect = lambda fd: fd
    kernel.process.return_value = dict(pid=4242, start_ticks="100", cgroup_path="/group",
                                       pid_namespace="pid:[2]", mount_namespace="mnt:[3]",
                                       cgroup_namespace="cgroup:[4]", observer_pid_namespace="pid:[5]",
                                       observer_mount_namespace="mnt:[6]", observer_cgroup_namespace="cgroup:[7]")
    kernel.pin_identity.return_value = ([("/group", 8)], dict(
        cgroup_mount_id=3, cgroup_root_inode="1", cgroup_inode="4"))
    kernel.read_field.side_effect = lambda fd, name: DATA[name]
    monkeypatch.setattr(workload, "Kernel", lambda *_: kernel)
    monkeypatch.setattr(workload, "endpoint", lambda path: (5, 6))
    monkeypatch.setattr(workload, "os", NS(pidfd_open=lambda pid: 13))
    monkeypatch.setattr(Budget, "read", lambda _, path: {
        "/etc/machine-id": b"b" * 32, "/proc/sys/kernel/random/boot_id": BOOT.encode(),
    }[path])

    def params(index):
        return dict(container_id=CID, host_id=HOST, mount_index=index,
                    selection=selection_digest(facts, index))

    return service, kernel, session, params


def test_real_supervised_pressure_snapshot_synthetic_inputs(snapshot):
    service, kernel, session, params = snapshot
    answer = workload.WorkloadCollector().observe_selected(service, params(None))
    assert answer["status"] == "observed"
    result = WorkloadEvidence(**answer, section="pressure", mount_index=None,
                              object_id="one", host_id=HOST, container_id=CID,
                              method="direct_engine.pidfd.cgroup2", inventory_observation_id="obs_" + "a"*32)
    assert result.pressure.memory_high_events == "1"
    assert result.identity.engine_service == "engine.service"
    for private in ("hunter2", "run --forever", "do-not-open", "/synthetic"):
        assert private not in result.model_dump_json()


def test_pinned_mount_snapshot_and_changed_table(snapshot, monkeypatch):
    service, kernel, session, params = snapshot
    original = session.inspect_selected.return_value
    other = {"Type": "volume", "Destination": "/other"}
    reordered = original | {"Mounts": [other, *original["Mounts"]]}
    session.inspect_selected.side_effect = [reordered, original, reordered]
    kernel.capacity.side_effect = lambda *args: Kernel.capacity(kernel, *args)
    kernel.validate.return_value = AGENT[1]
    kernel.pin.return_value = 10
    usage = NS(f_blocks=10, f_bfree=4, f_bavail=3, f_frsize=4096, f_files=40, f_ffree=10, f_favail=10)
    monkeypatch.setattr("localplane.agent.providers.workload_kernel.os.fstatvfs", lambda fd: usage)
    kernel.table.side_effect = [TARGET, TARGET, AGENT]
    result = workload.collect(service, params(0), lambda: None)
    WorkloadEvidence(**result, section="capacity", mount_index=0, object_id="one",
                     host_id=HOST, container_id=CID, method="direct_engine.pidfd.mountinfo.fstatvfs",
                     inventory_observation_id="obs_" + "a"*32, observation_id="b"*32,
                     read_started_at="2026-01-01T00:00:00+00:00", read_finished_at="2026-01-01T00:00:01+00:00")
    assert result["capacity"]["bytes"]["reserved"] == "4096"
    assert result["capacity"]["inodes"]["used"] == "30"
    assert kernel.pin.call_args.args[0] == "/sample"
    kernel.pin_process.assert_called_once_with(4242, 13)
    assert [call.args for call in kernel.table.call_args_list] == [
        (kernel.pin_process.return_value,), (kernel.pin_process.return_value,), ()]
    assert "/do-not-open" not in json.dumps(result)
    session.inspect_selected.side_effect = None
    kernel.table.side_effect = [TARGET, TARGET[:1]]
    assert workload.protected_read(service, params(0), lambda: None) == {"reason": "mount_changed"}


def test_no_alternate_endpoint_or_threaded_domain(snapshot):
    service, kernel, session, params = snapshot
    service._docker.socket_path = "/other"
    assert workload.protected_read(service, params(None), None) == {"reason": "direct_engine"}
    session.read_version.assert_not_called()
    service._docker.socket_path = "/synthetic"
    kernel.read_field.side_effect = lambda *_: "threaded"
    assert workload.protected_read(service, params(None), None) == {"reason": "not_domain"}


def test_running_to_stopped_invalidates_collected_sample(snapshot):
    service, kernel, session, params = snapshot
    first = session.inspect_selected.return_value
    stopped = first | {"State": first["State"] | {"Status": "exited", "Running": False, "Pid": 0}}
    session.inspect_selected.side_effect = [first, first, stopped]
    assert workload.protected_read(service, params(None), None) == {"reason": "generation_changed"}
    kernel.read_field.assert_any_call(8, "memory.current")


@pytest.mark.parametrize("change", ["process", "cgroup", "inspect", "late", "unit", "peer", "denied", "mount"])
def test_revalidation_drops_all_unverified_data(snapshot, change):
    service, kernel, session, params = snapshot
    if change == "process":
        initial = kernel.process.return_value
        kernel.process.side_effect = [initial, initial | {"start_ticks": "101"}]
    elif change == "cgroup":
        levels, group = kernel.pin_identity.return_value
        kernel.pin_identity.side_effect = [(levels, group), (levels, group | {"cgroup_inode": "8"})]
    elif change in ("inspect", "late"):
        first = session.inspect_selected.return_value
        session.inspect_selected.side_effect = [first] * (1 if change == "inspect" else 2) + [
            first | {"RestartCount": 1}]
    elif change == "unit":
        service._systemd.resolve_workload_peer_pidfd(9, "engine.service", Budget()).unit.facts["service"]["main_pid"] = 28
    elif change == "peer":
        kernel.peer_view.side_effect = Gap("pid_view")
    elif change == "denied":
        kernel.process.side_effect = PermissionError("secret")
    else:
        kernel.table.return_value = AGENT[:1]
    result = workload.protected_read(service, params(None), lambda: None)
    if change == "inspect":
        kernel.pin_process.assert_not_called()
        kernel.process.assert_not_called()
    assert set(result) == {"reason"} and result["reason"] in {
        "generation_changed", "direct_engine", "pid_view", "denied", "mount_changed",
    }


def test_timeout_and_busy_until_reap(snapshot, monkeypatch):
    service, _, _, params = snapshot
    collector = workload.WorkloadCollector()
    child = Mock()
    child.poll.return_value = None
    spawn = Mock(return_value=child)
    monkeypatch.setattr(storage, "CollectionChild", spawn)
    monkeypatch.setattr(collector, "_receive", Mock(side_effect=storage.CollectionTimeout()))
    assert collector.observe_selected(service, params(None))["reason"] == "timeout"
    assert collector.observe_selected(service, params(0))["reason"] == "busy"
    child.kill.assert_called_once()
    spawn.assert_called_once()
    child.poll.return_value = 0
    assert collector.observe_selected(service, params(0))["reason"] == "timeout"
    assert spawn.call_count == 2
