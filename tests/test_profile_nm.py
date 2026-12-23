"""Serialized synthetic D-Bus messages through the private Run/Change composition."""
from datetime import datetime, timedelta
from itertools import count
from types import SimpleNamespace
import socket

from jeepney.io import blocking
from jeepney.io.blocking import DBusConnection
from jeepney.low_level import HeaderFields as H, Message
from jeepney.wrappers import new_method_return
import pytest

from localplane.agent.providers import profile_nm as nm
from localplane.agent.providers.connectivity_nm import _BoundedParser
from localplane.agent.providers.linux_route import LinuxRouteProvider
from localplane.agent.providers.profile_settings import _wire
from localplane.backend import profile_execution, profile_nm as bridge, profile_operation
from localplane.backend.profile_observer import Dispatch
from localplane.backend.agent_client import AgentError
from localplane.backend.api.profile_schemas import ProfileDraft, ProfileFields
from localplane.backend.domain.management_path import read_transport
from localplane.backend.profile_operation import OPERATION, bind
from localplane.backend.runs import RunRefused
from tests.conftest import FakeRouteQuery, netlink_route
from tests.test_network_profile import HOST, UUID, DEVICE, rig, refresh
from tests.test_profile_transaction import POLICY, NEW, now, observe_interface


OLD = "192.0.2.9"
PEER = "198.51.100.7"
GW = "192.0.2.1"
DNS = "192.0.2.53"
CP = nm.ROOT + "/Checkpoint/8"
CREATE, SAVE, APPLY, KEEP, UNDO = (
    "CheckpointCreate", "Update2", "Reapply", "CheckpointDestroy", "CheckpointRollback")


def automatic():
    return {
        "connection": {"type": ("s", "802-3-ethernet"), "id": ("s", "LAN"),
                       "uuid": ("s", UUID), "interface-name": ("s", "eth0"),
                       "permissions": ("as", []), "timestamp": ("t", 1700000000)},
        "802-3-ethernet": {"mtu": ("u", 1500)},
        "ipv4": {"method": ("s", "auto"), "address-data": ("aa{sv}", []),
                 "addresses": ("aau", []), "route-data": ("aa{sv}", []), "routes": ("aau", [])},
        "ipv6": {"method": ("s", "disabled"), "addr-gen-mode": ("i", 1)},
        "proxy": {},
    }


