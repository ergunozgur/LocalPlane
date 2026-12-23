import type { NetworkInterface, NetworkInterfaceList, RefreshResult } from '@/api/types';
import type { InventoryOutcome } from './useNetworkObservation';

export const counters = [
  ['rx_bytes', 'RX bytes'], ['tx_bytes', 'TX bytes'],
  ['rx_errors', 'RX errors'], ['tx_errors', 'TX errors'],
  ['rx_dropped', 'RX drops'], ['tx_dropped', 'TX drops'],
] as const;
export type Counter = typeof counters[number][0];
export type TrafficSample = {
  host: string;
  agent: string;
  sweep: string;
  observation: string;
  id: string;
  name: string;
  at: number;
  timestamp: string;
  statistics: NonNullable<NetworkInterface['statistics']>;
  identity: (string | number | null)[];
};

export function exact(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function difference(before: number | null, after: number | null, comparable = true) {
  if (before === null || after === null) return 'Unknown';
  if (!exact(before) || !exact(after)) return 'Not exact';
  if (after < before) return 'Decreased · possible reset';
  return comparable ? String(after - before) : 'Withheld';
}

// Network inventory carries microseconds. Reject ambiguous times and normalized invalid dates.
export function instant(value: string) {
  const parts = typeof value === 'string' && value.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d:\d\d)$/);
  if (!parts) return NaN;
  const [, local, fraction = '', zone] = parts;
  const date = new Date(`${local}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== local) return NaN;
  const micros = Date.parse(`${local}${zone}`) * 1000 + Number(fraction.padEnd(6, '0'));
  return Number.isSafeInteger(micros) ? micros : NaN;
}

export function readProblem(list: NetworkInterfaceList, outcome: InventoryOutcome<RefreshResult> | null,
  pending: boolean, failed: boolean) {
  if (pending) return 'Waiting for stored records.';
  if (failed || outcome?.phase === 'reread_failed') return 'Stored read failed. Re-read stored records.';
  if (!outcome) return '';
  if (!('list' in outcome)) return 'Observation not confirmed. Retry Observe network.';
  const { result } = outcome;
  if (result.status !== 'ok' || result.host_id !== list.host_id
    || result.agent_instance_id !== list.last_sweep?.agent_instance_id
    || result.sweep_id !== list.last_sweep?.sweep_id) {
    return 'No matching successful inventory in stored records. Use Observe network again.';
  }
  return '';
}

const present = (value: string | null): value is string => typeof value === 'string' && !!value.trim();
const validAge = (age: number | null | undefined) => typeof age === 'number' && Number.isFinite(age) && age >= 0;

function duplicates<T>(values: T[]) {
  const found = new Set<T>();
  const repeated = new Set<T>();
  for (const value of values) {
    if (found.has(value)) repeated.add(value);
    found.add(value);
  }
  return repeated;
}

// Check the full inventory, not the filtered rows. A newer targeted observation can
// replace an object's facts without changing its inventory membership.
export function trafficSamples(list: NetworkInterfaceList) {
  const { interfaces, last_sweep: sweep, host_id: host } = list;
  const seen = interfaces.filter(row => row.observed_in_latest_sweep === true);
  const ids = duplicates(interfaces.map(r => r.object_id));
  const names = duplicates(seen.map(r => r.name));
  const indices = duplicates(seen.map(r => r.link?.ifindex));
  const macs = duplicates(seen.filter(r => r.link?.mac_is_permanent).map(r => r.link?.mac_address?.toLowerCase()));

  function sample(row: NetworkInterface): TrafficSample | string {
    const { link, identity, observation: obs, statistics } = row;
    if (row.observed_in_latest_sweep !== true) return 'Latest sighting not confirmed';
    if (!sweep || !present(host) || !present(sweep.agent_instance_id) || !present(sweep.sweep_id)
      || sweep.scope !== 'inventory' || sweep.capability !== 'network.observe'
      || sweep.status !== 'ok' || sweep.missing.length || list.count !== interfaces.length
      || sweep.object_count !== seen.length) return 'Incomplete inventory';
    if (!obs || !present(obs.observation_id) || obs.sweep_id !== sweep.sweep_id
      || obs.capability !== sweep.capability || !present(obs.provider) || obs.provider !== sweep.provider
      || obs.provider_version !== sweep.provider_version || obs.fidelity !== 'complete') return 'Not a complete inventory sample';
    if (obs.freshness !== 'current' || sweep.freshness !== 'current'
      || !validAge(obs.age_seconds) || !validAge(sweep.age_seconds)) return 'Sample not current at read or clock skew';
    const at = instant(obs.observed_at);
    if (!(instant(sweep.started_at) <= at && at <= instant(sweep.completed_at))) return 'Unverified sample time';

    const mac = link?.mac_address?.toLowerCase();
    const path = link?.device_path;
    if (ids.has(row.object_id) || names.has(row.name) || (link?.ifindex && indices.has(link.ifindex))
      || (link?.mac_is_permanent && mac && macs.has(mac))) return 'Ambiguous device identity';
    const identified = identity.basis === 'permanent_mac'
      ? link?.mac_is_permanent === true && mac === identity.value
      : identity.basis === 'device_path' && !!path && path === identity.value && link?.mac_is_permanent === false;
    if (!identified || identity.confidence !== 'high' || !present(identity.value)
      || !present(row.object_id) || !present(row.first_seen_at) || row.kind !== 'network.interface'
      || !link?.is_physical || !exact(link.ifindex) || !link.ifindex
      || !mac || !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)
      || mac === '00:00:00:00:00:00' || mac === 'ff:ff:ff:ff:ff:ff') return 'Device identity not established';
    if (!statistics || !counters.some(([key]) => exact(statistics[key]))) return 'No exact counters';

    return {
      host, agent: sweep.agent_instance_id, sweep: sweep.sweep_id, observation: obs.observation_id,
      id: row.object_id, name: row.name, at, timestamp: obs.observed_at, statistics,
      // Neither a name nor carrier state identifies a device. These checks can detect
      // conflicts, not prove a continuous kernel device generation or boot.
      identity: [row.first_seen_at, identity.basis, identity.value, row.interface_kind, link.ifindex,
        link.device_path, mac, link.link_kind, link.arphrd_type, obs.provider, obs.provider_version, obs.method],
    };
  }
  return new Map(interfaces.map(row => [row.object_id, sample(row)]));
}

// null means the original reading is still on screen. Any other rejection ends
// this pair: a targeted reading has no bound agent in the inventory response.
export function compareSample(baseline: TrafficSample, next: TrafficSample | string | undefined, pairedId?: string) {
  if (!next) return 'Baseline object missing. A reused name does not identify it.';
  if (typeof next === 'string') return next;
  if (baseline.host !== next.host || baseline.agent !== next.agent) return 'Host or agent changed.';
  if (baseline.id !== next.id || baseline.identity.some((part, i) => part !== next.identity[i])) {
    return 'Device or source evidence changed.';
  }
  if (pairedId && next.observation !== pairedId) return 'Inventory changed again.';
  if (next.sweep === baseline.sweep && next.observation === baseline.observation && next.at === baseline.at) {
    return null;
  }
  if (next.sweep === baseline.sweep || next.observation === baseline.observation || next.at <= baseline.at) {
    return 'No distinct, later observation.';
  }
  return next;
}
