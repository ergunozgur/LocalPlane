import type { ConnectivityRoute, ConnectivityRule, ConnectivitySnapshot } from '@/api/types';

export function validateRouting({ routes, rules }: ConnectivitySnapshot, host: string) {
  const sections = [routes, rules];
  // An uncollected section can have no identity, but a value must be bound.
  if (sections.some(({ evidence: e, value }) =>
    (e.host_id != null && e.host_id !== host)
    || (e.status === 'observed' ? !Array.isArray(value) || e.host_id !== host : value != null))) {
    throw new Error('Unmatched routing evidence');
  }
  const a = routes.evidence;
  const b = rules.evidence;
  if (routes.value && rules.value && (!a.agent_instance_id || a.agent_instance_id !== b.agent_instance_id
    || !a.vantage || a.vantage !== b.vantage)) throw new Error('Inconsistent routing observations');
  if (sections.some(({ evidence: e, value }) =>
    typeof e.status !== 'string' || (e.gaps != null && !Array.isArray(e.gaps))
    || value?.some(row => !['ipv4', 'ipv6'].includes(row.family)
      || (row.table != null && typeof row.table !== 'string')))) throw new Error('Invalid routing section');
  if (routes.value?.some(row => !row.destination || typeof row.destination !== 'string'
    || (row.nexthops != null && (!Array.isArray(row.nexthops)
      || row.nexthops.some(hop => !hop || typeof hop !== 'object'))))) throw new Error('Invalid route');
}

export type Filters = { family: string; table: string; sort: string };
export const initial: Filters = { family: '', table: '', sort: 'table' };
const natural = new Intl.Collator(undefined, { numeric: true });

// Keep unreported tables distinct from main and from literal provider names.
export function tableKey(row: ConnectivityRoute | ConnectivityRule) {
  return row.table?.trim() ? `table:${row.table}` : 'unknown';
}

export function selectRoutes(routes: ConnectivityRoute[], rules: ConnectivityRule[], filters: Filters) {
  const inFamily = (row: ConnectivityRoute | ConnectivityRule) => !filters.family || row.family === filters.family;
  const policy = rules.filter(inFamily).sort((a, b) =>
    a.family.localeCompare(b.family) || (a.priority ?? Infinity) - (b.priority ?? Infinity));
  const tables = new Map<string, string>();
  for (const row of routes) tables.set(tableKey(row), row.table?.trim() ? row.table : 'Unreported');
  for (const rule of rules) if (rule.table?.trim()) tables.set(tableKey(rule), rule.table);

  const rows = routes.filter(row => inFamily(row) && (!filters.table || tableKey(row) === filters.table));
  rows.sort((a, b) => {
    const metric = (a.metric ?? Infinity) - (b.metric ?? Infinity);
    if (filters.sort === 'metric') return metric;
    if (filters.sort === 'destination') return natural.compare(a.destination, b.destination);
    if (filters.sort === 'device') return natural.compare(a.nexthops?.[0]?.interface ?? '', b.nexthops?.[0]?.interface ?? '');
    return a.family.localeCompare(b.family) || natural.compare(tableKey(a), tableKey(b)) || metric;
  });
  return { rows, policy, tables: [...tables].sort((a, b) => natural.compare(a[1], b[1])) };
}

export function ruleText(rule: ConnectivityRule) {
  const selectors = [
    ['from', rule.source], ['to', rule.destination], ['fwmark', rule.fwmark], ['mask', rule.fwmask],
    ['iif', rule.incoming_interface], ['oif', rule.outgoing_interface], ['uid', rule.uid_range],
    ['suppress_prefixlength', rule.suppress_prefix_length],
  ];
  return selectors.filter(([, value]) => value != null && value !== '').map(pair => pair.join(' ')).join(' ');
}
