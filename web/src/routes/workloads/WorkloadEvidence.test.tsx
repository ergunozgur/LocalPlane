import { webcrypto } from 'node:crypto';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DockerContainer, WorkloadEvidence } from '@/api/types';
import { AuthenticationProvider, useAuthentication } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, urlOf } from '@/test/backend';
import { WorkloadDetail } from './WorkloadDetail';
import { CapacityPanel, PressurePanel } from './WorkloadEvidence';
import { pressureChanges } from './pressureInterval';
import { readEvidence } from './readEvidence';

// Same provider identity as tests/test_pressure_interval.py. Use a real digest,
// not the display-only IDs from the generic workspace fixture.
const objectId = 'obj_578e53c138dde1fcb63e0efc1043bd86';
const inventoryId = 'obs_' + 'a'.repeat(32);
const path = '/api/v1/docker/containers/' + objectId;
const stored = BACKEND['/api/v1/docker/containers/obj_ct'] as DockerContainer;
const bind = { ...stored.mounts[0]!, type: 'bind', name: null, destination: '/data', source: '/daemon/source' };
const container = { ...stored, object_id: objectId, container_id: 'c'.repeat(64),
  identity: { ...stored.identity, value: 'c'.repeat(64) }, observation: { ...stored.observation!, observation_id: inventoryId },
  runtime: { ...stored.runtime, state: 'running', running: true, pid: 73 },
  mounts: [...stored.mounts, bind, { ...bind, destination: '/second' }] };
const longPath = '/' + 'large'.repeat(90);
const leaf = { path: longPath, cpu_quota_us: 'max', cpu_period_us: '100000', memory_high: null, memory_max: 'max', pids_max: '200' };
const pressure: WorkloadEvidence = {
  object_id: container.object_id, host_id: 'host_' + 'b'.repeat(32), container_id: container.container_id,
  inventory_observation_id: inventoryId, observation_id: '1'.repeat(32), section: 'pressure', mount_index: null,
  read_started_at: '2026-08-27T21:47:01Z', read_finished_at: '2026-08-27T21:47:02Z',
  method: 'direct_engine.pidfd.cgroup2', status: 'partial', reason: null, capacity: null,
  identity: {
    boot_id: '12345678-1234-1234-1234-123456789012', engine_id: 'engine', engine_pid: 20,
    engine_service: 'docker.service', engine_invocation: 'd'.repeat(32),
    pid: 73, started_at: container.runtime.started_at!, start_ticks: '12345', pid_namespace: 'pid:[1]',
    cgroup_namespace: 'cgroup:[2]', mount_namespace: 'mnt:[3]', observer_pid_namespace: 'pid:[4]',
    observer_cgroup_namespace: 'cgroup:[5]', observer_mount_namespace: 'mnt:[6]', cgroup_path: longPath,
    cgroup_mount_id: 48, cgroup_root_inode: '11', cgroup_inode: '42',
  },
  pressure: {
    controllers: ['cpu', 'memory'], limits: [leaf, { ...leaf, path: '/parent', memory_max: '524288' }],
    reached_visible_root: false, cpu_usage_us: '222', cpu_periods: '10', cpu_throttled_periods: '0',
    cpu_throttled_us: '0', memory_current: '128', memory_high_events: '0', memory_max_events: '0',
    oom_events: '8', oom_kill_events: '7', pids_current: '13', pids_max_events: null,
    gaps: ['ancestry', 'io.pressure'], stalls: [
      { resource: 'cpu', scope: 'some', avg10: 12.5, avg60: 1.2, avg300: 0, total_us: '9007199254740993' },
      { resource: 'memory', scope: 'full', avg10: 0, avg60: 1, avg300: 3, total_us: '123' },
    ],
  },
};
const capacity: WorkloadEvidence = {
  ...pressure, section: 'capacity', method: 'direct_engine.pidfd.mountinfo.fstatvfs', mount_index: 1, pressure: null,
  capacity: { destination: '/data', target_mount_id: 62, target_read_only: true, sample_mount_id: 873,
    sample_mountpoint: '/agent/sample', device: '8:2', filesystem: 'ext4',
    bytes: { total: '9007199254740993', used: '9007199254736897', free: '4096', available: '1024', reserved: '3072' },
    inodes: null },
};
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Location() {
  const { pathname, search, state } = useLocation();
  return <output data-testid="location">{JSON.stringify([pathname, search, state])}</output>;
}

function workspace(tab: string, reads: Response[], inventory: () => DockerContainer = () => container) {
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = urlOf(input);
    if (url === path + '/evidence') return reads.shift()!;
    if (url === path + '/stats') return response({ object_id: objectId, cpu_percent: 205, online_cpus: 4,
      memory_usage_raw_bytes: 4096, memory_usage_bytes: 2048, memory_cache_field: 'inactive_file', gaps: [] });
    return response(url === path ? inventory() : BACKEND[url]);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter initialEntries={[`/workloads/${objectId}?tab=${tab}`]}>
    <Location />
    <Routes><Route path="workloads/:objectId" element={<WorkloadDetail />} /></Routes>
  </MemoryRouter>);
  return () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
}

