import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, Route, Routes, useParams } from 'react-router-dom';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND } from '@/test/backend';
import { SystemList } from './SystemList';
import type { Audit, Service } from './startupPage';

const path = '/api/v1/systemd/startup-audit';
const inventory = {
  sweep_id: 'swp_a', status: 'ok', freshness: 'current', age_seconds: 18.5,
  issue_count: 0, missing_count: 0,
} as const;
const failed: Service = {
  object_id: 'obj_first', canonical_id: 'export.service', observation_sweep_id: 'swp_a',
  freshness: 'current', age_seconds: 18, fidelity: 'complete', gap_count: 0,
  comparison: 'enabled_failed', unit_file_state: 'enabled', unit_file_preset: 'disabled',
  transient: false, load_state: 'loaded', active_state: 'failed', sub_state: 'failed',
  service_type: 'simple', result: 'exit-code', inventory_triggers: [], trigger_count: 0,
};
const inactive: Service = {
  ...failed, object_id: 'obj_backup', canonical_id: 'backup@night.service',
  comparison: 'enabled_inactive', active_state: 'inactive', sub_state: 'dead',
  service_type: 'oneshot', result: 'success',
  inventory_triggers: ['daily.timer', 'remote.socket', 'sync.timer', 'upload.socket'].map(
    (canonical_id, i) => ({ object_id: `obj_source_${i}`, canonical_id, freshness: 'stale', age_seconds: 95 }),
  ),
  trigger_count: 6,
};
const transient: Service = {
  ...failed, object_id: 'obj_job', canonical_id: 'job.service',
  comparison: 'runtime_only', unit_file_state: null, unit_file_preset: null, transient: true,
  active_state: 'active', sub_state: 'running', service_type: null, result: null,
  observation_sweep_id: 'swp_targeted', fidelity: 'partial', gap_count: 2, age_seconds: null,
};

function audit(services: Service[], extra: Partial<Audit> = {}): Audit {
  return {
    host_id: 'host_a', inventory, service_count: 21, comparison_count: services.length,
    services, next_offset: null, ...extra,
  };
}
const first = audit([failed], { comparison_count: 2, next_offset: 1 });
const second = audit([inactive], { comparison_count: 2 });
const response = (data: Audit) => Response.json(data);
const failure = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });
const start = '/system?view=startup&limit=1&offset=0';
const next = '/system?view=startup&limit=1&offset=1';

function Detail() {
  return <h1>Unit {useParams().objectId}</h1>;
}