class Daemon:
    """Only the external provider and socket endpoints are simulated."""
    owner = ":1.50"
    device = nm.ROOT + "/Devices/1"
    active = nm.ROOT + "/ActiveConnection/1"
    settings = nm.ROOT + "/Settings/1"
    checkpoint = None
    revision, generation = 22, 9
    lost = fault = None
    elapsed = 0
    save_latency_ms = 0
    bus_id = "a" * 32

    def __init__(self):
        self.saved, self.applied = automatic(), automatic()
        self.calls = []
        self.devices = [self.device]

    def restore(self):
        self.checkpoint = None
        self.saved, self.applied = automatic(), automatic()
        self.active += "2"
        self.revision += 1
        self.generation += 1

    def prop(self, path, interface, name):
        properties = {
            nm.ROOT: (nm.MANAGER, {"Version": ("s", "1.46.0"),
                                   "Checkpoints": ("ao", [self.checkpoint] if self.checkpoint else [])}),
            self.device: (nm.DEVICE, {"Interface": ("s", "eth0"), "IpInterface": ("s", "eth0"),
                                      "DeviceType": ("u", 1), "Managed": ("b", True),
                                      "State": ("u", 100), "ActiveConnection": ("o", self.active)}),
            self.active: (nm.ACTIVE, {"State": ("u", 2), "StateFlags": ("u", 0), "Devices": ("ao", self.devices),
                                      "Connection": ("o", self.settings), "Uuid": ("s", UUID)}),
            self.settings: (nm.SETTINGS, {"VersionId": ("t", self.revision), "Flags": ("u", 0),
                                          "Unsaved": ("b", False)}),
            self.checkpoint: (nm.MANAGER + ".Checkpoint", {
                "Devices": ("ao", [self.device] if self.fault != "scope" else []),
                "RollbackTimeout": ("u", 60), "Created": ("x", self.created if self.checkpoint else 0)}),
        }
        expected, props = properties[path]
        assert interface == expected
        return props[name]

    def reply(self, request, timeout):
        msg = Message.from_buffer(request.serialise(serial=1))
        fields = msg.header.fields
        name, destination, path = fields[H.member], fields[H.destination], fields[H.path]
        assert 0 < timeout <= (8 if name == SAVE else 1.5)
        args = msg.body
        if destination == "org.freedesktop.DBus":
            signature, body = "s", ({"GetNameOwner": self.owner, "GetId": self.bus_id}[name],)
        else:
            assert destination == self.owner
            if name == "Introspect":
                interface = {nm.ROOT: nm.MANAGER, self.settings: nm.SETTINGS, self.device: nm.DEVICE}[path]
                methods = {
                    nm.MANAGER: {CREATE: (["ao", "u", "u"], ["o"]), KEEP: (["o"], []),
                                 UNDO: (["o"], ["a{su}"])},
                    nm.DEVICE: {APPLY: (["a{sa{sv}}", "t", "u"], []),
                                "GetAppliedConnection": (["u"], ["a{sa{sv}}", "t"])},
                    nm.SETTINGS: {SAVE: (["a{sa{sv}}", "u", "a{sv}"], ["a{sv}"]),
                                  "GetSettings": ([], ["a{sa{sv}}"])},
                }[interface]
                xml = f'<node><interface name="{interface}">'
                for member, (inputs, outputs) in methods.items():
                    xml += f'<method name="{member}">'
                    xml += "".join(f'<arg type="{s}"/>' for s in inputs)
                    xml += "".join(f'<arg direction="out" type="{s}"/>' for s in outputs)
                    xml += "</method>"
                if self.fault == "xml":
                    xml = xml.replace("Update2", "Update")
                signature, body = "s", (xml + "</interface></node>",)
            elif name == "GetPermissions":
                signature, body = "a{ss}", ({f"org.freedesktop.NetworkManager.{key}": "yes"
                    for key in ("network-control", "checkpoint-rollback", "settings.modify.system")},)
            elif name == "Get":
                signature, body = "v", (self.prop(path, *args),)
            elif name == "GetDeviceByIpIface":
                assert args == ("eth0",)
                signature, body = "o", (self.device,)
            elif name == "GetSettings":
                assert path == self.settings
                signature, body = "a{sa{sv}}", (self.saved,)
            elif name == "GetAppliedConnection":
                assert path == self.device and args == (0,)
                signature, body = "a{sa{sv}}t", (self.applied, self.generation)
            else:
                self.calls.append(name)
                signature, body = self.mutate(name, path, args)
                if name == SAVE:
                    self.save_timeout = timeout
                    self.elapsed += min(self.save_latency_ms, int(timeout * 1000))
                    if self.save_latency_ms >= timeout * 1000:
                        raise TimeoutError
                if self.lost == name:
                    raise TimeoutError("not-for-history")
        response = new_method_return(msg, signature, body)
        response.header.fields[H.sender] = destination if self.fault != "sender" else ":1.99"
        return Message.from_buffer(response.serialise(serial=2))

    def mutate(self, name, path, args):
        if name == CREATE:
            assert not self.checkpoint and args == ([self.device], 60, 0) and path == nm.ROOT
            self.checkpoint, self.created = CP, nm.boot_ms()
            if self.fault == "stale":
                self.created -= 2000
            return "o", (CP,)
        assert self.checkpoint == CP
        if name in (SAVE, APPLY):
            payload, version, options = args
            group = payload["ipv4"]
            assert group == {
                "method": ("s", "manual"), "address-data": ("aa{sv}", [
                    {"address": ("s", NEW), "prefix": ("u", 24)}]),
                "route-data": ("aa{sv}", []), "routes": ("aau", []),
                "gateway": ("s", GW), "route-metric": ("x", 100),
                "ignore-auto-dns": ("b", True), "dns": ("au", [_wire(DNS)])}
            assert payload == automatic() | {"ipv4": group}
            group.update({"dns-data": ("as", [DNS]), "addresses": ("aau", [[_wire(NEW), 24, _wire(GW)]])})
            if name == SAVE:
                assert path == self.settings and version == 1 and options == {"version-id": ("t", 22)}
                self.saved = payload
                self.revision += 1
                if self.fault == "reload":
                    self.revision += 1
                if self.fault == "edited":
                    self.saved["802-3-ethernet"]["mtu"] = ("u", 1300)
                return "a{sv}", ({},)
            assert path == self.device and version == 9 and options == 0
            self.applied = payload
            self.generation += 1
            return None, ()
        assert path == nm.ROOT and args == (CP,)
        if name == UNDO:
            self.restore()
            return "a{su}", ({self.device: 0},)
        assert name == KEEP
        self.checkpoint = None
        return None, ()


