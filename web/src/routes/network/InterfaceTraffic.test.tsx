import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { InterfaceDetail } from './InterfaceDetail';
import { NetworkList } from './NetworkList';

afterEach(() => vi.unstubAllGlobals());

const path = '/api/v1/network/interfaces';
const list = BACKEND[path] as NetworkInterfaceList;
const base = list.interfaces[0]!;
const latest = {
  ...base, name: 'eth0',
  statistics: { ...base.statistics!, rx_bytes: 0, tx_bytes: 1024, rx_errors: null, tx_errors: 3, rx_dropped: 0 },
};
const retained = {
  ...base, name: 'eth0', object_id: 'obj_old', observed_in_latest_sweep: false,
  observation: { ...base.observation!, age_seconds: 900, freshness: 'stale' as const, sweep_id: 'swp_previous' },
  statistics: { ...base.statistics!, rx_bytes: 500, tx_bytes: null, tx_errors: 0, rx_dropped: 987, tx_dropped: null },
};
const missing = {
  ...base, name: 'tun0', object_id: 'obj_missing', observed_in_latest_sweep: null,
  observation: null, statistics: null,
};

function Navigation() {
  const navigate = useNavigate();
  const location = useLocation();
  return <>
    <span data-testid="url">{location.pathname}{location.search}</span>
    <button onClick={() => navigate(-1)}>Browser Back</button>
  </>;
}

function open(route = '/network?view=traffic') {
  const inventory: NetworkInterfaceList = { ...list, count: 3, interfaces: [missing, latest, retained] };
  stubBackend({ [path]: inventory, [`${path}/obj_if`]: latest, [`${path}/obj_missing`]: missing });
  render(<MemoryRouter initialEntries={[route]}>
    <Navigation />
    <Routes>
      <Route path="/network" element={<NetworkList />} />
      <Route path="/network/:objectId" element={<InterfaceDetail />} />
    </Routes>
  </MemoryRouter>);
  return inventory;
}

function traffic() {
  return within(screen.getByRole('table', { name: 'Interface traffic totals' }));
}

function row(id: string) {
  return within(traffic().getByRole('row', { name: new RegExp(`\\b${id}\\b`) }));
}

it('distinguishes retained totals, zero and unknown', async () => {
  open();
  await screen.findByRole('table', { name: 'Interface traffic totals' });
  expect(screen.getByText(/Stored totals can reset/)).toBeInTheDocument();
  expect(row('obj_if').getByText('0 B')).toBeInTheDocument();
  expect(row('obj_if').getByText('1.0 KiB')).toBeInTheDocument();
  expect(row('obj_if').getByRole('img', { name: 'RX errors unknown' })).toBeInTheDocument();
  expect(row('obj_if').getByText('Seen in latest inventory')).toBeInTheDocument();
  expect(row('obj_old').getByText('987')).toBeInTheDocument();
  expect(row('obj_old').getByText('Retained · not seen')).toBeInTheDocument();
  expect(row('obj_old').getByText('15m 0s at read')).toBeInTheDocument();
  expect(row('obj_old').getByRole('time')).toHaveAttribute('datetime', retained.observation.observed_at);
  expect(row('obj_old').getByText('stale')).toBeInTheDocument();
  expect(row('obj_old').getByRole('link')).toHaveAttribute('href', '/network/obj_old?tab=traffic');
  expect(row('obj_missing').getByText('Membership unknown')).toBeInTheDocument();
  expect(row('obj_missing').getByText('Time unknown')).toBeInTheDocument();
  expect(row('obj_missing').getAllByRole('img')).toHaveLength(6);
  expect(row('obj_missing').getByRole('link', { name: /Overview/ })).toHaveAttribute('href', '/network/obj_missing');
});

it('sorts each direction without per-row requests', async () => {
  const user = userEvent.setup();
  open();
  const counters = within(await screen.findByRole('table', { name: 'Interface traffic totals' }));
  const order = () => counters.getAllByRole('link').map(link => link.getAttribute('href')?.split('?')[0]);
  const oldFirst = ['/network/obj_old', '/network/obj_if', '/network/obj_missing'];
  const newFirst = ['/network/obj_if', '/network/obj_old', '/network/obj_missing'];
  const onlyNew = ['/network/obj_if', '/network/obj_missing', '/network/obj_old'];
  const onlyOld = ['/network/obj_old', '/network/obj_missing', '/network/obj_if'];
  expect(order()).toEqual(oldFirst);
  for (const [label, expected] of [
    ['RX drops', newFirst], ['TX drops', onlyNew], ['RX errors', onlyOld],
    ['TX errors', newFirst], ['TX bytes', onlyNew], ['RX bytes', oldFirst], ['RX bytes', newFirst],
  ] as const) {
    await user.click(counters.getByRole('button', { name: label }));
    expect(order()).toEqual(expected);
  }
  expect(traffic().getByRole('columnheader', { name: 'RX bytes' })).toHaveAttribute('aria-sort', 'ascending');
  expect(vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url)).sort()).toEqual(['/api/v1/host', path, '/api/v1/network/traffic']);
});