// Mirror the offline comparator's two synthetic wire responses, including
// counters above Number.MAX_SAFE_INTEGER and Docker's raw nanoseconds.
function sample(n: 0 | 1): WorkloadEvidence {
  const cgroup_path = '/private-leaf';
  return {
    ...pressure, observation_id: String(n + 1).repeat(32), status: 'observed',
    read_started_at: `2026-01-01T00:00:0${1 + 2*n}Z`, read_finished_at: `2026-01-01T00:00:0${2 + 2*n}+00:00`,
    identity: { ...pressure.identity!, engine_id: 'private-engine', engine_pid: 12345,
      engine_service: 'private.service', pid: 24680, started_at: '2026-01-01T00:00:00.123456789Z',
      start_ticks: '13579', mount_namespace: 'mnt:[2]', cgroup_namespace: 'cgroup:[3]',
      observer_mount_namespace: 'mnt:[5]', observer_cgroup_namespace: 'cgroup:[6]',
      cgroup_path, cgroup_mount_id: 98765, cgroup_root_inode: '1', cgroup_inode: '123456' },
    pressure: {
      controllers: ['cpu', 'memory', 'io', 'pids'], reached_visible_root: true, gaps: [],
      limits: [{ ...leaf, path: cgroup_path, memory_high: 'max', pids_max: '50' }],
      cpu_usage_us: String(2n ** 64n - 2n + BigInt(n)), cpu_periods: String(80 + 10*n),
      cpu_throttled_periods: String(7 + n), cpu_throttled_us: String(100 + 23*n),
      memory_current: String(400 - 50*n), memory_high_events: String(1 + n), memory_max_events: String(2*n),
      oom_events: String(n), oom_kill_events: '0', pids_current: String(7 + n), pids_max_events: String(3 + 2*n),
      stalls: (['cpu', 'memory', 'io'] as const).flatMap((resource, i) =>
        (['some', 'full'] as const).map((scope, j) => ({ resource, scope, avg10: 2, avg60: 1, avg300: 0,
          total_us: String(2n ** 53n + 1n + BigInt((2*i + 2 - j)*n)) }))),
    },
  };
}
const selected = { ...container, runtime: { ...container.runtime, pid: 24680, started_at: '2026-01-01T00:00:00.123456Z' } };

it('compares two explicit reads from Resources, then forgets them on navigation without a write or an automatic read', async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const last = sample(1);
  last.pressure!.stalls.reverse();
  last.read_started_at = '2026-01-01T01:00:02.000000001+01:00';
  const posts = workspace('overview', [response(sample(0)), response(last)], () => selected);
  await user.click(await screen.findByRole('tab', { name: 'Resources' }));
  const location = screen.getByTestId('location').textContent;
  expect(posts()).toHaveLength(0);
  await user.click(screen.getByText('Observe pressure'));
  expect(await screen.findByText('Latest read · observed')).toBeVisible();
  expect(posts()).toHaveLength(1);
  expect(screen.queryByLabelText('Pressure comparison')).toBeNull();
  screen.getByText('Reobserve pressure').focus();
  await user.keyboard('{Enter}');
  const pair = within(await screen.findByRole('region', { name: 'Pressure comparison' }));
  expect(pair.getByText(/01:00:02\.000000001\+01:00/)).toBeVisible();
  const cells = (name: string) => within(pair.getByRole('table', { name })).getAllByRole('cell').map((c) => c.textContent);
  expect(cells('Counter changes')).toEqual([
    'CPU throttling events', '1', 'CPU throttled (µs)', '23', 'CPU periods', '10', 'CPU usage (µs)', '1',
    'Memory high events', '1', 'Memory max events', '2', 'OOM events', '1', 'OOM kills', '0', 'PID limit events', '2',
  ]);
  expect(cells('Stall time added in microseconds')).toEqual(['CPU', '2', '1', 'Memory', '4', '3', 'I/O', '6', '5']);
  expect(cells('Snapshot gauges')).toEqual(['Memory (B)', '400', '350', 'PIDs', '7', '8']);
  expect(screen.getByTestId('location').textContent).toBe(location);
  act(() => refreshAll());
  await user.click(screen.getByRole('tab', { name: 'Overview' }));
  await user.click(screen.getByRole('tab', { name: 'Resources' }));
  expect(screen.getByText('Observe pressure')).toBeVisible();
  expect(screen.queryByText('/private-leaf')).toBeNull();
  expect(posts()).toHaveLength(2);
  expect(write).not.toHaveBeenCalled();
});