@pytest.fixture
def lab(rig, monkeypatch):
    return profile_lab(rig, monkeypatch)


def profile_lab(rig, monkeypatch):
    client, base, passive, db, _ = rig
    ctx = client.app.state.context
    daemon = Daemon()
    monkeypatch.setattr(passive, "settings", lambda *_: daemon.saved)
    monkeypatch.setattr(passive, "applied", lambda *_: (daemon.applied, daemon.generation))
    record = ctx.ingestor.objects.get(base.split("/")[-2])
    observe_interface(db, record, OLD)
    caps = [dict(capability=str(OPERATION), status="available", mutating=True, version="1",
                 discovered_at=now().isoformat(), summary="fixture")]
    ctx.ingestor.agents.replace_capabilities("agent", caps)
    snapshot = refresh(client, base)
    record = ctx.ingestor.objects.get(record.object_id)
    draft = ProfileDraft(digest=snapshot["profile_editor"]["digest"], family="ipv4", changes=ProfileFields(
        method="manual", addresses=[NEW + "/24"], gateway=GW, route_metric=100,
        ignore_auto_dns=True, dns_servers=[DNS]))
    target = bridge.target_from(ctx, record, POLICY)
    identity = dict(name="eth0", ifindex=2, boot_id=target.boot, device_path=DEVICE, mac_address=None,
                    mac_is_permanent=None, kernel_device="1:2", sysfs_device="/sys/devices/virtual/net/eth0",
                    network_namespace="net:[1]")
    host = dict(host_id=HOST, boot_id=target.boot)
    hello = dict(host=host, agent={"agent_instance_id": "agent"}, capabilities=caps)
    monkeypatch.setattr(ctx.client, "hello", lambda: hello)
    monkeypatch.setattr(bridge, "identify_host", lambda: SimpleNamespace(**host, identity_confidence="high"))
    monkeypatch.setattr(bridge, "kernel_identity", lambda index: identity)
    monkeypatch.setattr(nm, "boot_ms", lambda: 5_000_000 + daemon.elapsed)
    def send_timeout(seconds):
        assert 0 < seconds <= 1.5

    monkeypatch.setattr(nm, "prep_socket", lambda *a, **k: SimpleNamespace(settimeout=send_timeout))

    def connect(connection, sock, timeout):
        connection.sock, connection.peer = socket.socketpair()
        connection.unique_name = f":1.{next(names)}"
        connection.parser = _BoundedParser()
        connection.outgoing_serial = count(100)

    names = count(60)

    def close(connection):
        connection.sock.close()
        connection.peer.close()

    def send(connection, message, serial):
        reply = daemon.reply(message, connection.call_timeout)
        reply.header.fields[H.reply_serial] = serial
        reply.header.fields[H.destination] = connection.unique_name
        connection.peer.sendall(reply.serialise(serial=2))

    call = Dispatch.call

    def dispatch(self, connection, message, timeout):
        connection.call_timeout = timeout
        return call(self, connection, message, timeout)

    monkeypatch.setattr(nm._Connection, "__init__", connect)
    monkeypatch.setattr(nm._Connection, "close", close)
    monkeypatch.setattr(nm._Connection, "send", send)
    monkeypatch.setattr(Dispatch, "call", dispatch)
    monkeypatch.setattr(DBusConnection, "send_and_get_reply",
                        lambda _, msg, timeout: daemon.reply(msg, timeout))
    grant = set()
    session = bridge.compose(ctx, POLICY, grant=target, authority=grant.__contains__)
    local = OLD

    def route(peer):
        assert peer == PEER
        query = FakeRouteQuery(replies={peer: netlink_route(
            destination=peer, preferred_source=local, oif_index=2, gateway=GW)})
        return dict(host_id=HOST, agent_instance_id="agent",
                    route=LinuxRouteProvider(query=query).observe_route(peer).as_dict())

    monkeypatch.setattr(ctx.client, "observe_route", route)
    sock = SimpleNamespace(family=socket.AF_INET, type=socket.SOCK_STREAM,
                           getpeername=lambda: (PEER, 123), getsockname=lambda: (local, 456))
    case = SimpleNamespace(ctx=ctx, client=client, record=record, draft=draft, db=db, daemon=daemon, session=session,
                           target=target, identity=identity, hello=hello, grant=grant, sock=sock)

    def apply():
        plan = session.bind(draft)
        grant.add(plan)
        old = session.path(sock)
        run = session.runs.create(OPERATION, record, old, profile=plan).run
        case.run, case.old, case.plan = run, old, plan
        case.digest = run.preview.preview_digest
        session.changes.confirm(run, preview_id=run.preview.preview_id,
                                expected_preview_digest=case.digest, acknowledge=True,
                                acknowledge_object=target.interface, management_path=old)
        return session.changes.apply(run, old)

    def keep():
        nonlocal local
        local = NEW
        observe_interface(db, record)
        return session.changes.guard_keep(case.run, session.path(sock), acknowledge=True,
                                          expected_preview_digest=case.digest)

    def reconnect():
        nonlocal local
        local = NEW

    case.apply, case.keep, case.reconnect = apply, keep, reconnect
    return case


