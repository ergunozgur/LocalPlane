"""One explicit Docker init observation in a bounded disposable child."""

from contextlib import ExitStack
from datetime import datetime, timezone
import os
import re
import stat
import time
from uuid import uuid4

from localplane.agent.docker_runtime_owner import _validate_systemd_owner
from localplane.agent.docker_direct_attestation import MAX_ATTESTATION_BYTES
from localplane.agent.identity import machine_host_id
from localplane.agent.providers.docker import DockerRuntimeOwnerFailure, _mounts
from localplane.agent.providers import storage
from localplane.agent.providers.workload_kernel import Budget, Gap, Kernel, require
from localplane.agent.providers.workload_pressure import project
from localplane.protocol.workload import selection_digest


def selection(inspect, params):
    """Keep only the generation and selected normalized mount, never Config."""
    state = inspect["State"]
    pid, started = state["Pid"], state["StartedAt"]
    require(inspect["Id"] == params["container_id"] and state["Running"] is True
            and state["Status"] == "running" and state["Paused"] is False
            and state["Restarting"] is False and state["Dead"] is False
            and type(pid) is int and 1 < pid < 2**31
            and isinstance(started, str) and datetime.fromisoformat(started).year > 1
            and type(inspect["RestartCount"]) is int and inspect["RestartCount"] >= 0)
    index = params["mount_index"]
    facts = dict(container_id=inspect["Id"], pid=pid, started_at=started,
                 restart_count=inspect["RestartCount"])
    require(selection_digest(facts, None) == params["selection"].partition(":")[0])
    destination = None
    if index is not None:
        mounts = inspect["Mounts"]
        require(isinstance(mounts, list) and 0 < len(mounts) <= 128
                and all(isinstance(m, dict) for m in mounts), "mount_changed")
        facts["mounts"] = _mounts(mounts)
        # The inventory index only selects the stored tuple. Docker's fresh
        # inspect array is not guaranteed to preserve that order.
        matches = [row for i, row in enumerate(facts["mounts"])
                   if row["type"] == "bind" and selection_digest(facts, i) == params["selection"]]
        require(len(matches) == 1, "mount_changed")
        row = matches[0]
        destination = row["destination"]
        require(row["source"] and destination
                and row["read_write"] is not None
                and sum(m["destination"] == destination for m in facts["mounts"]) == 1,
                "mount_changed")
    return pid, started, destination


def endpoint(path):
    info = os.lstat(path)
    require(stat.S_ISSOCK(info.st_mode), "direct_engine")
    return info.st_dev, info.st_ino


