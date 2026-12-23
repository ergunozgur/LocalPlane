"""Synthetic D-Bus frames → real provider, agent dispatch and authenticated API."""
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from jeepney.low_level import HeaderFields as H
from jeepney.wrappers import new_error, new_method_return

from localplane.agent import service
from localplane.agent.capabilities import _probe_connectivity
from localplane.agent.providers import radio
from localplane.backend.app import classify_request
from localplane.backend.config import Settings
from localplane.protocol.capabilities import CAPABILITY_NETWORK_OBSERVE, CAPABILITY_NETWORK_RADIO_OBSERVE
from localplane.protocol.diagnostic_policy import LoadedDiagnosticPolicy
from localplane.protocol.wire import MUTATING_METHODS, Method, ProtocolError
from tests.conftest import TEST_AUTHORIZATION, FakeRunner, create_authenticated_app, json_result, write_interface
from tests.test_connectivity_store_isolation import fixture_context

DEVICE = "usb/2-5:1.9"
MODEM = radio.ROOT + "/Modem/19"
OTHER = radio.ROOT + "/Modem/3"
FIRST = radio.ROOT + "/Bearer/6"
SELECTED = radio.ROOT + "/Bearer/9"
WIFI = radio.nm.ROOT + "/Devices/31"
CELL = radio.nm.ROOT + "/Devices/24"
AP = radio.nm.ROOT + "/AccessPoint/57"
BODY = {"observation_id": "primary"}
PRIVATE = "private-123456789012345"


