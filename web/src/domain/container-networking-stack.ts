import type { DockerContainer, DockerContainerList, Sweep } from '@/api/types';

const capability = 'docker.containers.observe';
const fullId = /^[a-f0-9]{64}$/;
const maxHops = 8;

// HostConfig.NetworkMode is stored verbatim. In particular a name is not
// canonicalised to the ID that Docker might have resolved at start.
function reference(mode: string | null): string | null {
  if (mode === 'container') return '';
  return mode?.startsWith('container:') ? mode.slice('container:'.length) : null;
}

// Inventory timestamps carry microseconds; Date alone rounds away the
// distinction between a boundary and the observation just outside it.
function instant(value: string): number {
  const parts = typeof value === 'string' && value.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/);
  if (!parts) return NaN;
  const [, local, fraction = '', zone] = parts;
  const date = new Date(`${local}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== local) return NaN;
  const micros = Date.parse(`${local}${zone}`) * 1000 + Number(fraction.padEnd(6, '0'));
  return Number.isSafeInteger(micros) ? micros : NaN;
}

// API responses are JSON, not runtime-validated by the generated types.
export function readableStackInventory(list: DockerContainerList): boolean {
  const text = (value: unknown) => typeof value === 'string';
  const s = list?.last_sweep;
  return text(list?.host_id) && Array.isArray(list?.containers) &&
    (!s || [s.sweep_id, s.status, s.provider_version, s.completed_at, s.freshness].every(text)) &&
    list.containers.every(c => c && [c.name, c.container_id, c.object_id].every(text) &&
      (c.network_mode === null || text(c.network_mode)) && c.runtime &&
      (c.runtime.state === null || text(c.runtime.state)) &&
      (!c.observation || [c.observation.observation_id, c.observation.observed_at,
        c.observation.sweep_id, c.observation.freshness].every(text)));
}

function inventoryProblem(list: DockerContainerList, hostId: string, sweep: Sweep): string | null {
  if (!hostId?.trim() || list.host_id !== hostId) return 'The host and inventory do not match.';
  if (sweep.provider !== 'docker' || sweep.capability !== capability || sweep.scope !== 'inventory' ||
      !sweep.sweep_id?.trim() || !sweep.provider_version?.trim()) return 'Incompatible Docker inventory.';
  if (!(instant(sweep.started_at) <= instant(sweep.completed_at)) || !Number.isFinite(instant(sweep.received_at))) {
    return 'Inventory timing is missing or inconsistent.';
  }
  if (list.count !== list.containers.length ||
      sweep.object_count !== list.containers.filter(c => c.observed_in_latest_sweep === true).length) {
    return 'Inventory counts and latest membership disagree.';
  }
  return null;
}

// Count before filtering retained or invalid records. Otherwise a duplicate
// could silently turn into a unique match.
function duplicates(values: string[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

function recordChecks(rows: DockerContainer[], sweep: Sweep) {
  const ids = duplicates(rows.flatMap(c => [...new Set([c.container_id, c.identity?.value])]));
  const objects = duplicates(rows.map(c => c.object_id));
  const observations = duplicates(rows.map(c => c.observation?.observation_id ?? ''));
  return (c: DockerContainer): string | null => {
    const o = c.observation;
    if (objects.has(c.object_id) || ids.has(c.container_id)) return 'Duplicate object or Docker ID';
    if (c.kind !== 'docker.container' || !/^obj_[0-9a-f]{32}$/.test(c.object_id) ||
        !fullId.test(c.container_id) || c.identity?.value !== c.container_id ||
        c.identity.basis !== 'provider_id' || c.identity.confidence !== 'high') return 'Uncertain identity';
    if (c.observed_in_latest_sweep === false) return 'Retained only · not in the latest sweep';
    if (!o?.observation_id?.trim() || c.observed_in_latest_sweep !== true) return 'Observation or membership unknown';
    if (observations.has(o.observation_id)) return 'Duplicate observation';
    if (o.sweep_id !== sweep.sweep_id) return 'Observation from a different sweep';
    if (o.provider !== sweep.provider || o.capability !== capability || o.provider_version !== sweep.provider_version) {
      return 'Observation source mismatch';
    }
    if (!(instant(sweep.started_at) <= instant(o.observed_at) && instant(o.observed_at) <= instant(sweep.completed_at)) ||
        o.received_at !== sweep.received_at) return 'Observation timing mismatch';
    if (o.fidelity !== 'complete' || o.gaps?.length !== 0) return 'Incomplete observation';
    return null;
  };
}

interface StackRecord {
  container: DockerContainer;
  problem: string | null;
}

export interface StackTrace {
  warning: string | null;
  targets: StackRecord[];
  stop: string | null;
  consumers: StackRecord[];
  unclassified: number;
}

export function traceNetworkStack(
  subject: DockerContainer, list: DockerContainerList, hostId: string,
): StackTrace | { blocked: string } {
  const sweep = list.last_sweep;
  if (!sweep) return { blocked: 'No Docker inventory sweep recorded.' };
  const problem = inventoryProblem(list, hostId, sweep);
  if (problem) return { blocked: problem };
  const rows = list.containers;
  const check = recordChecks(rows, sweep);
  const selected = rows.find(c => c.object_id === subject.object_id);
  if (!selected) return { blocked: 'Selected object missing from this host’s records.' };
  const issue = check(selected);
  if (issue) return { blocked: `Selected record: ${issue}.` };

  // Both GETs return the same DTO. Age is recalculated independently per
  // request; a freshness transition, rename or changed fact is not just age.
  const snapshot = (c: DockerContainer) => JSON.stringify(
    { ...c, observation: { ...c.observation, age_seconds: undefined } },
    (_, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v,
  );
  if (snapshot(subject) !== snapshot(selected)) {
    return { blocked: 'Detail and inventory differ. The name, observation or recorded facts may have changed.' };
  }

  const trace: StackTrace = {
    warning: sweep.status !== 'ok' || sweep.issues?.length !== 0 || sweep.missing?.length !== 0 ||
      sweep.freshness !== 'current' || selected.observation?.freshness !== 'current'
      ? 'Inventory or selected observation incomplete or not current. Matches are uncertain.' : null,
    targets: [], consumers: [], unclassified: 0, stop: null,
  };
  const problemFor = (c: DockerContainer) => check(c) ??
    (c.observation?.freshness === 'current' ? null : 'Observation not current');
  const byId = new Map<string, DockerContainer[]>();
  for (const c of rows) {
    const matches = byId.get(c.container_id);
    if (matches) matches.push(c);
    else byId.set(c.container_id, [c]);
    if (c === selected) continue;
    const id = reference(c.network_mode);
    if (id === selected.container_id) trace.consumers.push({ container: c, problem: problemFor(c) });
    else if (!c.network_mode || (id !== null && !fullId.test(id)) || problemFor(c)) trace.unclassified++;
  }

  // Only render eight hops, but check for a cycle across the whole reachable
  // path. Each iteration advances to one previously unseen inventory record.
  const visited = new Set([selected.container_id]);
  let current = selected;
  for (;;) {
    const id = reference(current.network_mode);
    if (id === null) {
      if (!current.network_mode) trace.stop ??= 'Network mode unknown.';
      break;
    }
    if (!fullId.test(id)) {
      trace.stop ??= id ? 'Not a full Docker ID. Names can be reused and prefixes are not matched.' : 'Target ID missing.';
      break;
    }
    if (visited.has(id)) {
      trace.warning = id === current.container_id ? 'Self-reference · stack unresolved.' : 'Reference cycle · stack unresolved.';
      break;
    }
    const matches = byId.get(id);
    const target = matches?.[0];
    if (!matches || !target) {
      trace.stop ??= 'Full ID not found in these stored records. Target unresolved.';
      break;
    }
    if (matches.length > 1) {
      trace.stop ??= `Duplicate Docker ID · ${matches.length} stored records. Target ambiguous.`;
      break;
    }
    const problem = problemFor(target);
    if (trace.targets.length < maxHops) trace.targets.push({ container: target, problem });
    else trace.stop = `Display limited to the first ${maxHops} targets.`;
    if (problem) break;
    visited.add(id);
    current = target;
  }
  return trace;
}
