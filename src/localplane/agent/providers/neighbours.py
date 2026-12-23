"""One device-filtered iproute2 dump. Never query a destination or resolve names."""
import json
import re
import time
from pathlib import Path

from localplane.agent.providers import connectivity_iproute as ip
from localplane.agent.providers.connectivity_collector import link_identity
from localplane.protocol import connectivity as wire


class Conflict(Exception):
    """The selected interface no longer matches the observation."""


class Unsupported(Exception):
    """The kernel or iproute2 did not supply the required physical binding."""


def parse(data: bytes, name: str) -> list[dict]:
    if len(data) > ip.MAX_BYTES:
        raise ValueError("neighbour output too large")
    items = json.loads(data, object_pairs_hook=ip._object)
    if not isinstance(items, list) or len(items) > wire.MAX_NEIGHBOURS:
        raise ValueError("invalid or oversized neighbour table")
    rows = []
    for item in items:
        # iproute2 can omit dev when the dump is already scoped by dev.
        if not isinstance(item, dict) or item.get("dev", name) != name:
            raise Conflict
        state = item.get("state")
        known = isinstance(state, list) and len(state) == 1 and state[0] in wire.NUD_STATES
        link = item.get("lladdr")
        if not isinstance(link, str) or not re.fullmatch(wire.LINK_ADDRESS, link):
            link = None
        rows.append({
            "address": wire._address(item.get("dst")), "link_address": link,
            "state": state[0] if known else "UNKNOWN",
            **{field: ip._number(item.get(field)) for field in ("used", "confirmed", "updated")},
        })
    return rows


def check_namespace_link(identity: dict, deadline: float) -> None:
    # A sysfs mount can belong to another namespace with the same name and
    # index. Require the device parent from rtnetlink in the child's namespace.
    command = ip.device_command(ip.SELECTED_LINK, identity["name"])
    links = json.loads(ip._collect(command, deadline=deadline), object_pairs_hook=ip._object)
    if not isinstance(links, list) or len(links) != 1 or not isinstance(links[0], dict):
        raise Conflict
    link = links[0]
    if not all(isinstance(link.get(k), str) and link[k] for k in ("parentbus", "parentdev", "address")):
        raise Unsupported
    if (type(link.get("ifindex")) is not int or link["ifindex"] != identity["ifindex"]
            or link.get("ifname") != identity["name"]
            or (link["parentbus"], link["parentdev"]) != tuple(identity["device_path"].split("/"))
            or link["address"].lower() != identity["mac_address"]):
        raise Conflict


def collect(request: dict, generation: str, sysfs: Path) -> dict:
    target = request["interface"]
    name = target["name"]
    command = ip.device_command(ip.NEIGHBOURS, name)
    base = sysfs / name
    deadline = time.monotonic() + ip.TIMEOUT

    def checked_link():
        identity = link_identity(base, int((base / "ifindex").read_text().strip()))
        if (not generation or identity["kernel_device"] != generation
                or not identity["sysfs_device"].startswith("/sys/devices/")
                or identity["sysfs_device"].startswith("/sys/devices/virtual/")
                or any(identity[k] != target[k] for k in ("name", "ifindex", "device_path"))
                or any(identity[k] != request[k] for k in ("boot_id", "network_namespace"))):
            raise Conflict
        check_namespace_link(identity, deadline)
        return identity

    before = checked_link()
    rows = parse(ip._collect(command, deadline=deadline), name)
    if checked_link() != before:
        raise Conflict
    if time.monotonic() >= deadline:
        raise TimeoutError
    return {"identity": before, "rows": rows}
