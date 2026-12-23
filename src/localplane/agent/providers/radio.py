"""Passive per-link radio read. No settings, activation, scans or signal setup."""
from __future__ import annotations

import ipaddress
import re
import time
from xml.etree import ElementTree

from jeepney import DBusAddress, new_method_call
from jeepney.bus_messages import message_bus
from jeepney.low_level import HeaderFields
from jeepney.wrappers import DBusErrorResponse, unwrap_msg

from localplane.agent.providers import connectivity_iproute as ip
from localplane.agent.providers import connectivity_nm as nm
from localplane.agent.providers.connectivity_collector import kernel_addresses, kernel_identity
from localplane.protocol.connectivity import radio_label, valid_mode_pair

MM = "org.freedesktop.ModemManager1"
ROOT = "/org/freedesktop/ModemManager1"
MODEM = MM + ".Modem"
GPP = MODEM + ".Modem3gpp"
SIGNAL = MODEM + ".Signal"
BEARER = MM + ".Bearer"
WIRELESS = nm.DEVICE + ".Wireless"
AP = nm.SERVICE + ".AccessPoint"
DBUS = "org.freedesktop.DBus"
MAX_CALLS = 144
MAX_MODEMS = 8
MAX_BEARERS = 8
_PROPERTIES = {
    MODEM: {"Ports": "a(su)", "Bearers": "ao", "Sim": "o", "UnlockRequired": "u",
            "AccessTechnologies": "u", "SignalQuality": "(ub)", "Model": "s", "State": "i",
            "Device": "s",
            "SupportedModes": "a(uu)", "CurrentModes": "(uu)", "SupportedIpFamilies": "u"},
    GPP: {"RegistrationState": "u", "OperatorName": "s"},
    SIGNAL: {"Lte": "a{sv}", "Nr5g": "a{sv}"},
    BEARER: {"Interface": "s", "Connected": "b", "Suspended": "b", "Multiplexed": "b"},
    nm.MANAGER: {"WirelessEnabled": "b", "WirelessHardwareEnabled": "b", "Version": "s"},
    nm.DEVICE: {"Interface": "s", "IpInterface": "s", "DeviceType": "u", "Udi": "s", "Managed": "b"},
    WIRELESS: {"ActiveAccessPoint": "o", "Mode": "u", "Bitrate": "u", "WirelessCapabilities": "u"},
    AP: {"Frequency": "u", "Strength": "y"},
}


class Conflict(Exception):
    """A provider or kernel identity was ambiguous or changed."""


class _Bus:
    def __init__(self):
        self.deadline = time.monotonic() + 8
        self.connection = nm._open_bounded_system_bus(2.0)
        self.calls = 0
        self.denied = False

    def call(self, message, sender):
        self.calls += 1
        remaining = self.deadline - time.monotonic()
        if self.calls > MAX_CALLS or remaining <= 0:
            raise TimeoutError
        message.header.flags |= 2  # NO_AUTO_START; providers are also addressed by unique name.
        reply = self.connection.send_and_get_reply(message, timeout=min(remaining, 2.0))
        try:
            value, = unwrap_msg(reply)
        except DBusErrorResponse as exc:
            if exc.name in (DBUS + ".Error.AccessDenied", DBUS + ".Error.AuthFailed",
                            MM + ".Error.Core.Unauthorized", nm.SERVICE + ".PermissionDenied"):
                raise PermissionError from None
            raise
        if reply.header.fields.get(HeaderFields.sender) != sender:
            raise Conflict
        return value

    def owner(self, service):
        owner = self.call(message_bus.GetNameOwner(service), DBUS)
        if not isinstance(owner, str) or not re.fullmatch(r":[\w-]+(?:\.[\w-]+)+", owner, re.ASCII):
            raise Conflict
        return owner

    def get(self, owner, path, interface, name):
        expected = _PROPERTIES[interface][name]
        address = DBusAddress(path, bus_name=owner, interface=DBUS + ".Properties")
        signature, value = self.call(new_method_call(address, "Get", "ss", (interface, name)), owner)
        if (signature != expected
                or signature in ("s", "o") and not isinstance(value, str)
                or signature in ("u", "i", "y") and type(value) is not int
                or signature == "b" and type(value) is not bool):
            raise ValueError
        return value

    def optional(self, *args):
        try:
            return self.get(*args)
        except PermissionError:
            self.denied = True
        except (DBusErrorResponse, ValueError, TypeError):
            pass
        return None


