"""Transient, selected-generation evidence. No provider dictionaries on the API."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from localplane.backend.api.storage_schemas import StorageCounters

Counter = Annotated[str, Field(pattern=r"^(0|[1-9][0-9]{0,19})$")]
Limit = Counter | Literal["max"] | None
Index = Annotated[int, Field(ge=0, lt=128)]
MountId = Annotated[int, Field(gt=0, lt=2**53)]
Path = Annotated[str, Field(pattern=r"^/[^\x00-\x1f]*$", max_length=4096)]
ObservationId = Annotated[str, Field(pattern=r"^obs_[a-f0-9]{32}$")]


class Closed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class PressureRequest(Closed):
    observation_id: ObservationId
    section: Literal["pressure"]


class CapacityRequest(Closed):
    observation_id: ObservationId
    section: Literal["capacity"]
    mount_index: Index


class InitIdentity(Closed):
    boot_id: str = Field(pattern=r"^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
    engine_id: str = Field(pattern=r"^[A-Za-z0-9:-]{1,128}$")
    engine_pid: int = Field(gt=1, lt=2**31)
    engine_service: str = Field(pattern=r"^[a-zA-Z0-9@_.:\\-]{1,247}\.service$")
    engine_invocation: str = Field(pattern=r"^[a-f0-9]{32}$")
    pid: int = Field(gt=1, lt=2**31)
    started_at: str = Field(pattern=r"^[0-9T:Z.+-]{20,40}$")
    start_ticks: Counter
    pid_namespace: str = Field(pattern=r"^pid:\[[0-9]{1,10}\]$")
    mount_namespace: str = Field(pattern=r"^mnt:\[[0-9]{1,10}\]$")
    cgroup_namespace: str = Field(pattern=r"^cgroup:\[[0-9]{1,10}\]$")
    observer_pid_namespace: str = Field(pattern=r"^pid:\[[0-9]{1,10}\]$")
    observer_cgroup_namespace: str = Field(pattern=r"^cgroup:\[[0-9]{1,10}\]$")
    observer_mount_namespace: str = Field(pattern=r"^mnt:\[[0-9]{1,10}\]$")
    cgroup_path: Path
    cgroup_mount_id: MountId
    cgroup_root_inode: Counter
    cgroup_inode: Counter


class CgroupLimits(Closed):
    path: Path
    cpu_quota_us: Limit
    cpu_period_us: Counter | None
    memory_high: Limit
    memory_max: Limit
    pids_max: Limit


class StallSample(Closed):
    resource: Literal["cpu", "memory", "io"]
    scope: Literal["some", "full"]
    avg10: float = Field(ge=0, le=100)
    avg60: float = Field(ge=0, le=100)
    avg300: float = Field(ge=0, le=100)
    total_us: Counter


class CgroupPressure(Closed):
    """Selected init's cgroup, not a census. Limits run leaf first, excluding root."""

    controllers: list[Literal["cpu", "memory", "io", "pids"]] | None
    limits: list[CgroupLimits] = Field(min_length=1, max_length=32)
    reached_visible_root: bool
    cpu_usage_us: Counter | None
    cpu_periods: Counter | None
    cpu_throttled_periods: Counter | None
    cpu_throttled_us: Counter | None
    memory_current: Counter | None
    memory_high_events: Counter | None
    memory_max_events: Counter | None
    oom_events: Counter | None
    oom_kill_events: Counter | None
    pids_current: Counter | None
    pids_max_events: Counter | None
    stalls: list[StallSample] = Field(max_length=6)
    gaps: list[Literal["controllers", "limits", "ancestry", "cpu.stat", "memory.current",
                       "memory.events.local", "pids.current", "pids.events.local",
                       "cpu.pressure", "memory.pressure", "io.pressure"]] = Field(max_length=11)


class BindCapacity(Closed):
    """Visible target record and pinned shared filesystem; no pathname or source proof."""

    destination: Path
    target_mount_id: MountId
    target_read_only: bool
    sample_mount_id: MountId
    sample_mountpoint: Path
    device: str = Field(pattern=r"^[0-9]{1,10}:[0-9]{1,10}$")
    filesystem: Literal["ext4", "xfs"]
    bytes: StorageCounters
    inodes: StorageCounters | None

    @model_validator(mode="after")
    def inode_accounting(self):
        if self.inodes and (self.inodes.total == "0" or any(
            v in {str(2**32 - 1), str(2**64 - 1)}
            for v in (self.inodes.total, self.inodes.free, self.inodes.available)
        )):
            raise ValueError("unsupported inode accounting")
        return self


class WorkloadEvidence(Closed):
    object_id: str
    host_id: str
    container_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    inventory_observation_id: ObservationId
    observation_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    read_started_at: str
    read_finished_at: str
    section: Literal["pressure", "capacity"]
    mount_index: Index | None
    method: Literal["direct_engine.pidfd.cgroup2", "direct_engine.pidfd.mountinfo.fstatvfs"]
    status: Literal["observed", "partial", "unavailable"]
    reason: Literal["busy", "timeout", "budget", "denied", "direct_engine", "pid_view",
                    "generation_changed", "namespace", "cgroup", "not_domain",
                    "mount_changed", "ambiguous_mount", "unsupported_filesystem",
                    "directory_unproven", "sample_unavailable", "unavailable"] | None
    identity: InitIdentity | None
    pressure: CgroupPressure | None
    capacity: BindCapacity | None

    @model_validator(mode="after")
    def coverage(self):
        for value in (self.read_started_at, self.read_finished_at):
            if len(value) > 40 or datetime.fromisoformat(value).tzinfo is None:
                raise ValueError("invalid read interval")
        pressure = self.section == "pressure"
        if pressure != (self.mount_index is None) or pressure != self.method.endswith(".cgroup2"):
            raise ValueError("wrong selector")
        if self.status == "unavailable":
            if self.reason is None or any((self.identity, self.pressure, self.capacity)):
                raise ValueError("unverified evidence")
        else:
            if self.reason is not None or not self.identity:
                raise ValueError("missing identity")
            if pressure:
                if not self.pressure or self.capacity or self.pressure.limits[0].path != self.identity.cgroup_path:
                    raise ValueError("wrong cgroup")
                partial = bool(self.pressure.gaps)
            else:
                if not self.capacity or self.pressure:
                    raise ValueError("wrong mount")
                partial = self.capacity.inodes is None
            if partial != (self.status == "partial"):
                raise ValueError("wrong coverage")
        return self
