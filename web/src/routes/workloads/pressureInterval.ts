import type { CgroupPressure, DockerContainer, WorkloadEvidence } from '@/api/types';

type Identity = NonNullable<WorkloadEvidence['identity']>;
type Source = CgroupPressure['gaps'][number];
type Stall = CgroupPressure['stalls'][number];
const uint64 = 1n << 64n;

// Wire counters are canonical decimal strings. The schema allows 20 digits,
// which can still exceed the kernel's unsigned range.
export function boundedValue(value: string | null | undefined) {
  return value === 'max' || (value && BigInt(value) < uint64) ? value : null;
}

// Date is exact at whole seconds here, but truncates fractions and normalises
// invalid dates. Check the calendar before applying the offset; keep all 9 digits.
function instant(value: string) {
  const parts = /^((?!0000)\d{4}-\d\d-\d\dT[0-2]\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!parts || parts[3] === '-00:00') return null;
  const local = new Date(`${parts[1]}Z`);
  if (!Number.isFinite(local.valueOf()) || local.toISOString() !== `${parts[1]}.000Z`) return null;
  const utc = Date.parse(parts[1]! + parts[3]!);
  if (!(utc >= Date.parse('0001-01-01T00:00:00Z') && utc <= Date.parse('9999-12-31T23:59:59Z'))) return null;
  return BigInt(utc) * 1_000_000n + BigInt((parts[2] ?? '').padEnd(9, '0'));
}

function knownGeneration(id: Identity) {
  return Object.keys(id).length === 18
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id.boot_id) && /[1-9a-f]/.test(id.boot_id)
    && /^[a-f0-9]{32}$/.test(id.engine_invocation) && /[1-9a-f]/.test(id.engine_invocation)
    && /^[A-Za-z0-9:-]{1,128}$/.test(id.engine_id)
    && /^[a-zA-Z0-9@_.:\\-]{1,247}\.service$/.test(id.engine_service)
    && [id.pid, id.engine_pid].every((n) => n > 1 && n < 2 ** 31)
    && [id.start_ticks, id.cgroup_inode, id.cgroup_root_inode].every((n) => BigInt(n) > 0 && BigInt(n) < uint64)
    && id.cgroup_inode !== id.cgroup_root_inode
    && id.cgroup_path.slice(1).split('/').every((part) => part && part !== '.' && part !== '..')
    && !id.cgroup_path.endsWith(' (deleted)')
    && [id.pid_namespace, id.observer_pid_namespace].every((ns) => /^pid:\[[1-9]\d{0,9}\]$/.test(ns))
    && [id.mount_namespace, id.observer_mount_namespace].every((ns) => /^mnt:\[[1-9]\d{0,9}\]$/.test(ns))
    && [id.cgroup_namespace, id.observer_cgroup_namespace].every((ns) => /^cgroup:\[[1-9]\d{0,9}\]$/.test(ns));
}

export function trustedPressureTarget(data: DockerContainer) {
  return data.kind === 'docker.container' && data.identity?.basis === 'provider_id'
    && data.identity.confidence === 'high' && data.identity.value === data.container_id
    && /^obj_[a-f0-9]{32}$/.test(data.object_id) && /^[a-f0-9]{64}$/.test(data.container_id)
    && data.observation?.provider === 'docker' && data.observation.capability === 'docker.containers.observe'
    && /^obs_[a-f0-9]{32}$/.test(data.observation.observation_id);
}