class Frames:
    """Replace only the connection; exercise Jeepney encoding and bounded reply decoding."""
    def __init__(self, sysfs):
        self.calls = []
        self.closed = False
        self.deny = None
        self.swap = None
        self.device = CELL
        self.name = "eth0"
        self.released = False
        self.unsupported = None
        self.xml = '<node><node name="3"/><node name="19"/></node>'
        self.values = {
            (OTHER, "Ports"): ("a(su)", [("eth0", 6), ("net2", 2)]),
            (MODEM, "Ports"): ("a(su)", [("ctl9", 6), ("eth0", 2)]),
            (MODEM, "Device"): ("s", "/sys/devices/test"),
            (MODEM, "Bearers"): ("ao", [FIRST, SELECTED]),
            (MODEM, "Model"): ("s", "Module K7"),
            (MODEM, "OperatorName"): ("s", "Test Mobile"),
            (MODEM, "RegistrationState"): ("u", 5),
            (MODEM, "State"): ("i", 8),
            (MODEM, "Sim"): ("o", radio.ROOT + "/SIM/13"),
            (MODEM, "UnlockRequired"): ("u", 1),
            (MODEM, "AccessTechnologies"): ("u", 1 << 14),
            (MODEM, "SupportedModes"): ("a(uu)", [(8, 0), (24, 8), (24, 16)]),
            (MODEM, "CurrentModes"): ("(uu)", (24, 8)),
            (MODEM, "SupportedIpFamilies"): ("u", 5),
            (MODEM, "Nr5g"): ("a{sv}", {}),
            (MODEM, "SignalQuality"): ("(ub)", (0, False)),
            (MODEM, "Lte"): ("a{sv}", {"rsrp": ("d", -99.5), "snr": ("d", 3.0),
                                       "cell": ("s", PRIVATE), "rsrq": ("s", PRIVATE)}),
            (FIRST, "Interface"): ("s", "other0"),
            (FIRST, "Connected"): ("b", True),
            (SELECTED, "Interface"): ("s", "eth0"),
            (SELECTED, "Connected"): ("b", False),
            (SELECTED, "Suspended"): ("b", False),
            (SELECTED, "Multiplexed"): ("b", False),
            (radio.nm.ROOT, "Version"): ("s", "1.46.0"),
            (CELL, "DeviceType"): ("u", 8), (CELL, "Managed"): ("b", True),
            (CELL, "Udi"): ("s", MODEM), (CELL, "IpInterface"): ("s", self.name),
            (CELL, "Interface"): ("s", "ctl9"),
            (WIFI, "DeviceType"): ("u", 2), (WIFI, "Udi"): ("s", sysfs),
            (WIFI, "Interface"): ("s", "eth0"), (WIFI, "IpInterface"): ("s", "eth0"),
            (WIFI, "ActiveAccessPoint"): ("o", AP), (WIFI, "Mode"): ("u", 2),
            (WIFI, "WirelessCapabilities"): ("u", 0x80000728),
            (WIFI, "Bitrate"): ("u", 54000), (AP, "Frequency"): ("u", 5180),
            (AP, "Strength"): ("y", 72), (radio.nm.ROOT, "WirelessEnabled"): ("b", True),
            (radio.nm.ROOT, "WirelessHardwareEnabled"): ("b", True),
        }

    def close(self):
        self.closed = True

    def send_and_get_reply(self, message, timeout):
        headers = message.header.fields
        path, member, dest = headers[H.path], headers[H.member], headers[H.destination]
        key = member if member != "Get" else message.body[1]
        second = (path, key) in self.calls
        self.calls.append((path, key))
        assert 0 < timeout <= 2 and message.header.flags & 2
        message.header.serial = len(self.calls)
        if key == self.deny:
            reply = new_error(message, radio.DBUS + ".Error.AccessDenied", "s", (PRIVATE,))
        elif key == self.unsupported:
            reply = new_error(message, radio.DBUS + ".Error.UnknownProperty", "s", (PRIVATE,))
        elif member == "GetNameOwner":
            assert dest == radio.DBUS
            owner = ":1.18" if message.body == (radio.nm.SERVICE,) else ":1.19" if self.swap == key and second else ":1.17"
            reply = new_method_return(message, "s", (owner,))
        else:
            assert dest == (":1.18" if path.startswith(radio.nm.ROOT) else ":1.17")
            if member == "Introspect":
                assert path == radio.ROOT + "/Modem"
                reply = new_method_return(message, "s", (self.xml,))
            elif member == "GetDeviceByIpIface":
                if self.released and message.body == (self.name,):
                    reply = new_error(message, radio.nm.SERVICE + ".UnknownDevice", "s", (PRIVATE,))
                else:
                    assert message.body == (("ctl9" if self.released else self.name),)
                    reply = new_method_return(message, "o", (self.device,))
            else:
                assert member == "Get" and headers[H.interface] == radio.DBUS + ".Properties"
                if key == "WirelessCapabilities":
                    assert path == WIFI and message.body == (radio.WIRELESS, key)
                value = self.values[path, key]
                if self.swap == key and second:
                    value = {"Ports": ("a(su)", [("other", 2)]), "Interface": ("s", "moved"),
                             "Udi": ("s", OTHER), "CurrentModes": ("(uu)", (8, 0)),
                             "ActiveAccessPoint": ("o", "/")}[key]
                reply = new_method_return(message, "v", (value,))
        reply.header.fields[H.sender] = dest
        parser = radio.nm._BoundedParser()
        parser.add_data(reply.serialise(serial=message.header.serial))
        return parser.get_next_message()