it('isolates resets, missing, partial, ambiguous and out-of-range values without masking other changes', () => {
  const a = sample(0).pressure!;
  const b = sample(1).pressure!;
  a.cpu_usage_us = '0';
  b.cpu_throttled_us = '5';
  b.stalls[0]!.total_us = '0';
  a.gaps = ['memory.events.local', 'pids.current'];
  a.memory_high_events = null;
  a.pids_current = null;
  b.gaps = ['io.pressure'];
  b.stalls.pop();
  b.pids_max_events = String(2n ** 64n);
  b.stalls[3] = b.stalls[2]!;
  const { changes, stalls, gauges } = pressureChanges(a, b);
  expect(changes.map((row) => row.change)).toEqual(['1', 'Unknown · reset', '10', '18446744073709551615',
    'Unknown · missing', 'Unknown · partial', 'Unknown · partial', 'Unknown · partial', 'Unknown · out of range']);
  expect(stalls).toEqual([
    { resource: 'cpu', some: 'Unknown · reset', full: '1' },
    { resource: 'memory', some: 'Unknown · ambiguous', full: 'Unknown · missing' },
    { resource: 'io', some: 'Unknown · partial', full: 'Unknown · missing' },
  ]);
  expect(gauges[1]).toMatchObject({ first: 'Unknown · missing', last: '8' });
});

it('refuses invalid windows, replay, unproven identity and invalid pressure projections', async () => {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  const last = sample(1);
  for (const change of [
    { observation_id: sample(0).observation_id }, { observation_id: 'abc' },
    ...['01:00:01.999999999+01:00', '00:00:02Z', '00:00:04Z', '00:00:05Z', '00:00:03-00:00',
      '00:00:03.1234567890Z'].map((start) => ({ read_started_at: '2026-01-01T' + start })),
    { read_finished_at: '2026-02-30T12:00:00Z' }, { read_finished_at: '2026-01-01T24:00:00Z' },
    { extra: 'unexpected' }, { pressure: { ...last.pressure, cpu_periods: 80 } },
    { pressure: { ...last.pressure, cpu_usage_us: '01' } }, { status: 'partial' },
  ]) {
    fetcher.mockResolvedValueOnce(response({ ...last, ...change }));
    expect(await readEvidence(selected, undefined, new AbortController().signal, sample(0))).toHaveProperty('failure');
  }
  for (const change of [
    { start_ticks: '0' }, { start_ticks: String(2n ** 64n) }, { cgroup_inode: '1' }, { observer_pid_namespace: 'pid:[0]' },
    { engine_invocation: '0'.repeat(32) }, { boot_id: '00000000-0000-0000-0000-000000000000' },
    { started_at: '2026-01-01T00:00:05Z' }, { unknown: 1 },
  ]) {
    fetcher.mockResolvedValueOnce(response({ ...last, identity: { ...last.identity, ...change } }));
    expect(await readEvidence(selected, undefined, new AbortController().signal)).toHaveProperty('failure');
  }
  const arbitrary = { ...selected, object_id: 'obj_' + '1'.repeat(32) };
  fetcher.mockResolvedValueOnce(response({ ...last, object_id: arbitrary.object_id }));
  expect(await readEvidence(arbitrary, undefined, new AbortController().signal)).toHaveProperty('failure');
});

it.each([
  { start_ticks: '13580' }, { started_at: '2026-01-01T00:00:00.123456788Z' }, { observer_mount_namespace: 'mnt:[9]' },
  { cgroup_inode: '123457' }, { engine_invocation: 'e'.repeat(32) },
])('discards the first read on a near-miss generation %o', async (identity) => {
  const user = userEvent.setup();
  const last = sample(1);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(sample(0)))
    .mockResolvedValueOnce(response({ ...last, identity: { ...last.identity, ...identity } })));
  render(<PressurePanel data={selected} />);
  await user.click(screen.getByText('Observe pressure'));
  await user.click(await screen.findByText('Reobserve pressure'));
  expect(await screen.findByText(/Pressure identity changed/)).toBeVisible();
  expect(screen.queryByLabelText('Pressure comparison')).toBeNull();
  expect(screen.queryByText('/private-leaf')).toBeNull();
});

