import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { validCapacity } from '@/api/storage';
import type { BindCapacity, CgroupPressure, DockerContainer, WorkloadEvidence } from '@/api/types';
import { checkPressure, trustedPressureTarget, uniqueStall } from './pressureInterval';

const reasons = {
  busy: 'The reader is busy. Retry later.',
  timeout: 'The read timed out. Retry later.',
  budget: 'The evidence exceeded the read limit.',
  denied: 'Access denied. The agent needs read access to the target metadata.',
  direct_engine: 'A direct local Docker Engine could not be verified.',
  pid_view: 'The Engine and agent PID views could not be verified.',
  generation_changed: 'The init generation changed. Refresh Docker inventory and select again.',
  namespace: 'The target namespaces could not be verified. The agent needs read access.',
  cgroup: 'The init cgroup could not be verified.',
  not_domain: 'The init cgroup is not a supported cgroup v2 domain.',
  mount_changed: 'Mount evidence changed. Refresh Docker inventory and select again.',
  ambiguous_mount: 'The destination has no unambiguous visible mount record.',
  unsupported_filesystem: 'Only supported ext4 and XFS filesystems can be sampled.',
  directory_unproven: 'Only binds of filesystem roots can be verified. Mount metadata cannot distinguish an ordinary directory bind from a file bind.',
  sample_unavailable: 'No verified agent filesystem sample is available.',
  unavailable: 'Evidence unavailable for this selection.',
} satisfies Record<NonNullable<WorkloadEvidence['reason']>, string>;

const changed = { failure: 'Selection changed. Refresh Docker inventory and select again.', invalidate: true };
const notRunning = 'This read requires a running container that is not paused or restarting. Refresh Docker inventory when it is running.';

export function evidenceBlocker({ runtime }: DockerContainer) {
  return runtime.state === 'running' && runtime.running === true && runtime.paused === false && runtime.restarting === false
    ? null : notRunning;
}

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const counter = (value: unknown) => text(value) && /^(0|[1-9]\d{0,19})$/.test(value);
const optional = (value: unknown) => value === null || counter(value);
const limit = (value: unknown) => value === 'max' || optional(value);
const timestamp = (value: unknown) => text(value) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  && Number.isFinite(Date.parse(value));

// Inventory truncates Docker's raw start time to microseconds. Do not compare
// through Date (milliseconds), or discard nanoseconds if inventory carries them.
function sameStart(inventory: string | null, raw: string) {
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)$/;
  const stored = inventory?.match(parts);
  const evidence = text(raw) && raw.match(parts);
  if (!stored || !evidence || stored[1] !== evidence[1] || stored[3] !== evidence[3]) return false;
  const fraction = stored[2] ?? '';
  const precision = fraction.length > 6 ? 9 : 6;
  return fraction.padEnd(precision, '0') === (evidence[2] ?? '').slice(0, precision).padEnd(precision, '0');
}

function validIdentity(id: NonNullable<WorkloadEvidence['identity']>) {
  return positive(id.pid) && positive(id.engine_pid) && positive(id.cgroup_mount_id)
    && timestamp(id.started_at) && [id.start_ticks, id.cgroup_inode, id.cgroup_root_inode].every(counter)
    && [id.boot_id, id.engine_id, id.engine_service, id.engine_invocation, id.pid_namespace, id.mount_namespace,
      id.cgroup_namespace, id.observer_pid_namespace, id.observer_mount_namespace, id.observer_cgroup_namespace,
      id.cgroup_path].every(text);
}

// Every required field is checked below. Enforce the closed wire shapes too:
// unknown fields could, for instance, carry a new generation discriminator.
function validPressure(read: WorkloadEvidence, p: CgroupPressure, path: string) {
  if (Object.keys(read).length !== 15 || Object.keys(p).length !== 16
    || !/^[a-f0-9]{32}$/.test(read.observation_id)
    || !Array.isArray(p.limits) || !p.limits.length || p.limits.length > 32 || p.limits[0]?.path !== path
    || !p.limits.every((level) => level && Object.keys(level).length === 6 && text(level.path)
      && level.path.startsWith('/') && [...level.path].length <= 4096
      && ![...level.path].some((c) => c.charCodeAt(0) < 32) && optional(level.cpu_period_us)
      && [level.cpu_quota_us, level.memory_high, level.memory_max, level.pids_max].every(limit))
    || typeof p.reached_visible_root !== 'boolean'
    || !Array.isArray(p.gaps) || p.gaps.length > 11 || (p.gaps.length > 0) !== (read.status === 'partial')
    || !p.gaps.every((gap) => ['controllers', 'limits', 'ancestry', 'cpu.stat',
      'memory.current', 'memory.events.local', 'pids.current', 'pids.events.local', 'cpu.pressure',
      'memory.pressure', 'io.pressure'].includes(gap))
    || !(p.controllers === null || (Array.isArray(p.controllers)
      && p.controllers.every((name) => ['cpu', 'memory', 'io', 'pids'].includes(name))))
    || ![p.cpu_usage_us, p.cpu_periods, p.cpu_throttled_periods, p.cpu_throttled_us, p.memory_current,
      p.memory_high_events, p.memory_max_events, p.oom_events, p.oom_kill_events, p.pids_current,
      p.pids_max_events].every(optional)) return false;
  return Array.isArray(p.stalls) && p.stalls.length <= 6 && p.stalls.every((s) => s && Object.keys(s).length === 6
    && ['cpu', 'memory', 'io'].includes(s.resource) && ['some', 'full'].includes(s.scope)
    && counter(s.total_us) && [s.avg10, s.avg60, s.avg300].every((n) => Number.isFinite(n) && n >= 0 && n <= 100));
}