@pytest.fixture
def rig(tmp_path, monkeypatch, sysfs_net, link_argv, addr_argv):
    context, oid, boot = fixture_context(tmp_path, device_path=DEVICE)
    db = context.database
    link = write_interface(sysfs_net, "eth0", ifindex=2, device="2-5:1.9", subsystem="usb",
                           devtype="wwan", addr_assign_type="1")
    identity = {"name": "eth0", "ifindex": 2, "boot_id": boot, "network_namespace": "net:[7]",
                "mac_address": "aa:bb:cc:dd:ee:ff", "mac_is_permanent": False, "device_path": DEVICE,
                "sysfs_device": "/sys/devices/test/net/eth0"}
    frames = Frames(identity["sysfs_device"])
    calls = []

    def inventory(kind="wwan"):
        nonlocal link
        frames.device = WIFI if kind == "wireless" else CELL
        if link.name != frames.name:
            link = link.rename(sysfs_net / frames.name)
        if kind == "wireless":
            (link / "wireless").mkdir()
        batch = agent.handle("network.observe_interfaces", {})["observation"]
        assert batch["status"] == "ok" and "kernel_device" not in json.dumps(batch)
        row, = batch["interfaces"]
        assert row["facts"]["kind"] == kind and row["facts"]["device_path"] == DEVICE
        db.execute("UPDATE observations SET facts=?, observed_at=? WHERE observation_id='primary'",
                   (json.dumps(row["facts"]), row["observed_at"]))
        return row

    def kernel_identity(index, root):
        stat = (root / frames.name).stat()
        return {**identity, "kernel_device": f"{stat.st_dev}:{stat.st_ino}"}

    policy = LoadedDiagnosticPolicy("missing", None)
    monkeypatch.setattr("localplane.backend.app.load_diagnostic_policy", lambda: policy)
    monkeypatch.setattr(service, "load_diagnostic_policy", lambda: policy)
    monkeypatch.setattr(service.AgentService, "_discover", lambda self: (
        _probe_connectivity(CAPABILITY_NETWORK_RADIO_OBSERVE), _probe_connectivity(CAPABILITY_NETWORK_OBSERVE)))
    runner = FakeRunner({argv: json_result(argv, []) for argv in (link_argv, addr_argv)})
    agent = service.AgentService(root=tmp_path, sysfs_net=sysfs_net, runner=runner, helper_socket=tmp_path / "unused")
    agent._instance_id = "agent"
    monkeypatch.setattr(agent, "_identity", lambda: SimpleNamespace(host_id="host", boot_id=boot))
    monkeypatch.setattr("localplane.backend.radio.kernel_context", lambda: (boot, "net:[7]"))
    inventory()
    monkeypatch.setattr(radio, "kernel_identity", kernel_identity)
    monkeypatch.setattr(radio.nm, "_open_bounded_system_bus", lambda timeout: frames)
    outputs = {radio.ip.ADDRESS_COMMAND: b'[{"ifindex":2,"ifname":"eth0","addr_info":[]}]',
               radio.ip.COMMANDS["routes4"]: b'[{"dst":"default","dev":"other0","metric":1}]',
               radio.ip.COMMANDS["routes6"]: b'[]'}
    monkeypatch.setattr(radio.ip, "_collect", lambda argv, deadline: outputs[argv])

    def dispatch(path, codec, timeout_s, method, params, fail, **kwargs):
        assert timeout_s == 17 and method == Method.NETWORK_RADIO_OBSERVE
        token, method, params = codec.decode_request(codec.request("test", method, params))
        calls.append((method, params))
        try:
            frame = codec.ok(token, agent.handle(method, params))
        except ProtocolError as exc:
            frame = codec.failure(token, exc.code, exc.message, exc.detail)
        assert PRIVATE.encode() not in frame
        _, ok, answer, error = codec.decode_response(frame)
        if not ok:
            raise fail(error["code"], error["message"], error["detail"], True)
        return answer

    monkeypatch.setattr("localplane.backend.agent_client.ipc.call", dispatch)
    app = create_authenticated_app(Settings(tmp_path / "fixture.db", tmp_path / "unused", 1, 60, "WARNING", False), db)
    path = f"/api/v1/network/interfaces/{oid}/radio"
    try:
        with TestClient(app) as client:
            def read(body=BODY):
                response = client.post(path, headers=TEST_AUTHORIZATION, json=body)
                assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
                assert PRIVATE not in response.text
                return response.json()

            yield SimpleNamespace(read=read, db=db, frames=frames, client=client, path=path, identity=identity,
                                  agent=agent, inventory=inventory, calls=calls, outputs=outputs)
    finally:
        db.close()


