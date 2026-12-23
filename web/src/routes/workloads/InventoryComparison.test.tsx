import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { DockerContainerList, Sweep } from '@/api/types';
import { formatTimestamp } from '@/domain/format';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { WorkloadDetail } from './WorkloadDetail';
import { WorkloadList } from './WorkloadList';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const sweeps = '/api/v1/observations/sweeps';
const compare = `${sweeps}/compare`;
const containers = '/api/v1/docker/containers';
const base = (BACKEND[containers] as DockerContainerList).last_sweep!;
const inventory = (digit: string, count = 2): Sweep => ({
  ...base, sweep_id: `sweep_${digit.repeat(32)}`, object_count: count,
});
const a = inventory('a');
const b = inventory('b');
const c = inventory('c');
const id = (n: number) => `obj_${n.toString(16).padStart(32, '0')}`;
const result = {
  coverage: 'observed_ids_only', left_sweep_id: a.sweep_id, right_sweep_id: b.sweep_id,
  shared_count: 1, left_only: [id(1)], right_only: [id(2)],
  left_only_count: 1, right_only_count: 1, truncated: false,
};
const reversed = {
  ...result, left_sweep_id: b.sweep_id, right_sweep_id: a.sweep_id,
  left_only: result.right_only, right_only: result.left_only,
};
const error = (status: number, code: string) => Response.json({ error: { code, message: 'Unavailable' } }, { status });
const button = (name: string) => screen.getByRole('button', { name });
const picker = (side: string) => screen.getByRole('combobox', { name: `${side} inventory` });

async function open(inventories = [a, b, c]) {
  const operator = userEvent.setup();
  const readList = vi.fn(async () => Response.json({
    host_id: 'host_1', count: inventories.length, sweeps: inventories,
  }));
  const readComparison = vi.fn(async () => Response.json(result));
  const readContainers = vi.fn(async () => Response.json(BACKEND[containers]));
  const readRecord = vi.fn(async (path: string) => Response.json({
    ...(BACKEND[`${containers}/obj_ct`] as object), object_id: path.split('/').pop(),
    name: 'same-name', container_id: path.endsWith('1') ? 'first-docker-id' : 'second-docker-id',
  }));
  const fetcher = vi.fn<typeof fetch>(async input => {
    const path = urlOf(input);
    if (path === sweeps) return readList();
    if (path === compare) return readComparison();
    if (path === containers) return readContainers();
    if (path.startsWith(`${containers}/`)) return readRecord(path);
    return Response.json(BACKEND[path]);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter initialEntries={['/workloads?group=monitoring']}><WorkloadList /></MemoryRouter>);
  expect(readList).not.toHaveBeenCalled();
  await operator.click(button('Compare saved inventories'));
  await screen.findByText(/recent sweeps across/);
  const choose = async () => {
    await operator.selectOptions(picker('Left'), a.sweep_id);
    await operator.selectOptions(picker('Right'), b.sweep_id);
  };
  const submit = () => operator.click(button('Compare IDs'));
  return { operator, fetcher, readComparison, readList, readContainers, readRecord, choose, submit };
}

it('reads host-wide inventory evidence on demand; reverses IDs without using order, names or group filters', async () => {
  const { operator, fetcher, readComparison, readRecord, submit } = await open([
    a, b, { ...c, scope: 'targeted' }, { ...inventory('d'), provider: 'other' },
    { ...inventory('e'), capability: 'network.observe' },
  ]);
  expect(screen.getByText(/2 Docker inventories among 5/)).toBeInTheDocument();
  expect(within(picker('Left')).getAllByRole('option')).toHaveLength(3);
  await operator.selectOptions(picker('Left'), a.sweep_id);
  expect(button('Compare IDs')).toBeDisabled();
  expect(within(picker('Right')).getByRole('option', { name: new RegExp(a.sweep_id) })).toBeDisabled();
  await operator.selectOptions(picker('Right'), b.sweep_id);
  expect(readComparison).not.toHaveBeenCalled();
  await submit();
  expect(await screen.findByText('Shared: 1')).toBeInTheDocument();
  expect(readRecord).not.toHaveBeenCalled();
  for (const [n, container] of [[1, 'first-docker-id'], [2, 'second-docker-id']] as const) {
    await operator.click(button(`Inspect ${id(n)}`));
    expect(await screen.findByText(container)).toBeInTheDocument();
    expect(screen.getByText('same-name')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Saved Docker inventories' })).queryByRole('link')).toBeNull();
    await operator.click(button('Back to comparison'));
    expect(button(`Inspect ${id(n)}`)).toHaveFocus();
  }
  expect(readComparison).toHaveBeenCalledTimes(1);
  readComparison.mockResolvedValueOnce(Response.json(reversed));
  await operator.click(button('Swap sides'));
  expect(within(await screen.findByRole('region', { name: 'Left only' })).getByText(id(2))).toBeInTheDocument();
  expect(within(screen.getByRole('region', { name: 'Right only' })).getByText(id(1))).toBeInTheDocument();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
    `${sweeps}?limit=200`, `${compare}?left=${a.sweep_id}&right=${b.sweep_id}&limit=50`,
    `${compare}?left=${b.sweep_id}&right=${a.sweep_id}&limit=50`,
    `${containers}/${id(1)}`, `${containers}/${id(2)}`,
  ]));
  expect(fetcher.mock.calls.every(([, options]) => options?.method === 'GET' && options.credentials === 'same-origin')).toBe(true);
  await operator.click(button('Close comparison'));
  expect(screen.getByText(/Showing Compose project/)).toBeInTheDocument();
});

