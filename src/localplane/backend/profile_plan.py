"""Pure family-scoped planning. No provider, Run, Change or intent writes."""
from datetime import datetime, timezone
from ipaddress import ip_address, ip_interface, ip_network
import re

from localplane.backend.api.profile_schemas import ProfileDraft, ProfileEditor, ProfileFields, ProfilePlan, ProfileRoute


class InvalidDraft(ValueError):
    pass


class StaleEvidence(InvalidDraft):
    pass


def _ip(value, version, label):
    try:
        address = ip_address(value)
    except ValueError:
        raise InvalidDraft(f"{label} needs a numeric IPv{version} address.") from None
    if (address.version != version or "%" in value or address.is_unspecified or address.is_multicast
            or address.is_loopback or (version == 6 and address.ipv4_mapped)
            or (version == 4 and (int(address) >> 24 == 0 or address.is_reserved))):
        raise InvalidDraft(f"{label} needs a unicast IPv{version} address without a zone.")
    return address


def _prefix(value, version, route=False):
    host, _, prefix = value.partition("/")
    address = _ip(host, version, "Destination" if route else "Static address")
    if not re.fullmatch(r"[1-9][0-9]{0,2}", prefix) or int(prefix) > address.max_prefixlen:
        raise InvalidDraft(f"Use an IPv{version} prefix from 1 to {address.max_prefixlen}. Use Gateway for a default route.")
    if route:
        try:
            return ip_network(value)
        except ValueError:
            raise InvalidDraft("Route destination must be a network prefix without host bits.") from None
    interface = ip_interface(value)
    if _edge(address, interface.network):
        raise InvalidDraft("A static address cannot be the subnet or broadcast address.")
    return interface


def _edge(address, network):
    return (address.version == 4 and network.prefixlen < 31
            and address in (network.network_address, network.broadcast_address))


def _unique(values, label):
    if len(set(values)) != len(values):
        raise InvalidDraft(f"Duplicate {label}.")


def _baseline(fields):
    # The adapter already canonicalizes address-data and route-data. Only
    # gateway and DNS retain provider spelling. An existing setting need not
    # satisfy the proposed subnet rules for a corrective edit to be valid.
    def spelling(value):
        try:
            return str(ip_address(value))
        except ValueError:
            return value

    return fields.model_copy(update={
        "gateway": spelling(fields.gateway) if fields.gateway else fields.gateway,
        "dns_servers": [spelling(s) for s in fields.dns_servers] if fields.dns_servers else fields.dns_servers,
    })


def _normalize(fields, version, never_default):
    if fields.method == "dhcp" and version != 6:
        raise InvalidDraft("Use automatic addressing for IPv4 DHCP.")
    addresses = [_prefix(value, version) for value in fields.addresses or []]
    _unique([a.ip for a in addresses], "static address")
    if fields.method == "manual" and not addresses:
        raise InvalidDraft("Manual addressing requires a static address and prefix.")
    if fields.gateway and never_default:
        raise InvalidDraft("This profile forbids a default route.")

    def gateway(value):
        if not value:
            return value
        ip = _ip(value, version, "Gateway")
        if any(ip == a.ip for a in addresses):
            raise InvalidDraft("A gateway cannot be the interface address.")
        if not (version == 6 and ip.is_link_local) and not any(
            ip in a.network and not _edge(ip, a.network) for a in addresses
        ):
            raise InvalidDraft("Gateway must be on a configured subnet or an IPv6 link-local next hop.")
        return str(ip)

    servers = [str(_ip(value, version, "DNS server")) for value in fields.dns_servers or []]
    _unique(servers, "DNS server")
    routes = []
    for r in fields.routes or []:
        if r.gateway == "":
            raise InvalidDraft("Omit the next hop for a directly connected route.")
        routes.append(ProfileRoute(destination=str(_prefix(r.destination, version, route=True)),
                                   gateway=gateway(r.gateway), metric=r.metric))
    _unique([r.destination for r in routes], "route destination")
    return ProfileFields(method=fields.method, gateway=gateway(fields.gateway),
                         addresses=[str(a) for a in addresses] if fields.addresses is not None else None,
                         ignore_auto_dns=fields.ignore_auto_dns, route_metric=fields.route_metric,
                         dns_servers=servers if fields.dns_servers is not None else None,
                         routes=routes if fields.routes is not None else None)


def preview(editor: ProfileEditor | None, draft: ProfileDraft) -> ProfilePlan:
    if not editor or editor.digest != draft.digest or editor.expires_at <= datetime.now(timezone.utc):
        raise StaleEvidence("Profile evidence changed or expired. Refresh inventory and connectivity.")
    family = next((f for f in editor.families if f.family == draft.family), None)
    if not family:
        raise InvalidDraft("No matching supported IP family.")
    changes = draft.changes
    if ((changes.addresses is not None or changes.method is not None) and not family.addresses_editable
            or (changes.dns_servers is not None or changes.ignore_auto_dns is not None) and not family.dns_editable
            or changes.routes is not None and not family.routes_editable):
        raise InvalidDraft("Legacy or extended entries cannot be replaced in this editor.")
    before = family.saved
    if changes.gateway == "" and not before.gateway:
        raise InvalidDraft("No known configured gateway to remove.")
    version = 4 if draft.family == "ipv4" else 6
    merged = before.model_copy(update={k: getattr(changes, k) for k in ProfileFields.model_fields
                                        if getattr(changes, k) is not None})
    normalized = _normalize(merged, version, family.never_default)
    baseline = _baseline(before)
    changed = [key for key in ProfileFields.model_fields if getattr(changes, key) is not None
               and getattr(baseline, key) != getattr(normalized, key)]
    if not changed:
        raise InvalidDraft("No configured values would change.")
    after = before.model_copy(update={key: getattr(normalized, key) for key in changed})
    impacts = ["Changing this profile could interrupt management access. Reachability and rollback are not established."]
    if {"method", "addresses"} & set(changed):
        impacts.append("Addresses and leases may change; existing connections may be lost.")
    if after.method == "dhcp":
        impacts.append("DHCPv6 alone does not supply a default gateway.")
    if {"gateway", "routes", "route_metric", "method"} & set(changed):
        impacts.append("Default route or destination selection may move traffic to another path.")
    if {"ignore_auto_dns", "dns_servers", "method"} & set(changed):
        impacts.append("Name resolution may change. Empty configured DNS does not mean no system resolvers.")
    if after.method == "manual" and not after.dns_servers:
        impacts.append("No explicit DNS server is established for this manual family.")
    if version == 6 and (after.route_metric == 0 or any(r.metric == 0 for r in after.routes or [])):
        impacts.append("Linux may normalize an IPv6 metric of zero to 1024.")
    return ProfilePlan(digest=draft.digest, family=draft.family, before=before, after=after,
                       changed=changed, impacts=impacts, expires_at=editor.expires_at, execution="unavailable")
