import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { NetworkInterfaceList, TrafficHistory } from '@/api/types';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { NetworkList } from './NetworkList';
import { InterfaceDetail } from './InterfaceDetail';
import css from './TrafficChart.module.css';
import { readFileSync } from 'node:fs';
import { trafficSeries } from './trafficHistory';

afterEach(() => vi.unstubAllGlobals());
const path = '/api/v1/network/traffic';
const list = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
const row = list.interfaces[0]!;
const history: TrafficHistory = {
  host_id: list.host_id, limited: true,
  sweeps: Array.from({ length: 8 }, (_, i) => ({
    sweep_id: i === 7 ? row.observation!.sweep_id : `prior_${i}`,
    complete_inventory: i !== 3,
    readings: i === 3 ? [] : [{
      observation_id: i === 7 ? row.observation!.observation_id : `reading_${i}`,
      observed_at: i === 7 ? row.observation!.observed_at : `2026-08-27T21:46:${10 + i}.123456Z`,
      object_id: row.object_id, comparable_to_previous: i !== 4 && i !== 0,
      rx_bytes: i === 7 ? row.statistics!.rx_bytes : 100 + i,
      tx_bytes: i === 7 ? row.statistics!.tx_bytes : i === 5 ? null : 0,
      carrier: i !== 5, operstate: null,
    }],
  })),
};

function open(body: unknown) {
  stubBackend({ [path]: body });
  render(<MemoryRouter initialEntries={['/network?view=traffic']}><NetworkList /></MemoryRouter>);
  return userEvent.setup();
}

it('explores exact conditional intervals, gaps, range and legend locally from Traffic', async () => {
  const user = open(history);
  const range = within(await screen.findByRole('group', { name: 'Stored sample range' }));
  expect(screen.getByRole('heading', { name: 'Average traffic · B/s' })).toBeVisible();
  const sample = screen.getByRole('button', { name: /10\.123456Z → .*11\.123456Z/ });
  await user.hover(sample);
  expect(screen.getByRole('tooltip')).toHaveTextContent('RX 1 B · TX 0 B');
  await user.unhover(sample);
  const gap = screen.getByRole('button', { name: /No reading for this sweep/ });
  act(() => gap.focus());
  expect(screen.getByRole('tooltip')).toHaveTextContent('RX unknown · TX unknown');
  await user.tab();
  expect(screen.getByRole('tooltip')).toHaveTextContent('No comparable interval');
  await user.click(range.getByRole('button', { name: 'Last 6' }));
  expect(screen.queryByRole('button', { name: /10\.123456Z →/ })).not.toBeInTheDocument();
  const rx = screen.getByRole('button', { name: /^RX \d/ });
  rx.focus();
  await user.keyboard('{Enter}');
  expect(rx).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByRole('button', { name: /15\.123456Z → .*16\.123456Z/ }).querySelector('rect')).toBeNull();
  await user.click(range.getByRole('button', { name: 'Totals' }));
  expect(screen.getByText('Stored totals · interface comparison')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: `Chart ${row.name} ${row.object_id}` }));
  expect(screen.getByText('Interval averages · if continuous')).toBeInTheDocument();
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => urlOf(url) === path)).toHaveLength(1);
});

it('falls back to totals and retries access with a stored GET only', async () => {
  const user = open(new Response(null, { status: 403 }));
  expect(await screen.findByText(/Stored history access denied/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /obj_if .*RX 91234567 B/ }).querySelectorAll('rect')).toHaveLength(2);
  const fetchMock = vi.mocked(fetch);
  fetchMock.mockResolvedValueOnce(Response.json({ ...history, host_id: 'changed' }));
  await user.click(screen.getByRole('button', { name: 'Re-read history' }));
  await screen.findByText(/Stored history unavailable/);
  expect(screen.queryByRole('group', { name: 'Stored sample range' })).not.toBeInTheDocument();
  fetchMock.mockResolvedValueOnce(Response.json(history));
  await user.click(screen.getByRole('button', { name: 'Re-read history' }));
  await screen.findByText('Interval averages · if continuous');
  expect(fetchMock.mock.calls.every(([, options]) => (options?.method ?? 'GET') === 'GET')).toBe(true);
});

