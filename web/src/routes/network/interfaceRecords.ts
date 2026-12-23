import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';

export function exactSource(list: NetworkInterfaceList, params: URLSearchParams) {
  const ids = params.getAll('source');
  if (!list.host_id || ids.length !== 1 || !ids[0]) return undefined;
  const matches = list.interfaces.filter(row => row.object_id === ids[0]);
  return matches.length === 1 ? matches[0] : undefined;
}

export function interfacePath(row: NetworkInterface): string {
  return `/network/${encodeURIComponent(row.object_id)}`;
}

// Count across the whole inventory, even if a filter hides one of the duplicates.
export function duplicateNames(interfaces: readonly NetworkInterface[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of interfaces) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}