it('keeps the original record read time and name when a global reread shows a rename', async () => {
  const { operator, choose, submit, readContainers, readRecord, readComparison } = await open();
  await choose();
  await submit();
  const readAt = '2026-12-01T10:11:12.345Z';
  vi.setSystemTime(new Date(readAt));
  await operator.click(button(`Inspect ${id(1)}`));
  const panel = within(screen.getByRole('region', { name: 'Saved Docker inventories' }));
  expect(await panel.findByText('same-name')).toBeVisible();

  const list = BACKEND[containers] as DockerContainerList;
  readContainers.mockResolvedValueOnce(Response.json({
    ...list, containers: [{ ...list.containers[0], object_id: id(1), container_id: 'first-docker-id', name: 'renamed' }],
  }));
  vi.setSystemTime(new Date('2026-12-02T15:00:00Z'));
  act(() => refreshAll());
  expect(await screen.findByRole('link', { name: /renamed/ })).toHaveAttribute('href', `/workloads/${id(1)}`);
  expect(panel.getByText('same-name')).toBeVisible();
  expect(panel.queryByText('renamed')).toBeNull();
  expect(panel.getByText(/Stored record read at/)).toHaveTextContent(formatTimestamp(readAt)!);
  expect(panel.getByText(formatTimestamp(readAt)!)).toHaveAttribute('datetime', readAt);
  expect(panel.getByText(/not a snapshot of the container’s identity in either inventory/)).toBeVisible();
  expect(panel.queryByText(/Latest stored identity/i)).toBeNull();
  expect(readRecord).toHaveBeenCalledTimes(1);
  expect(readComparison).toHaveBeenCalledTimes(1);
  await operator.click(button('Back to comparison'));
  expect(picker('Left')).toHaveValue(a.sweep_id);
  expect(picker('Right')).toHaveValue(b.sweep_id);
});

