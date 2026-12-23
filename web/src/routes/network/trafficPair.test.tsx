import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { NetworkInterface, NetworkInterfaceList, RefreshResult } from '@/api/types';
import { ReadStamp } from '@/components/layout/ReadStamp';
import { BACKEND, urlOf } from '@/test/backend';
import { NetworkList } from './NetworkList';
import { compareSample, difference, trafficSamples } from './trafficPair';

afterEach(() => vi.unstubAllGlobals());

const path = '/api/v1/network/interfaces';
const refresh = '/api/v1/network/observations/refresh';
const list = BACKEND[path] as NetworkInterfaceList;
const base = list.interfaces[0]!;
const first: NetworkInterface = {
  ...base, name: 'eth0', identity: { ...base.identity, basis: 'permanent_mac' },
  link: { ...base.link!, device_path: 'pci/0000:01:00.0' },
  observation: { ...base.observation!, provider: 'linux.network', method: 'sysfs+rtnetlink_json' },
  statistics: { ...base.statistics!, rx_bytes: 1048577, tx_bytes: 1048576, rx_dropped: 0, tx_dropped: 5 },
};
const second: NetworkInterface = {
  ...first, name: 'lan0', link: { ...first.link!, operstate: 'down', carrier: false },
  observation: { ...first.observation!, sweep_id: 'swp_2', observation_id: 'obs_2',
    observed_at: '2026-08-27T21:47:12.123456Z', received_at: '2026-08-27T21:47:13Z' },
  statistics: { ...first.statistics!, rx_bytes: 1048581, tx_bytes: 1048576,
    rx_errors: 1, tx_errors: 2, rx_dropped: 3, tx_dropped: 11 },
};
function inventory(row: NetworkInterface): NetworkInterfaceList {
  const obs = row.observation!;
  return {
    ...list, interfaces: [row],
    last_sweep: { ...list.last_sweep!, provider: obs.provider, sweep_id: obs.sweep_id,
      started_at: obs.observed_at, completed_at: obs.received_at, received_at: obs.received_at },
  };
}
const result: RefreshResult = {
  sweep_id: 'swp_2', agent_instance_id: 'agent_1', host_id: 'host_1', status: 'ok',
  object_count: 1, observation_count: 1, missing: [], issues: [],
};

function recorded(row: NetworkInterface, comparable: boolean) {
  const obs = row.observation!;
  return {
    sweep_id: obs.sweep_id, complete_inventory: true,
    readings: [{
      object_id: row.object_id, observation_id: obs.observation_id, observed_at: obs.observed_at,
      rx_bytes: row.statistics!.rx_bytes, tx_bytes: row.statistics!.tx_bytes,
      carrier: row.link!.carrier, operstate: row.link!.operstate, comparable_to_previous: comparable,
    }],
  };
}

async function retain(next: NetworkInterfaceList | string = inventory(second), returned = result,
  failRead: false | 403 | 503 = false, intervening: NetworkInterface[] = []) {
  let observed = false;
  const stored = inventory(first);
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = urlOf(input);
    if (url === refresh && init?.method === 'POST') {
      observed = true;
      return Response.json(returned);
    }
    if (url === path) {
      if (observed && failRead) {
        const status = failRead;
        failRead = false;
        return Response.json({ error: { code: 'failed', message: 'Read failed', detail: {} } }, { status });
      }
      if (!observed) return Response.json(stored);
      return typeof next === 'string' ? new Response(next) : Response.json(next);
    }
    if (url === '/api/v1/network/traffic') return Response.json({
      host_id: list.host_id, limited: false,
      sweeps: [recorded(first, false), ...(observed
        ? [...intervening.map(item => recorded(item, false)), recorded(second, true)] : [])],
    });
    return Response.json(BACKEND[url]);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<MemoryRouter initialEntries={['/network?view=traffic']}><ReadStamp /><NetworkList /></MemoryRouter>);
  const user = userEvent.setup();
  const button = await screen.findByRole('button', { name: /Set baseline for eth0/ });
  await screen.findByText(/Insufficient readings in range/);
  const initialCalls = fetchMock.mock.calls.length;
  button.focus();
  await user.keyboard('{Enter}');
  expect(fetchMock.mock.calls).toHaveLength(initialCalls);
  return { user, fetchMock, stored, observe: () => user.click(screen.getByRole('button', { name: 'Observe network' })) };
}

const comparison = () => within(screen.getByRole('table', { name: 'Recorded counter comparison' }));

