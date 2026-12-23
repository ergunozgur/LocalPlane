import { request } from '@/api/client';
import type { components, paths } from '@/api/schema';

type Read = paths['/api/v1/systemd/startup-audit']['get'];
export type Audit = Read['responses'][200]['content']['application/json'];
export type Service = components['schemas']['StartupService'];
export type Page = Required<NonNullable<Read['parameters']['query']>>;

export function startupPage(params: URLSearchParams): Page {
  const limit = Number(params.get('limit'));
  const offset = Number(params.get('offset'));
  return {
    limit: Number.isInteger(limit) && limit >= 1 && limit <= 200 ? limit : 50,
    offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
  };
}

export function readStartup(page: Page, signal: AbortSignal) {
  return request<Audit>('/systemd/startup-audit', { query: page, signal });
}

// Ages can change on each GET. Membership and comparison totals, however, must
// agree before continuing. Targeted observations can change even within a sweep.
export function inventoryKey(audit: Audit) {
  return JSON.stringify([audit.host_id, audit.inventory?.sweep_id, audit.service_count, audit.comparison_count]);
}

export function pageKey(audit: Audit) {
  return JSON.stringify(audit.services.map(row => [row.object_id, row.observation_sweep_id]));
}

export function successfulInactiveOneshot(row: Service) {
  return row.active_state === 'inactive' && row.service_type === 'oneshot' && row.result === 'success';
}

export const filters = [
  { label: 'All comparisons', matches: () => true },
  { label: 'Enabled · failed', matches: (row: Service) => row.comparison === 'enabled_failed' },
  { label: 'Enabled · inactive', matches: (row: Service) => row.comparison === 'enabled_inactive' },
  { label: 'Runtime only', matches: (row: Service) => row.comparison === 'runtime_only' },
  { label: 'Inactive oneshot · result: success', matches: successfulInactiveOneshot },
  { label: 'With triggers', matches: (row: Service) => row.trigger_count > 0 },
  { label: 'Unknown or not comparable', matches: (row: Service) =>
    row.comparison === 'unknown' || row.comparison === 'unsupported' },
];
