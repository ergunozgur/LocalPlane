"""Join one transient reading to the exact, still-current inventory selection."""
from datetime import datetime, timezone

from localplane.agent.providers.diagnostic_exclusions import kernel_context
from localplane.backend.agent_client import AgentError
from localplane.backend.api.radio_schemas import AgentRadio, RadioObservation
from localplane.backend.connectivity import _inventory
from localplane.backend.domain.identity import IdentityBasis, identify_interface
from localplane.protocol.connectivity import radio_request
from localplane.protocol.wire import ErrorCode


def observe(context, record, observation_id: str) -> RadioObservation:
    started = datetime.now(timezone.utc)

    def result(status, remaining=0, **facts):
        return RadioObservation(object_id=record.object_id, observation_id=observation_id, read_at=started,
                                status=status, valid_for_seconds=remaining, **facts)

    try:
        current, inventory, index = _inventory(context, record)
    except (ValueError, TypeError):
        return result("stale")
    observation = current.observation
    if observation.observation_id != observation_id:
        return result("stale")
    facts = observation.facts
    if (facts.get("kind") not in ("wwan", "wireless") or facts.get("is_physical") is not True
            or not facts.get("device_path") or current.identity_basis == IdentityBasis.KERNEL_NAME):
        return result("unsupported")
    try:
        target = radio_request({"observed_at": observation.observed_at,
                                **{key: facts[key] for key in ("ifindex", "name", "device_path", "kind")}})
        members = context.ingestor.sweeps.facts_by_object(inventory.sweep_id)
        if (len(members) != inventory.object_count or current.display_name != target["name"]
                or any(oid != current.object_id and any(row.get(k) == target[k] for k in ("ifindex", "name", "device_path"))
                       for oid, row in members.items())):
            return result("conflict")
        answer = context.client.observe_radio(target)
        if answer == {"status": "busy"}:
            return result("busy")
        if answer == {"status": "conflict"}:
            return result("conflict")
        reading = AgentRadio.model_validate(answer)
        identity = reading.identity
        host = context.ingestor.hosts.get(record.host_id)
        derived = identify_interface(record.host_id, identity.name, identity.mac_address,
                                     identity.mac_is_permanent, identity.device_path)
        if (reading.host_id != record.host_id or reading.agent_instance_id != inventory.agent_instance_id
                or host is None or identity.boot_id != host.boot_id
                or kernel_context() != (identity.boot_id, identity.network_namespace)
                or not identity.kernel_device or not identity.sysfs_device.startswith("/sys/devices/")
                or identity.sysfs_device.startswith("/sys/devices/virtual/")
                or identity.name != target["name"] or identity.device_path != target["device_path"]
                or identity.ifindex != index or derived.object_id != record.object_id
                or derived.basis != record.identity_basis or derived.value != record.identity_value):
            return result("conflict")
        try:
            after, latest, _ = _inventory(context, record)
        except (ValueError, TypeError):
            return result("stale")
        if (latest.sweep_id != inventory.sweep_id or after.observation.observation_id != observation_id
                or after.observation.observed_at != observation.observed_at
                or after.observation.facts != observation.facts):
            return result("stale")
        if reading.status not in ("observed", "partial"):
            return result(reading.status)
        is_modem = target["kind"] == "wwan"
        if ((reading.cellular is not None) != is_modem or (reading.wifi is not None) == is_modem
                or reading.network is None):
            return result("conflict")
        age = datetime.now(timezone.utc) - min(started, observation.observed_at_dt)
        remaining = max(0, context.settings.freshness_ttl_s - age.total_seconds())
        return result(reading.status, remaining=remaining, cellular=reading.cellular, wifi=reading.wifi,
                      network=reading.network, access_denied=reading.access_denied)
    except AgentError as exc:
        if exc.code in (ErrorCode.UNSUPPORTED_METHOD, ErrorCode.CAPABILITY_UNAVAILABLE):
            return result("unsupported")
        return result("unavailable")
    except (ValueError, TypeError, KeyError, OSError, OverflowError):
        return result("unavailable")