def test_authenticated_transient_registered_disconnected(rig, caplog):
    assert classify_request("POST", rig.path) == "read"
    assert Method.NETWORK_RADIO_OBSERVE not in MUTATING_METHODS
    assert rig.client.post(rig.path, json=BODY).status_code == 401
    assert rig.client.post("/api/v1/session", headers=TEST_AUTHORIZATION).status_code == 200
    assert rig.client.post(rig.path, json=BODY).status_code == 403
    for field in ("name", "apn"):
        invalid = rig.client.post(rig.path, headers=TEST_AUTHORIZATION, json={**BODY, field: PRIVATE})
        assert invalid.status_code == 422 and PRIVATE not in invalid.text
        assert invalid.headers["cache-control"] == "no-store"
    assert rig.client.post(rig.path + "?scan=1", headers=TEST_AUTHORIZATION, json=BODY).status_code == 400
    assert rig.read({"observation_id": "earlier"})["status"] == "stale"
    assert not rig.calls
    with pytest.raises(ProtocolError):
        rig.agent.handle("network.radio_observe", {"ifindex": True, "provider": "arbitrary"})
    before = rig.db.query_one("SELECT total_changes() AS n")["n"]
    result = rig.read()
    assert result["status"] == "observed"
    stamp = rig.db.query_one("SELECT observed_at FROM observations WHERE observation_id='primary'")["observed_at"]
    assert rig.calls == [("network.radio_observe", {"ifindex": 2, "kind": "wwan", "name": "eth0",
                                                   "device_path": DEVICE, "observed_at": stamp})]
    cell = result["cellular"]
    assert cell["registration"] == "Registered · roaming" and cell["technologies"] == ["LTE"]
    assert cell["sim_object"] is True and cell["lock"] == "None required"
    caps = cell["capabilities"]
    assert caps["modes"] == [{"allowed": 8, "preferred": 0}, {"allowed": 24, "preferred": 8},
                             {"allowed": 24, "preferred": 16}]
    assert caps["current_mode"] == caps["modes"][1] and caps["ip_families"] == ["IPv4", "IPv4v6"]
    assert caps["nm_auto"] == "available" and cell["nr5g"] is None
    assert cell["quality"] == 0 and cell["recent"] is False
    assert cell["lte"] == {"rsrp": -99.5, "snr": 3.0, "rsrq": None, "rssi": None}
    assert cell["bearers"]["matching"] == [{"connected": False, "suspended": False, "multiplexed": False}]
    assert cell["bearers"]["other"] == 1
    assert result["network"] == dict(ipv4=0, ipv6=0, defaults4=0, defaults6=0, addresses=[], default_routes=[])
    assert rig.frames.closed and len(rig.frames.calls) <= radio.MAX_CALLS
    assert all(key in {"GetNameOwner", "Introspect", "GetDeviceByIpIface"} or (path, key) in rig.frames.values
               for path, key in rig.frames.calls)
    assert rig.db.query_one("SELECT total_changes() AS n")["n"] == before
    assert PRIVATE not in caplog.text


def test_missing_agent_method_or_capability_is_not_an_absent_modem(rig, monkeypatch):
    with monkeypatch.context() as m:
        m.delitem(rig.agent._handlers, Method.NETWORK_RADIO_OBSERVE)
        assert rig.read()["status"] == "unsupported"
    monkeypatch.setattr(rig.agent, "_capabilities", ())
    assert rig.read()["status"] == "unsupported"
    assert not rig.frames.calls


def test_stale_during_read_and_wrong_agent_do_not_publish(rig, monkeypatch):
    with monkeypatch.context() as m:
        m.setattr(rig.agent, "_instance_id", "replacement")
        assert rig.read()["status"] == "conflict"
    monkeypatch.setattr(rig.frames, "close", lambda: rig.db.execute(
        "UPDATE observations SET observed_at='2001-01-01T00:00:00+00:00' WHERE observation_id='primary'"))
    assert rig.read()["status"] == "stale"
    rig.calls.clear()
    assert rig.read()["status"] == "stale" and not rig.calls