it('shows full counts and per-side truncation, then expands using the maximum limit', async () => {
  const { operator, readComparison, choose, submit, fetcher } = await open([inventory('a', 52), b]);
  const all = Array.from({ length: 51 }, (_, n) => id(n + 10));
  const full = { ...result, left_only_count: 51, left_only: all };
  readComparison.mockResolvedValueOnce(Response.json({ ...full, left_only: all.slice(0, 50), truncated: true }))
    .mockResolvedValueOnce(Response.json(full));
  await choose();
  await submit();
  expect(await screen.findByText('Left only: 51')).toBeInTheDocument();
  expect(screen.getByText('Left total: 52 · Right total: 2')).toBeInTheDocument();
  expect(screen.getByText(/Truncated: showing 50 of 51/)).toBeInTheDocument();
  expect(screen.getByText('Right only: 1')).toBeInTheDocument();
  expect(screen.queryByText(id(60))).not.toBeInTheDocument();
  await operator.click(button('Show all differences'));
  expect(await screen.findByText(id(60))).toBeInTheDocument();
  expect(screen.queryByText(/Truncated/)).not.toBeInTheDocument();
  expect(fetcher.mock.calls.at(-1)?.[0]).toBe(`${compare}?left=${a.sweep_id}&right=${b.sweep_id}&limit=200`);
});

it.each([
  [409, 'incompatible_inventory', /Incompatible inventories/],
  [409, 'invalid_inventory_membership', /incomplete or inconsistent/],
  [404, 'sweep_not_found', /not be found on this host/],
  [422, 'invalid_comparison', /Invalid comparison/],
  [503, 'unavailable', /differences are unknown/],
] as const)('keeps choices and distinguishes %s %s from a successful zero', async (status, code, message) => {
  const { readComparison, choose, submit } = await open([inventory('a', 0), inventory('b', 0)]);
  readComparison.mockResolvedValueOnce(error(status, code)).mockResolvedValueOnce(Response.json({
    ...result, shared_count: 0, left_only: [], right_only: [], left_only_count: 0, right_only_count: 0,
  }));
  await choose();
  await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(screen.queryByText(/Shared:/)).not.toBeInTheDocument();
  expect(picker('Left')).toHaveValue(a.sweep_id);
  expect(picker('Right')).toHaveValue(b.sweep_id);
  await submit();
  expect(await screen.findByText('Shared: 0')).toBeInTheDocument();
  expect(screen.getByText(/Zero recorded IDs do not prove/)).toBeInTheDocument();
  expect(screen.getByText('No recorded ID differences.')).toBeInTheDocument();
});

it.each([
  reversed, { ...result, right_only: [] }, { ...result, shared_count: 0 },
  { ...result, left_only: result.right_only }, { ...result, truncated: true },
  { ...result, right_only: ['not-an-object'] }, { ...result, coverage: 'other' },
])('rejects inconsistent evidence %# rather than reporting membership', async body => {
  const { readComparison, choose, submit } = await open();
  readComparison.mockResolvedValueOnce(Response.json(body));
  await choose();
  await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/);
  expect(screen.queryByText(/Shared:/)).not.toBeInTheDocument();
});

it.each([
  { ...b, status: 'partial' }, { ...b, missing: ['unreadable'] },
  { ...b, provider_version: 'other' },
])('does not trust a successful comparison contradicting inventory metadata %#', async sweep => {
  const { choose, submit } = await open([a, sweep]);
  await choose();
  await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/);
  expect(screen.queryByText(/Shared:/)).not.toBeInTheDocument();
});

it('cannot report identical membership for inventories of different sizes', async () => {
  const { readComparison, choose, submit } = await open([inventory('a', 10), inventory('b', 12)]);
  readComparison.mockResolvedValueOnce(Response.json({
    ...result, shared_count: 10, left_only: [], right_only: [], left_only_count: 0, right_only_count: 0,
  }));
  await choose();
  await submit();
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/);
  expect(screen.queryByText(/No recorded ID differences/)).not.toBeInTheDocument();
});

it.each([true, false])('discards an old comparison after swapping, including a late failure (%s)', async success => {
  const { operator, readComparison, submit, choose } = await open();
  let finish!: (response: Response) => void;
  readComparison.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json(reversed));
  await choose();
  await submit();
  await operator.click(button('Swap sides'));
  await screen.findByText('Shared: 1');
  await act(async () => finish(success ? Response.json(result) : error(404, 'sweep_not_found')));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(within(screen.getByRole('region', { name: 'Left only' })).getByText(id(2))).toBeInTheDocument();
  await operator.selectOptions(picker('Left'), c.sweep_id);
  expect(screen.queryByText(/Shared:/)).not.toBeInTheDocument();
  expect(readComparison).toHaveBeenCalledTimes(2);
});

