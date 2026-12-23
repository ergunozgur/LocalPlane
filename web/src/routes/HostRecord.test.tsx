import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { Change, Finding, NetworkInterfaceList, Provenance } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { PreferencesProvider } from '@/preferences/preferences';
import { BACKEND, urlOf } from '@/test/backend';
import { Settings } from './Settings';
import { FindingDetail } from './operations/FindingDetail';

afterEach(() => vi.unstubAllGlobals());

const network = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
const inventory = { ...network.last_sweep!, provider: 'linux.network', sweep_id: 'old-inventory', freshness: 'stale' };
const observation = { ...network.interfaces[0]!.observation!, provider: 'linux.network', sweep_id: 'targeted' };
const iface = { ...network.interfaces[0]!, observation, observed_in_latest_sweep: false };
const host = { host_id: network.host_id };
const object = { ...host, object_id: iface.object_id };
const finding = { ...BACKEND['/api/v1/findings/find_1'] as Finding, finding_type: 'network.interface.drift' };
const change = BACKEND['/api/v1/changes/chg_1'] as Change;
const version = {
  ...object, intent_id: 'int_1', version: 2, active: false, origin: 'revise', supersedes: 'first',
  captured_from: { ...observation, observation_id: 'prior' }, created_at: observation.observed_at,
  revision: { revision_id: 'rev_2', host_effect: 'none' }, controlled_fields: [{ field: 'mtu', value: 1400 }],
};
const history = { object_id: iface.object_id, active_intent_id: null, intents: [version], count: 1, transitions: [] };
const provenance = {
  ...BACKEND['/api/v1/network/interfaces/obj_if/provenance'] as Provenance, observation,
  sources: [{ provider: 'NetworkManager', source: 'devices', status: 'unavailable', gap: true, detail: { token: 'private-value' } }],
};
const run = {
  ...object, run_id: 'run_1', change_id: 'chg_1', change_created: true, state: 'recovery_required',
  operation: change.operation, created_at: change.created_at, host_effect: 'write_unknown',
  preview: {
    preview_id: 'pv_1', what: { object_id: iface.object_id }, why: { drift_finding_id: 'find_1', intent_id: 'int_1' },
    evidence: { intent: { intent_id: 'int_1', version: 2 } },
  },
};

function BrowserBack() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>Browser Back</button>;
}

function setup(extra: Record<string, unknown> = {}) {
  const table: Record<string, unknown> = {
    ...BACKEND,
    '/api/v1/observations/sweeps': { ...host, count: 1, sweeps: [
      { ...inventory, sweep_id: 'unrelated', capability: 'other', provider: 'other' },
    ] },
    '/api/v1/network/interfaces': { ...network, last_sweep: inventory, interfaces: [iface] },
    '/api/v1/network/interfaces/obj_if/provenance': provenance,
    '/api/v1/network/interfaces/obj_if/intent/history': history,
    '/api/v1/findings': { ...host, count: 0, findings: [] },
    '/api/v1/findings/find_1': finding,
    '/api/v1/changes': { ...host, count: 0, changes: [] },
    '/api/v1/runs': { ...host, count: 1, runs: [run] },
    '/api/v1/runs/run_1': run,
    ...extra,
  };
  const requests = vi.fn<typeof fetch>(async input => {
    const body = table[urlOf(input)];
    return new Response(JSON.stringify(body ?? { message: 'private-value' }), { status: body ? 200 : 503 });
  });
  vi.stubGlobal('fetch', requests);
  render(<PreferencesProvider><MemoryRouter initialEntries={['/settings']}>
    <AuthenticationProvider>
      <Routes>
        <Route path="/settings" element={<Settings />} />
        <Route path="/operations/findings/:findingId" element={<FindingDetail />} />
      </Routes>
      <BrowserBack />
    </AuthenticationProvider>
  </MemoryRouter></PreferencesProvider>);
  return { table, requests };
}

async function click(name: string, role = 'link') {
  await userEvent.click(await screen.findByRole(role, { name }));
}

