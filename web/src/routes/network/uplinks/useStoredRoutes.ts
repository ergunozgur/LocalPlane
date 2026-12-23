import { useEffect, useState } from 'react';
import { endpoints } from '@/api/endpoints';
import type { NetworkInterfaceList } from '@/api/types';
import { useResource } from '@/hooks/useResource';
import { accessLost } from '../useConnectivity';
import { defaults } from './evidence';
import { metricRows } from './metrics';

// The order editor and the installed ledger must use the same response, not
// two independently fetched snapshots. A bare Uplinks visit reads neither.
export function useStoredRoutes(id: string | undefined, list: NetworkInterfaceList, accessRevision: number) {
  const [comparisons, setComparisons] = useState(new Map<string, string>());
  const { resource, refresh } = useResource(`uplinks:${id ?? ''}`, async signal => {
    if (!id) return null;
    const { object_id, routes, rules } = await endpoints.connectivity(id, { signal });
    if (object_id !== id || [routes, rules].some(section => section.evidence.host_id != null
      && section.evidence.host_id !== list.host_id)) throw new Error('Stored evidence does not match this host or record.');
    const rows = defaults(routes.value ?? []);
    const coverage = [routes, rules].map(({ evidence: e }) =>
      [e.vantage, e.agent_instance_id, e.status, e.completeness, e.freshness, e.gaps]);
    const signature = routes.value && JSON.stringify([coverage, rows.map(row => JSON.stringify(row)).sort(), rules.value]);
    return { id, rows, routes, rules, signature, host: list.host_id, accessRevision };
  });
  const read = resource.status === 'success' ? resource.data : null;
  const snapshot = read && read.id === id && read.host === list.host_id && read.accessRevision === accessRevision
    ? read : null;
  const signature = snapshot?.signature;
  const refused = resource.status === 'failed' && accessLost(resource.error);
  useEffect(() => {
    setComparisons(new Map());
  }, [list.host_id, accessRevision]);
  useEffect(() => {
    if (refused) setComparisons(new Map());
    else if (id && signature) setComparisons(previous => new Map(previous).set(id, signature));
  }, [id, signature, refused]);
  const other = Array.from(comparisons).find(([key, value]) => key !== id && signature && signature !== value);
  const e = snapshot?.routes.evidence;
  const consistent = !!snapshot && !!e?.agent_instance_id && e.agent_instance_id === list.last_sweep?.agent_instance_id
    && e.host_id === list.host_id && !!e.vantage && e.vantage === snapshot.rules.evidence.vantage
    && e.agent_instance_id === snapshot.rules.evidence.agent_instance_id;
  const complete = consistent && e.status === 'observed' && e.completeness === 'complete'
    && e.freshness === 'current' && !!e.observed_at && e.gaps?.length === 0 && !!snapshot.routes.value;
  return { resource, refresh, snapshot, consistent, complete, other: other?.[0],
    recorded: metricRows(snapshot?.rows ?? [], new Map()) };
}