def test_multiple_matching_bearers_preserve_each_state_and_do_not_imply_selection(rig):
    values = rig.frames.values
    values[FIRST, "Interface"] = ("s", "eth0")
    values[FIRST, "Suspended"] = ("b", False)
    values[FIRST, "Multiplexed"] = ("b", True)
    values[MODEM, "RegistrationState"] = ("u", 1)
    values[MODEM, "UnlockRequired"] = ("u", 2)
    cell = rig.read()["cellular"]
    assert [row["connected"] for row in cell["bearers"]["matching"]] == [True, False]
    assert cell["registration"] == "Registered · home" and cell["lock"] == "Unlock required"
    values[MODEM, "Bearers"] = ("ao", [])
    assert rig.read()["cellular"]["bearers"]["matching"] == []


def test_connected_and_unbound_are_separate_from_installed_routes(rig):
    values = rig.frames.values
    values[SELECTED, "Connected"] = ("b", True)
    values[SELECTED, "Suspended"] = ("b", True)
    values[SELECTED, "Multiplexed"] = ("b", True)
    values[FIRST, "Interface"] = ("s", "")
    values[FIRST, "Connected"] = ("b", False)
    rig.outputs[radio.ip.COMMANDS["routes4"]] = b'[{"dst":"default","dev":"eth0","metric":404,"gateway":"192.0.2.1","table":100}]'
    rig.outputs[radio.ip.COMMANDS["routes6"]] = b'[{"dst":"default","nhid":1}]'
    rig.outputs[radio.ip.ADDRESS_COMMAND] = b'[{"ifindex":2,"ifname":"eth0","addr_info":[{"local":"192.0.2.4","prefixlen":24}]}]'
    result = rig.read()
    assert result["status"] == "partial"
    group = result["cellular"]["bearers"]
    assert group["matching"] == [{"connected": True, "suspended": True, "multiplexed": True}]
    assert group["unbound"] == group["unbound_disconnected"] == 1
    assert result["network"] == dict(ipv4=1, ipv6=0, defaults4=1, defaults6=None, addresses=["192.0.2.4/24"],
                                      default_routes=[dict(family="IPv4", gateway="192.0.2.1", table="100", metric=404)])


@pytest.mark.parametrize("swap", ["GetNameOwner", "Ports", "Interface", "Udi", "CurrentModes"])
def test_changing_provider_discards_join(rig, swap):
    rig.frames.swap = swap
    result = rig.read()
    assert result["status"] == "conflict" and not result["cellular"]


def test_ambiguous_control_only_and_bounded_discovery(rig):
    original = rig.frames.xml
    rig.frames.xml = "<node/>"
    assert rig.read()["status"] == "absent"
    rig.frames.xml = original
    rig.frames.values[OTHER, "Ports"] = ("a(su)", [("eth0", 2)])
    assert rig.read()["status"] == "conflict"
    rig.frames.xml = '<node><node name="19"/></node>'
    rig.frames.values[MODEM, "Ports"] = ("a(su)", [("eth0", 6)])
    assert rig.read()["status"] == "absent"
    rig.frames.xml = "<node>" + '<node name="19"/>' * 9 + "</node>"
    assert rig.read()["status"] == "unavailable"


def test_discovery_budget_exhaustion_after_first_match_does_not_attribute(rig, monkeypatch):
    rig.frames.xml = '<node><node name="19"/><node name="3"/></node>'
    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(radio, "time", SimpleNamespace(monotonic=lambda: clock.now))
    send = rig.frames.send_and_get_reply
    timeouts = []

    def delayed(message, timeout):
        timeouts.append(timeout)
        reply = send(message, timeout)
        if rig.frames.calls[-1][1] == "Introspect":
            clock.now = 7.75
        elif rig.frames.calls[-1][1] == "Ports":
            clock.now = 8.0
        return reply

    monkeypatch.setattr(rig.frames, "send_and_get_reply", delayed)
    result = rig.read()
    assert timeouts == [2.0, 2.0, 0.25]
    assert rig.frames.closed and rig.frames.calls[-1] == (MODEM, "Ports")
    assert result["status"] == "unavailable" and not result["cellular"]


