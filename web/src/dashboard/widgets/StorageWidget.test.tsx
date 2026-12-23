import { StrictMode } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@/App';
import type { StorageMount, StorageObservation } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { ViewerProvider } from '@/identity/viewer';
import { PreferencesProvider } from '@/preferences/preferences';
import { stubBackend, urlOf } from '@/test/backend';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const space = { total: '1000', used: '100', free: '900', reserved: '0', available: '900' };
const full = { ...space, reserved: '900', available: '0' };
const root: StorageMount = {
  mount_id: 7, parent_id: 1, mountpoint: '/data', root: '/', device: '8:1', filesystem: 'ext4',
  status: 'observed', reason: 'Pinned.', read_only: false, bytes: full, inodes: space,
  inode_reason: 'Measured.', backing_name: 'example1', backing_reason: 'Kernel evidence.',
};
const sample: StorageObservation = {
  observation_id: 'a'.repeat(32), observed_at: '2026-12-01T10:00:00Z', namespace: 'mnt:[91]',
  status: 'partial', reason: 'Not all mounts sampled.', mount_limit: 128, metadata_limit_bytes: 1048576,
  response_limit_bytes: 524288, collection_limit_ms: 3000, work_limit_ms: 500,
  mounts: [
    { ...root, mount_id: 13, mountpoint: '/logs', device: '8:2', bytes: space, inodes: full },
    { ...root, mount_id: 8, mountpoint: '/alias', root: '/tree\npart', read_only: true },
    root,
    { ...root, mount_id: 9, mountpoint: '/private', status: 'unavailable', reason: 'Permission denied.',
      bytes: null, inodes: null, backing_name: null, inode_reason: 'Not sampled.' },
  ],
};

function HistoryProbe() {
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  return <>
    <span data-testid="location">{JSON.stringify([pathname, search, hash, state])}</span>
    <button onClick={() => navigate(-1)}>History back</button>
    <button onClick={() => navigate(1)}>History forward</button>
  </>;
}

function home() {
  stubBackend();
  const backend = globalThis.fetch;
  const observe = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    urlOf(input) === '/api/v1/storage/filesystems/observe' ? observe(input, init) : backend(input, init));
  render(<StrictMode><PreferencesProvider><MemoryRouter>
    <AuthenticationProvider><ViewerProvider><App /><HistoryProbe /></ViewerProvider></AuthenticationProvider>
  </MemoryRouter></PreferencesProvider></StrictMode>);
  return { observe, user: userEvent.setup() };
}

const response = (data: StorageObservation) => new Response(JSON.stringify(data));
const failure = () => new Response(JSON.stringify({ error: { code: 'agent_unavailable', message: 'Agent unavailable', detail: {} } }), { status: 503 });
const button = (name: string) => screen.getByRole('button', { name });
const detail = () => screen.queryByLabelText('Selected mount evidence');
const ranked = (metric: string) => within(screen.getByLabelText(`${metric} by availability`));
const start = async () => within(await screen.findByLabelText('Storage pressure')).getByRole('button', { name: 'Observe filesystems' });

