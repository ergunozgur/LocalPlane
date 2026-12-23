import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import type { ConnectivitySnapshot, NetworkInterfaceList } from '@/api/types';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { refreshAll } from '@/hooks/useResource';
import { FAMILY_CONNECTIVITY } from '@/test/connectivity';
import { InterfaceDetail } from '../InterfaceDetail';
import { NetworkList } from '../NetworkList';
import { DnsView } from './DnsView';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const root = '/api/v1/network/interfaces';
const base = BACKEND[root] as NetworkInterfaceList;
const current = base.interfaces[0]!;
const retained = { ...current, object_id: 'old/2', observed_in_latest_sweep: false };
const list = { ...base, count: 2, interfaces: [current, retained] };
const evidence = { ...FAMILY_CONNECTIVITY.resolver.evidence, host_id: list.host_id, source: 'systemd-resolved' };
const link = { interface: current.name, servers: ['192.0.2.53'], domains: null,
  routing_domains: [{ name: 'corp.example', route_only: true }], dns_default_route: false };
const value = { global_servers: ['192.0.2.54'], global_domains: null,
  global_routing_domains: [{ name: 'example', route_only: false }], links: [link] };
const snapshot: ConnectivitySnapshot = {
  ...FAMILY_CONNECTIVITY,
  resolver: { evidence, value },
  client_resolver: { evidence: { ...evidence, source: 'resolv.conf' }, value: { client_mode: 'stub', client_nameservers: ['127.0.0.53'] } },
  profile: { ...FAMILY_CONNECTIVITY.profile, evidence: { ...evidence, source: 'NetworkManager' } },
  applied: { ...FAMILY_CONNECTIVITY.applied, evidence: { ...evidence, source: 'NetworkManager' } },
};
const path = '/network?view=dns&source=obj_if';
const input = 'Absolute DNS name';
const diagnostics = /Open DNS diagnostics/;
const comparison = 'Recorded DNS scope comparison';

function view(inventory = list, blocked = false) {
  return <MemoryRouter initialEntries={[path]}><DnsView list={inventory} blocked={blocked} /></MemoryRouter>;
}

function HistoryControls() {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  return <>
    <button type="button" onClick={() => navigate(-1)}>Back</button>
    <span data-testid="url">{pathname}{search}{hash}</span>
  </>;
}