def test_complete_dhcp_to_checkpoint_to_explicit_keep(lab):
    with pytest.raises(ValueError):
        bind(lab.ctx, lab.record, POLICY, lab.draft)  # compact omissions alone are not proof
    result = lab.apply()
    assert result.run.state == "guarded" and result.change.verification_outcome == "verified"
    assert lab.daemon.calls == [CREATE, SAVE, APPLY]
    # Apply returned normally. The writer process is alive but its two
    # dispatch scopes have closed, independently of any later Keep decision.
    receipts = lab.db.query("""
        SELECT e.change_id, r.method FROM profile_call_receipts r
        JOIN run_events e ON e.event_id = r.dispatch_id
        WHERE e.run_id = ? ORDER BY e.sequence
        """, (lab.run.run_id,))
    assert [(r["change_id"], r["method"]) for r in receipts] == [
        (result.change.change_id, SAVE), (result.change.change_id, APPLY)]
    with pytest.raises(RunRefused):
        lab.session.changes.guard_keep(lab.run, lab.old, acknowledge=True, expected_preview_digest=lab.digest)
    assert lab.keep().run.state == "succeeded"
    assert lab.session.inspect().saved == lab.session.inspect().applied == lab.plan.after
    assert lab.daemon.calls == [CREATE, SAVE, APPLY, KEEP]


@pytest.mark.parametrize("latency_ms", [2200, 5500, 9000])
def test_disk_reply_budget_does_not_extend_path_or_replay(lab, monkeypatch, latency_ms):
    daemon = lab.daemon
    daemon.save_latency_ms = latency_ms

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.now(tz) + timedelta(milliseconds=daemon.elapsed)

    monkeypatch.setattr(profile_operation, "datetime", Clock)
    monkeypatch.setattr(bridge, "_now", lambda: now() + timedelta(milliseconds=daemon.elapsed))
    monkeypatch.setattr(profile_execution, "_now", bridge._now)
    result = lab.apply()
    assert daemon.save_timeout == 8
    if latency_ms == 2200:
        assert result.run.state == "guarded" and daemon.calls == [CREATE, SAVE, APPLY]
        return
    assert result.run.state == "recovery_required"
    assert result.change.mutation_outcome == ("written" if latency_ms == 5500 else "write_unknown")
    assert daemon.applied == automatic() and daemon.saved != daemon.applied
    daemon.restore()
    lab.session.changes.settle_interrupted()
    assert lab.session.changes.lock_for(lab.run.run_id)
    assert daemon.calls == [CREATE, SAVE]


def test_disk_wait_is_clipped_to_checkpoint_margin(lab, monkeypatch):
    save = nm._Bus.save

    def late(bus, *args, **kwargs):
        lab.daemon.elapsed = 57_000  # one second left before the dispatch margin
        return save(bus, *args, **kwargs)

    monkeypatch.setattr(nm._Bus, "save", late)
    lab.daemon.save_latency_ms = 1200
    result = lab.apply()
    assert lab.daemon.save_timeout == 1 and result.change.mutation_outcome == "write_unknown"
    assert result.run.state == "recovery_required" and lab.daemon.calls == [CREATE, SAVE]