def _modem(bus, owner, name):
    # Introspect only the container; GetManagedObjects would also read bearer settings.
    parent = ROOT + "/Modem"
    address = DBusAddress(parent, bus_name=owner, interface=DBUS + ".Introspectable")
    xml = bus.call(new_method_call(address, "Introspect"), owner)
    if not isinstance(xml, str) or len(xml) > 32768 or "<!ENTITY" in xml or "[" in xml:
        raise ValueError
    tree = ElementTree.fromstring(xml)
    nodes = tree.findall("node")
    if tree.tag != "node" or len(nodes) > MAX_MODEMS:
        raise ValueError
    matches = []
    seen = set()
    for node in nodes:
        child = node.get("name", "")
        if not re.fullmatch("[0-9]{1,10}", child) or child in seen:
            raise Conflict
        seen.add(child)
        path = parent + "/" + child
        ports = bus.get(owner, path, MODEM, "Ports")
        if not isinstance(ports, list) or len(ports) > 64:
            raise ValueError
        for port, kind in ports:
            if not isinstance(port, str) or type(kind) is not int:
                raise ValueError
            if port == name and kind == 2:  # MM_MODEM_PORT_TYPE_NET; not the QMI control port
                matches.append((path, ports))
    if len(matches) > 1:
        raise Conflict
    return matches[0] if matches else None


def _bearers(bus, owner, modem, name):
    paths = bus.optional(owner, modem, MODEM, "Bearers")
    if paths is None:
        return None
    if (not isinstance(paths, list) or len(paths) > MAX_BEARERS or len(set(paths)) != len(paths)
            or any(not re.fullmatch(ROOT + "/Bearer/[0-9]{1,10}", p) for p in paths)):
        raise ValueError
    rows = {}
    for path in sorted(paths):
        interface = bus.optional(owner, path, BEARER, "Interface")
        connected = bus.optional(owner, path, BEARER, "Connected")
        # A disconnected bearer may have released its interface. Never assign it by order.
        row = {"connected": connected}
        if interface == name:
            row.update(suspended=bus.optional(owner, path, BEARER, "Suspended"),
                       multiplexed=bus.optional(owner, path, BEARER, "Multiplexed"))
        rows[path] = (interface, row)
    return rows


def _bearer_view(rows, name):
    if rows is None:
        return None
    matched, other, unbound, disconnected, unknown = [], 0, 0, 0, 0
    for interface, row in rows.values():
        if interface == name:
            matched.append(row)
        elif interface is None:
            unknown += 1
        elif interface:
            other += 1
        else:
            unbound += 1
            if row["connected"] is False:
                disconnected += 1
    return {"matching": matched, "other": other, "unbound": unbound, "unknown_interface": unknown,
            "unbound_disconnected": disconnected}


def _signal(values, *, nr=False):
    result = {}
    if isinstance(values, dict) and len(values) <= 32:
        for key in (("rsrp", "rsrq", "snr") if nr else ("rssi", "rsrp", "rsrq", "snr")):
            item = values.get(key)
            if (isinstance(item, tuple) and len(item) == 2 and item[0] == "d"
                    and type(item[1]) is float and -200 <= item[1] <= 100):
                result[key] = item[1]
    return result or None


_TECH = ("POTS", "GSM", "GSM compact", "GPRS", "EDGE", "UMTS", "HSDPA", "HSUPA",
         "HSPA", "HSPA+", "1xRTT", "EVDO 0", "EVDO A", "EVDO B", "LTE", "5G NR",
         "LTE Cat-M", "NB-IoT")
_REGISTRATION = {0: "Idle", 1: "Registered · home", 2: "Searching", 3: "Denied",
                 5: "Registered · roaming", 6: "Home · SMS only", 7: "Roaming · SMS only",
                 8: "Emergency only", 9: "Home · CSFB not preferred", 10: "Roaming · CSFB not preferred"}


def _pair(value):
    if isinstance(value, tuple) and len(value) == 2 and valid_mode_pair(*value):
        return {"allowed": value[0], "preferred": value[1]}
    return None


