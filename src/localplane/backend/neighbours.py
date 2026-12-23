"""Bind a transient cache read to the latest complete local interface inventory."""
from datetime import datetime, timezone

from localplane.agent.providers.diagnostic_exclusions import kernel_context
from localplane.backend.agent_client import AgentError
from localplane.backend.api.neighbour_schemas import AgentNeighbours, NeighbourObservation
from localplane.backend.connectivity import _inventory
from localplane.backend.domain.identity import IdentityBasis, identify_interface
from localplane.protocol.connectivity import neighbour_request
from localplane.protocol.wire import ErrorCode


def observe(context, record, observation_id: str) -> NeighbourObservation:
    started = datetime.now(timezone.utc)

    def result(status, rows=None):
        return NeighbourObservation(host_id=record.host_id, object_id=record.object_id,
                                    observation_id=observation_id, device=record.display_name,
                                    read_at=started, status=status, rows=rows)

    try:
        current, inventory, index = _inventory(context, record)
    except (ValueError, TypeError):
        return result("stale")
    observation = current.observation
    if observation.observation_id != observation_id:
        return result("stale")
    facts = observation.facts
    if (facts.get("kind") not in ("ethernet", "wireless", "wwan") or facts.get("is_physical") is not True
            or not facts.get("device_path") or current.identity_basis == IdentityBasis.KERNEL_NAME):
        return result("unsupported")
    try:
        host = context.ingestor.hosts.get(record.host_id)
        boot, namespace = kernel_context()
        members = context.ingestor.sweeps.facts_by_object(inventory.sweep_id)
        target = {"observed_at": observation.observed_at,
                  **{k: facts[k] for k in ("name", "kind", "device_path", "ifindex")}}
        if (host is None or host.boot_id != boot or record.display_name != target["name"]
                or len(members) != inventory.object_count
                or any(oid != current.object_id and any(row.get(k) == target[k] for k in ("ifindex", "name", "device_path"))
                       for oid, row in members.items())):
            return result("conflict")
        request = neighbour_request({"interface": target, "host_id": record.host_id,
                                     "agent_instance_id": inventory.agent_instance_id,
                                     "boot_id": boot, "network_namespace": namespace})
        answer = context.client.observe_neighbours(request)
        for status in ("busy", "conflict", "denied", "unsupported", "unavailable"):
            if answer == {"status": status}:
                return result(status)
        reading = AgentNeighbours.model_validate(answer)
        link = reading.identity
        derived = identify_interface(record.host_id, link.name, link.mac_address,
                                     link.mac_is_permanent, link.device_path)
        if (reading.host_id != record.host_id or reading.agent_instance_id != inventory.agent_instance_id
                or (link.boot_id, link.network_namespace) != (boot, namespace)
                or kernel_context() != (boot, namespace) or not link.kernel_device
                or not link.sysfs_device.startswith("/sys/devices/") or link.sysfs_device.startswith("/sys/devices/virtual/")
                or link.name != target["name"] or link.ifindex != index or link.device_path != target["device_path"]
                or derived.object_id != record.object_id or derived.basis != record.identity_basis
                or derived.value != record.identity_value):
            return result("conflict")
        try:
            after, latest, _ = _inventory(context, record)
        except (ValueError, TypeError):
            return result("stale")
        if (latest.sweep_id != inventory.sweep_id or latest.agent_instance_id != reading.agent_instance_id
                or after.observation.observation_id != observation_id or after.observation.facts != facts
                or after.observation.observed_at != observation.observed_at):
            return result("stale")
        return result("observed", reading.rows)
    except AgentError as exc:
        if exc.code in (ErrorCode.UNSUPPORTED_METHOD, ErrorCode.CAPABILITY_UNAVAILABLE):
            return result("unsupported")
        return result("unavailable")
    except (ValueError, TypeError, KeyError, OSError, OverflowError):
        return result("unavailable")
