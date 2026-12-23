"""Join stored inventory, ownership and connectivity for an ephemeral editor."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from ipaddress import ip_address
import re
from uuid import UUID

from localplane.backend.api.profile_schemas import ProfileEditor, ProfileFamily, ProfileFields, ProfileRoute
from localplane.backend.domain.identity import IdentityBasis
from localplane.backend.provenance import ProvenanceService
from localplane.protocol.providers import PROVIDER_NETWORKMANAGER, SOURCE_NETWORKMANAGER_DEVICES


class Unavailable(ValueError):
    pass


def _version(value):
    return bool(re.fullmatch(r"[1-9][0-9]{0,19}", value or "") and int(value) < 2**64)


def _family(config, family):
    settings = [item for item in config.ip_settings or [] if item.family == family]
    if len(settings) != 1 or settings[0].method not in (
        ("auto", "manual") if family == "ipv4" else ("auto", "manual", "dhcp")
    ):
        return None
    item = settings[0]
    addresses = None
    if item.addresses_reported:
        if config.addresses is None:
            raise Unavailable("The configured address list is incomplete.")
        addresses = [f"{a.address}/{a.prefix}" for a in config.addresses
                     if ip_address(a.address).version == int(family[-1])]
    routes = None
    if item.routes_reported and item.simple_routes:
        if config.routes is None:
            raise Unavailable("The configured route list is incomplete.")
        routes = []
        for r in config.routes:
            if r.family != family:
                continue
            if r.table is not None or len(r.nexthops or []) > 1:
                raise Unavailable("The configured routes require additional attributes.")
            routes.append(ProfileRoute(destination=r.destination, metric=r.metric,
                                       gateway=r.nexthops[0].gateway if r.nexthops else None))
    fields = ProfileFields(method=item.method, addresses=addresses, gateway=item.gateway,
                           ignore_auto_dns=item.ignore_auto_dns, dns_servers=item.dns_servers,
                           route_metric=item.route_metric, routes=routes)
    return ProfileFamily(family=family, saved=fields, never_default=item.never_default,
                         addresses_editable=item.simple_addresses is True,
                         dns_editable=item.simple_dns is True,
                         routes_editable=item.simple_routes is True)


def ownership(context, record, sweep, name, uuid, version):
    """This sweep must attribute exactly this device and active UUID to NetworkManager."""
    provenance = ProvenanceService(context.database)
    evidence = provenance.evidence(record.host_id)
    nm = evidence.get(PROVIDER_NETWORKMANAGER)
    assessment = provenance.for_object(record, evidence)
    if (not nm or nm.status != "ok" or nm.source != SOURCE_NETWORKMANAGER_DEVICES or nm.version != version
            or nm.sweep_id != sweep.sweep_id or assessment.conflicting_relations):
        raise Unavailable("NetworkManager ownership is missing or conflicting.")
    devices = [d for d in nm.records if d.get("device") == name or d.get("connection_uuid") == uuid]
    if (len(devices) != 1 or devices[0].get("device") != name or devices[0].get("connection_uuid") != uuid
            or devices[0].get("external") is not False or devices[0].get("state") != "connected"):
        raise Unavailable("Inventory ownership does not match the active profile.")
    return nm, assessment


def editor(context, inventory, identity, snapshot, reading_id):
    record, sweep, index = inventory
    p, a = snapshot.profile.value, snapshot.applied.value
    pe, ae = snapshot.profile.evidence, snapshot.applied.evidence
    if not p or not a or pe.freshness != "current" or ae.freshness != "current":
        raise Unavailable("Current saved and applied NetworkManager evidence is required.")
    if (p.provider != "NetworkManager" or a.provider != p.provider
            or pe.provider_version != "1.46.0" or ae.provider_version != pe.provider_version
            or pe.observed_at != ae.observed_at or pe.agent_instance_id != sweep.agent_instance_id
            or ae.agent_instance_id != sweep.agent_instance_id):
        raise Unavailable("Provider, version or agent evidence differs.")
    if (record.identity_basis not in (IdentityBasis.PERMANENT_MAC, IdentityBasis.DEVICE_PATH)
            or not identity.name or not identity.network_namespace or index != identity.ifindex
            or record.observation.facts.get("name") != identity.name or record.display_name != identity.name
            or p.bound_interface != identity.name or a.bound_interface != identity.name):
        raise Unavailable("A durable device identity and matching interface binding are required.")
    root = r"/org/freedesktop/NetworkManager/"
    if (not re.fullmatch(r":[0-9]+\.[0-9]+", p.daemon_owner or "")
            or not re.fullmatch(root + r"Devices/[1-9][0-9]*", p.device_identity or "")
            or not re.fullmatch(root + r"Settings/[1-9][0-9]*", p.settings_identity or "")
            or not re.fullmatch(root + r"ActiveConnection/[1-9][0-9]*", p.active_connection_identity or "")
            or not p.uuid or a.uuid != p.uuid or str(UUID(p.uuid)) != p.uuid or not UUID(p.uuid).int
            or not _version(p.version) or not _version(a.version)):
        raise Unavailable("Missing or conflicting profile, active device or revision identity.")
    if (p.unsaved is not False or p.generated is not False or p.external is not False
            or p.state != "saved"):
        raise Unavailable("A saved, non-generated, non-external profile is required.")

    nm, _ = ownership(context, record, sweep, identity.name, p.uuid, pe.provider_version)

    times = (datetime.fromisoformat(record.observation.observed_at), datetime.fromisoformat(nm.observed_at),
             pe.observed_at, ae.observed_at)
    now = datetime.now(timezone.utc)
    if any(not t or t.tzinfo is None or t > now for t in times):
        raise Unavailable("Evidence needs valid timestamps with a time zone.")
    expires = min(times) + timedelta(seconds=context.settings.freshness_ttl_s)
    if expires <= now:
        raise Unavailable("Profile or inventory evidence has expired.")

    if (p.ip_settings != a.ip_settings or p.addresses != a.addresses or p.routes != a.routes
            or p.routing_domains != a.routing_domains or p.search_domains != a.search_domains):
        raise Unavailable("Saved and applied IP settings differ. Resolve the conflict first.")
    families = []
    for family in ("ipv4", "ipv6"):
        saved = _family(p, family)
        if saved:
            families.append(saved)
    if not families:
        raise Unavailable("No supported automatic or manual family was reported.")
    # Bind even equal-looking refreshed readings. Neither revision is a substitute
    # for the other; neither this digest nor a preview is a write credential.
    material = [record.object_id, record.observation.observation_id, sweep.sweep_id,
                nm.provider_observation_id, reading_id, identity.model_dump_json(),
                snapshot.profile.model_dump_json(), snapshot.applied.model_dump_json()]
    digest = sha256("\0".join(material).encode()).hexdigest()
    return ProfileEditor(digest=digest, observation_id=record.observation.observation_id,
                         expires_at=expires, families=families)