it.each([
  [403, 'Read denied.'],
  [503, 'Pressure unavailable. Retry to start a fresh pair.'],
] as const)('aborts on reset, ignores a late comparison and clears the next pair on HTTP %i', async (status, message) => {
  const user = userEvent.setup();
  let release!: (response: Response) => void;
  const later = sample(1);
  later.status = 'partial';
  later.pressure!.gaps = ['io.pressure'];
  later.pressure!.cpu_throttled_us = '5';
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(sample(0)))
    .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
    .mockResolvedValueOnce(response(sample(0))).mockResolvedValueOnce(response(later))
    .mockResolvedValueOnce(response({ error: 'private' }, status))
    .mockResolvedValueOnce(response(sample(0)));
  vi.stubGlobal('fetch', fetcher);
  render(<PressurePanel data={selected} />);
  await user.click(screen.getByText('Observe pressure'));
  await user.click(await screen.findByText('Reobserve pressure'));
  await user.click(screen.getByText('Reset pressure'));
  expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  expect(screen.queryByText('/private-leaf')).toBeNull();
  await user.click(screen.getByText('Observe pressure'));
  await act(async () => release(response(sample(1))));
  expect(await screen.findByText('Latest read · observed')).toBeVisible();
  expect(screen.queryByLabelText('Pressure comparison')).toBeNull();
  await user.click(screen.getByText('Reobserve pressure'));
  expect(await screen.findByText('Compared reads · observed → partial')).toBeVisible();
  expect(screen.getByText('Unknown · reset')).toBeVisible();
  expect(screen.getAllByText('Unknown · partial')).toHaveLength(2);
  await user.click(screen.getByText('Reobserve pressure'));
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.queryByLabelText(/pressure comparison/i)).toBeNull();
  expect(screen.queryByText('/private-leaf')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(5);
  await user.click(screen.getByText('Retry pressure'));
  expect(await screen.findByText('Latest read · observed')).toBeVisible();
  expect(screen.queryByLabelText(/pressure comparison/i)).toBeNull();
});

it('retains the earlier pair through a busy read, rolls forward on retry, then drops it on malformed changed evidence', async () => {
  const user = userEvent.setup();
  const next = { ...sample(1), observation_id: '3'.repeat(32),
    read_started_at: '2026-01-01T00:00:05Z', read_finished_at: '2026-01-01T00:00:06Z' };
  next.pressure!.cpu_throttled_us = '128';
  next.pressure!.memory_current = String(2n ** 64n);
  let release!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(sample(0))).mockResolvedValueOnce(response(sample(1)))
    .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
    .mockResolvedValueOnce(response(next))
    .mockResolvedValueOnce(response({ ...next, identity: { ...next.identity, start_ticks: '13580' },
      pressure: { ...next.pressure, cpu_periods: 9 } }))
    .mockResolvedValueOnce(response(sample(0)));
  vi.stubGlobal('fetch', fetcher);
  render(<PressurePanel data={selected} />);
  await user.click(screen.getByText('Observe pressure'));
  await user.click(await screen.findByText('Reobserve pressure'));
  await screen.findByLabelText('Pressure comparison');
  await user.click(screen.getByText('Reobserve pressure'));
  expect(screen.getByText('Earlier comparison · no new result')).toBeVisible();
  await act(async () => release(response({ ...next, status: 'unavailable', reason: 'busy', identity: null, pressure: null })));
  expect(await screen.findByText(/reader is busy/)).toBeVisible();
  expect(within(screen.getByLabelText('Earlier pressure comparison')).getByRole('cell', { name: '23' })).toBeVisible();
  await user.click(screen.getByText('Retry pressure'));
  const pair = within(await screen.findByLabelText('Pressure comparison'));
  expect(pair.getByRole('cell', { name: '5' })).toBeVisible();
  expect(pair.getByText('Unknown · out of range')).toBeVisible();
  expect(screen.queryByText(/16 EiB|18446744073709551616/)).toBeNull();
  expect(screen.queryByText(sample(0).observation_id)).toBeNull();
  await user.click(screen.getByText('Reobserve pressure'));
  expect(await screen.findByText(/could not be verified/)).toBeVisible();
  expect(screen.queryByText('/private-leaf')).toBeNull();
  await user.click(screen.getByText('Retry pressure'));
  expect(await screen.findByText('Latest read · observed')).toBeVisible();
  expect(screen.queryByLabelText('Pressure comparison')).toBeNull();
});

it('keeps only individual selected snapshots without Web Crypto and never promotes one into a pair', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('crypto', {});
  const next = { ...sample(1), observation_id: '3'.repeat(32),
    read_started_at: '2026-01-01T00:00:05Z', read_finished_at: '2026-01-01T00:00:06Z' };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(sample(0))).mockResolvedValueOnce(response(sample(1)))
    .mockResolvedValueOnce(response(next)).mockResolvedValueOnce(response({ ...next, container_id: 'a'.repeat(64) })));
  render(<PressurePanel data={selected} />);
  await user.click(screen.getByText('Observe pressure'));
  expect(await screen.findByText(/Snapshot only.*Web Crypto/)).toBeVisible();
  expect(screen.getByText('400 B')).toBeVisible();
  await user.click(screen.getByText('Reobserve pressure'));
  expect(await screen.findByText('350 B')).toBeVisible();
  expect(screen.queryByText('400 B')).toBeNull();
  expect(screen.queryByLabelText('Pressure comparison')).toBeNull();
  vi.stubGlobal('crypto', webcrypto);
  await user.click(screen.getByText('Reobserve pressure'));
  expect(await screen.findByText(/The next pressure read/)).toBeVisible();
  expect(screen.queryByLabelText('Pressure comparison')).toBeNull();
  vi.stubGlobal('crypto', {});
  await user.click(screen.getByText('Reobserve pressure'));
  expect(await screen.findByText(/Selection changed/)).toBeVisible();
  expect(screen.queryByText('/private-leaf')).toBeNull();
});

