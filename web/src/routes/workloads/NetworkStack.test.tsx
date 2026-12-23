import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@/App';
import type { DockerContainer, DockerContainerList } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { traceNetworkStack } from '@/domain/container-networking-stack';
import { refreshAll } from '@/hooks/useResource';
import { ViewerProvider } from '@/identity/viewer';
import { PreferencesProvider } from '@/preferences/preferences';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { WorkloadDetail } from './WorkloadDetail';
import { WorkloadList } from './WorkloadList';

const path = '/api/v1/docker/containers';
const base = BACKEND[path] as DockerContainerList;
const sweep = base.last_sweep!;
const host = base.host_id;
const id = (n: number) => n.toString(16).padStart(64, '0');
const mode = (n: number) => `container:${id(n)}`;

function row(n: number, network_mode: string | null = 'bridge'): DockerContainer {
  const c = base.containers[0]!;
  return {
    ...c, name: `service-${n}`, object_id: `obj_${id(n).slice(-32)}`, container_id: id(n),
    identity: { basis: 'provider_id', value: id(n), confidence: 'high' }, short_id: id(n).slice(0, 12),
    network_mode, networks: [], ports: [], labels: {},
    observation: { ...c.observation!, observation_id: `obs_${n}`, sweep_id: sweep.sweep_id,
      provider_version: sweep.provider_version, method: 'unix_socket_http' },
    runtime: { ...c.runtime, state: 'running', running: true, pid: 100 + n, finished_at: null },
  };
}

function inventory(...containers: DockerContainer[]): DockerContainerList {
  return { ...base, containers, count: containers.length,
    last_sweep: { ...sweep, object_count: containers.filter(c => c.observed_in_latest_sweep).length } };
}

const client = row(1, mode(2));
const target = row(2);
const detail = `${path}/${client.object_id}`;
const networking = `/workloads/${client.object_id}?tab=networking`;
const reads = () => vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url));

function Back() {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return <button onClick={() => navigate(-1)} value={pathname + search}>Back</button>;
}

function open(list: unknown, initial = networking, selected = client) {
  stubBackend({ [path]: list, [detail]: selected, [`${path}/${target.object_id}`]: target });
  render(<MemoryRouter initialEntries={[initial]}>
    <Back />
    <Routes>
      <Route path="workloads" element={<WorkloadList />} />
      <Route path="workloads/:objectId" element={<WorkloadDetail />} />
    </Routes>
  </MemoryRouter>);
}

const stack = () => within(screen.getByRole('region', { name: 'Network stack' }));
afterEach(() => vi.unstubAllGlobals());