function validMount(mount: BindCapacity) {
  return ['ext4', 'xfs'].includes(mount.filesystem) && text(mount.sample_mountpoint)
    && text(mount.device) && /^\d+:\d+$/.test(mount.device) && text(mount.destination)
    && positive(mount.target_mount_id) && positive(mount.sample_mount_id)
    && typeof mount.target_read_only === 'boolean' && mount.bytes && validCapacity(mount.bytes, mount.inodes);
}

type EvidenceResult =
  | { sample: WorkloadEvidence; comparable: boolean }
  | { failure: string; invalidate: boolean };

export async function readEvidence(
  data: DockerContainer, index: number | undefined, signal: AbortSignal, previous?: WorkloadEvidence,
): Promise<EvidenceResult> {
  const invalid = { failure: 'The evidence could not be verified. Retry the read.', invalidate: index === undefined };
  const blocker = evidenceBlocker(data);
  if (blocker) return { failure: blocker, invalidate: true };
  const observation_id = data.observation?.observation_id;
  if (!observation_id || (index === undefined && !trustedPressureTarget(data))) return changed;
  try {
    const result = await endpoints.containerEvidence(data.object_id, index === undefined
      ? { section: 'pressure', observation_id }
      : { section: 'capacity', observation_id, mount_index: index }, { signal });
    if (!result || typeof result !== 'object') return invalid;
    const { identity, pressure, capacity, reason } = result;
    if (result.object_id !== data.object_id || result.container_id !== data.container_id
      || (index === undefined && previous && result.host_id !== previous.host_id)
      || result.inventory_observation_id !== observation_id || result.mount_index !== (index ?? null)
      || result.section !== (index === undefined ? 'pressure' : 'capacity')) return changed;
    if (result.status === 'unavailable') {
      const failure = text(reason) && Object.hasOwn(reasons, reason) ? reasons[reason] : reasons.unavailable;
      if (index === undefined && (identity !== null || pressure !== null || capacity !== null)) return invalid;
      return { failure, invalidate: index === undefined ? reason !== 'busy' && reason !== 'timeout'
        : reason === 'generation_changed' || reason === 'mount_changed' };
    }
    if (!identity || identity.pid !== data.runtime.pid || !sameStart(data.runtime.started_at, identity.started_at)) return changed;
    if (!validIdentity(identity) || !text(result.observation_id) || !text(result.host_id)
      || !['observed', 'partial'].includes(result.status) || reason !== null
      || !timestamp(result.read_started_at) || !timestamp(result.read_finished_at)
      || Date.parse(result.read_started_at) > Date.parse(result.read_finished_at)) return invalid;
    let comparable = false;
    if (index === undefined) {
      if (result.method !== 'direct_engine.pidfd.cgroup2' || capacity !== null || !pressure
        || !validPressure(result, pressure, identity.cgroup_path)) return invalid;
      const check = await checkPressure(result, previous);
      if (typeof check === 'string') return { failure: check, invalidate: true };
      comparable = check.comparable;
    } else {
      if (result.method !== 'direct_engine.pidfd.mountinfo.fstatvfs' || pressure !== null || !capacity
        || !validMount(capacity)) return invalid;
      if (data.mounts[index]?.type !== 'bind' || data.mounts[index]?.destination !== capacity.destination) return changed;
    }
    const incomplete = pressure
      ? pressure.gaps.length > 0 || !pressure.reached_visible_root || pressure.stalls.length < 6
        || pressure.stalls.some((s) => !uniqueStall(pressure, s.resource, s.scope))
        || Object.values(pressure).includes(null) || pressure.limits.some((level) => Object.values(level).includes(null))
      : capacity?.inodes === null;
    return { comparable, sample: incomplete ? { ...result, status: 'partial' as const } : result };
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 409 && error.code === 'workload_not_running') return { failure: notRunning, invalidate: true };
      if (error.status === 409 || error.notFound) return changed;
      if (error.status === 401 || error.status === 403) return { failure: 'Read denied.', invalidate: true };
      // The evidence endpoint masks agent errors (including peer refusal) as
      // 503. Unlike an explicit busy/timeout response it cannot vouch for access.
      if (index === undefined && error.status === 503) {
        return { failure: 'Pressure unavailable. Retry to start a fresh pair.', invalidate: true };
      }
      if (error.kind === 'timeout') return { failure: reasons.timeout, invalidate: false };
      if (error.kind === 'malformed') return invalid;
    }
    return { failure: 'Read failed. Check the connection and try again.', invalidate: false };
  }
}