def test_reused_name_index_boot_namespace_and_kernel_generation(rig, monkeypatch, sysfs_net):
    with monkeypatch.context() as m:
        m.setitem(rig.frames.values, (MODEM, "Device"), ("s", "/sys/devices/tes"))
        assert rig.read()["status"] == "conflict"
    for key, changed in (("ifindex", 3), ("device_path", "other"), ("name", "other"), ("boot_id", "other"),
                         ("network_namespace", "net:[9]")):
        with monkeypatch.context() as m:
            m.setitem(rig.identity, key, changed)
            assert rig.read()["status"] == "conflict"
    before = radio.kernel_identity(2, sysfs_net)
    identities = iter([before, {**before, "kernel_device": "2:7"}])
    monkeypatch.setattr(radio, "kernel_identity", lambda *_: next(identities))
    assert rig.read()["status"] == "conflict"


def test_same_slot_replacement_before_read_requires_new_full_inventory(rig, sysfs_net):
    old = radio.kernel_identity(2, sysfs_net)
    (sysfs_net / "eth0").rename(sysfs_net.parent / "removed")
    write_interface(sysfs_net, "eth0", ifindex=2, device="2-5:1.9", devtype="wwan", addr_assign_type="1")
    new = radio.kernel_identity(2, sysfs_net)
    assert old["kernel_device"] != new["kernel_device"] and old == {**new, "kernel_device": old["kernel_device"]}
    assert rig.read()["status"] == "conflict"
    original = rig.calls[-1][1]
    rig.agent.handle("network.observe_interfaces", {"names": ["eth0"]})
    assert rig.read()["status"] == "conflict"
    current = rig.inventory()
    assert rig.agent.handle("network.radio_observe", original) == {"status": "conflict"}
    wrong_kind = {**original, "observed_at": current["observed_at"], "kind": "wireless"}
    assert rig.agent.handle("network.radio_observe", wrong_kind) == {"status": "conflict"}
    assert not rig.frames.calls and not rig.frames.closed
    assert rig.read()["status"] == "observed"


def test_missing_generation_blocks_only_radio(rig, sysfs_net, monkeypatch):
    stat = type(sysfs_net).stat

    def unavailable(path, *args, **kwargs):
        if path == sysfs_net / "eth0":
            raise PermissionError
        return stat(path, *args, **kwargs)

    with monkeypatch.context() as m:
        m.setattr(type(sysfs_net), "stat", unavailable)
        row = rig.inventory()
        assert row["fidelity"] == "complete"
    assert rig.read()["status"] == "conflict" and not rig.frames.calls


@pytest.mark.parametrize("label", ["AA-BB-CC-DD-EE-FF", "aabbccddeeff", "aabb.ccdd.eeff", "PIN1234", "PUKabcd"])
def test_private_model_and_operator_labels_are_discarded(rig, label, caplog):
    for prop in ("Model", "OperatorName"):
        rig.frames.values[MODEM, prop] = ("s", label)
    result = rig.read()
    assert result["cellular"]["model"] is result["cellular"]["operator"] is None
    assert label not in json.dumps(result) and label not in caplog.text