async function compare() {
  fireEvent.change(await screen.findByLabelText(input), { target: { value: 'host.corp.example.' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Offline DNS routing' }));
  return screen.getByRole('table', { name: comparison });
}

function openNetwork(url: string, inventory = list) {
  const routes = { ...snapshot.routes, evidence };
  const rules = { ...snapshot.rules, evidence };
  stubBackend({ [root]: inventory, [`${root}/obj_if/connectivity`]: { ...snapshot, routes, rules } });
  render(<MemoryRouter initialEntries={[url]}><HistoryControls /><NetworkList /></MemoryRouter>);
  return () => vi.mocked(fetch).mock.calls.map(([input]) => urlOf(input));
}

it.each([
  ['source=obj_if&source=old%2F2', list],
  ['source=obj_if&source=obj_if', list],
  ['source=obj_if', { ...list, interfaces: [current, current] }],
  ['source=vanished', list],
] satisfies [string, NetworkInterfaceList][])('rejects ambiguous or absent DNS records without fetching a snapshot %#', async (query, inventory) => {
  const calls = openNetwork(`/network?view=dns&${query}`, inventory);
  await screen.findByText(/not uniquely listed/);
  expect(calls().sort()).toEqual(['/api/v1/host', root]);
  expect(screen.getByRole('link', { name: 'Routes' })).toHaveAttribute('href', '/network?view=routes');
});

it('keeps only an exact source across peers, restores route filters on Back and retires hidden history', async () => {
  const user = userEvent.setup();
  const calls = openNetwork('/network?view=routes&source=obj_if#saved');
  await screen.findByRole('table', { name: 'Recorded routes' });
  const link = (name: string | RegExp) => screen.getByRole('link', { name });
  const options = () => within(screen.getByLabelText('Interface record')).getAllByRole('option').map(o => o.textContent);
  const labels = options();
  await user.click(screen.getByRole('button', { name: 'IPv6' }));
  link('DNS').focus();
  await user.keyboard('{Enter}');
  await screen.findByLabelText(input);
  expect(link('DNS')).toHaveAttribute('aria-current', 'page');
  expect(link('Routes')).not.toHaveAttribute('aria-current');
  expect(options()).toEqual(labels);
  expect(screen.getByTestId('url').textContent).toBe(`${path}#saved`);
  expect(link('Routes')).toHaveAttribute('href', '/network?view=routes&source=obj_if#saved');
  for (const name of [/^Interfaces/, 'Uplinks', 'Traffic']) expect(link(name).getAttribute('href')).not.toContain('source=');
  expect(link(diagnostics)).toHaveTextContent(current.object_id);
  expect(calls().filter(url => url.endsWith('/connectivity'))).toHaveLength(2);
  const historyReads = () => calls().filter(url => url.endsWith('/traffic'));
  expect(historyReads()).toHaveLength(0);
  await user.click(screen.getByText('Back'));
  expect(await screen.findByRole('button', { name: 'IPv6' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(link('Traffic'));
  expect(historyReads()).toHaveLength(1);
  await user.click(link('DNS'));
  expect(screen.getByLabelText('Interface record')).toHaveValue('');
  await user.selectOptions(screen.getByLabelText('Interface record'), current.object_id);
  await compare();
  const before = calls().length;
  act(refreshAll);
  expect(await screen.findByLabelText(input)).toHaveValue('');
  expect(calls().slice(before).filter(url => url.endsWith('/connectivity'))).toHaveLength(1);
  expect(historyReads()).toHaveLength(1);
  await user.click(link('Traffic'));
  expect(historyReads()).toHaveLength(2);
  await user.click(screen.getByText('Back'));
  await screen.findByLabelText(input);
  expect(historyReads()).toHaveLength(2);
  stubBackend({ [root]: new Response(null, { status: 401 }) });
  act(refreshAll);
  await screen.findByText(/Network access lost/);
  expect(screen.queryByLabelText('Interface record')).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
});

it('chooses by record, compares offline and opens the exact on-demand workbench with Back intact', async () => {
  const user = userEvent.setup();
  const endpoint = `${root}/obj_if/connectivity`;
  stubBackend({ [endpoint]: snapshot });
  render(<MemoryRouter initialEntries={['/network?view=dns&filter=eth#saved']}>
    <HistoryControls />
    <Routes>
      <Route path="/network" element={<DnsView list={list} blocked={false} />} />
      <Route path="/network/:objectId" element={<InterfaceDetail />} />
    </Routes>
  </MemoryRouter>);
  expect(fetch).not.toHaveBeenCalled();
  await user.selectOptions(screen.getByLabelText('Interface record'), current.object_id);
  const field = await screen.findByLabelText(input);
  expect(screen.getByText(/systemd-resolved · observed/)).toHaveTextContent(/2026-11-09T12:00:00Z · stale at read · partial/);
  expect(screen.getByRole('table', { name: 'Stored resolver scopes' })).toHaveTextContent(/192.0.2.53~corp.exampleNo/);
  await user.click(screen.getByText('Client settings and DNS priorities'));
  expect(screen.getByText(/ipv4 100/)).toHaveTextContent('ipv6 -50');
  expect(screen.getByText(/ipv4 200/)).toHaveTextContent('ipv6 unknown');
  expect(screen.getByText('127.0.0.53')).toBeVisible();
  await user.type(field, 'nas.corp.example.{Enter}');
  const table = screen.getByRole('table', { name: comparison });
  expect(screen.getByRole('region', { name: `Scroll ${comparison}` })).toHaveAttribute('tabindex', '0');
  expect(table).toHaveTextContent(/Globalexample · search · 1 label192.0.2.54Less specific/);
  expect(table).toHaveTextContent(/~corp.example · route-only · 2 labels192.0.2.53Best recorded match/);
  expect(screen.getByText(/Partial coverage/)).toHaveTextContent('Other links could tie');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fetch).mock.calls[0]).toMatchObject({ 0: endpoint, 1: { method: 'GET' } });
  const url = screen.getByTestId('url');
  expect(url.textContent).toBe('/network?view=dns&filter=eth&source=obj_if#saved');
  expect(screen.getByText(/If Connectivity confirms matching scope/)).toHaveTextContent('same authorized name and type twice');
  await user.click(screen.getByRole('link', { name: diagnostics }));
  expect(url.textContent).toBe('/network/obj_if?tab=connectivity');
  expect(await screen.findByLabelText('Authorized DNS name')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Resolve name' })).toBeDisabled();
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain('nas.corp.example');
  await user.click(screen.getByText('Back'));
  expect(await screen.findByLabelText(input)).toHaveValue('');
  expect(screen.getByLabelText('Interface record')).toHaveValue(current.object_id);
  await user.click(screen.getByText('Back'));
  expect(screen.getByLabelText('Interface record')).toHaveValue('');
  expect(url.textContent).toBe('/network?view=dns&filter=eth#saved');
});

it('shows a real global/link tie without claiming coverage of the other links', async () => {
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue({ ...snapshot, resolver: { evidence,
    value: { ...value, global_routing_domains: [{ name: 'corp.example', route_only: false }] } } });
  render(view());
  expect(within(await compare()).getAllByText('Tied best match')).toHaveLength(2);
  expect(screen.getByText(/Other links could tie/)).toBeVisible();
});

it('keeps absent and unknown lists and default routes distinct, including on fallback', async () => {
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue({ ...snapshot, resolver: { evidence,
    value: { global_servers: [], global_routing_domains: null,
      links: [{ ...link, domains: ['~corp.example'], routing_domains: [], dns_default_route: null }] } } });
  render(view());
  const table = await compare();
  expect(screen.getByRole('table', { name: 'Stored resolver scopes' })).toHaveTextContent(/GlobalNone reportedUnknownLink only.*192.0.2.53None reportedUnknown/);
  expect(table).toHaveTextContent('Some domains unknown');
  expect(table).toHaveTextContent('No servers reported');
  expect(table).toHaveTextContent('DNS default route unknown');
});

it('does not turn a missing observation into empty DNS or a time of read', async () => {
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue({ ...snapshot, resolver: {
    evidence: { status: 'not_observed', freshness: 'unknown', completeness: 'unknown', gaps: ['No collection yet.'] },
  } });
  render(view());
  expect(await screen.findByText('No collection yet.')).toBeVisible();
  expect(screen.getByText(/Source unknown/)).toHaveTextContent('not observed · time unknown');
  expect(screen.queryByLabelText(input)).toBeNull();
  expect(screen.getByText(/Use Observe connectivity first/)).toHaveTextContent('host and agent evidence');
  expect(screen.queryByText(/twice/)).toBeNull();
  expect(screen.getByRole('link', { name: diagnostics })).toHaveAttribute('href', '/network/obj_if?tab=connectivity');
});

it('keeps offline comparison independent of missing agent evidence or DNS authorization', async () => {
  const read = vi.spyOn(endpoints, 'connectivity')
    .mockResolvedValueOnce({ ...snapshot, resolver: { evidence: { ...evidence, agent_instance_id: null }, value } })
    .mockResolvedValue({ ...snapshot, policy: { ...snapshot.policy, status: 'unreadable', dns: null } });
  render(view());
  const table = await compare();
  expect(screen.getByText(/Use Observe connectivity first/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Re-read stored DNS' }));
  expect(await screen.findByText(/DNS authorization not established/)).toBeVisible();
  expect(table).not.toBeInTheDocument();
  expect(screen.getByLabelText(input)).toHaveValue('');
  expect(screen.queryByText(/twice/)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it('rejects late replies across same-name retained records and removes a vanished selection', async () => {
  let resolve!: (body: ConnectivitySnapshot) => void;
  const read = vi.spyOn(endpoints, 'connectivity')
    .mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValue({ ...snapshot, object_id: retained.object_id, resolver: { evidence, value: { global_servers: ['192.0.2.8'] } } });
  const { rerender } = render(view());
  expect(screen.getByText(/Reading stored DNS/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('Interface record'), { target: { value: retained.object_id } });
  expect(await screen.findByText('192.0.2.8')).toBeVisible();
  expect(screen.getByText(/Active lookups need current/)).toBeVisible();
  expect(screen.getByRole('link', { name: diagnostics })).toHaveAttribute('href', '/network/old%2F2?tab=connectivity');
  expect(read.mock.calls.map(([id]) => id)).toEqual([current.object_id, retained.object_id]);
  expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => resolve(snapshot));
  expect(screen.queryByText('192.0.2.54')).toBeNull();
  expect(await compare()).toHaveTextContent('Fallback unknown');
  expect(screen.getByText(/Link coverage unknown. Only global/)).toBeVisible();
  await act(async () => rerender(view(base)));
  expect(screen.getByRole('alert')).toHaveTextContent('Source not uniquely listed');
  expect(screen.queryByLabelText(input)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it('ignores a late reply from another host even when record and observation IDs are reused', async () => {
  let finish!: (body: ConnectivitySnapshot) => void;
  const replacement = structuredClone(snapshot);
  for (const section of [replacement.resolver, replacement.client_resolver, replacement.profile, replacement.applied]) {
    section.evidence.host_id = 'next-host';
  }
  replacement.resolver.value = { global_servers: ['192.0.2.9'] };
  const read = vi.spyOn(endpoints, 'connectivity')
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(replacement);
  const { rerender } = render(view());
  rerender(view({ ...list, host_id: 'next-host' }));
  await screen.findByText('192.0.2.9');
  await act(async () => finish(snapshot));
  expect(screen.queryByText('192.0.2.54')).toBeNull();
  expect(screen.getByText('192.0.2.9')).toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  { object_id: 'another' },
  { resolver: { evidence: { ...evidence, host_id: 'another' }, value } },
  { resolver: { evidence: { ...evidence, host_id: null }, value } },
  { profile: { ...snapshot.profile, evidence: { ...evidence, host_id: 'another' } } },
])('rejects inconsistent record identity %#', async mismatch => {
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue({ ...snapshot, ...mismatch });
  render(view());
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/);
  expect(screen.queryByLabelText(input)).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});

it('clears comparison on refusal, waits through blocked inventory and rebinds on host change', async () => {
  const read = vi.spyOn(endpoints, 'connectivity').mockResolvedValue(snapshot);
  const { rerender } = render(view());
  const table = await compare();
  read.mockRejectedValueOnce(new ApiError({ path, kind: 'backend', message: 'denied', status: 403 }));
  fireEvent.click(screen.getByRole('button', { name: 'Re-read stored DNS' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Access to stored DNS denied');
  expect(table).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Re-read stored DNS' }));
  expect(await screen.findByLabelText(input)).toHaveValue('');
  rerender(view(list, true));
  expect(screen.queryByLabelText(input)).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
  rerender(view({ ...list, host_id: 'different' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/does not match/);
  expect(read).toHaveBeenCalledTimes(4);
});