def collect(service, params, work):
    budget = Budget()
    # Reserve both fixed trusted-file reads even when their actual payloads
    # are tiny. Their own reader retains its independent strict input cap.
    budget.consume(2 * MAX_ATTESTATION_BYTES)

    def host():
        machine = budget.read("/etc/machine-id").decode("ascii").strip()
        require(machine_host_id(machine) == params["host_id"])
        return budget.read("/proc/sys/kernel/random/boot_id").decode("ascii").strip()

    boot = host()
    reader = service._runtime_attestation
    trust = reader.read()
    require(trust.trusted, "direct_engine")
    attestation = trust.attestation
    require(str(service._docker.socket_path) == attestation.engine_endpoint, "direct_engine")
    socket = endpoint(attestation.engine_endpoint)
    with ExitStack() as stack:
        session = stack.enter_context(service._docker.open_workload_snapshot(attestation, budget))
        kernel = Kernel(stack, budget)
        peer = session.peer

        def owner():
            path = kernel.peer_view(peer)
            try:
                unit = service._systemd.resolve_workload_peer_pidfd(
                    peer.pidfd, attestation.engine_unit_id, budget,
                )
            except (Gap, PermissionError):
                raise
            except Exception:
                raise Gap("direct_engine") from None
            return _validate_systemd_owner(unit, attestation, peer.pid, path), path

        daemon = owner()
        unit, invocation = daemon[0][:2]
        version, info = session.read_version(), session.read_info()
        require(info.server_version == version.engine_version, "direct_engine")
        target = selection(session.inspect_selected(params["container_id"]), params)
        pid, started, destination = target
        pidfd = kernel.hold(os.pidfd_open(pid))
        # Do not collect even transient task metadata if a restart intervened
        # between the first inspect and acquiring the live kernel handle.
        require(selection(session.inspect_selected(params["container_id"]), params) == target)
        proc_fd = kernel.pin_process(pid, pidfd)
        process = kernel.process(pid, pidfd, proc_fd)
        levels, group = kernel.pin_identity(process)
        leaf = levels[-1][1]
        pressure = capacity = None
        if destination is None:
            require(kernel.read_field(leaf, "cgroup.type") == "domain", "not_domain")
            pressure = project(kernel.read_field, levels)
            require(kernel.read_field(leaf, "cgroup.type") == "domain")
            partial = bool(pressure["gaps"])
        else:
            capacity = kernel.capacity(proc_fd, destination, work)
            partial = capacity["inodes"] is None

        require(selection(session.inspect_selected(params["container_id"]), params) == target)
        require(session.read_version() == version and session.read_info() == info)
        require(owner() == daemon and reader.read() == trust)
        require(endpoint(attestation.engine_endpoint) == socket)
        require(host() == boot)
        require(kernel.pin_identity(process)[1] == group)
        require(kernel.table() == kernel.original, "mount_changed")
        require(kernel.process(pid, pidfd, proc_fd) == process)
        session.require_peer_live()
        identity = dict(**process, **group, started_at=started, boot_id=boot,
                        engine_id=info.engine_id, engine_pid=peer.pid,
                        engine_service=unit, engine_invocation=invocation)
        return dict(identity=identity, pressure=pressure, capacity=capacity,
                    status="partial" if partial else "observed", reason=None)


def protected_read(service, params, work):
    try:
        return collect(service, params, work)
    except Gap as gap:
        return {"reason": gap.args[0]}
    except PermissionError:
        return {"reason": "denied"}
    except DockerRuntimeOwnerFailure:
        return {"reason": "direct_engine"}
    except Exception:
        return {"reason": "unavailable"}


class WorkloadCollector(storage.CollectionSlot):
    def observe_selected(self, service, params):
        started = datetime.now(timezone.utc).isoformat()
        deadline = time.monotonic() + storage.TOTAL_SECONDS
        try:
            answer = self._run(
                lambda: storage.CollectionChild(lambda work: protected_read(service, params, work)),
                lambda child: self._receive(child, deadline, storage.WORKLOAD_OUTPUT_BYTES),
            )
        except storage.CollectionBusy:
            answer = {"reason": "busy"}
        except storage.CollectionTimeout:
            answer = {"reason": "timeout"}
        except (storage.CollectionFailure, ValueError, OSError):
            answer = {"reason": "unavailable"}
        if answer.get("reason"):
            answer.update(status="unavailable", identity=None, pressure=None, capacity=None)
        return dict(**answer, observation_id=uuid4().hex, read_started_at=started,
                    read_finished_at=datetime.now(timezone.utc).isoformat())


COLLECTOR = WorkloadCollector()


def valid(params):
    return (set(params) == {"host_id", "container_id", "selection", "mount_index"}
            and isinstance(params["host_id"], str)
            and re.fullmatch(r"host_[a-f0-9]{32}", params["host_id"])
            and isinstance(params["container_id"], str)
            and re.fullmatch("[0-9a-f]{64}", params["container_id"])
            and isinstance(params["selection"], str)
            and (params["mount_index"] is None or
                 type(params["mount_index"]) is int and 0 <= params["mount_index"] < 128)
            and re.fullmatch("[0-9a-f]{64}" if params["mount_index"] is None else
                             "[0-9a-f]{64}:[0-9a-f]{64}", params["selection"]) is not None)