def test_denial_partial_unknown_and_redaction(rig, caplog):
    rig.frames.deny = "Ports"
    assert rig.read()["status"] == "denied"
    rig.frames.deny = "Lte"
    rig.frames.values[MODEM, "OperatorName"] = ("s", PRIVATE)
    rig.frames.values[MODEM, "RegistrationState"] = ("u", 999)
    rig.frames.values[MODEM, "Sim"] = ("o", "/")
    rig.frames.values[MODEM, "UnlockRequired"] = ("u", 0)
    result = rig.read()
    assert result["status"] == "partial" and result["access_denied"]
    cell = result["cellular"]
    assert cell["sim_object"] is False and cell["lock"] is None
    assert cell["operator"] is cell["registration"] is cell["lte"] is None
    assert PRIVATE not in caplog.text


@pytest.mark.parametrize("mode,access", [(8, 14), (16, 15)])
def test_mbim_nonstandard_net_name_exact_single_mode(rig, mode, access):
    rig.frames.name = rig.identity["name"] = "field.x-17"
    rig.identity["sysfs_device"] = "/sys/devices/test/net/field.x-17"
    rig.outputs[radio.ip.ADDRESS_COMMAND] = b'[{"ifindex":2,"ifname":"field.x-17","addr_info":[]}]'
    rig.db.execute("UPDATE objects SET display_name='field.x-17' WHERE object_id=?", (rig.path.split("/")[-2],))
    rig.inventory()
    values = rig.frames.values
    values[MODEM, "Ports"] = ("a(su)", [("controlB", 7), ("field.x-17", 2)])
    values[CELL, "Interface"] = ("s", "controlB")
    values[CELL, "IpInterface"] = ("s", "field.x-17")
    values[MODEM, "SupportedModes"] = ("a(uu)", [(mode, 0)])
    values[MODEM, "CurrentModes"] = ("(uu)", (mode, 0))
    values[MODEM, "AccessTechnologies"] = ("u", 1 << access)
    if mode == 16:
        values[MODEM, "Nr5g"] = ("a{sv}", {"rsrp": ("d", -92.0), "cell": ("s", PRIVATE)})
    cell = rig.read()["cellular"]
    assert cell["capabilities"]["modes"] == [{"allowed": mode, "preferred": 0}]
    assert cell["capabilities"]["nm_auto"] == "available"
    if mode == 16:
        assert cell["nr5g"]["rsrp"] == -92.0 and cell["technologies"] == ["5G NR"]


@pytest.mark.parametrize("path,key,value,expected", [
    (CELL, "Udi", OTHER, "conflict"), (CELL, "Managed", False, "unmanaged"),
    (CELL, "IpInterface", "other", "conflict"), (CELL, "Interface", "not-a-port", "conflict"),
    (CELL, "DeviceType", 2, "conflict"), (radio.nm.ROOT, "Version", "1.2.0", "unknown"),
])
def test_automatic_requires_confirmed_manager_binding(rig, path, key, value, expected):
    values = rig.frames.values
    values[path, key] = (values[path, key][0], value)
    assert rig.read()["cellular"]["capabilities"]["nm_auto"] == expected


def test_released_ip_requires_single_control_and_net_pair(rig):
    rig.frames.released = True
    rig.frames.values[CELL, "IpInterface"] = ("s", "")
    assert rig.read()["cellular"]["capabilities"]["nm_auto"] == "available"
    rig.frames.values[MODEM, "Ports"] = ("a(su)", [("ctl9", 6), ("eth0", 2), ("second", 2)])
    assert rig.read()["cellular"]["capabilities"]["nm_auto"] == "unavailable"


def test_denied_unsupported_invalid_and_unreadable_interface(rig):
    rig.frames.deny = "SupportedModes"
    rig.frames.unsupported = "SupportedIpFamilies"
    rig.frames.values[MODEM, "CurrentModes"] = ("(uu)", (8, 16))
    caps = rig.read()["cellular"]["capabilities"]
    assert caps["modes"] is None and caps["modes_status"] == "denied"
    assert caps["ip_families"] is None and caps["ip_families_status"] == "unsupported"
    assert caps["current_mode"] is None and caps["current_mode_status"] == "unknown"
    rig.frames.deny = "Interface"
    rows = rig.read()["cellular"]["bearers"]
    assert rows["unknown_interface"] == 2 and rows["unbound"] == 0


