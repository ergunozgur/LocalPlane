import { ApiError, request } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import type { components } from '@/api/schema';
import type { Sweep } from '@/api/types';

type Comparison = components['schemas']['ContainerSweepComparison'];
const path = '/observations/sweeps';
export const maximum = 200;

export async function savedInventories(signal: AbortSignal) {
  const list = await endpoints.sweeps(maximum, { signal });
  if (!Array.isArray(list?.sweeps) || list.count !== list.sweeps.length ||
      list.count > maximum || typeof list.host_id !== 'string' || !list.host_id ||
      list.sweeps.some(s => !s?.capability || !s.provider || !s.scope)) {
    throw new ApiError({ kind: 'malformed', path, message: 'Incomplete sweep list.' });
  }
  const inventories = list.sweeps.filter(s =>
    s.capability === 'docker.containers.observe' && s.provider === 'docker' && s.scope === 'inventory');
  if (new Set(inventories.map(s => s.sweep_id)).size !== inventories.length ||
      inventories.some(s => typeof s.sweep_id !== 'string' || !/^sweep_[0-9a-f]{32}$/.test(s.sweep_id) ||
        !Array.isArray(s.issues) || !Array.isArray(s.missing) || typeof s.status !== 'string' || !s.status ||
        typeof s.provider_version !== 'string' || !Number.isSafeInteger(s.object_count) || s.object_count < 0)) {
    throw new ApiError({ kind: 'malformed', path, message: 'Inconsistent Docker inventory list.' });
  }
  return { inventories, host: list.host_id, count: list.count };
}

export async function compareInventories(left: Sweep, right: Sweep, limit: number, signal: AbortSignal) {
  const query = { left: left.sweep_id, right: right.sweep_id, limit };
  const result = await request<Comparison>(`${path}/compare`, { query, signal });

  // Counts describe the full sets. A short page or a mismatched reply is not a zero.
  function validSide(ids: string[], count: number, sweep: Sweep) {
    return sweep.status === 'ok' && !sweep.issues.length && !sweep.missing.length &&
      Number.isSafeInteger(count) && count >= 0 && sweep.object_count <= maximum &&
      count + result.shared_count === sweep.object_count &&
      Array.isArray(ids) && ids.length === Math.min(limit, count) &&
      ids.every(id => typeof id === 'string' && /^obj_[0-9a-f]{32}$/.test(id));
  }
  if (result?.coverage !== 'observed_ids_only' ||
      result.left_sweep_id !== query.left || result.right_sweep_id !== query.right ||
      left.provider_version !== right.provider_version || ['', 'unknown'].includes(left.provider_version.trim().toLowerCase()) ||
      !Number.isSafeInteger(result.shared_count) || result.shared_count < 0 ||
      !validSide(result.left_only, result.left_only_count, left) ||
      !validSide(result.right_only, result.right_only_count, right) ||
      new Set([...result.left_only, ...result.right_only]).size !== result.left_only.length + result.right_only.length ||
      result.truncated !== (Math.max(result.left_only_count, result.right_only_count) > limit)) {
    throw new ApiError({ kind: 'malformed', path: `${path}/compare`, message: 'Inconsistent comparison.' });
  }
  return result;
}