it('keeps one visible reading through a GET-only reread and compares the stored result of Observe network', async () => {
  const { user, fetchMock, observe } = await retain();
  await user.click(screen.getByRole('button', { name: /Re-read stored records\./ }));
  expect(await screen.findByText(/No later observation/)).toBeInTheDocument();
  expect(comparison().queryByText(/Difference/)).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  await user.type(screen.getByRole('searchbox'), 'eth0');
  await observe();
  await screen.findByText(/Device and boot continuity are unverified/);
  expect(screen.getByText('No matching interfaces')).toBeInTheDocument();
  expect(screen.getByText(first.observation!.observed_at)).toBeInTheDocument();
  expect(screen.getByText(second.observation!.observed_at)).toBeInTheDocument();
  expect(comparison().getAllByRole('row').slice(1).map(row =>
    within(row).getAllByRole('cell').map(cell => cell.textContent))).toEqual([
    ['1048577', '1048581', '4'], ['1048576', '1048576', '0'],
    ['0', '1', '1'], ['0', '2', '2'], ['0', '3', '3'], ['5', '11', '6'],
  ]);
  await user.click(screen.getByRole('button', { name: 'Clear baseline' }));
  expect(screen.queryByText('Counter comparison')).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  expect(fetchMock.mock.calls.filter(([input]) => urlOf(input) === path)).toHaveLength(4);
  expect(new Set(fetchMock.mock.calls.map(([url]) => urlOf(url)))).toEqual(
    new Set(['/api/v1/host', '/api/v1/status', path, refresh, '/api/v1/network/traffic']));
});

it('withholds differences when stored history reveals an intervening reset even if both endpoints increased', async () => {
  const reset = {
    ...first, statistics: { ...first.statistics!, rx_bytes: 5 },
    observation: { ...first.observation!, observation_id: 'obs_reset', sweep_id: 'reset',
      observed_at: '2026-08-27T21:47:05Z' },
  };
  const { observe } = await retain(inventory(second), result, false, [reset]);
  await observe();
  await screen.findByText(/Readings are not adjacent/);
  expect(comparison().getAllByText('Withheld')).toHaveLength(6);
  expect(screen.getByText('Counter fell · possible reset.')).toBeInTheDocument();
});