def test_wifi_current_ap_only_disabled_and_replaced(rig):
    rig.inventory("wireless")
    result = rig.read()
    assert result["wifi"] == dict(enabled=True, hardware_enabled=True, active_ap=True, mode="Infrastructure",
                                  bitrate_kbps=54000, frequency_mhz=5180, strength=72, wireless_capabilities=0x80000728)
    assert rig.frames.calls.count((WIFI, "WirelessCapabilities")) == 1
    assert {key for path, key in rig.frames.calls if path == WIFI} == {
        "IpInterface", "DeviceType", "Udi", "Interface", "ActiveAccessPoint", "WirelessCapabilities", "Mode", "Bitrate"
    }
    assert {key for path, key in rig.frames.calls if path == AP} == {"Strength", "Frequency"}
    assert (WIFI, "ActiveAccessPoint") in rig.frames.calls
    assert not {"RequestScan", "LastScan", "GetAccessPoints", "GetAllAccessPoints", "Ssid"} & {
        key for _, key in rig.frames.calls
    }
    rig.frames.calls.clear()
    rig.frames.swap = "ActiveAccessPoint"
    assert rig.read()["status"] == "conflict"
    rig.frames.calls.clear()
    rig.frames.swap = None
    rig.frames.values[WIFI, "ActiveAccessPoint"] = ("o", "/")
    rig.frames.values[radio.nm.ROOT, "WirelessEnabled"] = ("b", False)
    result = rig.read()
    assert result["wifi"]["enabled"] is False and result["wifi"]["active_ap"] is False
    assert all(path != AP for path, _ in rig.frames.calls)
    rig.frames.values[WIFI, "IpInterface"] = ("s", "other")
    assert rig.read()["status"] == "conflict"


@pytest.mark.parametrize("failure", ["deny", "unsupported", "wrong_type"])
def test_wifi_optional_capabilities_preserve_link_evidence(rig, failure):
    rig.inventory("wireless")
    if failure == "wrong_type":
        rig.frames.values[WIFI, "WirelessCapabilities"] = ("s", PRIVATE)
    else:
        setattr(rig.frames, failure, "WirelessCapabilities")
    result = rig.read()
    assert result["status"] == "partial" and result["access_denied"] is (failure == "deny")
    assert result["wifi"]["wireless_capabilities"] is None
    assert result["wifi"]["frequency_mhz"] == 5180


def test_wifi_disabled_hardware_and_device_replacement(rig):
    rig.inventory("wireless")
    rig.frames.values[WIFI, "ActiveAccessPoint"] = ("o", "/")
    rig.frames.values[radio.nm.ROOT, "WirelessHardwareEnabled"] = ("b", False)
    result = rig.read()
    assert result["wifi"]["hardware_enabled"] is False
    assert result["wifi"]["wireless_capabilities"] == 0x80000728
    rig.frames.calls.clear()
    rig.frames.swap = "Udi"
    result = rig.read()
    assert (WIFI, "WirelessCapabilities") in rig.frames.calls
    assert result["status"] == "conflict" and result["wifi"] is None


@pytest.mark.parametrize("flags", [None, 0, -1, 2**32, True, "32"])
def test_wifi_agent_contract_accepts_legacy_omission_and_only_uint32(rig, monkeypatch, flags):
    rig.inventory("wireless")
    handle = rig.agent.handle

    def answer(method, params):
        result = handle(method, params)
        if flags is None:
            del result["wifi"]["wireless_capabilities"]
        else:
            result["wifi"]["wireless_capabilities"] = flags
        return result

    monkeypatch.setattr(rig.agent, "handle", answer)
    result = rig.read()
    if flags is None or flags == 0:
        assert result["wifi"]["wireless_capabilities"] == flags
        assert result["wifi"]["active_ap"] is True
    else:
        assert result["status"] == "unavailable" and result["wifi"] is None