async function trace() {
  await click('Trace host record');
  await click('Trace interface obj_if');
}

it('walks stored coverage → retained interface → Run → cited Finding outside the lists, and Back restores the trail', async () => {
  const { requests, table } = setup();
  await click('Trace host record');
  expect(await screen.findByText('old-inventory')).toBeVisible();
  expect(screen.getByText(/1 recent sweeps loaded/)).toHaveTextContent('not a total');
  expect(screen.getByText(/not seen in latest inventory/)).toBeVisible();
  await click('Trace interface obj_if');
  expect(await screen.findByText('rev_2')).toBeVisible();
  expect(screen.getByText(/NetworkManager · devices · unavailable · evidence gap/)).toBeVisible();
  expect(screen.getByRole('link', { name: /enx.*obj_if/ })).toHaveAttribute('href', '/network/obj_if');
  await click('Runs', 'button');
  await click('Trace Run run_1', 'button');
  expect(await screen.findByRole('link', { name: 'Open Change chg_1' })).toHaveAttribute('href', '/operations/changes/chg_1');
  expect(screen.getByRole('link', { name: 'Open Run run_1' })).toHaveAttribute('href', '/operations/runs/run_1');
  expect(within(screen.getByRole('region', { name: 'Selected Run' })).getAllByText('rev_2')).toHaveLength(2);
  expect(screen.queryByText(/private-value/)).not.toBeInTheDocument();
  await click('Open cited Finding find_1');
  expect(await screen.findByRole('heading', { name: finding.summary })).toBeVisible();
  table['/api/v1/runs'] = { ...host, count: 0, runs: [] };
  await click('Browser Back', 'button');
  expect(await screen.findByRole('link', { name: 'Open cited Finding find_1' })).toBeVisible();
  expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Runs' })).toHaveAttribute('aria-pressed', 'true');
  await click('Back to retained interfaces');
  expect(await screen.findByRole('link', { name: 'Trace interface obj_if' })).toBeVisible();
  for (const [input, init] of requests.mock.calls) {
    expect(init?.method).toBe('GET');
    expect(urlOf(input)).not.toMatch(/agent|installation|refresh|journal|evidence|observe/);
  }
});