it('drops the inventory and baseline on refusal, including after a successful retry', async () => {
  const { user, observe } = await retain(inventory(second), result, 403);
  await observe();
  await screen.findByText(/Network access lost/);
  expect(screen.queryByRole('table')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Re-read stored records' }));
  await screen.findByRole('table', { name: 'Interface traffic totals' });
  expect(screen.queryByRole('table', { name: 'Recorded counter comparison' })).toBeNull();
});

it('waits for a successful stored retry; distinguishes decreases, missing and unsafe fields without bridging a gap', async () => {
  const next = inventory({ ...second, statistics: { ...second.statistics!, tx_dropped: 4, rx_errors: null,
    tx_bytes: Number.MAX_SAFE_INTEGER + 1 } });
  // Send an integer beyond the safe range as JSON digits, before browser rounding.
  const body = JSON.stringify(next).replace('"tx_bytes":9007199254740992', '"tx_bytes":9007199254740993');
  const { user, fetchMock, observe } = await retain(body, result, 503);
  await observe();
  await screen.findByText(/Stored read failed/);
  expect(comparison().queryByText(/Difference/)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Re-read stored records' }));
  await screen.findByText(/Decreased · possible reset/);
  expect(comparison().getByText('Unknown')).toBeInTheDocument();
  expect(comparison().getAllByText('Not exact')).toHaveLength(2);
  const bytes = comparison().getByRole('row', { name: /RX bytes/ });
  expect(within(bytes).getAllByRole('cell')[2]).toHaveTextContent('Withheld');
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it.each(['decrease', 'identity conflict'])('never bridges a targeted %s within the same inventory', async reason => {
  const { stored, user, observe } = await retain();
  stored.interfaces = [{
    ...first,
    observation: { ...first.observation!, observation_id: 'obs_target', sweep_id: 'targeted',
      observed_at: '2026-08-27T21:47:05Z' },
    ...(reason === 'decrease' ? { statistics: { ...first.statistics!, rx_bytes: 10 } }
      : { link: { ...first.link!, ifindex: 9 } }),
  }];
  await user.click(screen.getByRole('button', { name: /Re-read stored records\./ }));
  await screen.findByText(/Comparison stopped: Not a complete inventory sample/);
  await observe();
  await screen.findByRole('button', { name: /Set baseline for lan0/ });
  expect(screen.getByText(/Comparison stopped/)).toBeInTheDocument();
  expect(comparison().queryByText(/Difference/)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /Set baseline for lan0/ }));
  expect(screen.getByText(/No later observation/)).toBeInTheDocument();
  expect(screen.getByText(second.observation!.observed_at)).toBeInTheDocument();
});

it('blocks duplicate device evidence without losing an unrelated baseline candidate', () => {
  const other = { ...first, object_id: 'b', name: 'b', link: { ...first.link!, ifindex: 5, mac_address: '02:00:00:00:00:13' },
    identity: { ...first.identity, value: '02:00:00:00:00:13' } };
  const third = { ...other, object_id: 'c', name: 'c', link: { ...other.link, ifindex: 6 } };
  const current = inventory(first);
  const samples = trafficSamples({ ...current, count: 3, interfaces: [first, other, third],
    last_sweep: { ...current.last_sweep!, object_count: 3 } });
  expect(samples.get(first.object_id)).toMatchObject({ name: 'eth0' });
  expect(samples.get('b')).toBe('Ambiguous device identity');
  expect(samples.get('c')).toBe('Ambiguous device identity');
});

it('drops the entire baseline on a different host even if the same object ID exists', async () => {
  const { observe } = await retain({ ...inventory(second), host_id: 'another' }, { ...result, host_id: 'another' });
  await observe();
  await screen.findByText('Network observation completed');
  expect(screen.queryByRole('table', { name: 'Recorded counter comparison' })).toBeNull();
  expect(screen.queryByText(first.observation!.observed_at)).toBeNull();
  expect(screen.getByRole('button', { name: /Set baseline for lan0/ })).toBeVisible();
});

it.each([
  ['wrong response', inventory(second), { ...result, agent_instance_id: 'other' }, /No matching successful/],
  ['same observation', inventory(first), { ...result, sweep_id: 'swp_1' }, /No later observation/],
  ['reused name', inventory({ ...second, name: 'eth0', object_id: 'replacement' }), result, /Baseline object missing/],
  ['same name and index but replacement device', inventory({ ...second, name: 'eth0',
    link: { ...second.link!, mac_address: '02:00:00:00:00:14' },
    identity: { ...second.identity, value: '02:00:00:00:00:14' } }), result, /Device or source evidence changed/],
  ['retained only', inventory({ ...second, observed_in_latest_sweep: false }), result, /Latest sighting not confirmed/],
  ['changed index', inventory({ ...second, link: { ...second.link!, ifindex: 9 } }), result, /Device or source evidence changed/],
] as const)('does not compare after Observe network: %s', async (_, next, response, reason) => {
  const { observe } = await retain(next, response);
  await observe();
  await screen.findByText('Network observation completed');
  expect(screen.getAllByText(reason).length).toBeGreaterThan(0);
  expect(comparison().queryByText(/Difference/)).not.toBeInTheDocument();
});

it('rejects stale, ambiguous, targeted, substituted and non-later evidence on either side', () => {
  const sample = (list: NetworkInterfaceList) => trafficSamples(list).get(first.object_id);
  const baseline = sample(inventory(first));
  if (!baseline || typeof baseline === 'string') throw Error('Expected eligible first reading');
  const valid = inventory(second);
  valid.last_sweep!.started_at = '2026-08-27T21:47:00Z';
  const obs = second.observation!;
  const link = second.link!;
  const sweep = valid.last_sweep!;
  for (const change of [
    { agent_instance_id: null }, { agent_instance_id: 'another' }, { freshness: 'stale' as const },
    { scope: 'targeted' }, { status: 'partial' }, { object_count: 2 }, { age_seconds: -1 },
  ]) {
    expect(typeof compareSample(baseline, sample({ ...valid, last_sweep: { ...sweep, ...change } }))).toBe('string');
  }
  for (const change of [
    { observation: { ...obs, observation_id: 'obs_1' } }, { observation: { ...obs, sweep_id: 'targeted' } },
    { observation: { ...obs, freshness: 'stale' } }, { observation: { ...obs, age_seconds: -1 } },
    { observation: { ...obs, observed_at: '2026-08-27T21:47:01Z' } },
    { observation: { ...obs, observed_at: '2026-08-27T21:47:00Z' } },
    { observation: { ...obs, observed_at: 'invalid' } },
    { link: null }, { link: { ...link, mac_is_permanent: null } }, { link: { ...link, device_path: null } },
    { link: { ...link, mac_address: '02:00:00:00:00:13' } }, { observed_in_latest_sweep: null },
    { identity: { ...first.identity, basis: 'kernel_name' } }, { identity: { ...first.identity, confidence: 'low' } },
  ] satisfies Partial<NetworkInterface>[]) {
    const next = sample({ ...valid, interfaces: [{ ...second, ...change }] });
    expect(typeof compareSample(baseline, next), JSON.stringify(change)).toBe('string');
  }
  expect(difference(Number.MAX_SAFE_INTEGER + 1, 0)).toBe('Not exact');
  expect(difference(0, Number.MAX_SAFE_INTEGER)).toBe(String(Number.MAX_SAFE_INTEGER));
  expect(difference(-1, 1)).toBe('Not exact');
  expect(difference(1.5, 5)).toBe('Not exact');
});
