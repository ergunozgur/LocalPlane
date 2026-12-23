"""Closed NetworkManager 1.46 Ethernet settings codec. Never persist raw variants."""
from __future__ import annotations

import hashlib
import ipaddress
import json
import sys

from localplane.agent.providers.connectivity_nm import _settings_view


def require(ok):
    if not ok:
        raise ValueError("Unproven NetworkManager profile or device")


# GetSettings is a complete replacement input, not a patch. Accept only groups
# and properties known not to carry credentials. In particular no 802.1x,
# user data, proxy script, controller, cloned address or policy routing.
_KEYS = {
    "connection": {
        "id": "s", "uuid": "s", "interface-name": "s", "type": "s", "timestamp": "t",
        "autoconnect": "b", "autoconnect-priority": "i", "autoconnect-retries": "i",
        "permissions": "as", "secondaries": "as", "multi-connect": "i", "read-only": "b",
    },
    "802-3-ethernet": {
        "auto-negotiate": "b", "mtu": "u", "mac-address": "ay",
        "mac-address-blacklist": "as", "mac-address-denylist": "as", "s390-options": "a{ss}",
    },
    "ipv4": {
        "method": "s", "addresses": "aau", "address-data": "aa{sv}", "gateway": "s",
        "routes": "aau", "route-data": "aa{sv}", "route-metric": "x", "never-default": "b",
        "dns": "au", "dns-data": "as", "ignore-auto-dns": "b", "dns-search": "as",
        "dns-options": "as", "may-fail": "b", "routing-rules": "aa{sv}",
    },
    "ipv6": {
        "method": "s", "addresses": "a(ayuay)", "address-data": "aa{sv}",
        "routes": "a(ayuayu)", "route-data": "aa{sv}", "addr-gen-mode": "i",
        "dns": "aay", "dns-data": "as", "dns-search": "as", "dns-options": "as",
        "ip6-privacy": "i", "may-fail": "b", "routing-rules": "aa{sv}",
    },
    "proxy": {"method": "i"},
}
_EDIT = {"method", "addresses", "address-data", "gateway", "route-metric",
         "dns", "dns-data", "ignore-auto-dns"}


def _wire(address):
    return int.from_bytes(ipaddress.IPv4Address(address).packed, sys.byteorder)


def decode(raw, target, *, inspecting=False):
    """Return only configured IPv4 and a digest over every other variant."""
    require(type(raw) is dict and {"connection", "802-3-ethernet", "ipv4"} <= raw.keys())
    for group, settings in raw.items():
        require(group in _KEYS and type(settings) is dict)
        for key, variant in settings.items():
            require(type(variant) is tuple and len(variant) == 2 and key in _KEYS[group]
                    and variant[0] == _KEYS[group][key])
            if variant[0].startswith("a") and not (
                group == "ipv4" and key in _EDIT or group == "802-3-ethernet" and key == "mac-address"
            ):
                require(not variant[1])
    identity, _ = _settings_view(raw)
    require(identity["single"] and identity["binding"] == target.interface
            and identity["uuid"] == target.uuid and identity["name"]
            and raw["connection"]["type"] == ("s", "802-3-ethernet")
            and raw["connection"].get("read-only", ("b", False))[1] is False
            and raw.get("proxy", {}).get("method", ("i", 0))[1] == 0)
    if "ipv6" in raw:
        require(raw["ipv6"]["method"][1] in ("disabled", "ignore", "auto"))
    group = raw["ipv4"]
    # NM 1.46 full non-secret settings omit properties at their GObject
    # defaults. This only decodes *configuration*, never a lease or resolver.
    require(group.get("never-default", ("b", False))[1] is False
            and group["route-data"][1] == [])
    entries = group["address-data"][1]
    method = group["method"][1]
    metric = group.get("route-metric", ("x", -1))[1]
    ignore = group.get("ignore-auto-dns", ("b", False))[1]
    dns = group.get("dns-data", ("as", []))[1]
    require(type(metric) is int and type(dns) is list)
    address = gateway = None
    legacy = []
    if method == "auto":
        require(entries == [] and "gateway" not in group)
        require(inspecting or (ignore is False and not dns and metric == -1))
    else:
        require(method == "manual" and len(entries) == 1)
        require(inspecting or (ignore is True and dns and metric >= 0))
        entry, = entries
        ip, prefix = entry["address"][1], entry["prefix"][1]
        require(entry == {"address": ("s", ip), "prefix": ("u", prefix)}
                and type(prefix) is int and 1 <= prefix <= 32)
        gateway = group.get("gateway", ("s", None))[1]
        require(inspecting or gateway is not None)
        address = str(ipaddress.IPv4Interface(f"{ip}/{prefix}"))
        legacy = [[_wire(ip), prefix, _wire(gateway) if gateway is not None else 0]]
    if "addresses" in group:
        require(group["addresses"][1] == legacy)
    if "dns" in group:
        require(group["dns"][1] == [_wire(server) for server in dns])
    fields = dict(method=method, address=address, gateway=gateway, metric=metric,
                  manual_dns=ignore, dns=tuple(dns))
    rest = raw | {"ipv4": {k: v for k, v in group.items() if k not in _EDIT}}
    # NM may record activation time only on the saved copy. Compare all
    # other unrelated properties and fingerprint each layer, timestamp included.
    common = rest | {"connection": {k: v for k, v in rest["connection"].items() if k != "timestamp"}}
    data = json.dumps(rest, default=bytes.hex, sort_keys=True, separators=(",", ":"))
    return fields, hashlib.sha256(data.encode()).hexdigest(), common


def static(raw, after):
    """Preserve unrelated variants. Never submit two competing encodings."""
    address = ipaddress.IPv4Interface(after.address)
    group = {k: v for k, v in raw["ipv4"].items() if k not in _EDIT}
    group.update({
        "method": ("s", "manual"),
        "address-data": ("aa{sv}", [{"address": ("s", str(address.ip)),
                                      "prefix": ("u", address.network.prefixlen)}]),
        "gateway": ("s", after.gateway), "route-metric": ("x", after.metric),
        "ignore-auto-dns": ("b", True), "dns": ("au", [_wire(ip) for ip in after.dns]),
    })
    return raw | {"ipv4": group}