it('does not downgrade failed verification or read an untrusted target', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(response(sample(0)));
  vi.stubGlobal('crypto', { subtle: { digest: vi.fn().mockRejectedValue(new Error('failed')) } });
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = render(<PressurePanel data={selected} />);
  await userEvent.setup().click(screen.getByText('Observe pressure'));
  expect(await screen.findByText(/Cannot verify the container identity/)).toBeVisible();
  expect(screen.queryByText('/private-leaf')).toBeNull();
  vi.stubGlobal('crypto', {});
  rerender(<PressurePanel data={{ ...selected, identity: { ...selected.identity, value: 'e'.repeat(64) } }} />);
  expect(screen.queryByRole('button')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('clears snapshots on a conflicting host even when busy, or when inventory trust is revoked', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('crypto', {});
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(sample(0)))
    .mockResolvedValueOnce(response({ ...sample(1), status: 'unavailable', reason: 'busy',
      host_id: 'host_' + 'e'.repeat(32), identity: null, pressure: null }))
    .mockResolvedValueOnce(response(sample(0))));
  const { rerender } = render(<PressurePanel data={selected} />);
  await user.click(screen.getByText('Observe pressure'));
  await user.click(await screen.findByText('Reobserve pressure'));
  expect(await screen.findByText(/Selection changed/)).toBeVisible();
  expect(screen.queryByText('/private-leaf')).toBeNull();
  await user.click(screen.getByText('Retry pressure'));
  expect(await screen.findByText('400 B')).toBeVisible();
  rerender(<PressurePanel data={{ ...selected, identity: { ...selected.identity, confidence: 'low' } }} />);
  expect(screen.getByText(/Refresh Docker inventory/)).toBeVisible();
  expect(screen.queryByText('/private-leaf')).toBeNull();
  rerender(<PressurePanel data={selected} />);
  expect(screen.getByText('Not read')).toBeVisible();
});

it('keeps pressure explicit and independent from Docker stats, clearing on agent denial', async () => {
  const user = userEvent.setup();
  const posts = workspace('resources', [response(pressure),
    response({ ...pressure, pressure: null, status: 'unavailable', reason: 'denied', identity: null }),
    response({ ...pressure, pressure: null, status: 'unavailable', reason: 'generation_changed', identity: null })]);
  const button = await screen.findByRole('button', { name: 'Observe pressure' });
  act(() => refreshAll());
  expect(posts()).toHaveLength(0);
  await user.click(button);
  expect(await screen.findByText('Latest read · partial')).toBeInTheDocument();
  expect(posts()).toHaveLength(1);
  expect(posts()[0]?.[0]).toBe(path + '/evidence');
  expect(posts()[0]?.[1]?.body).toBe(JSON.stringify({ section: 'pressure', observation_id: inventoryId }));
  const summary = within(screen.getByLabelText('PSI some avg10'));
  expect(summary.getByText('12.5%')).toBeVisible();
  expect(summary.getAllByText('Unknown')).toHaveLength(2);
  expect(summary.queryByText('0%')).not.toBeInTheDocument();
  expect(screen.getByText('128 B')).toBeVisible();
  expect(screen.getByText(pressure.read_finished_at, { selector: 'time' })).toBeVisible();
  for (const text of [longPath, '9007199254740993 µs', '524288', 'Missing evidence: ancestry, io.pressure',
    'Ancestor limits · partial ancestry', 'OOM kills', '7', 'docker.service']) expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.getAllByText('Unknown').length).toBeGreaterThan(1);
  await user.click(screen.getByText('Sample usage'));
  expect(await screen.findByText('205.00%')).toBeInTheDocument();
  expect(screen.getByText('inactive_file')).toBeInTheDocument();
  await user.click(screen.getByText('Reobserve pressure'));
  expect(await screen.findByText(/Access denied/)).toBeInTheDocument();
  expect(screen.queryByText(longPath)).not.toBeInTheDocument();
  await user.click(screen.getByText('Retry pressure'));
  expect(await screen.findByText(/init generation changed/)).toBeInTheDocument();
  expect(screen.queryByText(longPath)).not.toBeInTheDocument();
  expect(screen.getByText('205.00%')).toBeInTheDocument();
});