def _capabilities(bus, owner, path):
    """No cross product: the modem advertises each permissible preference separately."""
    result = {}
    for key, prop in (("modes", "SupportedModes"), ("current_mode", "CurrentModes"),
                      ("ip_families", "SupportedIpFamilies")):
        value, status = None, "unknown"
        try:
            raw = bus.get(owner, path, MODEM, prop)
            if key == "modes" and isinstance(raw, list) and len(raw) <= 64:
                pairs = [_pair(p) for p in raw]
                if None not in pairs:
                    value = pairs
            elif key == "current_mode":
                value = _pair(raw)
            elif key == "ip_families" and 0 < raw <= 7:
                # The dual-stack bit is independent of the two single-stack bits.
                value = [name for bit, name in ((1, "IPv4"), (2, "IPv6"), (4, "IPv4v6")) if raw & bit]
            if value is not None:
                status = "reported"
        except PermissionError:
            bus.denied = True
            status = "denied"
        except DBusErrorResponse as exc:
            if exc.name in (DBUS + ".Error.UnknownProperty", MM + ".Error.Core.Unsupported"):
                status = "unsupported"
        except (ValueError, TypeError):
            pass
        result[key] = value
        result[key + "_status"] = status
    return result


def _nm_modem(bus, binding, name, registration):
    """Prove the GSM auto-config mechanism, not a carrier entry or saved profile."""
    modem, ports = binding
    try:
        owner = bus.owner(nm.SERVICE)
        root = DBusAddress(nm.ROOT, bus_name=owner, interface=nm.MANAGER)
        # A disconnected modem may have released its IP interface. Only try a
        # control-port lookup if MM gives us one unambiguous net/control pair.
        net_ports = [p for p, kind in ports if kind == 2]
        controls = [p for p, kind in ports if kind in (6, 7)]
        if not controls:
            controls = [p for p, kind in ports if kind == 3]
        single = (net_ports == [name] and len(controls) == 1
                  and 0 < len(controls[0].encode()) <= 15 and "/" not in controls[0])
        lookup = name
        try:
            device = bus.call(new_method_call(root, "GetDeviceByIpIface", "s", (name,)), owner)
        except DBusErrorResponse as exc:
            if not single or exc.name != nm.SERVICE + ".UnknownDevice":
                raise
            lookup = controls[0]
            device = bus.call(new_method_call(root, "GetDeviceByIpIface", "s", (lookup,)), owner)
        if not re.fullmatch(nm.ROOT + "/Devices/[0-9]{1,10}", device):
            raise Conflict

        def get(key):
            return bus.get(owner, device, nm.DEVICE, key)

        control = get("Interface")
        ip_name = get("IpInterface")
        released = single and control == controls[0] and ip_name in ("", control)
        if (get("DeviceType") != 8 or get("Udi") != modem or (ip_name != name and not released)
                or (lookup != name and control != lookup)
                or not control or not any(p == control and (kind in (3, 6, 7) or (kind == 2 and p == name))
                                          for p, kind in ports)):
            return "conflict", None
        if not get("Managed"):
            return "unmanaged", None
        version = bus.get(owner, nm.ROOT, nm.MANAGER, "Version")
        # Conservative compatibility floor for this planner, not a feature introduction date.
        match = re.fullmatch(r"1\.(\d{1,3})\.\d{1,4}", version, re.ASCII)
        if not match or int(match[1]) < 46 or registration not in range(11):
            return "unknown", None
        return "available", (owner, device, lookup, control, ip_name, version)
    except PermissionError:
        bus.denied = True
        return "denied", None
    except (DBusErrorResponse, ValueError, TypeError):
        return "unavailable", None


