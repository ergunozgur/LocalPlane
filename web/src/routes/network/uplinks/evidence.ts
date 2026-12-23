import type { ConnectivityRoute, NetworkInterface, NetworkInterfaceList, RouteResult } from '@/api/types';
import { isNumericDestination } from '../useConnectivity';

export function connectivityLink(id: string) {
  return `/network/${encodeURIComponent(id)}?tab=connectivity`;
}

export function currentRecord(list: NetworkInterfaceList, item: NetworkInterface) {
  const sweep = list.last_sweep;
  const index = item.link?.ifindex;
  return !!list.host_id && !!sweep?.agent_instance_id && sweep.status === 'ok'
    && sweep.scope === 'inventory' && sweep.capability === 'network.observe'
    && sweep.freshness === 'current' && !sweep.issues.length && !sweep.missing.length
    && item.observed_in_latest_sweep === true && item.observation?.freshness === 'current'
    && item.observation.sweep_id === sweep.sweep_id && index != null && index > 0
    && !list.interfaces.some(other => other !== item && other.observed_in_latest_sweep === true
      && (other.link?.ifindex === index || other.name === item.name || other.object_id === item.object_id));
}

// ManagementPath publishes the shared observation TTL, independent of its path verdict.
// Use server-reported ages rather than assuming matching browser and server clocks.
export function inventoryDeadline(list: NetworkInterfaceList, id: string, fetchedAt: Date, ttl: number) {
  const sweepAge = list.last_sweep?.age_seconds;
  const age = list.interfaces.find(i => i.object_id === id)?.observation?.age_seconds;
  if (typeof sweepAge !== 'number' || typeof age !== 'number' || age < 0 || sweepAge < 0 || !(ttl > 0)) return 0;
  return fetchedAt.getTime() + (ttl - Math.max(age, sweepAge)) * 1000;
}

export function defaults(routes: ConnectivityRoute[]) {
  return routes.filter(r => r.destination === 'default'
    || (r.family === 'ipv4' ? r.destination === '0.0.0.0/0' : r.destination === '::/0'));
}

// The route endpoint supplies an observation time, not a TTL. Only show observations
// made during this request, and retire them after a short display window.
export const displayWindow = 30_000;

function numericKey(value: string) {
  return value.includes(':') ? new URL(`http://[${value}]/`).hostname : value;
}

export function checkAnswer(result: RouteResult, list: NetworkInterfaceList, id: string,
  destination: string, started: number, received: number): string | null {
  if (result.object_id !== id || !isNumericDestination(result.destination)
    || numericKey(result.destination) !== numericKey(destination)) return 'The lookup target did not match.';
  if (result.status === 'error' || result.status === 'unavailable') {
    const outcome = result.status === 'error' ? 'failed' : 'unavailable';
    return `Route lookup ${outcome} for ${destination}. ${result.detail} Check the agent and look up again.`;
  }
  const observed = Date.parse(result.observed_at ?? '');
  if (!/(Z|[+-]\d\d:\d\d)$/.test(result.observed_at ?? '') || !Number.isFinite(observed)
    || observed < started || observed > received || received - observed >= displayWindow) {
    return 'Lookup time is stale or unverified. Check clock alignment and look up again.';
  }
  if (result.host_id !== list.host_id || !result.agent_instance_id
    || result.agent_instance_id !== list.last_sweep?.agent_instance_id) return 'Host or agent changed. Observe network again.';

  const { egress_object_id: objectId, egress_ifindex: index, egress_interface: name, route_type: type } = result;
  const conflict = 'Conflicting route or interface evidence. Observe network and repeat the lookup.';
  if (result.status === 'no_route' || result.status === 'prohibited') {
    if (result.status === 'no_route' && [objectId, index, name, type, result.gateway, result.table,
      result.source, result.metric].some(value => value != null)) return conflict;
    return result.status === 'prohibited' && type && !['blackhole', 'unreachable', 'prohibit'].includes(type)
      ? conflict : null;
  }
  if (result.status !== 'selected' || !type || !['unicast', 'local', 'broadcast', 'multicast', 'anycast'].includes(type)
    || typeof index !== 'number' || !Number.isSafeInteger(index) || index <= 0
    || (result.metric != null && (!Number.isSafeInteger(result.metric) || result.metric < 0))) return conflict;
  if (objectId != null) {
    const item = list.interfaces.find(i => i.object_id === objectId);
    if (!item || !currentRecord(list, item) || item.link?.ifindex !== index || item.name !== name
      || item.identity.basis === 'kernel_name') return conflict;
  }
  return null;
}
