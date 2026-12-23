import { afterEach, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import type { ContainerMount, DockerContainer, DockerContainerList, StorageMount } from '@/api/types';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { WorkloadDetail } from '../workloads/WorkloadDetail';
import { Storage } from './Storage';
import { StorageTransfer, useStorageTransfer } from './StorageTransfer';

const path = '/api/v1/docker/containers';
const list = BACKEND[path] as DockerContainerList;
const container = list.containers[0]!;
const bind: ContainerMount = {
  type: 'bind', name: null, source: '/srv/data', destination: '/app',
  driver: null, mode: 'rw', read_write: false, propagation: null,
};
const records = (...containers: DockerContainer[]) => ({ ...list, containers, count: containers.length });
const button = (name: string) => screen.getByRole('button', { name });
const reads = () => vi.mocked(fetch).mock.calls.map(([url, opts]) => [urlOf(url), opts?.method]);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Back() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Browser back</button>;
}

function TransferSample() {
  const transfer = useStorageTransfer();
  const selected: StorageMount = {
    mount_id: 7, parent_id: 1, mountpoint: '/srv/data', root: '/', device: '8:1', filesystem: 'nfs',
    status: 'unsupported', reason: 'Unsupported.', read_only: false, bytes: null, inodes: null,
    inode_reason: 'Not sampled.', backing_name: null, backing_reason: 'Unknown.',
  };
  return <button onClick={() => transfer!.open({ selected, data: {
    observation_id: 'a'.repeat(32), observed_at: '2026-12-01T10:00:00Z', namespace: 'mnt:[91]',
    status: 'partial', reason: 'Not sampled.', mount_limit: 128, metadata_limit_bytes: 1048576,
    response_limit_bytes: 524288, collection_limit_ms: 3000, work_limit_ms: 500, mounts: [selected],
  } })}>Transfer</button>;
}

it('keeps the selected Home sample independent of matching daemon text and Docker reloads', async () => {
  const user = userEvent.setup();
  stubBackend({ [path]: records({ ...container, mounts: [bind] }) });
  render(<MemoryRouter><StorageTransfer><Routes>
    <Route path="/" element={<TransferSample />} />
    <Route path="/storage" element={<Storage />} />
  </Routes></StorageTransfer></MemoryRouter>);
  await user.click(button('Transfer'));
  expect(screen.getByText(/Observation from Home/)).toHaveFocus();
  const detail = screen.getByLabelText('Selected mount evidence');
  await user.type(screen.getByLabelText('Filter mounts'), 'srv');
  await user.click(button('Find Docker consumers'));
  expect(await screen.findByText('/app')).toBeVisible();
  await user.click(button('Reload stored records'));
  expect(await screen.findByText('/app')).toBeVisible();
  expect(screen.getByLabelText('Filter mounts')).toHaveValue('srv');
  expect(button('/srv/data')).toHaveAttribute('aria-pressed', 'true');
  expect(detail).toHaveTextContent('nfs');
  expect(detail).not.toHaveTextContent('/app');
  expect(reads()).toEqual([[path, 'GET'], [path, 'GET']]);
});

function setup(data: DockerContainerList) {
  stubBackend({ [path]: data, ...Object.fromEntries(data.containers.map(item => [`${path}/${item.object_id}`, item])) });
  render(<MemoryRouter initialEntries={['/storage']}>
    <Routes>
      <Route path="/storage" element={<Storage />} />
      <Route path="/workloads/:objectId" element={<><Back /><WorkloadDetail /></>} />
    </Routes>
  </MemoryRouter>);
  return userEvent.setup();
}

it('looks up exact reported sources without a sample, then opens the right Mounts tab and returns idle', async () => {
  const second = { ...container, object_id: 'obj_second', container_id: 'abcdef9876543210', short_id: 'abcdef987654',
    identity: { ...container.identity, value: 'abcdef9876543210' },
    mounts: [{ ...bind, destination: '/archive', read_write: true }] };
  const user = setup(records({ ...container, mounts: [bind, { ...bind, destination: '/alias' },
    { ...bind, source: '/srv/database' }, { ...bind, source: '/srv/Data' },
    { ...bind, source: null, destination: bind.source }] }, second));
  const write = vi.spyOn(window.Storage.prototype, 'setItem');
  act(() => refreshAll());
  expect(reads()).toEqual([]);
  button('Find Docker consumers').focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByText(/Reported mounts: 6/)).toBeVisible();
  await user.selectOptions(screen.getByLabelText('Match'), 'source');
  await user.type(screen.getByLabelText('Exact daemon source'), '/srv/data');
  const table = within(screen.getByRole('table'));
  expect(table.getAllByRole('row')).toHaveLength(4);
  expect(table.getByText('/app')).toBeVisible();
  expect(table.getByText('/alias')).toBeVisible();
  expect(table.getAllByText('ro (reported)')).toHaveLength(2);
  expect(table.getByText('rw (reported)')).toBeVisible();
  expect(table.queryByText('/srv/database')).toBeNull();
  expect(table.queryByText('/srv/Data')).toBeNull();
  await user.click(button('Hide Docker consumers'));
  await user.click(button('Find Docker consumers'));
  expect(screen.getByLabelText('Exact daemon source')).toHaveValue('/srv/data');
  act(() => refreshAll());
  expect(reads()).toEqual([[path, 'GET']]);
  const link = table.getByRole('link', { name: /abcdef987654/ });
  expect(link).toHaveAttribute('href', '/workloads/obj_second?tab=mounts');
  await user.click(link);
  const mounts = await screen.findByRole('tabpanel', { name: 'Mounts' });
  expect(within(mounts).getAllByText('/archive')[0]).toBeVisible();
  expect(reads()).toContainEqual([`${path}/obj_second`, 'GET']);
  await user.click(button('Browser back'));
  expect(button('Find Docker consumers')).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('table')).toBeNull();
  expect(reads().filter(([url]) => url === path)).toHaveLength(1);
  expect(reads().every(([url, method]) => method === 'GET' &&
    [path, `${path}/obj_second`, '/api/v1/changes', '/api/v1/runs', '/api/v1/findings'].includes(String(url)))).toBe(true);
  expect(write).not.toHaveBeenCalled();
});