def _cellular(bus, owner, identity):
    name = identity["name"]
    binding = _modem(bus, owner, name)
    if binding is None:
        return None
    path, _ = binding
    # A cached port name can survive a device replacement. Require the current
    # physical sysfs parent as well; never expose or persist the modem's path.
    device = bus.get(owner, path, MODEM, "Device")
    if (not device.startswith("/sys/devices/") or len(device) > 1024
            or any(p in ("", ".", "..") for p in device.split("/")[3:])
            or not identity["sysfs_device"].startswith(device + "/")):
        raise Conflict

    def read(key, interface=MODEM):
        return bus.optional(owner, path, interface, key)

    sim = read("Sim")
    lock = read("UnlockRequired")
    state = read("State")
    registration = read("RegistrationState", GPP)
    capabilities = _capabilities(bus, owner, path)
    nm_binding = _nm_modem(bus, binding, name, registration)
    rows = _bearers(bus, owner, path, name)
    technology = read("AccessTechnologies")
    quality = read("SignalQuality")
    if (not isinstance(quality, tuple) or len(quality) != 2 or type(quality[0]) is not int
            or not 0 <= quality[0] <= 100 or type(quality[1]) is not bool):
        quality = (None, None)
    details = {
        "model": radio_label(read("Model")), "operator": radio_label(read("OperatorName", GPP)),
        "enabled": False if state == 3 else True if state in range(6, 12) else None,
        "sim_object": False if sim == "/" else True if sim and re.fullmatch(ROOT + "/SIM/[0-9]{1,10}", sim) else None,
        "lock": ("None required" if lock == 1 else "Secondary lock" if lock in (3, 5)
                 else "Unlock required" if lock in range(2, 18) else None),
        "registration": _REGISTRATION.get(registration),
        "technologies": ([label for bit, label in enumerate(_TECH) if technology & (1 << bit)]
                         if technology and 0 < technology < 1 << len(_TECH) else None),
        "quality": quality[0], "recent": quality[1], "lte": _signal(read("Lte", SIGNAL)),
        "nr5g": _signal(read("Nr5g", SIGNAL), nr=True),
        "capabilities": {**capabilities, "nm_auto": nm_binding[0]},
        "bearers": _bearer_view(rows, name),
    }
    network = _network(identity, bus.deadline - 1)
    if (rows != _bearers(bus, owner, path, name) or sim != read("Sim") or lock != read("UnlockRequired")
            or state != read("State") or registration != read("RegistrationState", GPP)
            or capabilities != _capabilities(bus, owner, path)
            or nm_binding != _nm_modem(bus, binding, name, registration)
            or device != bus.get(owner, path, MODEM, "Device")
            or binding != _modem(bus, owner, name)):
        raise Conflict
    return details, network


def _wireless(bus, owner, identity):
    name = identity["name"]

    def binding():
        root = DBusAddress(nm.ROOT, bus_name=owner, interface=nm.MANAGER)
        path = bus.call(new_method_call(root, "GetDeviceByIpIface", "s", (name,)), owner)
        if not re.fullmatch(nm.ROOT + "/Devices/[0-9]{1,10}", path):
            raise Conflict
        ip_name = bus.get(owner, path, nm.DEVICE, "IpInterface")
        if (bus.get(owner, path, nm.DEVICE, "DeviceType") != 2
                or bus.get(owner, path, nm.DEVICE, "Udi") != identity["sysfs_device"]
                or bus.get(owner, path, nm.DEVICE, "Interface") != name
                or ip_name not in (name, "")):
            raise Conflict
        active = bus.optional(owner, path, WIRELESS, "ActiveAccessPoint")
        if active not in (None, "/") and not re.fullmatch(nm.ROOT + "/AccessPoint/[0-9]{1,10}", active):
            raise Conflict
        return (path, ip_name, active, bus.optional(owner, nm.ROOT, nm.MANAGER, "WirelessEnabled"),
                bus.optional(owner, nm.ROOT, nm.MANAGER, "WirelessHardwareEnabled"))

    before = binding()
    path, _, active, enabled, hardware = before
    capabilities = bus.optional(owner, path, WIRELESS, "WirelessCapabilities")
    mode = bus.optional(owner, path, WIRELESS, "Mode")
    rate = bus.optional(owner, path, WIRELESS, "Bitrate")
    frequency = strength = None
    if active and active != "/":
        if enabled is False or hardware is False:
            raise Conflict
        frequency = bus.optional(owner, active, AP, "Frequency")
        strength = bus.optional(owner, active, AP, "Strength")
    network = _network(identity, bus.deadline - 1)
    if before != binding() or mode != bus.optional(owner, path, WIRELESS, "Mode"):
        raise Conflict
    return {"enabled": enabled, "hardware_enabled": hardware,
            "wireless_capabilities": capabilities,
            "mode": {1: "Ad hoc", 2: "Infrastructure", 3: "Access point", 4: "Mesh"}.get(mode),
            "active_ap": None if active is None else active != "/",
            "bitrate_kbps": rate or None, "frequency_mhz": frequency or None,
            "strength": strength if strength is not None and 0 <= strength <= 100 else None}, network


