"""Synthetic sysfs, iproute2 and transport only; never read the machine's cache."""
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from localplane.agent import service
from localplane.agent.capabilities import _probe_connectivity
from localplane.agent.providers import neighbours
from localplane.backend.app import classify_request
from localplane.backend.config import Settings
from localplane.protocol.capabilities import CAPABILITY_NETWORK_NEIGHBOURS, CAPABILITY_NETWORK_OBSERVE
from localplane.protocol.diagnostic_policy import LoadedDiagnosticPolicy
from localplane.protocol.wire import Method, MUTATING_METHODS, ProtocolError
from tests.conftest import TEST_AUTHORIZATION, FakeRunner, create_authenticated_app, json_result, write_interface
from tests.test_connectivity_store_isolation import fixture_context

BODY = {"observation_id": "primary"}
METHOD = Method.NETWORK_NEIGHBOURS
DEVICE = "usb/2-5:1.9"
LINK = {"ifindex": 2, "ifname": "eth0", "parentbus": "usb", "parentdev": "2-5:1.9",
        "address": "aa:bb:cc:dd:ee:ff"}
LINK_READ = ("ip", "-j", "-d", "link", "show", "dev", "eth0")
CACHE_READ = ("ip", "-j", "-s", "neigh", "show", "dev", "eth0")
PRIVATE = "private-unused-field"
ENTRY = {"dst": "192.0.2.1", "lladdr": "02:00:00:00:00:01", "state": ["STALE"],
         "used": 0, "confirmed": 48, "updated": 3, "unused": PRIVATE}


@pytest.fixture
def rig(tmp_path, monkeypatch, sysfs_net, link_argv, addr_argv):
    context, oid, boot = fixture_context(tmp_path, device_path=DEVICE)
    db = context.database
    link = write_interface(sysfs_net, "eth0", ifindex=2, device="2-5:1.9", subsystem="usb", addr_assign_type="1")
    policy = LoadedDiagnosticPolicy("missing", None)
    monkeypatch.setattr("localplane.backend.app.load_diagnostic_policy", lambda: policy)
    monkeypatch.setattr(service, "load_diagnostic_policy", lambda: policy)
    monkeypatch.setattr(service.AgentService, "_discover", lambda self: (
        _probe_connectivity(CAPABILITY_NETWORK_NEIGHBOURS), _probe_connectivity(CAPABILITY_NETWORK_OBSERVE)))
    runner = FakeRunner({argv: json_result(argv, []) for argv in (link_argv, addr_argv)})
    agent = service.AgentService(root=tmp_path, sysfs_net=sysfs_net, runner=runner, helper_socket=tmp_path / "unused")
    agent._instance_id = "agent"
    monkeypatch.setattr(agent, "_identity", lambda: SimpleNamespace(host_id="host", boot_id=boot))
    monkeypatch.setattr("localplane.backend.neighbours.kernel_context", lambda: (boot, "net:[7]"))
    identity = {"name": "eth0", "boot_id": boot, "network_namespace": "net:[7]",
                "mac_address": "aa:bb:cc:dd:ee:ff", "mac_is_permanent": False, "device_path": DEVICE,
                "sysfs_device": "/sys/devices/test/net/eth0"}

    def fake_link(base, index):
        assert base == link
        stat = base.stat()
        return {**identity, "ifindex": index, "kernel_device": f"{stat.st_dev}:{stat.st_ino}"}

    monkeypatch.setattr(neighbours, "link_identity", fake_link)
    state = SimpleNamespace(agent=agent, identity=identity, db=db, calls=[], commands=[], payload=[ENTRY],
                            replace={}, before=[LINK], after=[LINK], exit_status=0)

    def run(argv, *, stdout, shell, timeout, **kwargs):
        assert not shell and 0 < timeout <= 3
        assert argv in (LINK_READ, CACHE_READ)
        binding = state.after if state.commands[-1:] == [CACHE_READ] else state.before
        state.commands.append(argv)
        stdout.write(json.dumps(state.payload if argv == CACHE_READ else binding).encode())
        return SimpleNamespace(returncode=state.exit_status if argv == CACHE_READ else 0)

    monkeypatch.setattr(neighbours.ip.subprocess, "run", run)
    batch = agent.handle("network.observe_interfaces", {})["observation"]
    row, = batch["interfaces"]
    assert row["facts"]["kind"] == "ethernet" and not state.commands
    db.execute("UPDATE observations SET facts=?, observed_at=? WHERE observation_id='primary'",
               (json.dumps(row["facts"]), row["observed_at"]))

    def dispatch(path, codec, timeout_s, method, params, fail, **kwargs):
        assert timeout_s == 6 and method == METHOD
        token, method, params = codec.decode_request(codec.request("test", method, params))
        state.calls.append(params)
        try:
            frame = codec.ok(token, {**agent.handle(method, params), **state.replace})
        except ProtocolError as exc:
            frame = codec.failure(token, exc.code, exc.message, exc.detail)
        assert PRIVATE.encode() not in frame
        _, ok, answer, error = codec.decode_response(frame)
        if not ok:
            raise fail(error["code"], error["message"], error["detail"], True)
        return answer

    monkeypatch.setattr("localplane.backend.agent_client.ipc.call", dispatch)
    app = create_authenticated_app(Settings(tmp_path / "fixture.db", tmp_path / "unused", 1, 60, "WARNING", False), db)
    state.path = f"/api/v1/network/interfaces/{oid}/neighbours"
    try:
        with TestClient(app, base_url="http://127.0.0.1:8080") as client:
            def read(body=BODY):
                reply = client.post(state.path, headers=TEST_AUTHORIZATION, json=body)
                assert reply.status_code == 200 and reply.headers["cache-control"] == "no-store"
                assert PRIVATE not in reply.text
                return reply.json()
            state.client, state.read = client, read
            yield state
    finally:
        db.close()