function open(address: string, ...reads: (Response | Promise<Response>)[]) {
  window.history.replaceState(null, '', address);
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.startsWith(`${path}?`)) return reads.shift() ?? failure(500, 'unexpected_read');
    return Response.json(BACKEND[url] ?? {});
  }));
  render(
    <BrowserRouter>
      <Routes>
        <Route path="/system" element={<SystemList />} />
        <Route path="/system/:objectId" element={<Detail />} />
      </Routes>
    </BrowserRouter>,
  );
  return { user: userEvent.setup(), calls };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('opens Startup from the unit list and keeps unit-type navigation separate', async () => {
  const { user, calls } = open('/system?type=timer', response(audit([failed])));
  const link = screen.getByRole('link', { name: 'Startup' });
  expect(link).toHaveAttribute('href', '/system?view=startup');
  expect(calls.some(call => call.includes(path))).toBe(false);
  link.focus();
  await user.keyboard('{Enter}');
  await screen.findByText('export.service');
  expect(screen.getByRole('link', { name: 'Startup' })).toHaveAttribute('aria-current', 'page');
  expect(screen.queryByLabelText('Unit type')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Observe units' })).not.toBeInTheDocument();
  expect(calls.filter(call => call.includes(path))).toEqual([`GET ${path}?limit=50&offset=0`]);
  await user.click(screen.getByRole('link', { name: 'Sockets' }));
  expect(await screen.findByLabelText('Unit type')).toHaveValue('socket');
  expect(window.location.search).toBe('?type=socket');
});

it('distinguishes setup, failed state, reported success, runtime-only and newer evidence without observing', async () => {
  const { user, calls } = open('/system?view=startup&type=timer&limit=201&offset=-1',
    response(audit([failed, inactive, transient], {
      inventory: { ...inventory, status: 'partial', freshness: 'stale', missing_count: 3, issue_count: 1 },
    })));
  await screen.findByText('3 comparisons · 21 recorded services');
  expect(new URLSearchParams(window.location.search).has('type')).toBe(false);
  expect(screen.getByText('Inventory: partial · stale · 18s')).toBeInTheDocument();
  expect(screen.getByText(/3 missing · 1 issue/)).toBeInTheDocument();
  expect(screen.getByText(/cannot be ruled out/)).toBeInTheDocument();
  expect(screen.getByText(/cannot predict the next boot/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Timers' })).not.toHaveAttribute('aria-current');
  const row = (name: string) => within(screen.getByText(name).closest('li')!);
  expect(row('export.service').getByText('Preset: disabled')).toBeInTheDocument();
  expect(row('export.service').getByText('Result: exit-code')).toBeInTheDocument();
  expect(row('export.service').getByText('Enabled · failed')).toBeInTheDocument();
  const one = row(inactive.canonical_id);
  expect(one.getByText('inactive · dead')).toBeInTheDocument();
  expect(one.getByText('Type: oneshot')).toBeInTheDocument();
  expect(one.getByText('Result: success')).toBeInTheDocument();
  expect(one.getByText(/finish normally/)).toBeInTheDocument();
  expect(one.getByText(/does not prove it ran/)).toBeInTheDocument();
  expect(one.queryByText(/failed/)).toBeNull();
  expect(one.getByText('4 of 6 links shown')).toBeInTheDocument();
  expect(one.getAllByText('stale · 1m 35s')).toHaveLength(4);
  expect(one.getByText('daily.timer')).toHaveAttribute('href', '/system/obj_source_0');
  const job = row('job.service');
  expect(job.getByText('Runtime only')).toBeInTheDocument();
  expect(job.getByText('Transient: yes')).toBeInTheDocument();
  expect(job.getByText('unknown')).toBeInTheDocument();
  expect(job.getByText('Result: unknown')).toBeInTheDocument();
  expect(job.getByText('current · age unknown')).toBeInTheDocument();
  expect(job.getByText('partial · 2 gaps')).toBeInTheDocument();
  await user.click(job.getByText('Newer observation'));
  expect(job.getByText('swp_targeted')).toBeVisible();
  expect(job.getAllByRole('link')).toHaveLength(1);
  for (const [label, expected] of [
    ['Enabled · failed', failed], ['Enabled · inactive', inactive],
    ['Runtime only', transient], ['Inactive oneshot · result: success', inactive],
  ] as const) {
    await user.selectOptions(screen.getByLabelText(/On this page/), `${label} (1)`);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText(expected.canonical_id)).toBeInTheDocument();
  }
  await user.type(screen.getByRole('searchbox'), 'absent');
  await user.click(screen.getByText('Clear filters'));
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(calls.filter(call => !call.endsWith('/host'))).toEqual([`GET ${path}?limit=50&offset=0`]);
});

it.each([
  ['enabled_exited', 'enabled', 'exited', 'Enabled · active but exited'],
  ['active_masked', 'masked', 'running', 'Masked · active'],
  ['active_disabled', 'disabled', 'running', 'Disabled · active'],
  ['runtime_only', 'linked-runtime', 'running', 'Runtime only'],
  ['unsupported', 'static', 'running', 'Not comparable'],
  ['unknown', 'future-state', null, 'Comparison unknown'],
] as const)('keeps %s distinct from success and preserves missing evidence', async (comparison, state, sub, label) => {
  const service: Service = {
    ...failed, canonical_id: `${'long-'.repeat(40)}.service`, comparison,
    unit_file_state: state, active_state: 'active', sub_state: sub, result: 'success',
    transient: null, freshness: 'stale', age_seconds: 96,
  };
  open(start, response(audit([service])));
  const row = await screen.findByRole('listitem');
  expect(row).toHaveTextContent(service.canonical_id);
  expect(row).toHaveTextContent(label);
  expect(row).toHaveTextContent(state);
  expect(row).toHaveTextContent('Transient: unknown');
  expect(row).toHaveTextContent(`active · ${sub ?? 'unknown'}`);
  expect(row).toHaveTextContent('stale · 1m 36s');
  expect(row).not.toHaveTextContent('finish normally');
  const unknown = comparison === 'unknown' || comparison === 'unsupported';
  expect(screen.getByText(`Unknown or not comparable (${unknown ? 1 : 0})`)).toBeInTheDocument();
  expect(Array.from(row.querySelectorAll('dt'), dt => dt.textContent)).toEqual([
    'Service', 'Unit file', 'Runtime', 'Triggers', 'Evidence',
  ]);
});

it.each([
  ['remote.socket', 'obj_source_1'], [inactive.canonical_id, 'obj_backup'],
])('follows %s by exact ID and restores page, filters and link focus on Back', async (name, id) => {
  const { user, calls } = open(start, response(first), response(second), response(second), response(first));
  await user.click(await screen.findByText('Next'));
  await screen.findByText('Comparisons 2–2 of 2');
  expect(window.location.pathname + window.location.search).toBe(next);
  expect(screen.queryByText('export.service')).toBeNull();
  await user.type(screen.getByRole('searchbox'), 'REMOTE');
  await user.selectOptions(screen.getByLabelText(/On this page/), 'With triggers (1)');
  const link = screen.getByRole('link', { name });
  expect(link).toHaveAttribute('href', `/system/${id}`);
  link.focus();
  await user.keyboard('{Enter}');
  await screen.findByText(`Unit ${id}`);
  act(() => window.history.back());
  expect(await screen.findByRole('link', { name })).toHaveFocus();
  expect(screen.getByRole('searchbox')).toHaveValue('REMOTE');
  expect(screen.getByLabelText(/On this page/)).toHaveDisplayValue('With triggers (1)');
  act(() => window.history.back());
  await screen.findByText('export.service');
  expect(calls.filter(call => !call.endsWith('/host'))).toEqual(
    [0, 1, 1, 0].map(offset => `GET ${path}?limit=1&offset=${offset}`),
  );
});

it.each([
  ['inventory', { ...second, inventory: { ...inventory, sweep_id: 'swp_b' } }],
  ['host', { ...second, host_id: 'host_b' }],
  ['counts', audit([], { comparison_count: 1 })],
  ['missing sweep', audit([], { inventory: null, service_count: 0 })],
] as const)('rejects a changed %s between pages and restarts at zero', async (_, changed) => {
  const { user } = open(start, response(first), response(changed), response(first));
  await user.click(await screen.findByText('Next'));
  expect(await screen.findByRole('alert')).toHaveTextContent('changed');
  expect(screen.queryByText(inactive.canonical_id)).toBeNull();
  await user.click(screen.getByText('Restart from the first page'));
  await screen.findByText('export.service');
  expect(window.location.search).toBe('?view=startup&limit=1&offset=0');
});

it('does not retarget a saved selection when targeted facts replace it within the same inventory', async () => {
  const { user } = open(next, response(second), response({ ...second, services: [transient] }));
  await user.click(await screen.findByText(inactive.canonical_id));
  await screen.findByText('Unit obj_backup');
  act(() => window.history.back());
  expect(await screen.findByRole('alert')).toHaveTextContent('comparisons on this page changed');
  expect(screen.queryByText(transient.canonical_id)).toBeNull();
});

it('detects an overlapping service after a targeted read reordered equal-size pages', async () => {
  const { user } = open(next, response(second), response({ ...first, services: [inactive] }));
  await user.click(await screen.findByText('Previous'));
  expect(await screen.findByRole('alert')).toHaveTextContent('moved between pages');
});

it('retains the earlier page through a transient failure, then replaces it on a successful read', async () => {
  const { user } = open(start, response(first), failure(503, 'unavailable'), response(audit([transient])));
  await screen.findByText(failed.canonical_id);
  await user.click(screen.getByText('Re-read saved audit'));
  expect(await screen.findByRole('alert')).toHaveTextContent('earlier results shown');
  expect(screen.getByText(failed.canonical_id)).toBeInTheDocument();
  await user.click(screen.getByText('Re-read saved audit'));
  await screen.findByText(transient.canonical_id);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText(failed.canonical_id)).toBeNull();
});

it.each([[403, 'forbidden'], [502, 'unauthorized_peer']] as const)('drops earlier audit data after refusal %i', async (status, code) => {
  const { user } = open(start, response(first), failure(503, 'PRIVATE'),
    Response.json({ error: { code, message: 'PRIVATE' } }, { status }));
  await screen.findByText(failed.canonical_id);
  await user.click(screen.getByText('Re-read saved audit'));
  expect(await screen.findByRole('alert')).toHaveTextContent('earlier results shown');
  expect(screen.getByText(failed.canonical_id)).toBeVisible();
  expect(document.body).not.toHaveTextContent('PRIVATE');
  await user.click(screen.getByText('Re-read saved audit'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Access denied|agent refused/);
  expect(document.body).not.toHaveTextContent(/PRIVATE|export.service|host_a/);
});

it('reports a lost trigger without focusing the service or guessing another source', async () => {
  const { user } = open(next, response(second), response({
    ...second, services: [{ ...inactive, inventory_triggers: [], trigger_count: 0 }],
  }));
  await user.click(await screen.findByText('daily.timer'));
  await screen.findByText('Unit obj_source_0');
  act(() => window.history.back());
  expect(await screen.findByRole('alert')).toHaveTextContent('no longer linked');
  expect(screen.queryByText('daily.timer')).toBeNull();
  expect(screen.getByText(inactive.canonical_id)).not.toHaveFocus();
});

it('recovers from a 409 and distinguishes no sweep, failed empty, and a complete sweep without comparisons', async () => {
  const { user, calls } = open(next, failure(409, 'inventory_changed'),
    response(audit([], { inventory: null, service_count: 0 })),
    response(audit([], { inventory: { ...inventory, status: 'failed' }, service_count: 0 })),
    response(audit([])));
  await user.click(await screen.findByText('Restart from the first page'));
  await screen.findByText('No saved unit inventory');
  await user.click(screen.getByText('Re-read saved audit'));
  await screen.findByText('Limited inventory evidence');
  expect(screen.getByText(/Inventory: failed/)).toBeInTheDocument();
  act(refreshAll);
  await screen.findByText('0 comparisons · 21 recorded services');
  expect(screen.getByText('No saved comparisons')).toBeInTheDocument();
  expect(screen.queryByText('Limited inventory evidence')).toBeNull();
  expect(calls.every(call => call.startsWith('GET '))).toBe(true);
});

it('ends direct-offset paging on a torn reread, including global refresh, until restart at zero', async () => {
  const { user, calls } = open(next, response(second), failure(409, 'inventory_changed'),
    response({ ...first, inventory: { ...inventory, sweep_id: 'swp_b' } }));
  await screen.findByText(inactive.canonical_id);
  await user.click(screen.getByText('Re-read saved audit'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Inventory changed during the read');
  expect(screen.queryByText('Re-read saved audit')).toBeNull();
  act(refreshAll);
  expect(calls).toEqual([1, 1].map(offset => `GET ${path}?limit=1&offset=${offset}`));
  await user.click(screen.getByText('Restart from the first page'));
  await screen.findByText(failed.canonical_id);
  expect(calls.at(-1)).toBe(`GET ${path}?limit=1&offset=0`);
});

it('keeps filters on unfiltered page boundaries without claiming an empty estate', async () => {
  const { user } = open(start, response(first), response(second));
  await screen.findByText(failed.canonical_id);
  await user.selectOptions(screen.getByLabelText(/recorded matches/), 'Enabled · failed (1)');
  await user.click(screen.getByText('Next'));
  await screen.findByText('No matches on this page');
  expect(screen.getByLabelText(/recorded matches/)).toHaveDisplayValue('Enabled · failed (0)');
  expect(screen.getByText(/skip or repeat/)).toBeInTheDocument();
  expect(screen.getByText('Comparisons 2–2 of 2')).toBeInTheDocument();
  await user.click(screen.getByText('Clear filters'));
  expect(screen.getByText(inactive.canonical_id)).toBeInTheDocument();
});

it('handles out-of-range entry, page size and a late page response after Back', async () => {
  let resolve!: (value: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  const { user, calls } = open('/system?view=startup&limit=1&offset=2',
    response({ ...second, services: [] }), response(first), pending, response(first), response(audit([failed, inactive])));
  await user.click(await screen.findByText('Restart from the first page'));
  await user.click(await screen.findByText('Next'));
  await screen.findByText('Reading saved startup comparisons…');
  act(() => window.history.back());
  await screen.findByText('export.service');
  await act(async () => { resolve(response(second)); await pending; });
  expect(screen.queryByText(inactive.canonical_id)).toBeNull();
  await user.selectOptions(screen.getByLabelText('Per page'), '200');
  await screen.findByText(inactive.canonical_id);
  expect(calls).toContain(`GET ${path}?limit=200&offset=0`);
});

it.each([
  [401, 'unauthenticated', /Sign in again/], [404, 'host_unknown', /No host recorded/],
  [503, 'unavailable', /The backend refused/],
] as const)('separates HTTP %i from empty and allows a stored retry', async (status, code, message) => {
  const { user } = open(start, failure(status, code), response(first));
  await screen.findByText(message);
  expect(screen.queryByText('No saved comparisons')).toBeNull();
  await user.click(screen.getByText('Re-read saved audit'));
  await waitFor(() => expect(screen.getByText('export.service')).toBeInTheDocument());
});