it('separates retained evidence and inventory failures from mode, type, location and missing fields', async () => {
  const user = setup({
    ...records({ ...container, observed_in_latest_sweep: false,
      observation: { ...container.observation!, freshness: 'stale', fidelity: 'partial', gaps: ['inspect gap'] },
      mounts: [{ ...container.mounts[0]!, driver: 'remote-plugin' }, { ...bind, type: 'tmpfs', source: null },
        { ...bind, type: null, read_write: null, destination: null, source: '/line\nbreak' }] }),
    last_sweep: { ...list.last_sweep!, status: 'failed', object_count: 0,
      issues: [{ code: 'denied', source: 'inspect', message: 'Access refused' }] },
  });
  await user.click(button('Find Docker consumers'));
  expect(await screen.findByText('failed · current')).toBeVisible();
  expect(screen.getByText(/Latest inventory:/)).toHaveTextContent(list.last_sweep!.completed_at);
  await user.click(screen.getByText('Inventory issues (1)'));
  expect(screen.getByText(/Access refused/)).toBeVisible();
  expect(screen.getAllByText(/Retained · not seen/)).toHaveLength(3);
  expect(screen.getAllByText('stale · partial')).toHaveLength(3);
  expect(screen.getAllByText(container.observation!.observed_at)).toHaveLength(3);
  await user.click(screen.getAllByText('Gaps (1)')[0]!);
  expect(screen.getAllByText('inspect gap')[0]).toBeVisible();
  await user.type(screen.getByRole('textbox'), 'grafana-data');
  expect(screen.getByText('Driver: remote-plugin')).toBeVisible();
  expect(within(screen.getByRole('table')).getByText('volume')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('Mount type'), 'tmpfs');
  expect(screen.getByText(/No matches/)).toBeVisible();
  await user.clear(screen.getByRole('textbox'));
  expect(screen.getByText('Not reported')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('Mount type'), 'other');
  expect(screen.getByText('Unknown type')).toBeVisible();
  expect(screen.getByText('Access unknown')).toBeVisible();
  expect(screen.getByText('/line\\nbreak')).toBeVisible();
  expect(reads()).toEqual([[path, 'GET']]);
});

it('withdraws old records on denial and does not carry a filter or mount across observations of the same identity', async () => {
  const user = setup(records({ ...container, mounts: [bind] }));
  await user.click(button('Find Docker consumers'));
  await user.type(await screen.findByRole('textbox'), '/app');
  expect(screen.getByText(/Records read at/)).toHaveTextContent('not live');
  const reload = button('Reload stored records');
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'denied', message: 'Read refused' } }), { status: 403 }));
  await user.click(reload);
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByText('/app')).toBeNull();
  let resolve!: (value: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  await user.click(reload);
  expect(reload).toBeDisabled();
  expect(screen.getByText(/Reading stored Docker/)).toBeVisible();
  expect(screen.queryByText('/app')).toBeNull();
  resolve(new Response(JSON.stringify(records({ ...container, observation: { ...container.observation!, observation_id: 'new' } }))));
  expect(await screen.findByText('/var/lib/grafana')).toBeVisible();
  expect(screen.getByRole('textbox')).toHaveValue('');
  expect(screen.queryByText('/app')).toBeNull();
  await user.click(screen.getByText('Identity'));
  expect(screen.getByText('Observation: new')).toBeVisible();
  expect(reads()).toEqual(Array(3).fill([path, 'GET']));
});

it('distinguishes a failed lookup from containers with no mount records', async () => {
  const user = setup(records({ ...container, mounts: [] }));
  vi.mocked(fetch).mockRejectedValueOnce(new Error('Connection interrupted'));
  await user.click(button('Find Docker consumers'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Connection interrupted');
  expect(screen.queryByText(/No stored mount records/)).toBeNull();
  await user.click(button('Reload stored records'));
  expect(await screen.findByText(/No stored mount records/)).toBeVisible();
  expect(screen.getByText(/Containers without mount records: 1/)).toBeVisible();
  expect(screen.queryByRole('table')).toBeNull();
  expect(reads()).toEqual([[path, 'GET'], [path, 'GET']]);
});

it('distinguishes no inventory from no records and pages repeated reports locally', async () => {
  const user = setup({ ...records(), last_sweep: null });
  await user.click(button('Find Docker consumers'));
  expect(await screen.findByText(/No Docker inventory sweep/)).toBeVisible();
  expect(screen.getByText(/does not rule out storage use/)).toBeVisible();
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(records({
    ...container, observation: null, observed_in_latest_sweep: null, mounts: [...Array<ContainerMount>(25).fill(bind),
      { ...bind, destination: '/last' }],
  }))));
  await user.click(button('Reload stored records'));
  expect(await screen.findByText(/1–25 of 26/)).toBeVisible();
  expect(screen.getAllByRole('link')).toHaveLength(25);
  await user.click(button('Next'));
  expect(screen.getByText('/last')).toBeVisible();
  expect(screen.getByText('Observation unknown')).toBeVisible();
  await user.type(screen.getByRole('textbox'), '/last');
  expect(screen.getByText(/1–1 of 1/)).toBeVisible();
  expect(reads()).toEqual([[path, 'GET'], [path, 'GET']]);
});