it('uses the full inventory index and opens the exact Storage sample locally, clearing on tab close', async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const posts = workspace('mounts', [response({ ...capacity, status: 'observed' })]);
  const select = await screen.findByRole('combobox', { name: 'Bind destination' });
  await user.selectOptions(select, '1');
  expect(posts()).toHaveLength(0);
  const location = screen.getByTestId('location').textContent;
  await user.click(screen.getByText('Observe capacity'));
  const toggle = await screen.findByRole('button', { name: 'Show Storage evidence' });
  expect(screen.getByText('Latest read · partial')).toBeVisible();
  const summary = within(screen.getByLabelText('Shared capacity'));
  expect(summary.getByText('1 KiB')).toBeVisible();
  expect(summary.getByText('<0.01%')).toBeVisible();
  expect(summary.getByText('Unknown')).toBeVisible();
  expect(screen.queryByText('/agent/sample')).not.toBeInTheDocument();
  toggle.focus();
  await user.keyboard('{Enter}');
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText('/agent/sample')).toBeInTheDocument();
  expect(screen.getByText('9007199254740993 bytes')).toBeInTheDocument();
  expect(screen.getByText('873')).toBeInTheDocument();
  expect(screen.getByText('62')).toBeInTheDocument();
  expect(screen.getByText(/exact bind-source identity were not verified/)).toBeInTheDocument();
  expect(posts()).toHaveLength(1);
  expect(posts()[0]?.[0]).toBe(path + '/evidence');
  expect(posts()[0]?.[1]?.body).toBe(JSON.stringify({ section: 'capacity', observation_id: inventoryId, mount_index: 1 }));
  expect(screen.getByTestId('location').textContent).toBe(location);
  expect(write).not.toHaveBeenCalled();
  await user.click(screen.getByRole('tab', { name: 'Resources' }));
  await user.click(screen.getByRole('tab', { name: /^Mounts/ }));
  expect(screen.getByRole('combobox')).toHaveValue('');
  expect(screen.queryByText('/agent/sample')).not.toBeInTheDocument();
  expect(posts()).toHaveLength(1);
});

it('does not reassign delayed capacity after selection, inventory or object changes', async () => {
  const user = userEvent.setup();
  let release!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
    .mockResolvedValueOnce(response({ ...capacity, capacity: null, identity: null, mount_index: 2,
      status: 'unavailable', reason: 'directory_unproven' })).mockResolvedValueOnce(response(capacity));
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = render(<CapacityPanel data={container} />);
  const select = screen.getByRole('combobox');
  await user.selectOptions(select, '1');
  await user.click(screen.getByText('Observe capacity'));
  expect(screen.getByText('Reading capacity…')).toBeInTheDocument();
  await user.selectOptions(select, '2');
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => release(response(capacity)));
  expect(screen.queryByText('/agent/sample')).not.toBeInTheDocument();
  await user.click(screen.getByText('Observe capacity'));
  expect(await screen.findByText(/cannot distinguish an ordinary directory/)).toBeInTheDocument();
  rerender(<CapacityPanel data={{ ...container, observation: { ...container.observation, observation_id: 'obs_2' } }} />);
  expect(screen.getByRole('combobox')).toHaveValue('');
  await user.selectOptions(screen.getByRole('combobox'), '1');
  await user.click(screen.getByText('Observe capacity'));
  expect(await screen.findByText(/Selection changed/)).toBeInTheDocument();
  rerender(<CapacityPanel data={{ ...container, object_id: 'another' }} />);
  expect(screen.getByRole('combobox')).toHaveValue('');
});

it.each([
  ['selection_changed', /Selection changed/],
  ['workload_not_running', /requires a running container/],
  ['changed', /Selection changed/],
] as const)('clears on %s and never displays the server error body', async (code, message) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(pressure))
    .mockResolvedValueOnce(response({ error: { code, message: 'private error text', detail: {} } }, 409)));
  const user = userEvent.setup();
  render(<PressurePanel data={container} />);
  await user.click(screen.getByText('Observe pressure'));
  await user.click(await screen.findByText('Reobserve pressure'));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText(longPath)).not.toBeInTheDocument();
  expect(screen.queryByText(/private error text/)).not.toBeInTheDocument();
});