def test_explicit_private_read_only(rig, caplog):
    assert classify_request("POST", rig.path) == "read" and METHOD not in MUTATING_METHODS
    for data, headers, status in [(BODY, {}, 401), ({**BODY, "dev": PRIVATE}, TEST_AUTHORIZATION, 422)]:
        reply = rig.client.post(rig.path, json=data, headers=headers)
        assert reply.status_code == status and reply.headers["cache-control"] == "no-store"
        assert PRIVATE not in reply.text
    assert rig.client.post("/api/v1/session", headers=TEST_AUTHORIZATION).status_code == 200
    assert rig.client.post(rig.path, json=BODY).status_code == 403
    assert rig.client.post(rig.path + "?scan=1", headers=TEST_AUTHORIZATION, json=BODY).status_code == 400
    assert rig.read({"observation_id": "old"})["status"] == "stale"
    assert not rig.calls and not rig.commands
    before = rig.db.query_one("SELECT total_changes() AS n")["n"]
    rig.payload += [{**ENTRY, "lladdr": "02:00:00:00:00:02", "state": ["PERMANENT"], "dev": "eth0"},
                    {"dst": "2001:db8::1", "state": ["INCOMPLETE"]}, {"dst": "192.0.2.2", "state": ["FAILED"]},
                    {"dst": "192.0.2.3", "state": [PRIVATE]}]
    reply = rig.read()
    assert reply["status"] == "observed" and reply["device"] == "eth0" and reply["read_at"]
    assert rig.commands == [LINK_READ, CACHE_READ, LINK_READ]
    assert len(rig.calls) == 1
    first, second, missing, failed, other = reply["rows"]
    assert first == {"address": ENTRY["dst"], "link_address": ENTRY["lladdr"], "state": "STALE",
                     "used": 0, "confirmed": 48, "updated": 3}
    assert second["link_address"] != first["link_address"] and second["state"] == "PERMANENT"
    assert missing == {"address": "2001:db8::1", "state": "INCOMPLETE", "link_address": None,
                       "used": None, "updated": None, "confirmed": None}
    assert failed["state"] == "FAILED" and other["state"] == "UNKNOWN"
    assert rig.db.query_one("SELECT total_changes() AS n")["n"] == before
    assert all(value not in caplog.text for value in (ENTRY["dst"], ENTRY["lladdr"], PRIVATE))


def test_session_and_origin_for_cache_and_restricted_recovery(rig):
    recovery = "/api/v1/changes/chg_missing/recovery/"
    for action in ("assess", "confirm", "retry", "resolve"):
        assert rig.client.post(recovery + action).status_code == 401
    assert rig.client.post("/api/v1/session", headers=TEST_AUTHORIZATION).status_code == 200
    for action in ("assess", "confirm", "retry", "resolve"):
        assert rig.client.post(recovery + action).status_code == 403
    assert rig.client.post(rig.path, json=BODY, headers={"Origin": "http://other.invalid"}).status_code == 403
    assert not rig.calls
    reply = rig.client.post(rig.path, json=BODY, headers={"Origin": "http://127.0.0.1:8080"})
    assert reply.status_code == 200 and reply.json()["status"] == "observed"
    assert len(rig.calls) == 1