@pytest.mark.parametrize("wrong", ["sender", "destination", "serial", "method", "lost"])
def test_observer_rejects_unmatched_return(wrong):
    daemon = Daemon()
    request = nm.new_method_call(nm.DBusAddress(daemon.settings, bus_name=daemon.owner,
                                               interface=nm.SETTINGS), SAVE)
    reply = new_method_return(Message.from_buffer(request.serialise(serial=7)), "a{sv}", ({},))
    reply.header.fields[H.sender] = daemon.owner
    reply.header.fields[H.destination] = ":1.60"
    if wrong == "sender":
        reply.header.fields[H.sender] = ":1.99"
    if wrong == "destination":
        reply.header.fields[H.destination] = ":1.98"
    if wrong == "serial":
        reply.header.fields[H.reply_serial] = 8
    receiver, peer = socket.socketpair()
    with receiver, peer:
        if wrong != "lost":
            peer.sendall(reply.serialise(serial=2))
        peer.shutdown(socket.SHUT_WR)
        assert not nm.receive_completion(receiver, APPLY if wrong == "method" else SAVE, daemon.owner, ":1.60", 7)


@pytest.mark.parametrize("unrelated", [False, True])
def test_jeepney_selector_wait_is_separate_from_socket_timeout(monkeypatch, unrelated):
    # Exercise Jeepney's actual send/receive loop without opening any socket.
    clock = SimpleNamespace(seconds=0.0)
    monkeypatch.setattr(blocking, "time", SimpleNamespace(monotonic=lambda: clock.seconds))
    sent, limits = [], []
    connection = nm._Connection.__new__(nm._Connection)
    connection.parser = _BoundedParser()
    connection.enable_fds = False
    connection.outgoing_serial = count(1)
    connection.select_key = object()
    connection._filters = blocking.MessageFilters()

    def select(timeout):
        assert timeout == 8  # a second, zero-time poll would still report ready
        clock.seconds += 8 if unrelated else 2.2
        return [(connection.select_key, 1)]

    def receive(size):
        reply = new_method_return(Message.from_buffer(sent[0]), "a{sv}", ({},))
        reply.header.fields[H.sender] = ":1.50"
        if unrelated:
            reply.header.fields[H.reply_serial] = 2
        return reply.serialise(serial=2)

    connection.selector = SimpleNamespace(select=select)
    connection.sock = SimpleNamespace(sendall=sent.append, recv=receive, settimeout=limits.append)
    bus = nm._Bus(SimpleNamespace(settings=Daemon.settings, owner=Daemon.owner))
    bus.connection, bus._saved = connection, automatic()
    plan = SimpleNamespace(revision=22, after=SimpleNamespace(
        address=NEW + "/24", gateway=GW, metric=100, dns=(DNS,)))

    def observe(connection, message, timeout):
        return connection.send_and_get_reply(message, timeout=timeout).body == ({},)

    if unrelated:
        with pytest.raises(TimeoutError):
            bus.save(plan, remaining=lambda: 58, observe=observe)
    else:
        assert bus.save(plan, remaining=lambda: 58, observe=observe)
    assert limits == [1.5] and len(sent) == 1


@pytest.mark.parametrize("expiry", ["path", "plan", "checkpoint"])
def test_expiry_during_reapply_sample_stops_dispatch(lab, monkeypatch, expiry):
    sample = nm._Bus.sample
    reads = 0

    def slow(bus):
        nonlocal reads
        value = sample(bus)
        if lab.session._provider._phase == "saved":
            reads += 1
            if reads == 4:  # last provider sample after the engine replan
                if expiry == "path":
                    class Stale(datetime):
                        @classmethod
                        def now(cls, tz=None):
                            return datetime.now(tz) + timedelta(seconds=6)
                    monkeypatch.setattr(profile_operation, "datetime", Stale)
                elif expiry == "plan":
                    monkeypatch.setattr(bridge, "_now", lambda: lab.plan.expires_at)
                else:
                    lab.daemon.elapsed = 60_000
        return value

    monkeypatch.setattr(nm._Bus, "sample", slow)
    result = lab.apply()
    assert reads == 4 and result.run.state == "recovery_required"
    assert result.change.mutation_outcome == "written" and lab.daemon.calls == [CREATE, SAVE]
    assert lab.session.changes.lock_for(lab.run.run_id)