it('blocks both reads when any required running flag is negative or unknown', () => {
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = render(<></>);
  for (const flags of [
    { state: 'exited', running: false }, { state: 'created' }, { state: null }, { running: false },
    { running: null }, { paused: true }, { paused: null }, { restarting: true }, { restarting: null },
  ]) {
    const data = { ...container, runtime: { ...container.runtime, ...flags } };
    rerender(<><PressurePanel data={data} /><CapacityPanel data={data} /></>);
    expect(screen.getAllByText(/requires a running container/)).toHaveLength(2);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([{ state: 'exited', running: false }, { state: 'paused', paused: true }])(
  'clears both samples and selection on a same-observation runtime change to %o', async (flags) => {
    const user = userEvent.setup();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(pressure)).mockResolvedValueOnce(response(capacity));
    vi.stubGlobal('fetch', fetcher);
    const panels = (data: DockerContainer) => <><PressurePanel data={data} /><CapacityPanel data={data} /></>;
    const { rerender } = render(panels(container));
    await user.click(screen.getByText('Observe pressure'));
    await user.selectOptions(screen.getByRole('combobox'), '1');
    await user.click(screen.getByText('Observe capacity'));
    expect(await screen.findByLabelText('Shared capacity')).toBeVisible();
    expect(screen.getByLabelText('PSI some avg10')).toBeVisible();
    rerender(panels({ ...container, runtime: { ...container.runtime, ...flags } }));
    expect(screen.getAllByText(/requires a running container/)).toHaveLength(2);
    expect(screen.queryByLabelText('Shared capacity')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('PSI some avg10')).not.toBeInTheDocument();
    rerender(panels(container));
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(screen.getByText('Observe pressure')).toBeVisible();
    expect(screen.queryByText(longPath)).not.toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledTimes(2);
  },
);

it('keeps independent Docker usage across a new inventory observation but not a new generation', async () => {
  const user = userEvent.setup();
  let data: DockerContainer = container;
  const posts = workspace('resources', [response(pressure)], () => data);
  await user.click(await screen.findByText('Sample usage'));
  expect(await screen.findByText('205.00%')).toBeVisible();
  await user.click(screen.getByText('Observe pressure'));
  expect(await screen.findByLabelText('PSI some avg10')).toBeVisible();
  data = { ...data, observation: { ...data.observation!, observation_id: 'obs_' + 'f'.repeat(32) } };
  act(() => refreshAll());
  expect(await screen.findByText('Observe pressure')).toBeVisible();
  expect(screen.getByText('205.00%')).toBeVisible();
  data = { ...data, runtime: { ...data.runtime, started_at: '2026-08-20T10:00:05.000001Z' } };
  act(() => refreshAll());
  expect(await screen.findByText('Sample usage')).toBeVisible();
  expect(screen.queryByText('205.00%')).not.toBeInTheDocument();
  expect(posts()).toHaveLength(2);
});

it('aborts a pending read across objects even if the transport ignores cancellation', async () => {
  let release!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  const { rerender } = render(<PressurePanel data={container} />);
  await user.click(screen.getByText('Observe pressure'));
  rerender(<PressurePanel data={{ ...container, object_id: 'obj_' + 'b'.repeat(32) }} />);
  await act(async () => release(response(pressure)));
  expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(screen.getByText('Not read')).toBeInTheDocument();
  expect(screen.queryByText(longPath)).not.toBeInTheDocument();
});

it('rejects inconsistent counters and never guesses a filesystem from the daemon source', async () => {
  const user = userEvent.setup();
  const bad = { ...capacity.capacity!, bytes: { ...capacity.capacity!.bytes, available: '2048' } };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response({ ...capacity, capacity: bad }))
    .mockResolvedValueOnce(response({ ...capacity, capacity: { ...capacity.capacity!, destination: '/different' } })));
  render(<CapacityPanel data={container} />);
  await user.selectOptions(screen.getByRole('combobox'), '1');
  await user.click(screen.getByText('Observe capacity'));
  expect(await screen.findByText(/could not be verified/)).toBeInTheDocument();
  await user.click(screen.getByText('Retry capacity'));
  expect(await screen.findByText(/Selection changed/)).toBeInTheDocument();
  expect(screen.queryByText(/Storage evidence/)).not.toBeInTheDocument();
  expect(screen.getByText('/daemon/source')).toBeInTheDocument();
});

function SignedInPanel() {
  const { logout } = useAuthentication();
  return <><button onClick={() => void logout()}>Logout</button><PressurePanel data={container} /></>;
}

it('drops in-memory evidence on logout', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response({ authenticated: true }))
    .mockResolvedValueOnce(response(pressure)).mockResolvedValueOnce(new Response(null, { status: 204 })));
  const user = userEvent.setup();
  render(<AuthenticationProvider><SignedInPanel /></AuthenticationProvider>);
  await user.click(await screen.findByText('Observe pressure'));
  expect(await screen.findByText(longPath)).toBeInTheDocument();
  await user.click(screen.getByText('Logout'));
  await waitFor(() => expect(screen.queryByText(longPath)).not.toBeInTheDocument());
  expect(screen.getByLabelText('Master credential')).toBeInTheDocument();
});