it('ranks both axes, inspects the exact alias and opens that sample in Storage once, not through history', async () => {
  const { observe, user } = home();
  observe.mockResolvedValueOnce(response(sample)).mockResolvedValueOnce(failure())
    .mockResolvedValueOnce(response({ ...sample, observation_id: 'c'.repeat(32),
      mounts: [{ ...root, mount_id: 8, mountpoint: '/replacement' }] }));
  const read = await start();
  const write = vi.spyOn(Storage.prototype, 'setItem');
  act(() => refreshAll());
  expect(observe).not.toHaveBeenCalled();
  await user.click(read);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(observe.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', credentials: 'same-origin' });
  expect(observe.mock.calls[0]?.[1]?.body).toBeUndefined();
  const bytes = ranked('Bytes').getAllByRole('listitem');
  expect(bytes).toHaveLength(3);
  expect(bytes[0]).toHaveTextContent('/data#7');
  expect(bytes[1]).toHaveTextContent('/alias#8');
  expect(bytes[1]).toHaveTextContent('No usable bytes');
  expect(ranked('Inodes').getAllByRole('listitem')[0]).toHaveTextContent('/logs#13');
  expect(ranked('Inodes').getByText('No usable inodes')).toBeVisible();
  const alias = ranked('Bytes').getByRole('button', { name: /alias/ });
  alias.focus();
  await user.keyboard('{Enter}');
  expect(detail()).toHaveTextContent('/tree\\npart');
  expect(detail()).toHaveTextContent('900 bytes');
  expect(button('Back to rankings')).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(alias).toHaveFocus();
  await user.click(alias);
  await user.click(button('Open selected mount in Storage'));
  expect(screen.getByTestId('location').textContent).toBe('["/storage","","",null]');
  expect(write).not.toHaveBeenCalled();
  expect(screen.getByText(/Observation from Home/)).toBeVisible();
  expect(screen.getByText(/Observation time/)).toHaveTextContent(sample.observed_at);
  expect(screen.getByText(/Observation time/)).toHaveTextContent('mnt:[91]');
  expect(screen.getByText(/Linux mountinfo/)).toHaveTextContent(sample.observation_id);
  expect(detail()).toHaveTextContent('/tree\\npart');
  expect(detail()).toHaveTextContent('8 / 1');
  expect(button('/alias')).toHaveAttribute('aria-pressed', 'true');
  await user.selectOptions(screen.getByLabelText('Order by'), 'inodes');
  await user.type(screen.getByLabelText('Filter mounts'), 'alias');
  act(() => refreshAll());
  expect(observe).toHaveBeenCalledTimes(1);
  await user.click(button('Refresh filesystems'));
  expect(await screen.findByText('Agent unavailable')).toBeVisible();
  expect(detail()).toBeNull();
  const earlier = screen.getByText(/Earlier observation/);
  expect(earlier).toHaveTextContent(`${sample.observed_at} · not current`);
  await user.click(earlier);
  expect(await screen.findByText('#8 · /alias')).toBeVisible();
  expect(screen.queryByRole('button', { name: '/alias' })).toBeNull();
  expect(screen.getByText(/namespace mnt:/)).toHaveTextContent(sample.observation_id);
  await user.click(button('Refresh filesystems'));
  expect(button('/replacement')).toHaveAttribute('aria-pressed', 'false');
  expect(detail()).toBeNull();
  expect(screen.queryByText(/Earlier observation/)).toBeNull();
  await user.click(button('History back'));
  expect(await start()).toBeVisible();
  await user.click(button('History forward'));
  expect(screen.getByText(/Storage evidence is not collected automatically/)).toBeVisible();
  expect(detail()).toBeNull();
  expect(observe).toHaveBeenCalledTimes(3);
}, 15000);

it('withdraws selection and handoff on pending or failed refresh and never rebinds a reused ID', async () => {
  const { observe, user } = home();
  let resolve!: (value: Response) => void;
  const changed = { ...sample, observation_id: 'b'.repeat(32), mounts: [{ ...root, mountpoint: '/new' }] };
  observe.mockResolvedValueOnce(response(sample))
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce(response(sample)).mockResolvedValueOnce(response(changed));
  await user.click(await start());
  await user.click(ranked('Bytes').getByRole('button', { name: /data/ }));
  const refresh = button('Refresh filesystems');
  await user.dblClick(refresh);
  act(() => refreshAll());
  expect(refresh).toBeDisabled();
  expect(screen.getByText(/previous observation, not current/)).toBeVisible();
  expect(detail()).toBeNull();
  expect(button('Open observation in Storage')).toBeDisabled();
  expect(observe).toHaveBeenCalledTimes(2);
  await act(async () => resolve(failure()));
  expect(await screen.findByText('Agent unavailable')).toBeVisible();
  await user.click(screen.getByText(/Earlier observation/));
  expect(await screen.findByText('#7 · /data')).toBeVisible();
  expect(screen.queryByRole('button', { name: /\/data/ })).toBeNull();
  expect(detail()).toBeNull();
  expect(screen.queryByText(/in Storage$/)).toBeNull();
  await user.click(refresh);
  expect(screen.queryByText(/Earlier observation/)).toBeNull();
  await user.click(ranked('Bytes').getByRole('button', { name: /data/ }));
  await user.click(refresh);
  expect(detail()).toBeNull();
  expect(ranked('Bytes').getByRole('button', { name: /new/ })).toHaveAttribute('aria-pressed', 'false');
  await user.click(button('Open observation in Storage'));
  expect(detail()).toBeNull();
  expect(button('/new')).toBeVisible();
  expect(observe).toHaveBeenCalledTimes(4);
}, 15000);

it('keeps missing, zero-total and inaccessible measurements out of rankings, without losing their reasons', async () => {
  const { observe, user } = home();
  const zero = { total: '0', used: '0', available: '0', reserved: '0', free: '0' };
  observe.mockResolvedValueOnce(response({ ...sample, mounts: [
    { ...root, bytes: zero, inodes: null, inode_reason: 'Sentinel value.' }, sample.mounts[3]!,
  ] }));
  await user.click(await start());
  expect(screen.getAllByText('Availability unknown')).toHaveLength(2);
  expect(screen.queryByText(/No usable/)).toBeNull();
  await user.click(screen.getByText(/Missing measurements/));
  expect(screen.getByText(/zero total/)).toHaveTextContent('Inodes unknown: Sentinel value.');
  await user.click(screen.getByRole('button', { name: /private/ }));
  expect(detail()).toHaveTextContent('Permission denied.');
  await user.click(button('Open selected mount in Storage'));
  expect(button('/private')).toHaveAttribute('aria-pressed', 'true');
  expect(detail()).toHaveTextContent('Unknown — no supported counters.');
  expect(observe).toHaveBeenCalledTimes(1);
});

it('sorts exact fractions even below display precision, rejects duplicate IDs, and distinguishes busy from empty', async () => {
  const { observe, user } = home();
  const tiny = { total: '10000000000000000001', used: '10000000000000000000', free: '1', available: '1', reserved: '0' };
  observe.mockResolvedValueOnce(response({ ...sample, mounts: [
    { ...root, mount_id: 1, mountpoint: '/tiny', bytes: tiny, inodes: null }, root,
  ] })).mockResolvedValueOnce(response({ ...sample, mounts: [root, root] }))
    .mockResolvedValueOnce(response({ ...sample, status: 'busy', reason: 'Collector busy.', namespace: null, mounts: [] }))
    .mockResolvedValueOnce(response({ ...sample, status: 'complete', reason: 'All sampled.', mounts: [] }));
  await user.click(await start());
  const list = ranked('Bytes').getAllByRole('listitem');
  expect(list[0]).toHaveTextContent('No usable bytes');
  expect(list[1]).toHaveTextContent('<0.01% available');
  expect(ranked('Inodes').getAllByRole('listitem')).toHaveLength(1);
  const refresh = button('Refresh filesystems');
  await user.click(refresh);
  expect(await screen.findByText(/unreadable filesystem evidence/)).toBeVisible();
  await user.click(refresh);
  expect(screen.getByText(/Collector busy/)).toHaveTextContent('Mount count unknown');
  expect(screen.queryByText(/ranked/)).toBeNull();
  expect(screen.getByText(/Earlier observation/)).toHaveTextContent(sample.observed_at);
  await user.click(refresh);
  expect(screen.getByText(/No mounts listed in the agent namespace/)).toBeVisible();
  expect(screen.queryByText(/Earlier observation/)).toBeNull();
  expect(observe).toHaveBeenCalledTimes(4);
});

it('keeps additional pressure reachable when three aliases lead, even with repeated display paths', async () => {
  const { observe, user } = home();
  observe.mockResolvedValueOnce(response({ ...sample, mounts: [
    { ...root, mount_id: 10, mountpoint: '/data', device: '8:3', bytes: space, root: '/different' },
    root, { ...root, mount_id: 8, root: '/first' }, { ...root, mount_id: 9, root: '/second' },
  ] }));
  await user.click(await start());
  const bytes = ranked('Bytes');
  await user.click(bytes.getByText('1 more by bytes'));
  await user.click(bytes.getByRole('button', { name: /#10/ }));
  expect(detail()).toHaveTextContent('/different');
  await user.click(button('Open selected mount in Storage'));
  expect(detail()).toHaveTextContent('/different');
  expect(detail()).toHaveTextContent('10 / 1');
  expect(observe).toHaveBeenCalledTimes(1);
});