it('opens the exact Traffic tab and restores the filtered comparison on Back without a search URL', async () => {
  const user = userEvent.setup();
  open('/network');
  await user.click(await screen.findByRole('link', { name: 'Traffic' }));
  await user.type(screen.getByRole('searchbox'), 'eth0');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Inventory membership' }), 'latest');
  traffic().getByRole('button', { name: 'TX errors' }).focus();
  await user.keyboard('{Enter}');
  expect(screen.getByTestId('url').textContent).toBe('/network?view=traffic');
  await user.click(traffic().getByRole('link'));
  const panel = await screen.findByRole('tabpanel', { name: 'Traffic' });
  expect(within(panel).getByRole('table', { name: 'Interface counters' })).toHaveTextContent('Packets');
  expect(panel).toHaveTextContent('Cumulative totals can reset. Start times are unknown.');
  expect(screen.getByTestId('url').textContent).toBe('/network/obj_if?tab=traffic');
  await user.click(screen.getByRole('button', { name: 'Browser Back' }));
  expect(await screen.findByRole('searchbox')).toHaveValue('eth0');
  expect(screen.getByTestId('url').textContent).toBe('/network?view=traffic');
  expect(screen.getByRole('combobox', { name: 'Inventory membership' })).toHaveValue('latest');
  expect(traffic().getByRole('columnheader', { name: 'TX errors' })).toHaveAttribute('aria-sort', 'descending');
  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  await user.click(row('obj_missing').getByRole('link'));
  expect(await screen.findByRole('tabpanel', { name: 'Overview' })).toBeInTheDocument();
  expect(screen.queryByRole('tab', { name: 'Traffic' })).not.toBeInTheDocument();
});

it('keeps clock skew separate from freshness and suppresses fallback timestamps', async () => {
  const inventory = open();
  await screen.findByRole('table', { name: 'Interface traffic totals' });
  inventory.interfaces = [
    { ...latest, observation: { ...base.observation!, freshness: 'current', age_seconds: -34 } },
    { ...retained, observation: { ...retained.observation, freshness: 'never_observed', age_seconds: null } },
  ];
  inventory.count = 2;
  act(() => refreshAll());
  await screen.findByText(/Clock skew/);
  expect(row('obj_if').getByText('current')).toBeInTheDocument();
  expect(row('obj_if').queryByText('0s at read')).not.toBeInTheDocument();
  expect(row('obj_old').getByText('Time unknown')).toBeInTheDocument();
  expect(row('obj_old').queryByRole('time')).not.toBeInTheDocument();
});

it('retains the earlier outlier on failed read and retries stored records only', async () => {
  const user = userEvent.setup();
  const inventory = open();
  await screen.findByRole('table', { name: 'Interface traffic totals' });
  const calls = vi.mocked(fetch);
  const read = calls.getMockImplementation()!;
  calls.mockImplementation((input, init) => urlOf(input) === path
    ? Promise.reject(new Error('offline'))
    : read(input, init));
  act(() => refreshAll());
  const retry = await screen.findByRole('button', { name: 'Re-read stored records' });
  expect(row('obj_old').getByText('987')).toBeInTheDocument();
  inventory.interfaces = [latest];
  inventory.count = 1;
  calls.mockImplementation(read);
  await user.click(retry);
  expect(await screen.findByText('1 of 1 stored')).toBeInTheDocument();
  expect(traffic().queryByText('987')).not.toBeInTheDocument();
  expect(calls.mock.calls.every(([, options]) => (options?.method ?? 'GET') === 'GET')).toBe(true);
});

it('replaces values on reread, including resets, renames and a reused name on a different object', async () => {
  const inventory = open();
  await screen.findByRole('table', { name: 'Interface traffic totals' });
  const renamed: NetworkInterface = {
    ...retained, name: 'lan0', statistics: { ...retained.statistics, rx_dropped: 0 },
  };
  inventory.interfaces = [
    renamed,
    { ...latest, object_id: 'obj_replacement', identity: { basis: 'kernel_name', confidence: 'low', value: latest.name },
      statistics: { ...latest.statistics, rx_dropped: null } },
    missing,
  ];
  act(() => refreshAll());
  await screen.findByRole('button', { name: 'Chart lan0 obj_old' });
  expect(row('obj_old').getByRole('link')).toHaveTextContent('lan0');
  expect(row('obj_old').getByRole('link')).toHaveAttribute('href', '/network/obj_old?tab=traffic');
  expect(row('obj_old').getAllByRole('cell')[5]).toHaveTextContent('0');
  expect(row('obj_replacement').getByRole('link')).toHaveTextContent('eth0');
  expect(row('obj_replacement').getByRole('link')).toHaveAttribute('href', '/network/obj_replacement?tab=traffic');
  expect(row('obj_replacement').getByText(/Name-based ID/)).toBeInTheDocument();
  expect(row('obj_replacement').getByRole('img', { name: 'RX drops unknown' })).toBeInTheDocument();
  expect(traffic().queryByText('987')).not.toBeInTheDocument();
  expect(traffic().queryByText('obj_if')).not.toBeInTheDocument();
});