def test_saved_edit_during_observer_start_prevents_reapply(lab, monkeypatch):
    prepare = Dispatch.prepare
    edits = []

    def edit(self, connection, binding):
        prepare(self, connection, binding)
        if lab.daemon.calls == [CREATE, SAVE]:
            lab.daemon.saved = automatic()
            lab.daemon.revision += 1
            edits.append(lab.daemon.revision)

    monkeypatch.setattr(Dispatch, "prepare", edit)
    result = lab.apply()
    assert edits == [24]
    assert lab.daemon.calls == [CREATE, SAVE]
    assert result.run.state == "recovery_required" and result.change.mutation_outcome == "written"


@pytest.mark.parametrize("fault", ["sender", "xml", "foreign", "multi", "zero", "secret", "dns",
                                   "malformed", "missing", "unknown", "metric", "never", "binding"])
def test_refuse_before_checkpoint(lab, fault):
    d = lab.daemon
    d.fault = fault
    if fault == "foreign":
        d.checkpoint, d.created = CP, nm.boot_ms()
    if fault == "multi":
        d.devices.append(d.device + "1")
    if fault == "zero":
        d.generation = 0
    if fault == "secret":
        d.saved["802-1x"] = {"password": ("s", "not-for-history")}
    if fault == "binding":
        del d.applied["connection"]["interface-name"]
    if fault == "missing":
        del d.saved["ipv4"]["route-data"]
    for key, entry in {"dns": ("dns", ("au", [1])), "malformed": ("ignore-auto-dns", ("i", 0)),
                       "metric": ("route-metric", ("x", 300)), "never": ("never-default", ("b", True)),
                       "unknown": ("custom", ("s", "not-for-history"))}.items():
        if fault == key:
            d.saved["ipv4"][entry[0]] = entry[1]
    with pytest.raises((ValueError, KeyError)):
        lab.session.bind(lab.draft)
    assert not d.calls and "not-for-history" not in "\n".join(lab.db.connection.iterdump())


@pytest.mark.parametrize("fault", ["scope", "stale", "edited", "reload"])
def test_changed_during_dispatch(lab, fault):
    lab.daemon.fault = fault
    if fault in ("scope", "stale"):
        with pytest.raises(RunRefused):
            lab.apply()
        assert lab.daemon.calls == [CREATE]
    else:
        assert lab.apply().run.state == "recovery_required"
        assert lab.daemon.calls == [CREATE, SAVE]
    assert lab.session.changes.lock_for(lab.run.run_id)


@pytest.mark.parametrize("fault", ["owner", "device", "active", "lease", "other", "kernel", "bus",
                                   "revision", "generation", "legacy", "clock", "revoke", "agent"])
def test_no_release_after_change(lab, fault):
    assert lab.apply().run.state == "guarded"
    d = lab.daemon
    if fault == "owner":
        d.owner = ":1.99"
    if fault == "bus":
        d.bus_id = "b" * 32
    if fault in ("active", "device"):
        setattr(d, fault, getattr(d, fault) + "2")
    if fault == "lease":
        d.created -= 1
    if fault == "other":
        d.checkpoint += "2"
    if fault == "revision":
        d.revision += 1
    if fault == "generation":
        d.generation += 1
    if fault == "kernel":
        lab.identity["kernel_device"] = "1:123"
    if fault == "agent":
        lab.hello["agent"]["agent_instance_id"] = "changed"
    if fault == "legacy":
        d.applied["ipv4"]["dns"] = ("au", [0])
    if fault == "clock":
        d.elapsed += 60001
    if fault == "revoke":
        lab.grant.clear()
        with pytest.raises(RunRefused):
            lab.keep()
    else:
        assert lab.keep().run.state == "recovery_required"
    assert lab.session.changes.lock_for(lab.run.run_id) and d.calls == [CREATE, SAVE, APPLY]


@pytest.mark.parametrize("lost", [CREATE, SAVE, APPLY, KEEP, UNDO])
def test_no_replay_after_lost_reply(lab, lost):
    d = lab.daemon
    d.lost = lost
    if lost == CREATE:
        with pytest.raises(RunRefused):
            lab.apply()
    else:
        result = lab.apply()
        if lost == KEEP:
            result = lab.keep()
        if lost == UNDO:
            result = lab.session.changes.profile_rollback(lab.run, expected_preview_digest=lab.digest)
        assert result.run.state == "recovery_required"
    assert d.calls[-1] == lost
    before = list(d.calls)
    lab.session.changes.settle_interrupted()
    with pytest.raises(RunRefused):
        lab.session.changes.apply(lab.run, lab.old)
    assert d.calls == before and lab.session.changes.lock_for(lab.run.run_id)
    assert "not-for-history" not in "\n".join(lab.db.connection.iterdump())