it('keeps intent and timeline while retrying mismatched provenance and missing sweep list independently', async () => {
  const path = '/api/v1/network/interfaces/obj_if/provenance';
  const { requests, table } = setup({
    [path]: { ...provenance, observation: { ...observation, sweep_id: 'other' } },
    '/api/v1/observations/sweeps': null,
  });
  await trace();
  expect(await screen.findByText('rev_2')).toBeVisible();
  expect(screen.queryByText(/NetworkManager/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Retry recent sweeps' })).toBeVisible();
  table[path] = provenance;
  const before = requests.mock.calls.length;
  await click('Retry provenance', 'button');
  expect(await screen.findByText(/NetworkManager/)).toBeVisible();
  expect(requests.mock.calls.slice(before).map(([url]) => urlOf(url))).toEqual([path]);
  expect(screen.getByRole('button', { name: 'Trace Run run_1' })).toBeVisible();
});

it('does not follow a same-name replacement or retain an old object after the observation changes', async () => {
  const { table } = setup();
  await trace();
  expect(await screen.findByText('rev_2')).toBeVisible();
  table['/api/v1/network/interfaces'] = { ...network, interfaces: [
    { ...iface, observation: { ...observation, observation_id: 'new' } }, { ...iface, object_id: 'replacement' },
  ] };
  act(() => refreshAll());
  expect(await screen.findByText(/selected interface or observation is missing/)).toBeVisible();
  expect(screen.queryByText('rev_2')).not.toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Machine record' })).not.toBeInTheDocument();
});

it('keeps valid records, rejects cross-host versions, ambiguous and foreign rows, and conflicting exact targets', async () => {
  setup({
    '/api/v1/network/interfaces/obj_if/intent/history': { ...history, intents: [{ ...version, host_id: 'other' }] },
    '/api/v1/findings': { ...host, count: 3, findings: [finding, finding, { ...finding, finding_id: 'wrong', object_id: 'other' }] },
    '/api/v1/changes': { host_id: 'other', count: 1, changes: [change] },
    '/api/v1/findings/find_1': { ...finding, object_id: 'other' },
    '/api/v1/changes/chg_1': { ...change, run_id: 'other' },
  });
  await trace();
  await click('Trace Run run_1', 'button');
  expect(await screen.findByRole('button', { name: 'Retry Change chg_1' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry Finding find_1' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry intent history' })).toBeVisible();
  expect(screen.queryByText('rev_2')).not.toBeInTheDocument();
  expect(screen.getAllByRole('listitem')).toHaveLength(1);
  expect(screen.queryByRole('link', { name: /Finding|Change/ })).not.toBeInTheDocument();
});

it('retrieves the Run cited by a Change beyond the combined window; does not substitute the active intent or nearby Finding', async () => {
  const { table } = setup({
    '/api/v1/changes': BACKEND['/api/v1/changes'],
    '/api/v1/runs': { ...host, count: 12, runs: Array.from({ length: 12 }, (_, i) =>
      ({ ...run, run_id: `other-${i}`, change_id: null, created_at: '2026-09-01T00:00:00Z' })) },
    '/api/v1/runs/run_1': null,
    '/api/v1/network/interfaces/obj_if/intent/history': {
      ...history, active_intent_id: 'new', intents: [{ ...version, intent_id: 'new', active: true }],
    },
  });
  await trace();
  expect(await screen.findByText(/Showing 12 of 13 loaded/)).toBeVisible();
  expect(screen.getAllByRole('listitem')).toHaveLength(12);
  await click('Changes', 'button');
  await click('Trace Run run_1', 'button');
  table['/api/v1/runs/run_1'] = { ...run, preview: { ...run.preview, why: {} } };
  await click('Retry Run', 'button');
  expect(await screen.findByText('No Finding cited by this plan.')).toBeVisible();
  expect(screen.getByText(/no matching version loaded/)).toBeVisible();
  expect(within(screen.getByRole('region', { name: 'Selected Run' })).queryByText('rev_2')).not.toBeInTheDocument();
  expect(screen.queryByText(/private-value/)).not.toBeInTheDocument();
});

it('withholds unsupported providers and duplicate object identities', async () => {
  const { table } = setup({ '/api/v1/network/interfaces': { ...network,
    interfaces: [{ ...iface, observation: { ...observation, provider: 'other' } }],
  } });
  await click('Trace host record');
  expect(await screen.findByText(/Missing or unsupported/)).toBeVisible();
  expect(screen.queryByRole('link', { name: /Trace interface/ })).not.toBeInTheDocument();
  table['/api/v1/network/interfaces'] = { ...network, interfaces: [iface, iface] };
  act(() => refreshAll());
  expect(await screen.findByText(/Duplicate object IDs/)).toBeVisible();
  expect(screen.queryByRole('link', { name: /Trace interface/ })).not.toBeInTheDocument();
});

it('filters by cited intent ID even after release, never by name, time or current intent', async () => {
  const { requests } = setup({
    '/api/v1/findings': { ...host, count: 2, findings: [finding, {
      ...finding, finding_id: 'similar', summary: 'Same field and date', evidence: { ...finding.evidence, intent_id: 'other' },
    }] },
  });
  await trace();
  await click('Findings citing v2', 'button');
  expect(screen.getByRole('link', { name: finding.summary })).toBeVisible();
  expect(screen.queryByText('Same field and date')).not.toBeInTheDocument();
  await click('Clear intent filter', 'button');
  expect(screen.getByText('Same field and date')).toBeVisible();
  expect(requests.mock.calls.filter(([url]) => typeof url === 'string' && urlOf(url) === '/api/v1/findings' && url.includes('object_id='))).toHaveLength(1);
});

it('checks the Run identity and does not request targets of a mismatched published preview', async () => {
  const { requests } = setup({
    '/api/v1/runs/run_1': { ...run, preview: { ...run.preview, preview_id: 'pv_2' } },
  });
  await trace();
  await click('Trace Run run_1', 'button');
  expect(await screen.findByRole('button', { name: 'Retry Run' })).toBeVisible();
  expect(requests.mock.calls.some(([url]) => /\/(changes|findings)\//.test(urlOf(url)))).toBe(false);
});

it('opens an exact targeted sweep match, then withdraws it on a host change', async () => {
  const { table } = setup({
    '/api/v1/observations/sweeps': { ...host, count: 2, sweeps: [
      { ...inventory, scope: 'targeted', sweep_id: 'targeted' }, { ...inventory, sweep_id: 'nearby' },
    ] },
  });
  await click('Trace host record');
  await userEvent.click(await screen.findByText(/recent sweeps loaded/));
  const matches = screen.getByText('1 retained interface readings from this sweep');
  await userEvent.click(matches);
  await userEvent.click(within(matches.parentElement!).getByRole('link', { name: 'Trace interface obj_if' }));
  expect(await screen.findByText('rev_2')).toBeVisible();
  table['/api/v1/host'] = { host_id: 'replacement' };
  act(() => refreshAll());
  expect(await screen.findByRole('link', { name: 'Start again with the recorded host' })).toBeVisible();
  expect(screen.queryByText('rev_2')).not.toBeInTheDocument();
});

it('retains the earlier subject, plan and scope on failed rereads and retries only the chosen read', async () => {
  const { table, requests } = setup();
  await trace();
  await click('Trace Run run_1', 'button');
  await screen.findByRole('link', { name: 'Open cited Finding find_1' });
  for (const path of ['host', 'network/interfaces', 'runs', 'runs/run_1', 'findings/find_1']) {
    table[`/api/v1/${path}`] = null;
  }
  act(() => refreshAll());
  expect(await screen.findByText(/Showing earlier host identity/)).toBeVisible();
  expect(await screen.findByText(/Showing earlier network inventory/)).toBeVisible();
  expect(await screen.findByText(/Showing earlier runs/)).toBeVisible();
  expect(await screen.findByText(/Showing earlier Run\./)).toBeVisible();
  expect(await screen.findByText(/Showing earlier Finding find_1/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Open Change chg_1' })).toBeVisible();
  table['/api/v1/host'] = BACKEND['/api/v1/host'];
  requests.mockClear();
  await click('Retry host identity', 'button');
  expect(requests.mock.calls.map(([url]) => urlOf(url))).toEqual(['/api/v1/host']);
  expect(screen.getByRole('link', { name: 'Open cited Finding find_1' })).toBeVisible();
});

it.each(['run', 'change'])('keeps independently bound Change evidence when the %s read fails', async failed => {
  setup({
    '/api/v1/runs/run_1': failed === 'run' ? null : { ...run, change },
    '/api/v1/changes/chg_1': failed === 'change' ? null : change,
  });
  await trace();
  await click('Trace Run run_1', 'button');
  expect(await screen.findByRole('link', { name: 'Open Change chg_1' })).toBeVisible();
  expect(await screen.findByRole('button', { name: failed === 'run' ? 'Retry Run' : 'Retry Change chg_1' })).toBeVisible();
  if (failed === 'change') expect(screen.getByText('Change evidence embedded in the Run')).toBeVisible();
});

it('keeps the same verified Change through a pending Run retry and recovery', async () => {
  const { requests } = setup({ '/api/v1/runs/run_1': null });
  await trace();
  await click('Trace Run run_1', 'button');
  const link = await screen.findByRole('link', { name: 'Open Change chg_1' });
  let resolve!: (response: Response) => void;
  requests.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
  await click('Retry Run', 'button');
  expect(screen.getByText('Reading Run…')).toBeVisible();
  expect(link).toBeVisible();
  await act(async () => resolve(new Response(JSON.stringify(run))));
  expect(await screen.findByRole('link', { name: 'Open Run run_1' })).toBeVisible();
  expect(link).toBeVisible();
  expect(requests.mock.calls.filter(([url]) => urlOf(url) === '/api/v1/changes/chg_1')).toHaveLength(1);
});