it('marks the entire prior sample as earlier during reread and failure, then drops it on generation change', async () => {
  const user = userEvent.setup();
  let release!: (response: Response) => void;
  const exhausted = { total: '100', used: '99', free: '1', reserved: '1', available: '0' };
  const sample = { ...capacity, capacity: { ...capacity.capacity!, bytes: exhausted, inodes: exhausted } };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response(sample))
    .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  vi.stubGlobal('fetch', fetcher);
  const { rerender } = render(<CapacityPanel data={container} />);
  await user.selectOptions(screen.getByRole('combobox'), '1');
  await user.click(screen.getByText('Observe capacity'));
  expect(await screen.findByText('No usable bytes')).toBeVisible();
  expect(screen.getByText('No usable inodes')).toBeVisible();
  await user.click(screen.getByText('Show Storage evidence'));
  await user.click(screen.getByText('Reobserve capacity'));
  const expectEarlier = () => {
    expect(screen.queryByText(/Latest read/)).not.toBeInTheDocument();
    const earlier = within(screen.getByRole('region', { name: 'Earlier capacity result' }));
    expect(earlier.getByText('Earlier result · partial')).toBeVisible();
    expect(earlier.getByText('No usable bytes')).toBeVisible();
    expect(earlier.getByText('/agent/sample')).toBeVisible();
    expect(earlier.getByText(capacity.read_finished_at, { selector: 'time' })).toBeVisible();
  };
  expect(screen.getByText('Reading capacity…')).toBeVisible();
  expectEarlier();
  await act(async () => release(response({ ...capacity, capacity: null, identity: null, status: 'unavailable', reason: 'busy' })));
  expect(await screen.findByText(/reader is busy/)).toBeVisible();
  expectEarlier();
  rerender(<CapacityPanel data={{ ...container, runtime: { ...container.runtime, pid: 82 } }} />);
  expect(screen.queryByText(/Earlier result|No usable bytes|agent\/sample/)).not.toBeInTheDocument();
  expect(screen.getByRole('combobox')).toHaveValue('');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  ['2026-08-20T10:00:05.123456Z', '2026-08-20T10:00:05.123456789Z'],
  ['2026-08-20T10:00:05Z', '2026-08-20T10:00:05.000000789Z'],
  ['2026-08-20T10:00:05.000000Z', '2026-08-20T10:00:05Z'],
  ['2026-08-20T10:00:05.12Z', '2026-08-20T10:00:05.120000001Z'],
])('accepts inventory projection %s and preserves raw start %s', async (inventory, raw) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response({
    ...pressure, identity: { ...pressure.identity, started_at: raw },
  })));
  render(<PressurePanel data={{ ...container, runtime: { ...container.runtime, started_at: inventory } }} />);
  await userEvent.setup().click(screen.getByText('Observe pressure'));
  expect(await screen.findByText('Latest read · partial')).toBeVisible();
  expect(screen.getByText(raw)).toBeInTheDocument();
});

it('keeps exact nanos when inventory has them', async () => {
  const started_at = '2026-08-20T10:00:05.123456788Z';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response({
    ...capacity, identity: { ...capacity.identity, started_at: '2026-08-20T10:00:05.123456789Z' },
  })));
  const user = userEvent.setup();
  render(<CapacityPanel data={{ ...container, runtime: { ...container.runtime, started_at } }} />);
  await user.selectOptions(screen.getByRole('combobox'), '1');
  await user.click(screen.getByText('Observe capacity'));
  expect(await screen.findByText(/Selection changed/)).toBeVisible();
  expect(screen.queryByLabelText('Shared capacity')).not.toBeInTheDocument();
});

it.each([{ pid: 74 }, { started_at: '2026-08-20T10:00:05.000001001Z' }])(
  'invalidates prior evidence for a conflicting generation %o', async (change) => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(pressure))
      .mockResolvedValueOnce(response({ ...pressure, identity: { ...pressure.identity, ...change } })));
    render(<PressurePanel data={container} />);
    await user.click(screen.getByText('Observe pressure'));
    await user.click(await screen.findByText('Reobserve pressure'));
    expect(await screen.findByText(/Selection changed/)).toBeVisible();
    expect(screen.queryByLabelText('PSI some avg10')).not.toBeInTheDocument();
    expect(screen.queryByText(longPath)).not.toBeInTheDocument();
  },
);

it('rejects malformed projections before displaying any result', async () => {
  const user = userEvent.setup();
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetcher);
  render(<PressurePanel data={container} />);
  for (const change of [
    { identity: { ...pressure.identity, engine_id: {} } },
    { read_finished_at: '2026-08-27T21:47:00Z' },
    { pressure: { ...pressure.pressure, controllers: {} } },
    { pressure: { ...pressure.pressure, limits: [] } },
    { pressure: { ...pressure.pressure, limits: [null] } },
    { pressure: { ...pressure.pressure, reached_visible_root: 'false' } },
    { pressure: { ...pressure.pressure, memory_current: '-1' } },
    { pressure: { ...pressure.pressure, stalls: [{ ...pressure.pressure!.stalls[0], avg10: null }] } },
  ]) {
    fetcher.mockResolvedValueOnce(response({ ...pressure, ...change }));
    await user.click(screen.getByRole('button', { name: /^(Observe|Retry) pressure$/ }));
    expect(await screen.findByText(/could not be verified/)).toBeVisible();
    expect(screen.queryByLabelText('PSI some avg10')).not.toBeInTheDocument();
  }
});

it('never promotes an absent target access flag to read-write', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response({
    ...capacity, capacity: { ...capacity.capacity, target_read_only: undefined },
  })));
  render(<CapacityPanel data={container} />);
  await user.selectOptions(screen.getByRole('combobox'), '1');
  await user.click(screen.getByText('Observe capacity'));
  expect(await screen.findByText(/could not be verified/)).toBeVisible();
  expect(screen.queryByLabelText('Shared capacity')).not.toBeInTheDocument();
});