it('plots separate recorded totals, not deltas, when no interval has identity support', async () => {
  const separate = structuredClone(history);
  for (const sweep of separate.sweeps) {
    for (const reading of sweep.readings) reading.comparable_to_previous = false;
  }
  open(separate);
  await screen.findByText('Recorded totals · separate readings');
  const column = screen.getByRole('button', { name: /11\.123456Z .*RX 101 B · TX 0 B/ });
  expect(column.querySelectorAll('rect')).toHaveLength(1);
  expect(column.querySelectorAll('line')).toHaveLength(1);
  expect(screen.getByText(/No continuity assumed/)).toBeInTheDocument();
});

it('does not offer a short range with only gaps or fall through to out-of-range totals', async () => {
  const sparse = structuredClone(history);
  for (const sweep of sparse.sweeps.slice(2)) sweep.readings = [];
  sparse.sweeps[1]!.sweep_id = row.observation!.sweep_id;
  sparse.sweeps[7]!.sweep_id = 'no_reading';
  sparse.sweeps[1]!.readings[0] = history.sweeps[7]!.readings[0]!;
  open(sparse);
  const range = within(await screen.findByRole('group', { name: 'Stored sample range' }));
  expect(range.queryByRole('button', { name: 'Last 6' })).not.toBeInTheDocument();
  expect(range.getByRole('button', { name: 'Last 8' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByText('Stored totals · interface comparison')).not.toBeInTheDocument();
});

it('keeps link differences conditional and rejects other hosts, mismatched anchors and non-later times', () => {
  const points = trafficSeries(history, list.host_id, row);
  expect(points[4]?.interval).toBeNull();
  expect(points[5]?.interval).toMatchObject({ rx: 1, tx: null, carrierChanged: true });
  expect(trafficSeries(history, 'different', row)).toEqual([]);
  expect(trafficSeries(history, list.host_id, { ...row, observation: { ...row.observation!, capability: 'other' } })).toEqual([]);
  expect(trafficSeries(history, list.host_id, { ...row, object_id: 'replacement' })).toEqual([]);
  const changed = structuredClone(history);
  changed.sweeps[1]!.readings[0]!.observed_at = '2026-08-27T21:46:10.123455Z';
  expect(trafficSeries(changed, list.host_id, row)[1]?.interval).toBeNull();
  changed.sweeps.at(-1)!.readings[0]!.observation_id = 'newer';
  expect(trafficSeries(changed, list.host_id, row)).toEqual([]);
});

it('keeps dense cumulative columns aligned and exact IDs selectable inside the 8/4 pair', async () => {
  const interfaces = Array.from({ length: 30 }, (_, i) => ({
    ...row, name: 'long-interface-name-'.repeat(5), object_id: `port/${i}`,
  }));
  stubBackend({ [path]: { ...history, sweeps: [] },
    '/api/v1/network/interfaces': { ...list, interfaces, count: interfaces.length } });
  render(<MemoryRouter initialEntries={['/network?view=traffic']}><NetworkList /></MemoryRouter>);
  const chart = (await screen.findByRole('heading', { name: 'Byte counters' })).closest('section')!;
  const ledger = screen.getByRole('region', { name: 'Select interface for chart' });
  expect(chart.parentElement).toHaveClass(css.grid!);
  expect(chart).toHaveClass(css.chart!);
  expect(chart.nextElementSibling).toBe(ledger.closest('section'));
  expect(chart.nextElementSibling).toHaveClass(css.summary!);
  expect(ledger).toHaveClass(css.scroll!);
  const chartStyles = readFileSync('src/routes/network/TrafficChart.module.css', 'utf8');
  expect(chartStyles).toContain('.chart { grid-column: span 8; }');
  expect(chartStyles).toContain('.summary { grid-column: span 4; }');
  expect(chartStyles).toMatch(/@media \(max-width: 960px\)[^@]+span 12/);
  const columns = chart.querySelectorAll('[data-compact="true"] > button');
  expect(columns).toHaveLength(30);
  expect(columns[29]?.textContent).toBe('30');
  expect(columns[29]?.querySelectorAll('svg')).toHaveLength(2);
  const last = within(ledger).getByRole('button', { name: /port\/29$/ });
  act(() => (columns[28] as HTMLButtonElement).focus());
  await userEvent.tab();
  expect(columns[29]).toHaveFocus();
  expect(screen.getByRole('tooltip')).toHaveTextContent('port/29');
  last.focus();
  await userEvent.keyboard('{Enter}');
  expect(last).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('tooltip')).toHaveTextContent('port/29');
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => urlOf(url) === path)).toHaveLength(1);
});

