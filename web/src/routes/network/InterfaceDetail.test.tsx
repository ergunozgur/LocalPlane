import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { NetworkInterface } from '@/api/types';
import { BACKEND, stubBackend } from '@/test/backend';
import { InterfaceDetail } from './InterfaceDetail';
import styles from './InterfaceDetail.module.css';
import { endpoints } from '@/api/endpoints';
import { CONNECTIVITY, ROUTE } from '@/test/connectivity';
import type { RouteResult } from '@/api/types';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const base = BACKEND['/api/v1/network/interfaces/obj_if'] as NetworkInterface;

it('preserves the exact selected address and existing query across workspace navigation', async () => {
  const user = userEvent.setup();
  const id = 'port/1?#';
  const name = 'long-name-'.repeat(10);
  const path = `/network/${encodeURIComponent(id)}`;
  stubBackend({ [`/api/v1/network/interfaces/${encodeURIComponent(id)}`]: { ...base, object_id: id, name } });
  render(<MemoryRouter initialEntries={[`${path}?filter=lan&tab=configure`]}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const configure = await screen.findByRole('tabpanel', { name: 'Configure' });
  const title = screen.getByRole('heading', { name, level: 2 });
  expect(title.closest('section')!.parentElement).toHaveClass(styles.workspace!);
  const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
  expect(crumbs.getByText(name)).toHaveAttribute('aria-current', 'page');
  expect(within(configure).getByRole('link', { name: /MTU controls/ })).toHaveAttribute('href', `${path}?filter=lan&tab=intent`);
  await user.click(screen.getByRole('tab', { name: 'Overview' }));
  const overview = screen.getByRole('tabpanel', { name: 'Overview' });
  const traffic = within(overview).getByRole('link', { name: 'Traffic' });
  expect(traffic).toHaveAttribute('href', `${path}?filter=lan&tab=traffic`);
  await user.click(traffic);
  expect(screen.getByRole('tabpanel', { name: 'Traffic' })).toHaveTextContent('History unavailable for this selection.');
  expect(screen.queryByRole('group', { name: 'Stored sample range' })).toBeNull();
});

it.each(['matching', 'other observation', 'other intent'] as const)('compares only matching interface evidence: %s', async mode => {
  const intent = { intent_id: 'intent-1', version: 3, controlled_fields: ['mtu', 'admin_up'], created_at: base.first_seen_at };
  const management = { state: 'managed', reason: 'adopted' };
  stubBackend({
    '/api/v1/network/interfaces/obj_if': { ...base, management, intent, reconciliation: 'drifted',
      statistics: { ...base.statistics, rx_packets: Number.MAX_SAFE_INTEGER + 1, tx_errors: null } },
    '/api/v1/network/interfaces/obj_if/reconciliation': {
      object_id: base.object_id, management, intent: { ...intent, version: mode === 'other intent' ? 4 : 3 },
      reconciliation: {
        state: 'drifted', reason: 'controlled_field_differs', as_of: base.last_seen_at,
        observation: { ...base.observation, observation_id: mode === 'other observation' ? 'obs_2' : base.observation!.observation_id },
        fields: [
          { field: 'mtu', comparison: 'differs', observed: 1500, intended: 1400 },
          { field: 'admin_up', comparison: 'unknown', observed: null, intended: true },
        ],
      },
    },
  });
  render(<MemoryRouter initialEntries={['/network/obj_if']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const panel = within(await screen.findByRole('tabpanel', { name: 'Overview' }));
  expect(panel.getAllByRole('heading').slice(0, 3).map(h => h.textContent)).toEqual(['Observed ↔ Intended', 'Link', 'Counters']);
  const counters = within(panel.getByRole('table', { name: 'Interface counters' }));
  expect(counters.getByText('Not exact')).toBeVisible();
  expect(counters.getByRole('img', { name: 'TX Errors unknown' })).toBeVisible();
  expect(counters.getByRole('row', { name: /Dropped/ })).toHaveTextContent('Dropped20');
  if (mode === 'matching') {
    const table = within(await panel.findByRole('table', { name: 'Observed against Intended' }));
    expect(table.getByRole('cell', { name: 'differs' })).toHaveTextContent('≠');
    expect(table.getByRole('cell', { name: 'not compared' })).toBeEmptyDOMElement();
    expect(table.getByText('1400')).toBeVisible();
  } else {
    expect(await panel.findByText(/Comparison unavailable/)).toBeVisible();
    expect(panel.queryByText('1400')).toBeNull();
  }
});

it('preserves the observed-only path, missing counters and older profile evidence without an editor', async () => {
  stubBackend({ '/api/v1/network/interfaces/obj_if': { ...base, statistics: null, addresses: null } });
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue(CONNECTIVITY);
  render(<MemoryRouter initialEntries={['/network/obj_if']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  expect(await screen.findByText(/Counters unavailable/)).toBeVisible();
  expect(screen.queryByText('None reported')).toBeNull();
  await userEvent.click(screen.getByRole('link', { name: 'Configure' }));
  expect(await screen.findByText(/matching, current saved profile/)).toBeVisible();
  expect(screen.queryByRole('form')).toBeNull();
  expect(screen.getByRole('link', { name: /MTU controls/ })).toBeVisible();
});

it('keeps a pending explicit action and its input/result across tabs without cancelling or resubmitting', async () => {
  stubBackend();
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue(CONNECTIVITY);
  let resolve!: (value: RouteResult) => void;
  const route = vi.spyOn(endpoints, 'connectivityRoute').mockReturnValue(new Promise((done) => { resolve = done; }));
  render(<MemoryRouter initialEntries={['/network/obj_if?tab=connectivity']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const input = await screen.findByLabelText('Numeric route destination');
  await userEvent.type(input, '192.0.2.1');
  await userEvent.click(screen.getByRole('button', { name: 'Look up route' }));
  await userEvent.click(screen.getByRole('tab', { name: /Addressing/ }));
  expect(await screen.findByRole('table', { name: 'Addresses' })).toBeInTheDocument();
  await act(async () => { resolve(ROUTE); });
  await userEvent.click(screen.getByRole('tab', { name: 'Connectivity' }));
  expect(screen.getByLabelText('Numeric route destination')).toHaveValue('192.0.2.1');
  expect(screen.getByText('Route lookup · selected')).toBeInTheDocument();
  expect(route).toHaveBeenCalledTimes(1);
  expect(endpoints.connectivity).toHaveBeenCalledTimes(1);
});

it('opens Connectivity by address, retains the workspace and sends only stored connectivity GETs', async () => {
  stubBackend();
  const fetch = vi.mocked(globalThis.fetch);
  render(
    <MemoryRouter initialEntries={['/network/obj_if?tab=connectivity']}>
      <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
    </MemoryRouter>,
  );
  const tab = await screen.findByRole('tab', { name: 'Connectivity' });
  expect(tab).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel', { name: 'Connectivity' })).toBeInTheDocument();
  expect(screen.getByText('Machine record')).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: /Addressing/ })).toBeInTheDocument();
  await userEvent.click(screen.getByRole('tab', { name: /Addressing/ }));
  expect(await screen.findByRole('table', { name: 'Addresses' })).toBeInTheDocument();
  await userEvent.click(tab);
  expect(screen.getByText(/No action has been requested/)).toBeInTheDocument();
  let connectivityReads = 0;
  for (const [url, options] of fetch.mock.calls) {
    const path = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (path.endsWith('/connectivity')) connectivityReads++;
    expect(options?.method ?? 'GET').toBe('GET');
  }
  expect(connectivityReads).toBe(1);
});

describe('interface detail address lifetimes', () => {
  it.each([
    { state: undefined, seconds: null, expected: 'unknown' },
    { state: 'unknown', seconds: null, expected: 'unknown' },
    { state: 'finite', seconds: 0, expected: '0s' },
    { state: 'finite', seconds: 3600, expected: '1h 0m' },
    { state: 'infinite', seconds: null, expected: 'forever' },
    { state: 'infinite', seconds: 0, expected: 'unknown' },
    { state: 'finite', seconds: -1, expected: 'unknown' },
  ] as const)('renders both $state/$seconds lifetimes as $expected', async ({ state, seconds, expected }) => {
    const address = {
      ...base.addresses![0]!,
      valid_lifetime_state: state,
      preferred_lifetime_state: state,
      valid_lifetime_s: seconds,
      preferred_lifetime_s: seconds,
    };
    stubBackend({ '/api/v1/network/interfaces/obj_if': { ...base, addresses: [address] } });
    render(
      <MemoryRouter initialEntries={['/network/obj_if?tab=addressing']}>
        <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
      </MemoryRouter>,
    );
    const table = await screen.findByRole('table', { name: 'Addresses' });
    const rows = within(table).getAllByRole('row');
    const cells = within(rows[1]!).getAllByRole('cell');
    expect(cells[4]).toHaveTextContent(expected);
    expect(cells[5]).toHaveTextContent(expected);
    if (expected !== 'forever') expect(within(table).queryByText('forever')).not.toBeInTheDocument();
  });
});

it('keeps retained membership and stale evidence visible on the addressing tab', async () => {
  stubBackend({ '/api/v1/network/interfaces/obj_if': {
    ...base,
    observed_in_latest_sweep: false,
    observation: { ...base.observation!, freshness: 'stale' },
  } });
  render(
    <MemoryRouter initialEntries={['/network/obj_if?tab=addressing']}>
      <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('table', { name: 'Addresses' });
  expect(screen.getByText('not seen in latest inventory')).toBeInTheDocument();
  expect(screen.getByText('stale')).toBeInTheDocument();
  expect(screen.getByText(/No intended state is retained/)).toBeInTheDocument();
});