def test_replacement_same_slot_or_changed_context_never_runs_ip(rig, sysfs_net):
    rig.identity["network_namespace"] = "net:[8]"
    assert rig.read()["status"] == "conflict"
    rig.identity["network_namespace"] = "net:[7]"
    (sysfs_net / "eth0").rename(sysfs_net.parent / "removed")
    write_interface(sysfs_net, "eth0", ifindex=2, device="2-5:1.9", addr_assign_type="1")
    assert rig.read()["status"] == "conflict"
    rig.agent._physical_generations.clear()
    assert rig.read()["status"] == "conflict"
    assert not rig.commands


def test_same_name_and_index_do_not_bind_a_different_namespace_device(rig):
    for different in ({"ifindex": 3}, {"parentdev": "2-6:1.9"}, {"parentbus": "pci"},
                      {"address": "02:00:00:00:00:02"}):
        rig.before = [{**LINK, **different}]
        assert rig.read()["status"] == "conflict"
    rig.before = [LINK, LINK]
    assert rig.read()["status"] == "conflict"
    rig.before = [{**LINK, "parentdev": None}]
    assert rig.read()["status"] == "unsupported"
    assert CACHE_READ not in rig.commands
    rig.before = [LINK]
    rig.after = [{**LINK, "parentdev": "2-6:1.9"}]
    reply = rig.read()
    assert reply["status"] == "conflict" and reply["rows"] is None
    assert rig.commands[-3:] == [LINK_READ, CACHE_READ, LINK_READ]


def test_recheck_link_and_inventory_after_read(rig, monkeypatch):
    original = neighbours.ip._collect

    def changed(*args, **kwargs):
        output = original(*args, **kwargs)
        if args[0] == CACHE_READ:
            rig.identity["mac_address"] = "02:00:00:00:00:ff"
        return output

    monkeypatch.setattr(neighbours.ip, "_collect", changed)
    assert rig.read()["status"] == "conflict"
    rig.identity["mac_address"] = LINK["address"]

    def stale(*args, **kwargs):
        rig.db.execute("UPDATE observations SET observed_at='2001-01-01T00:00:00+00:00'")
        return original(*args, **kwargs)

    monkeypatch.setattr(neighbours.ip, "_collect", stale)
    assert rig.read()["status"] == "stale"


def test_mismatched_device_agent_host_or_payload_never_publishes_rows(rig):
    rig.payload.append({**ENTRY, "dev": "eth1"})
    assert rig.read()["status"] == "conflict"
    rig.payload = [ENTRY]
    for change in ({"agent_instance_id": "other"}, {"host_id": "elsewhere"}, {"rows": [{"unknown": 42}]}):
        rig.replace = change
        reply = rig.read()
        assert reply["status"] in ("conflict", "unavailable") and reply["rows"] is None


def test_missing_capability_or_older_agent(rig, monkeypatch):
    with monkeypatch.context() as m:
        m.delitem(rig.agent._handlers, METHOD)
        assert rig.read()["status"] == "unsupported"
    with pytest.raises(ProtocolError):
        rig.agent.handle(METHOD, {**rig.calls[0], "argv": ["-r"]})
    rig.agent._capabilities = ()
    assert rig.read()["status"] == "unsupported" and not rig.commands


def test_empty_is_not_failure_or_truncation(rig, monkeypatch):
    with service._NEIGHBOUR_SLOT:
        assert rig.read()["status"] == "busy" and not rig.commands
    rig.payload = []
    assert rig.read()["rows"] == []
    rig.exit_status = 1
    reply = rig.read()
    assert reply["status"] == "unavailable" and reply["rows"] is None
    for error, status in [(PermissionError, "denied"), (TimeoutError, "unavailable")]:
        def fail(*args, **kwargs):
            raise error(PRIVATE)
        monkeypatch.setattr(neighbours.ip, "_collect", fail)
        reply = rig.read()
        assert reply["status"] == status and reply["rows"] is None


@pytest.mark.parametrize("data", [
    b" " * (neighbours.ip.MAX_BYTES + 1), b'[{"dst":"::1","dst":"::2"}]',
    b'[{"dst":"not.numeric"}]', b'[{"dst":"::1","used":true}]', b'[{"dst":"::1","updated":-1}]',
    json.dumps([ENTRY] * 1025).encode(),
], ids=["bytes", "duplicate", "address", "boolean", "negative", "entries"])
def test_limits_and_malformed_evidence(data):
    with pytest.raises(ValueError):
        neighbours.parse(data, "eth0")


def test_fixed_command_rejects_other_arguments():
    for name in ("all", "-r", "../eth0", "eth0 nud all", "eth0\n", "a" * 16):
        with pytest.raises(ValueError):
            neighbours.ip.device_command(neighbours.ip.NEIGHBOURS, name)
    with pytest.raises(ValueError):
        neighbours.ip.device_command(("ip", "neigh", "get"), "eth0")