it('shares a stored tail, breaks spark lines at gaps and reaches the selected traffic and MTU tabs', async () => {
  const user = userEvent.setup();
  const saved = structuredClone(history);
  saved.sweeps[0]!.readings[0]!.observed_at = '2026-08-26T23:59:59Z';
  saved.sweeps[1]!.readings[0]!.carrier = false;
  saved.sweeps[4]!.readings[0]!.observed_at = '2026-08-27T21:46:15.123455Z';
  saved.sweeps[4]!.readings[0]!.operstate = 'up';
  saved.sweeps[5]!.readings[0]!.operstate = 'down';
  stubBackend({ [path]: saved });
  render(<MemoryRouter initialEntries={['/network']}>
    <Routes>
      <Route path="/network" element={<NetworkList />} />
      <Route path="/network/:objectId" element={<InterfaceDetail />} />
    </Routes>
  </MemoryRouter>);
  const events = await screen.findByRole('list', { name: /Sampled link transitions/ });
  expect(events).toHaveTextContent('Carrier on → off');
  expect(events).toHaveTextContent('Link up → down');
  expect(events).toHaveTextContent('2026-08-26 23:59:59 → 2026-08-27 21:46:11.123456 UTC');
  expect(events).toHaveTextContent('21:46:15.123455 → 2026-08-27 21:46:15.123456 UTC');
  const inventory = screen.getByRole('table', { name: 'Network interfaces' });
  const spark = within(inventory).getByRole('link', { name: /RX .*TX/ });
  expect(spark.querySelectorAll('svg')).toHaveLength(2);
  expect(spark.querySelector('svg')?.querySelectorAll('line')).toHaveLength(3);
  const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => urlOf(url) === path);
  await user.click(screen.getByRole('link', { name: 'Traffic' }));
  expect(screen.getByText('2026-08-26 23:59:59')).toBeVisible();
  const slow = screen.getByRole('button', { name: /23:59:59Z →/ });
  const fast = screen.getByRole('button', { name: /11\.123456Z → .*12\.123456Z/ });
  expect(Number(slow.querySelector('rect')?.getAttribute('height'))).toBeLessThan(Number(fast.querySelector('rect')?.getAttribute('height')));
  expect(fast).toHaveAccessibleName(/1 s.*Δ RX 1 B.*RX 1 B\/s/);
  await user.click(screen.getByRole('link', { name: /^Interfaces/ }));
  expect(reads()).toHaveLength(1);
  await user.click(within(screen.getByRole('table', { name: 'Network interfaces' })).getByRole('link', { name: /RX .*TX/ }));
  await screen.findByRole('heading', { name: 'Average traffic · B/s' });
  await user.click(screen.getByRole('tab', { name: 'Overview' }));
  const mtu = screen.getByRole('link', { name: 'MTU controls' });
  expect(mtu.parentElement).toHaveTextContent('1500');
  await user.click(mtu);
  await screen.findByRole('heading', { name: 'Reconcile MTU' });
  await user.click(screen.getByRole('tab', { name: 'Traffic' }));
  expect(screen.getByRole('heading', { name: 'Average traffic · B/s' })).toBeVisible();
  expect(reads()).toHaveLength(2);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => (options?.method ?? 'GET') === 'GET')).toBe(true);
});