it('keeps missing and mismatched records out of the selected identity, and retains selections if reload fails', async () => {
  const { operator, readRecord, readList, submit, choose } = await open();
  readRecord.mockResolvedValueOnce(error(404, 'object_not_found'))
    .mockResolvedValueOnce(Response.json({ object_id: id(2), kind: 'docker.container', name: 'wrong-name' }));
  await choose();
  await submit();
  await operator.click(button(`Inspect ${id(1)}`));
  expect(await screen.findByRole('alert')).toHaveTextContent(/No stored container record/);
  await operator.click(button('Retry record'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/);
  expect(screen.queryByText('wrong-name')).not.toBeInTheDocument();
  await operator.click(button('Back to comparison'));
  readList.mockResolvedValueOnce(error(503, 'unavailable'));
  await operator.click(button('Reload saved list'));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Could not read the saved inventory list/);
  expect(picker('Left')).toHaveValue(a.sweep_id);
  expect(button('Compare IDs')).toBeDisabled();
  await operator.click(button('Reload saved list'));
  expect(picker('Right')).toHaveValue(b.sweep_id);
  expect(button('Compare IDs')).toBeEnabled();
  expect(screen.queryByText(/Shared:/)).not.toBeInTheDocument();
});

it('drops late stored identity evidence after moving to another exact ID', async () => {
  const { operator, readRecord, choose, submit } = await open();
  let finish!: (response: Response) => void;
  readRecord.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await choose();
  await submit();
  await operator.click(button(`Inspect ${id(1)}`));
  await operator.click(button(`Inspect ${id(2)}`));
  await screen.findByText('second-docker-id');
  await act(async () => finish(Response.json({ object_id: id(1), kind: 'docker.container', name: 'old-name' })));
  expect(screen.queryByText('old-name')).not.toBeInTheDocument();
  expect(screen.getByText('second-docker-id')).toBeInTheDocument();
});

it('does not imply an empty daemon when there is no pair in the recent window', async () => {
  await open([]);
  expect(screen.getByText(/Two distinct saved inventories are needed/)).toBeInTheDocument();
  expect(screen.queryByText(/Shared:/)).not.toBeInTheDocument();
});

it('retains a choice outside a reloaded list without silently substituting another inventory', async () => {
  const { operator, readList, choose, submit } = await open();
  await choose();
  await submit();
  readList.mockResolvedValueOnce(Response.json({ host_id: 'host_1', count: 2, sweeps: [b, c] }));
  await operator.click(button('Reload saved list'));
  expect(picker('Left')).toHaveValue(a.sweep_id);
  expect(within(picker('Left')).getByText(/Outside this list/)).toBeInTheDocument();
  expect(button('Compare IDs')).toBeDisabled();
  expect(screen.queryByText(/Shared:/)).not.toBeInTheDocument();
  await operator.selectOptions(picker('Left'), c.sweep_id);
  expect(button('Compare IDs')).toBeEnabled();
});

it.each([{}, { 'com.docker.compose.project': '' }])('keeps declaration unknown with a missing or empty project label %#', async labels => {
  const operator = userEvent.setup();
  stubBackend({
    [`${containers}/${id(1)}`]: {
      ...(BACKEND[`${containers}/obj_ct`] as object), object_id: id(1), labels,
    },
  });
  render(<MemoryRouter initialEntries={[`/workloads/${id(1)}`]}>
    <Routes><Route path="workloads/:objectId" element={<WorkloadDetail />} /></Routes>
  </MemoryRouter>);
  expect(await screen.findByText(/Whether a declaration exists is unknown/)).toBeInTheDocument();
  await operator.click(screen.getByRole('tab', { name: 'Labels' }));
  expect(screen.getByText('Declaration unknown')).toBeInTheDocument();
});