// Called only after readEvidence has checked the wire projection and selected
// inventory. Mirror pressure_interval._pair_gap, including the provider-ID join.
export async function checkPressure(read: WorkloadEvidence, previous?: WorkloadEvidence) {
  const start = instant(read.read_started_at);
  const finish = instant(read.read_finished_at);
  const priorFinish = previous && instant(previous.read_finished_at);
  if (previous?.observation_id === read.observation_id) return 'Repeated pressure observation. Start a fresh pair.';
  if (start === null || finish === null || finish <= start || priorFinish === null
    || (priorFinish !== undefined && priorFinish >= start)) {
    return 'Read windows must be valid, ordered and strictly separated. Start a fresh pair.';
  }
  const id = read.identity!;
  const started = instant(id.started_at);
  if (!knownGeneration(id) || started === null || started > start || id.started_at.startsWith('0001-')
    || !/^host_[a-f0-9]{32}$/.test(read.host_id)) {
    return 'Pressure identity could not be verified. Refresh Docker inventory and select again.';
  }
  if (previous && (previous.host_id !== read.host_id || previous.object_id !== read.object_id
    || previous.container_id !== read.container_id
    || (Object.keys(id) as (keyof Identity)[]).some((key) => previous.identity?.[key] !== id[key]))) {
    return 'Pressure identity changed. Refresh Docker inventory and select again.';
  }
  // The endpoint also derives and checks the selected object. Without the
  // browser primitive keep that single snapshot, never a comparison baseline.
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return { comparable: false };
  const basis = `${read.host_id}|docker.container|provider_id|${read.container_id}`;
  let digest: ArrayBuffer;
  try {
    digest = await subtle.digest('SHA-256', new TextEncoder().encode(basis));
  } catch {
    return 'Cannot verify the container identity. Use a secure browser context with Web Crypto.';
  }
  const hex = Array.from(new Uint8Array(digest, 0, 16), (n) => n.toString(16).padStart(2, '0')).join('');
  return read.object_id === `obj_${hex}` ? { comparable: true } : 'Container identity could not be verified. Refresh Docker inventory.';
}

function reading(p: CgroupPressure, source: Source, value: string | null) {
  if (value === null) return 'Unknown · missing';
  if (p.gaps.includes(source)) return 'Unknown · partial';
  const n = BigInt(value);
  return n < uint64 ? n : 'Unknown · out of range';
}

function delta(first: bigint | string, last: bigint | string) {
  if (typeof first === 'string') return first;
  if (typeof last === 'string') return last;
  return last < first ? 'Unknown · reset' : String(last - first);
}

export function uniqueStall(p: CgroupPressure, resource: Stall['resource'], scope: Stall['scope']) {
  const rows = p.stalls.filter((s) => s.resource === resource && s.scope === scope);
  return rows.length > 1 ? null : rows[0];
}

function stallTotal(p: CgroupPressure, resource: Stall['resource'], scope: Stall['scope']) {
  const row = uniqueStall(p, resource, scope);
  return row === null ? 'Unknown · ambiguous' : reading(p, `${resource}.pressure`, row?.total_us ?? null);
}

const counters = [
  ['CPU throttling events', 'cpu.stat', 'cpu_throttled_periods'],
  ['CPU throttled (µs)', 'cpu.stat', 'cpu_throttled_us'],
  ['CPU periods', 'cpu.stat', 'cpu_periods'],
  ['CPU usage (µs)', 'cpu.stat', 'cpu_usage_us'],
  ['Memory high events', 'memory.events.local', 'memory_high_events'],
  ['Memory max events', 'memory.events.local', 'memory_max_events'],
  ['OOM events', 'memory.events.local', 'oom_events'],
  ['OOM kills', 'memory.events.local', 'oom_kill_events'],
  ['PID limit events', 'pids.events.local', 'pids_max_events'],
] as const;

export function pressureChanges(a: CgroupPressure, b: CgroupPressure) {
  const changes = counters.map(([label, source, key]) => ({
    label, change: delta(reading(a, source, a[key]), reading(b, source, b[key])),
  }));
  const stalls = (['cpu', 'memory', 'io'] as const).map((resource) => {
    const change = (scope: Stall['scope']) => delta(stallTotal(a, resource, scope), stallTotal(b, resource, scope));
    return { resource, some: change('some'), full: change('full') };
  });
  const gauges = ([
    ['Memory (B)', 'memory.current', 'memory_current'],
    ['PIDs', 'pids.current', 'pids_current'],
  ] as const).map(([label, source, key]) => ({
    label, first: String(reading(a, source, a[key])), last: String(reading(b, source, b[key])),
  }));
  return { changes, stalls, gauges };
}
