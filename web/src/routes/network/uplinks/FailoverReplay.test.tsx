import { StrictMode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { NetworkInterfaceList, TrafficHistory } from '@/api/types';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { NetworkList } from '../NetworkList';
import { trafficSeries } from '../trafficHistory';
import { recordedCarrier, replay } from './carrierReplay';

afterEach(() => vi.unstubAllGlobals());
const inventory = '/api/v1/network/interfaces';
const traffic = '/api/v1/network/traffic';
const base = BACKEND[inventory] as NetworkInterfaceList;
const first = base.interfaces[0]!;
const primary = { ...first, identity: { ...first.identity, basis: 'permanent_mac' }, first_seen_at: '2026-08-27T21:40:00Z' };
const backup = { ...primary, name: 'cell7', object_id: 'second', observation: { ...first.observation!, observation_id: 'cell' },
  identity: { ...primary.identity, value: '02:00:00:00:00:13' },
  link: { ...first.link!, ifindex: 7, mac_address: '02:00:00:00:00:13' } };
const list = { ...base, count: 2, interfaces: [primary, backup], last_sweep: { ...base.last_sweep!, object_count: 2 } };

function history(): TrafficHistory {
  const samples = [false, false, false, true, false, true, true, true, true];
  return { host_id: list.host_id, limited: true, sweeps: samples.map((carrier, i) => {
    const last = i === samples.length - 1;
    const observed_at = new Date(Date.parse(first.observation!.observed_at) - (samples.length - i - 1) * 10000).toISOString();
    return {
      sweep_id: last ? list.last_sweep.sweep_id : `prior${i}`, complete_inventory: true,
      readings: (last ? list.interfaces : [primary]).map(row => ({
        object_id: row.object_id, observation_id: last ? row.observation!.observation_id : `sample${i}`,
        observed_at, carrier, comparable_to_previous: i > 0 && row === primary,
        rx_bytes: last ? row.statistics!.rx_bytes : i, tx_bytes: last ? row.statistics!.tx_bytes : i, operstate: null,
      })),
    };
  }) };
}

function visit(body: unknown) {
  stubBackend({ [inventory]: list, [traffic]: body });
  render(<StrictMode><MemoryRouter initialEntries={['/network?view=uplinks']}><NetworkList /></MemoryRouter></StrictMode>);
  return userEvent.setup();
}

const reads = () => vi.mocked(fetch).mock.calls.filter(([url]) => urlOf(url) === traffic);
const policy = { failures: 3, spacing: 10, hold: 30 };

it('opens one stored window, edits a flapping link and checks a sparse second interface without more reads', async () => {
  const user = visit(history());
  const toggle = await screen.findByRole('button', { name: 'Open replay' });
  expect(reads()).toHaveLength(0);
  toggle.focus();
  await user.keyboard('{Enter}');
  const ledger = within(await screen.findByRole('table', { name: 'Carrier replay in sweep order' }));
  expect(ledger.getByText('Threshold met · 3 off').closest('tr')).toHaveTextContent('21:46:01');
  expect(ledger.getByText('Hold reset')).toBeVisible();
  expect(ledger.getByText('Hold met · 30 s').closest('tr')).toHaveTextContent('21:47:01');
  expect(screen.getByText(/cannot prove continuity, connectivity or backup availability/)).toHaveTextContent('truncated');
  const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
  change('Hold-down', '10');
  expect(ledger.getByText('Hold met · 10 s').closest('tr')).toHaveTextContent('21:46:41');
  change('Failure threshold', '4');
  expect(screen.getByText('Not met in comparable runs')).toBeVisible();
  change('Maximum spacing', '9');
  expect(screen.getByText(/Need 4 comparable readings/)).toHaveTextContent('9 s apart');
  expect(ledger.getAllByText('Gap · Too far apart')).toHaveLength(8);
  change('Failure threshold', '');
  expect(screen.getByRole('alert')).toHaveTextContent('whole numbers');
  expect(screen.queryByText(/First threshold/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Reset settings' }));
  expect(screen.getByText('Hold met · 30 s')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('Replay interface'), 'second');
  expect(screen.getByText('Insufficient samples')).toBeVisible();
  expect(screen.queryByText('Hold met · 30 s')).toBeNull();
  act(refreshAll);
  expect(await screen.findByRole('button', { name: 'Open replay' })).toHaveAttribute('aria-expanded', 'false');
  expect(reads()).toHaveLength(1);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('withholds replay when the management read refuses access and does not request history', async () => {
  stubBackend({ [inventory]: list, '/api/v1/management-path': new Response(null, { status: 403 }) });
  render(<MemoryRouter initialEntries={['/network?view=uplinks']}><NetworkList /></MemoryRouter>);
  await screen.findByText(/Replay paused/);
  expect(screen.getByRole('button', { name: 'Open replay' })).toBeDisabled();
  expect(reads()).toHaveLength(0);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('clears results on close, distinguishes refusal from wrong host and retries only on explicit reopen', async () => {
  const user = visit(history());
  const toggle = await screen.findByRole('button', { name: 'Open replay' });
  await user.click(toggle);
  await screen.findByText('Threshold met · 3 off');
  for (const [body, message] of [
    [new Response(null, { status: 403 }), /access denied/],
    [Response.json({ ...history(), host_id: 'other' }), /Invalid or unmatched history/],
    [new Response(null, { status: 503 }), /Stored history unavailable/],
    [Response.json({ ...history(), sweeps: [] }), /No sweeps/],
  ] as const) {
    await user.click(toggle);
    expect(screen.queryByText('Threshold met · 3 off')).toBeNull();
    vi.mocked(fetch).mockResolvedValueOnce(body);
    await user.click(toggle);
    await screen.findByText(message);
  }
  expect(reads()).toHaveLength(5);
});

it('does not attach history to a stale, replaced, conflicting or superseded inventory reading', () => {
  const tail = history();
  expect(Array.isArray(recordedCarrier(list, primary, tail))).toBe(true);
  const stale = { ...primary, observation: { ...primary.observation!, freshness: 'stale' as const } };
  expect(typeof recordedCarrier({ ...list, interfaces: [stale, backup] }, stale, tail)).toBe('string');
  for (const changes of [{ object_id: 'replaced' }, { carrier: false }, { observation_id: 'other' },
    { observed_at: '2026-08-27T21:47:01.000001Z' }]) {
    const altered = history();
    Object.assign(altered.sweeps.at(-1)!.readings[0]!, changes);
    expect(typeof recordedCarrier(list, primary, altered)).toBe('string');
  }
  tail.sweeps.push({ sweep_id: 'newer', complete_inventory: false, readings: [] });
  expect(typeof recordedCarrier(list, primary, tail)).toBe('string');
});

it('breaks the run on missing, incomplete, unknown, reversed, reset, incomparable or even slightly late evidence', () => {
  for (const change of ['missing', 'partial', 'unknown', 'reversed', 'reset', 'incomparable', 'late']) {
    const tail = history();
    const sweep = tail.sweeps[1]!;
    const reading = sweep.readings[0]!;
    if (change === 'missing') sweep.readings = [];
    if (change === 'partial') sweep.complete_inventory = false;
    if (change === 'unknown') reading.carrier = null;
    if (change === 'reversed') reading.observed_at = tail.sweeps[0]!.readings[0]!.observed_at;
    if (change === 'reset') reading.rx_bytes = 8;
    if (change === 'incomparable') reading.comparable_to_previous = false;
    if (change === 'late') reading.observed_at = '2026-08-27T21:45:51.000001Z';
    const rows = replay(trafficSeries(tail, list.host_id, primary), policy);
    expect(rows.some(r => r.gap), change).toBe(true);
    expect(rows.some(r => r.event), change).toBe(false);
  }
});

it('counts both endpoints only on an admissible edge, clears a pending hold on a gap and supports zero hold', () => {
  const tail = history();
  const series = () => trafficSeries(tail, list.host_id, primary);
  expect(replay(series(), { ...policy, failures: 2, hold: 0 }).filter(r => r.event).map(r => r.index)).toEqual([1, 3]);
  tail.sweeps[6]!.readings[0]!.comparable_to_previous = false;
  expect(replay(series(), policy).filter(r => r.event).map(r => r.index)).toEqual([2]);
});

it('marks later cycles and starts a separate run only when the edge after a break qualifies', () => {
  const tail = history();
  tail.sweeps[5]!.readings[0]!.carrier = false;
  const events = () => replay(trafficSeries(tail, list.host_id, primary), { ...policy, failures: 2, hold: 0 })
    .filter(r => r.event).map(r => [r.index, r.event]);
  expect(events()).toEqual([[1, 'threshold'], [3, 'hold'], [5, 'threshold'], [6, 'hold']]);
  tail.sweeps[1]!.readings[0]!.comparable_to_previous = false;
  tail.sweeps[5]!.readings[0]!.comparable_to_previous = false;
  expect(events()).toEqual([[2, 'threshold'], [3, 'hold']]);
});
