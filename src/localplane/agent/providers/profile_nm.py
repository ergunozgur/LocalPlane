"""NetworkManager 1.46 capability probe and single-device checkpoint adapter.

No agent write method, caller-supplied raw settings, flags,
arbitrary D-Bus entry point or fallback to a different owner.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from types import SimpleNamespace
import selectors
import time
from xml.etree import ElementTree

from jeepney import DBusAddress, new_method_call
from jeepney.bus_messages import message_bus
from jeepney.io.blocking import prep_socket
from jeepney.low_level import HeaderFields, MessageType
from jeepney.wrappers import Properties

from localplane.agent.providers.connectivity_nm import (
    ACTIVE, DEVICE, MANAGER, ROOT, SETTINGS, _BoundedConnection, _BoundedParser, _NMConnection,
)
from localplane.agent.providers.profile_settings import decode, require, static

_CP = MANAGER + ".Checkpoint"
_CALL_SECONDS = 1.5
_SAVE_SECONDS = 8.0
_METHODS = {
    MANAGER: {"CheckpointCreate": ("aouu", "o"), "CheckpointDestroy": ("o", ""),
              "CheckpointRollback": ("o", "a{su}")},
    DEVICE: {"Reapply": ("a{sa{sv}}tu", ""), "GetAppliedConnection": ("u", "a{sa{sv}}t")},
    SETTINGS: {"Update2": ("a{sa{sv}}ua{sv}", "a{sv}"), "GetSettings": ("", "a{sa{sv}}")},
}
_REPLIES = {"Hello": "s", "GetId": "s", "GetNameOwner": "s", "GetDeviceByIpIface": "o",
            "Introspect": "s", "Get": "v", "GetPermissions": "a{ss}",
            **{name: pair[1] for methods in _METHODS.values() for name, pair in methods.items()}}


class _Connection(_BoundedConnection):
    def _read_some_data(self, timeout=None):
        # Jeepney otherwise keeps selecting with zero timeout when unrelated
        # messages are continuously ready. Do not fetch more after expiry.
        if timeout is not None and timeout <= 0:
            raise TimeoutError("NetworkManager reply deadline expired")
        return super()._read_some_data(timeout)

    def send_and_get_reply(self, message, *, timeout):
        fields = message.header.fields
        signature = _REPLIES[fields[HeaderFields.member]]
        # A longer wait for a disk acknowledgement must not extend sendall.
        self.sock.settimeout(min(timeout, _CALL_SECONDS))
        reply = super().send_and_get_reply(message, timeout=timeout)
        received = reply.header.fields
        require(reply.header.message_type == MessageType.method_return
                and received.get(HeaderFields.sender) == fields[HeaderFields.destination]
                and received.get(HeaderFields.signature, "") == signature)
        return reply


def boot_ms():
    return time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000


def reply_coordinates(connection, message):
    """Reserve the last serial on this authenticated, single-reader stream."""
    fields = message.header.fields
    require(fields[HeaderFields.member] in ("Update2", "Reapply")
            and not connection.parser.buf.bytes_buffered)
    return (fields[HeaderFields.member], fields[HeaderFields.destination],
            connection.unique_name, next(connection.outgoing_serial))


def receive_completion(sock, method, owner, caller, serial):
    """Observe only a successful return addressed to this sender and call."""
    parser = _BoundedParser()
    # Expiry discards evidence; it never grants release.
    deadline = time.monotonic() + 90
    with selectors.DefaultSelector() as selector:
        selector.register(sock, selectors.EVENT_READ)
        while time.monotonic() < deadline:
            reply = parser.get_next_message()
            if reply is None:
                if not selector.select(deadline - time.monotonic()):
                    return False
                data = sock.recv(4096)
                if not data:
                    return False
                parser.add_data(data)
                continue
            fields = reply.header.fields
            if fields.get(HeaderFields.reply_serial) != serial:
                continue
            if (reply.header.message_type != MessageType.method_return
                    or fields.get(HeaderFields.sender) != owner or fields.get(HeaderFields.destination) != caller
                    or fields.get(HeaderFields.signature, "") != _REPLIES[method]):
                return False
            if method == "Update2":
                return len(reply.body) == 1 and type(reply.body[0]) is dict
            return method == "Reapply" and reply.body == ()
    return False


@dataclass(frozen=True)
class Sample:
    active: str
    revision: int
    generation: int
    saved: dict
    applied: dict
    remainder: str
    lease: tuple[str, int] | None


def discover(interface):
    """Read the scoped mechanism, not a plan or a substitute for dispatch checks."""
    target = SimpleNamespace()
    with _Bus(target) as bus:
        target.owner = bus.owner()
        target.device = bus.device_for_ip_interface(target.owner, interface)
        require(bus._property(ROOT, MANAGER, "Version", "s") == "1.46.0"
                and bus._property(target.device, DEVICE, "DeviceType", "u") == 1
                and bus._property(target.device, DEVICE, "Interface", "s") == interface)
        active = bus._property(target.device, DEVICE, "ActiveConnection", "o")
        target.settings = bus._property(active, ACTIVE, "Connection", "o")
        bus.signatures()
        bus.permissions()
        require(bus.owner() == target.owner)
        return {"interface": interface, "owner": target.owner, "device": target.device,
                "settings": target.settings, "bus_id": bus.bus_id()}


class _Bus(_NMConnection):
    def __init__(self, target):
        super().__init__()
        self.target = target
        self.deadline = time.monotonic() + 4
        self._saved = self._applied = None

    def _budget(self):
        self.calls += 1
        remaining = self.deadline - time.monotonic()
        if self.calls > 80 or remaining <= 0:
            raise TimeoutError("NetworkManager transaction step expired")
        return min(remaining, _CALL_SECONDS)

    def __enter__(self):
        sock = prep_socket("/run/dbus/system_bus_socket", enable_fds=False, timeout=self._budget())
        try:
            self.connection = _Connection(sock, self._budget())
        except Exception:
            sock.close()
            raise
        return self

    def _send(self, message):
        return self.connection.send_and_get_reply(message, timeout=self._budget()).body

    def _address(self, path, interface):
        return DBusAddress(path, bus_name=self.target.owner, interface=interface)

    def bus_id(self):
        value, = self._send(message_bus.GetId())
        require(value)
        return value

    def permissions(self):
        grants, = self._send(new_method_call(self._address(ROOT, MANAGER), "GetPermissions"))
        require(all(grants.get(f"org.freedesktop.NetworkManager.{key}") == "yes"
                    for key in ("network-control", "checkpoint-rollback", "settings.modify.system")))

    def signatures(self):
        """Check the selected daemon's actual introspection XML before arming."""
        for path, interface in ((ROOT, MANAGER), (self.target.device, DEVICE),
                                (self.target.settings, SETTINGS)):
            address = self._address(path, "org.freedesktop.DBus.Introspectable")
            xml, = self._send(new_method_call(address, "Introspect"))
            require(len(xml) <= 256 * 1024 and "<!ENTITY" not in xml)
            node, = ElementTree.fromstring(xml).findall(f"interface[@name='{interface}']")
            for name, pair in _METHODS[interface].items():
                method, = node.findall(f"method[@name='{name}']")
                args = method.findall("arg")
                require(tuple("".join(a.attrib["type"] for a in args if a.get("direction", "in") == d)
                              for d in ("in", "out")) == pair)

    def _property(self, path, interface, name, signature):
        variant, = self._send(Properties(self._address(path, interface)).get(name))
        require(variant[0] == signature)
        return variant[1]

    def checkpoint(self):
        paths = self._property(ROOT, MANAGER, "Checkpoints", "ao")
        if not paths:
            return None
        path, = paths
        require(path.startswith(ROOT + "/Checkpoint/")
                and self._property(path, _CP, "Devices", "ao") == [self.target.device]
                and self._property(path, _CP, "RollbackTimeout", "u") == 60)
        created = self._property(path, _CP, "Created", "x")
        require(0 < created <= boot_ms())
        return path, created

    def sample(self, *, inspecting=False):
        t = self.target
        prop = self._property
        require(self.owner() == t.owner and prop(ROOT, MANAGER, "Version", "s") == "1.46.0"
                and self.device_for_ip_interface(t.owner, t.interface) == t.device
                and prop(t.device, DEVICE, "DeviceType", "u") == 1
                and prop(t.device, DEVICE, "Managed", "b") is True
                and prop(t.device, DEVICE, "Interface", "s") == t.interface
                and prop(t.device, DEVICE, "IpInterface", "s") == t.interface
                and prop(t.device, DEVICE, "State", "u") == 100)
        active = prop(t.device, DEVICE, "ActiveConnection", "o")
        require(active.startswith(ROOT + "/ActiveConnection/")
                and prop(active, ACTIVE, "State", "u") == 2
                and not (prop(active, ACTIVE, "StateFlags", "u") & 0x80)  # EXTERNAL
                and prop(active, ACTIVE, "Devices", "ao") == [t.device]
                and prop(active, ACTIVE, "Connection", "o") == t.settings
                and prop(active, ACTIVE, "Uuid", "s") == t.uuid
                and prop(t.settings, SETTINGS, "Unsaved", "b") is False
                and prop(t.settings, SETTINGS, "Flags", "u") == 0)
        revision = prop(t.settings, SETTINGS, "VersionId", "t")
        self._saved = self.settings(t.owner, t.settings)
        self._applied, generation = self.applied(t.owner, t.device)
        saved, left, saved_rest = decode(self._saved, t, inspecting=inspecting)
        applied, right, applied_rest = decode(self._applied, t, inspecting=inspecting)
        require((inspecting or saved_rest == applied_rest)
                and revision == prop(t.settings, SETTINGS, "VersionId", "t"))
        digest = sha256((left + right).encode()).hexdigest()
        return Sample(active, revision, generation, saved, applied, digest, self.checkpoint())

    def arm(self):
        address = self._address(ROOT, MANAGER)
        path, = self._send(new_method_call(address, "CheckpointCreate", "aouu",
                                          ([self.target.device], 60, 0)))
        return path

    def save(self, plan, *, remaining, observe):
        address = self._address(self.target.settings, SETTINGS)
        message = new_method_call(address, "Update2", "a{sa{sv}}ua{sv}", (
            static(self._saved, plan.after), 1, {"version-id": ("t", plan.revision)}))
        # Finish preflight inside the original four-second step. Only this
        # final, single disk write gets a separate send-to-reply deadline.
        self._budget()
        timeout = min(_SAVE_SECONDS, remaining())
        require(timeout > 0)
        return observe(self.connection, message, timeout)

    def reapply(self, plan, *, observe):
        # Supply the checked payload, not {} (which could pick up a newer
        # saved edit). The independent applied generation is the only CAS here.
        address = self._address(self.target.device, DEVICE)
        message = new_method_call(address, "Reapply", "a{sa{sv}}tu", (
            static(self._applied, plan.after), plan.generation, 0))
        return observe(self.connection, message, self._budget())

    def destroy(self, path):
        return self._send(new_method_call(self._address(ROOT, MANAGER), "CheckpointDestroy",
                                          "o", (path,))) == ()

    def rollback(self, path):
        result, = self._send(new_method_call(self._address(ROOT, MANAGER), "CheckpointRollback",
                                             "o", (path,)))
        return result