it('traces a stored mount through the shell and returns to the exact retained consumer, without live reads', { timeout: 15000 }, async () => {
  const user = userEvent.setup();
  const consumer = { ...client, mounts: [{ ...client.mounts[0]!, destination: '/current' }] };
  const owner = { ...target, mounts: [] };
  const list = inventory(client, owner);
  stubBackend({ [path]: list, [detail]: consumer, [`${path}/${owner.object_id}`]: owner });
  render(<PreferencesProvider><MemoryRouter initialEntries={['/storage']}>
    <AuthenticationProvider><ViewerProvider><App /><Back /></ViewerProvider></AuthenticationProvider>
  </MemoryRouter></PreferencesProvider>);
  const back = () => screen.getByRole('button', { name: 'Back' });
  const find = await screen.findByRole('button', { name: 'Find Docker consumers' });
  // The button can render before the shell's mount effects issue their reads.
  // Account for those separately, including the shell's one live agent hello.
  const requests = () => vi.mocked(fetch).mock.calls.map(([url]) =>
    typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
  const shell = ['/api/v1/session', '/api/v1/host', '/api/v1/agent', '/api/v1/management-path',
    '/api/v1/status', '/api/v1/network/interfaces', path, '/api/v1/systemd/units',
    '/api/v1/runs?limit=20', '/api/v1/changes?limit=20', '/api/v1/findings?status=open&limit=50'];
  await waitFor(() => expect(requests().sort()).toEqual([...shell].sort()));
  const navigation = () => requests().slice(shell.length);
  await user.click(find);
  const records = await screen.findByRole('table', { name: 'Docker mount records' });
  expect(navigation()).toEqual([path]);
  expect(records).toHaveTextContent('/var/lib/grafana');
  const link = within(records).getByRole('link', { name: /service-1/ });
  expect(link).toHaveAttribute('href', `/workloads/${client.object_id}?tab=mounts`);

  // The detail GET returns the newest observation, not the old mount index.
  consumer.observation = { ...client.observation!, observation_id: 'obs_new', sweep_id: 'swp_new' };
  owner.observation = { ...target.observation!, observation_id: 'obs_peer', sweep_id: 'swp_new' };
  list.last_sweep = { ...sweep, sweep_id: 'swp_new', object_count: 2 };
  list.containers = [consumer, owner];
  await user.click(link);
  const mounts = await screen.findByRole('table', { name: 'Docker-reported mounts' });
  expect(mounts).toHaveTextContent('/current');
  expect(mounts).not.toHaveTextContent('/var/lib/grafana');
  expect(back()).toHaveValue(`/workloads/${client.object_id}?tab=mounts`);
  await user.click(screen.getByRole('tab', { name: 'Networking' }));
  const declared = await screen.findByRole('link', { name: /service-2/ });
  expect(back()).toHaveValue(networking);
  await user.click(declared);
  expect(await screen.findByRole('link', { name: /service-1/ })).toHaveAttribute('href', networking);
  expect(back()).toHaveValue(`/workloads/${target.object_id}?tab=networking`);

  // A subsequent sweep retains the old object beside a same-name replacement.
  consumer.observed_in_latest_sweep = false;
  const replacement = { ...row(3), name: consumer.name };
  owner.observation = { ...target.observation!, observation_id: 'obs_next' };
  Object.assign(list, inventory(consumer, replacement, owner));
  await user.click(back());
  expect(await screen.findByText(/Selected record: Retained only/)).toBeVisible();
  expect(back()).toHaveValue(networking);
  expect(stack().queryByRole('link', { name: /service-2/ })).toBeNull();
  const beforeLogs = reads();
  await user.click(screen.getByRole('tab', { name: 'Logs' }));
  expect(await screen.findByText('Read recent logs')).toBeVisible();
  expect(back()).toHaveValue(`/workloads/${client.object_id}?tab=logs`);
  expect(reads()).toEqual(beforeLogs);
  await user.click(back());
  expect(await screen.findByText('Find Docker consumers')).toHaveAttribute('aria-expanded', 'false');
  expect(back()).toHaveValue('/storage');
  expect(reads().filter(url => url.startsWith(`${path}/`))).toEqual([detail, `${path}/${owner.object_id}`, detail]);
  // The shell's existing agent hello is mocked too; navigation must not repeat it.
  expect(reads().filter(url => url === '/api/v1/agent')).toHaveLength(1);
  // Each Networking visit needs the host and stored inventory, plus the
  // selected object's detail and history. No fan-out to its replacement.
  const visit = (id: string) => [`${path}/${id}`, '/api/v1/host', path,
    `/api/v1/findings?object_id=${id}&status=all&limit=12`,
    `/api/v1/changes?object_id=${id}&limit=12`,
    `/api/v1/runs?object_id=${id}&state=all&limit=12`];
  expect(navigation().sort()).toEqual([path, ...visit(client.object_id),
    ...visit(owner.object_id), ...visit(client.object_id)].sort());
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('follows a loopback declaration from Workloads, inspects the exact target and reverse consumer, then goes Back', { timeout: 15000 }, async () => {
  const user = userEvent.setup();
  const replacement = { ...row(3), name: target.name };
  open(inventory(client, replacement, target), '/workloads');
  await user.click(await screen.findByRole('link', { name: /service-1/ }));
  await user.click(await screen.findByRole('tab', { name: 'Networking' }));
  const link = await screen.findByRole('link', { name: /service-2/ });
  expect(link).toHaveAttribute('href', `/workloads/${target.object_id}?tab=networking`);
  expect(screen.getByText(/Shared loopback needs no separate port/)).toBeVisible();
  expect(screen.getByText('No port records')).toBeVisible();
  expect(reads().filter(url => url === path)).toHaveLength(2); // List, then Networking. No fan-out.
  expect(reads().filter(url => url.startsWith(`${path}/`))).toEqual([detail]);
  await user.click(stack().getByText('Mode and IDs'));
  expect(stack().getByText(target.container_id)).toBeVisible();
  expect(stack().getByText(target.observation!.observation_id)).toBeVisible();
  expect(within(stack().getByRole('table')).getByText(target.observation!.observed_at)).toBeVisible();
  link.focus();
  await user.keyboard('{Enter}');
  const reverse = await screen.findByRole('link', { name: /service-1/ });
  expect(reverse).toHaveAttribute('href', networking);
  expect(stack().getByText('Consumer')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Back' }));
  expect(await screen.findByRole('link', { name: /service-2/ })).toHaveAttribute('href', link.getAttribute('href'));
  await user.click(stack().getByRole('link'));
  await user.click(await screen.findByRole('link', { name: /service-1/ }));
  expect(await screen.findByRole('link', { name: /service-2/ })).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Networking' })).toHaveAttribute('aria-selected', 'true');
  expect(vi.mocked(fetch).mock.calls.every(([, opts]) => opts?.method === 'GET')).toBe(true);
});

it.each(['service-2', id(2).slice(0, 12), id(2) + ' ', ''])('does not resolve a name, prefix or invalid reference "%s"', value => {
  const selected = { ...client, network_mode: `container:${value}`, networks: base.containers[0]!.networks };
  const sibling = { ...target, networks: selected.networks };
  const list = inventory(selected, sibling);
  expect(traceNetworkStack(selected, list, host)).toMatchObject({ targets: [], stop: expect.any(String) });
  expect(traceNetworkStack(sibling, list, host)).toMatchObject({ consumers: [], unclassified: 1 });
});

it('does not silently follow a replacement with the same name or prefix', async () => {
  open(inventory(client, { ...row(3), name: target.name }));
  expect(await screen.findByText(/Full ID not found/)).toBeVisible();
  expect(stack().queryByRole('link')).toBeNull();
});

it.each(['exited', 'restarting'])('explains a recorded %s target as a join blocker', async state => {
  const stopped = { ...target, runtime: { ...target.runtime, state, running: state === 'restarting', restarting: state === 'restarting' } };
  open(inventory(client, stopped));
  expect(await screen.findByText(/Docker rejects a new join in that state/)).toBeVisible();
  expect(stack().getByText(state)).toBeVisible();
  expect(stack().getByRole('link')).toHaveAttribute('href', `/workloads/${target.object_id}?tab=networking`);
});

it.each([
  ['retained', { observed_in_latest_sweep: false }, /Retained only/],
  ['unobserved', { observation: null, observed_in_latest_sweep: null }, /membership unknown/],
  ['stale', { observation: { ...target.observation!, freshness: 'stale' as const } }, /Observation not current/],
  ['targeted', { observation: { ...target.observation!, sweep_id: 'other' } }, /different sweep/],
  ['wrong time', { observation: { ...target.observation!, observed_at: '2021-01-01T10:00:00Z' } }, /timing mismatch/],
  ['different provider', { observation: { ...target.observation!, provider: 'other' } }, /source mismatch/],
  ['wrong identity', { identity: { ...target.identity, value: id(9) } }, /Uncertain identity/],
] as const)('shows %s target evidence without linking', async (_, patch, reason) => {
  open(inventory(client, { ...target, ...patch }));
  expect(await screen.findByText(reason)).toBeVisible();
  expect(stack().queryByRole('link')).toBeNull();
});

it('keeps retained reverse references separate from a current consumer', async () => {
  open(inventory(client, target, row(3, mode(1)), { ...row(4, mode(1)), observed_in_latest_sweep: false }));
  expect(await screen.findByText(/Retained only/)).toBeVisible();
  expect(stack().getByText(/1 matched · 1 unresolved/)).toBeVisible();
  expect(stack().getByRole('link', { name: /service-3/ })).toBeVisible();
  expect(stack().queryByRole('link', { name: /service-4/ })).toBeNull();
});

it('counts all direct records and expands the local page without more requests', async () => {
  const consumers = Array.from({ length: 41 }, (_, i) => row(i + 3, mode(1)));
  open(inventory(client, target, ...consumers));
  expect(await screen.findByText(/41 matched · 0 unresolved/)).toBeVisible();
  expect(stack().getByText(/Showing 40 of 42/)).toBeVisible();
  expect(stack().queryByRole('link', { name: /service-43/ })).toBeNull();
  const initialReads = reads();
  await userEvent.setup().click(stack().getByRole('button', { name: 'Show more references' }));
  expect(stack().getByRole('link', { name: /service-43/ })).toBeVisible();
  expect(reads()).toEqual(initialReads);
});

it('checks object and ID collisions before filtering retained rows', () => {
  const old = { ...row(3), observed_in_latest_sweep: false };
  const trace = (extra: DockerContainer) => traceNetworkStack(client, inventory(client, target, extra), host);
  expect(trace({ ...old, container_id: id(2) })).toMatchObject({ targets: [], stop: expect.stringMatching(/ambiguous/) });
  expect(trace({ ...old, object_id: target.object_id })).toMatchObject({ targets: [{ problem: expect.stringMatching(/Duplicate/) }] });
  expect(trace({ ...old, object_id: client.object_id })).toHaveProperty('blocked');
  expect(trace({ ...old, observation: client.observation })).toMatchObject({ blocked: expect.stringContaining('Duplicate observation') });
});

it('bounds chains and calls out cycles and self-reference', () => {
  const chain = Array.from({ length: 10 }, (_, i) => row(i + 1, mode(i + 2)));
  expect(traceNetworkStack(client, inventory(...chain), host)).toMatchObject({
    targets: { length: 8 }, stop: expect.stringMatching(/limited/),
  });
  const self = row(1, mode(1));
  expect(traceNetworkStack(self, inventory(self), host)).toMatchObject({ targets: [], warning: expect.stringMatching(/Self-reference/) });
  expect(traceNetworkStack(client, inventory(client, row(2, mode(3)), row(3, mode(1))), host))
    .toMatchObject({ targets: [{ container: row(2, mode(3)) }, { container: row(3, mode(1)) }], warning: expect.stringMatching(/cycle/) });
});

it('cannot navigate a cycle beyond the display bound in either direction', async () => {
  const chain = Array.from({ length: 10 }, (_, i) => row(i + 1, mode(i === 9 ? 1 : i + 2)));
  open(inventory(...chain));
  expect(await screen.findByText(/Reference cycle/)).toBeVisible();
  expect(stack().getByText(/first 8 targets/)).toBeVisible();
  expect(stack().queryByRole('link', { name: /service-/ })).toBeNull();
});

it.each([
  ['123399', false], ['123400', true], ['123455', true], ['123456', false],
] as const)('compares sweep boundaries at microsecond precision (.%s)', (fraction, inside) => {
  const at = (digits: string) => `2026-08-27T21:47:00.${digits}Z`;
  const source = { ...client, observation: { ...client.observation!, observed_at: at('123400') } };
  const list = inventory(source, { ...target, observation: { ...target.observation!, observed_at: at(fraction) } });
  list.last_sweep = { ...list.last_sweep!, started_at: at('123400'), completed_at: at('123455') };
  expect(traceNetworkStack(source, list, host)).toMatchObject({
    targets: [{ problem: inside ? null : 'Observation timing mismatch' }],
  });
});

it('accepts a recomputed age and different JSON key order for the same observation', () => {
  const source = { ...client, observation: { ...client.observation!, age_seconds: 10 },
    identity: { confidence: 'high', value: id(1), basis: 'provider_id' } };
  expect(traceNetworkStack(source, inventory(client, target), host)).toMatchObject({ targets: [{ problem: null }] });
});

it('requires compatible host, sweep, count, membership and detail, not matching names', () => {
  const list = inventory(client, target);
  for (const change of [{ host_id: 'other' }, { last_sweep: null }, { count: 1 },
    { last_sweep: { ...list.last_sweep!, scope: 'targeted' } }, { last_sweep: { ...list.last_sweep!, object_count: 1 } }]) {
    expect(traceNetworkStack(client, { ...list, ...change }, host)).toHaveProperty('blocked');
  }
  for (const change of [{ name: 'renamed' }, { network_mode: 'host' }, { observed_in_latest_sweep: false },
    { observation: { ...client.observation!, observation_id: 'changed' } }, { runtime: target.runtime, container_id: id(7) }]) {
    expect(traceNetworkStack({ ...client, ...change }, list, host)).toHaveProperty('blocked');
  }
});

it.each(['partial', 'failed', 'stale'])('does not link through a %s sweep', async status => {
  const list = inventory(client, target);
  list.last_sweep = status === 'stale' ? { ...list.last_sweep!, freshness: 'stale' } : { ...list.last_sweep!, status };
  open(list);
  expect(await screen.findByText(/Matches are uncertain/)).toBeVisible();
  expect(stack().queryByRole('link', { name: /service-2/ })).toBeNull();
});

it('rejects a wrong-object detail rather than landing on an unrelated workspace', async () => {
  open(inventory(client, target), networking, target);
  expect(await screen.findByText('Container identity mismatch')).toBeVisible();
  expect(reads()).toEqual([detail]);
});

it('keeps access failure distinct from no matches, and removes links on a changed reread', async () => {
  open(Response.json({ error: { code: 'denied', message: 'Access denied', detail: {} } }, { status: 403 }));
  expect(await screen.findByText('HTTP 403')).toBeVisible();
  expect(screen.getByText('No port records')).toBeVisible();
  expect(stack().queryByText(/Full-ID references/)).toBeNull();
  const list = inventory(client, target);
  stubBackend({ [path]: list, [detail]: client });
  act(() => refreshAll());
  expect(await screen.findByRole('link', { name: /service-2/ })).toBeVisible();
  stubBackend({ [path]: list, [detail]: { ...client, name: 'renamed' } });
  act(() => refreshAll());
  expect(stack().queryByRole('link', { name: /service-2/ })).toBeNull();
  expect(await screen.findByText(/Detail and inventory differ/)).toBeVisible();
});