@pytest.mark.parametrize("timeout", [True, False])
def test_reactivation_independent_evidence_only(lab, timeout):
    assert lab.apply().run.state == "guarded"
    if timeout:
        lab.daemon.elapsed += 61000
        lab.daemon.restore()  # daemon acts without a caller
        lab.session.changes.settle_interrupted()
    else:
        lab.session.changes.profile_rollback(lab.run, expected_preview_digest=lab.digest)
    fresh = bridge.inspect_after_interruption(lab.ctx, lab.target)
    assert fresh.saved == fresh.applied == lab.plan.before and fresh.target.active != lab.target.active
    assert fresh.revision == 24 and fresh.generation == 11 and fresh.checkpoint is None
    assert lab.session.runs.get(lab.run.run_id).state == "recovery_required"
    assert lab.session.changes.lock_for(lab.run.run_id)
    assert lab.daemon.calls == [CREATE, SAVE, APPLY] + ([] if timeout else [UNDO])


@pytest.mark.parametrize("stage", [SAVE, KEEP])
@pytest.mark.parametrize("withdraw", ["capability", "authority"])
def test_withdrawal_during_final_sample(lab, monkeypatch, stage, withdraw):
    phase = "armed" if stage == SAVE else "applied"
    if stage == KEEP:
        assert lab.apply().run.state == "guarded"
    original = nm._Bus.sample
    reads = 0

    def sample(bus):
        nonlocal reads
        result = original(bus)
        if lab.session._provider._phase == phase:
            reads += 1
            # First pair is the engine read; the second is the last check
            # inside the provider claim, after its initial authorization.
            if reads == 4:
                if withdraw == "capability":
                    lab.hello["capabilities"][0]["status"] = "unavailable"
                else:
                    lab.grant.clear()
        return result

    monkeypatch.setattr(nm._Bus, "sample", sample)
    outcome = lab.apply() if stage == SAVE else lab.keep()
    assert reads == 4 and outcome.run.state == "recovery_required"
    assert lab.session.changes.lock_for(lab.run.run_id)
    assert lab.daemon.calls == ([CREATE] if stage == SAVE else [CREATE, SAVE, APPLY])


def test_profile_route_capture_serializes_with_ordinary_refresh(lab, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    paths = lab.ctx.management_path
    transport = read_transport(PEER, OLD)
    lock, ready, waiting = paths._capture_lock, Event(), Event()
    observe = lab.ctx.client.observe_route

    class NotifyingLock:
        def __enter__(self):
            if lock.locked():
                waiting.set()
            lock.acquire()

        def __exit__(self, *exc):
            lock.release()

    def overlap(destination):
        reply = observe(destination)
        if not ready.is_set():
            ready.set()
            assert waiting.wait(5)
        else:
            assert paths.assess(HOST, transport).confirmed
            del reply["host_id"]
        return reply

    monkeypatch.setattr(paths, "_capture_lock", NotifyingLock())
    monkeypatch.setattr(lab.ctx.client, "observe_route", overlap)
    with ThreadPoolExecutor(max_workers=1) as pool:
        success = pool.submit(lab.session.path, lab.sock)
        assert ready.wait(5)
        failure = paths.observe(HOST, transport)
        assert success.result().confirmed
    assert not failure.confirmed and paths.assess(HOST, transport) == failure


@pytest.mark.parametrize("reason", ["unavailable", "malformed", "unresolved", "loopback"])
def test_missing_path_never_borrows_a_reply(lab, monkeypatch, reason):
    paths = lab.ctx.management_path
    assert lab.session.path(lab.sock).confirmed
    reply = lab.ctx.client.observe_route(PEER)

    def missing(_):
        if reason == "unavailable":
            raise AgentError("unavailable", "No route reply")
        if reason == "malformed":
            reply["route"] = {}
        else:
            reply["route"].update(status="failed", reason="unreachable", route=None)
        return reply

    monkeypatch.setattr(lab.ctx.client, "observe_route", missing)
    verdict, answer = paths.observe_with_reply(HOST, read_transport(
        "127.0.0.1" if reason == "loopback" else PEER, OLD))
    assert not verdict.confirmed and answer is None