def _read(identity, kind):
    bus = _Bus()
    try:
        service = MM if kind == "wwan" else nm.SERVICE
        owner = bus.owner(service)
        reading = (_cellular if kind == "wwan" else _wireless)(bus, owner, identity)
        if owner != bus.owner(service):
            raise Conflict
        if reading is None:
            return {"status": "absent"}
        details, network = reading
        missing = not {"ipv4", "ipv6", "defaults4", "defaults6", "addresses", "default_routes"} <= network.keys()
        missing |= any(value is None for key, value in details.items()
                      if key not in ("lte", "nr5g") and not (key in ("frequency_mhz", "strength", "bitrate_kbps")
                                               and details.get("active_ap") is False))
        if caps := details.get("capabilities"):
            missing |= caps["nm_auto"] != "available" or None in caps.values()
        if bearers := details.get("bearers"):
            missing |= bool(bearers["unbound"] or bearers["unknown_interface"]) or any(
                None in row.values() for row in bearers["matching"])
        return {"status": "partial" if missing or bus.denied else "observed",
                "access_denied": bus.denied, "network": network,
                "cellular" if kind == "wwan" else "wifi": details}
    finally:
        bus.connection.close()


def _network(identity, deadline):
    """Kernel assignments and matching default hops, not a route-selection claim."""
    def run(argv):
        return ip._collect(argv, deadline=deadline)

    counts = {}
    try:
        rows = kernel_addresses(identity, run)["addresses"]
        addresses = [ipaddress.ip_address(row["address"]) for row in rows]
        if len(rows) <= 64 and not any("%" in row["address"] for row in rows):
            counts["addresses"] = [f'{row["address"]}/{row["prefix"]}' for row in rows]
        for version in (4, 6):
            counts[f"ipv{version}"] = sum(a.version == version and not a.is_link_local
                                          and not a.is_unspecified and not a.is_loopback for a in addresses)
    except Exception:
        pass
    legs = []
    for suffix in ("4", "6"):
        try:
            routes = ip.parse_inventory(run(ip.COMMANDS["routes" + suffix]), "ipv" + suffix, "routes")
            defaults = [r for r in routes if r["destination"] in ("default", "0.0.0.0/0", "::/0")
                        and r["route_type"] in (None, "unicast")]
            if all(r["nexthops"] and all(h["interface"] for h in r["nexthops"]) for r in defaults):
                counts["defaults" + suffix] = sum(any(h["interface"] == identity["name"] for h in r["nexthops"])
                                                  for r in defaults)
                for route in defaults:
                    table = route["table"]
                    if table not in ("main", "default", "local") and not re.fullmatch("[0-9]{1,10}", table or ""):
                        table = None
                    for hop in route["nexthops"]:
                        if hop["interface"] != identity["name"] or len(legs) > 32:
                            continue
                        try:
                            gateway = ipaddress.ip_address(hop["gateway"])
                            via = str(gateway) if "%" not in str(gateway) else None
                        except ValueError:
                            via = None
                        legs.append({"family": "IPv" + suffix, "gateway": via, "table": table,
                                     "metric": route["metric"]})
        except Exception:
            pass
    if len(legs) <= 32 and ("defaults4" in counts or "defaults6" in counts):
        counts["default_routes"] = legs
    return counts


def collect(target: dict, generation: str, sysfs_net) -> dict:
    deadline = time.monotonic() + 14
    before = kernel_identity(target["ifindex"], sysfs_net)
    if (not generation or before.get("kernel_device") != generation
            or any(before[key] != target[key] for key in ("ifindex", "name", "device_path"))
            or not before["sysfs_device"].startswith("/sys/devices/")
            or before["sysfs_device"].startswith("/sys/devices/virtual/")):
        raise Conflict
    try:
        result = _read(before, target["kind"])
    except Conflict:
        raise
    except PermissionError:
        result = {"status": "denied"}
    except Exception:
        result = {"status": "unavailable"}
    if kernel_identity(target["ifindex"], sysfs_net) != before:
        raise Conflict
    if time.monotonic() >= deadline:
        raise TimeoutError
    return {"identity": before, **result}
