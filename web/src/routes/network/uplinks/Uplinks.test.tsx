import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { NetworkInterfaceList, RouteResult } from '@/api/types';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { CONNECTIVITY, CONNECTIVITY_EVIDENCE, ROUTE } from '@/test/connectivity';
import { InterfaceDetail } from '../InterfaceDetail';
import { NetworkList } from '../NetworkList';
import { checkAnswer, currentRecord } from './evidence';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

const root = '/api/v1/network/interfaces';
const stored = `${root}/obj_if/connectivity`;
const base = BACKEND[root] as NetworkInterfaceList;
const first = base.interfaces[0]!;
const radio = { ...first, object_id: 'uplinks', name: 'cell7', link: { ...first.link!, ifindex: 8 } };
const list = { ...base, count: 2, last_sweep: { ...base.last_sweep!, object_count: 2 }, interfaces: [first, radio] };
const evidence = { ...CONNECTIVITY_EVIDENCE, host_id: base.host_id, agent_instance_id: list.last_sweep.agent_instance_id };
const snapshot = {
  ...CONNECTIVITY,
  rules: { evidence: { ...evidence, source: 'iproute2.rules' }, value: CONNECTIVITY.rules.value },
  routes: { evidence: { ...evidence, source: 'iproute2.routes' }, value: [
    { family: 'ipv4', destination: 'default', table: 'main', metric: 0, nexthops: [{ interface: first.name }] },
    { family: 'ipv4', destination: '0.0.0.0/0', table: 'main', metric: 0, nexthops: [
      { interface: 'cell7', gateway: '192.0.2.1', weight: 2 }, { interface: 'wifi3', weight: 1 }] },
    { family: 'ipv4', destination: 'default', table: '200', metric: 0, route_type: 'blackhole' },
    { family: 'ipv4', destination: '192.0.2.0/24', metric: 12345 },
    { family: 'ipv6', destination: '::/0', metric: null, nexthops: [{ gateway: 'fe80::a' }] },
  ] },
};
const answer = { ...ROUTE, host_id: base.host_id, agent_instance_id: list.last_sweep.agent_instance_id,
  egress_interface: 'cell7', egress_object_id: radio.object_id, egress_ifindex: 8 };

function open(overrides = {}, path = '/network?view=uplinks&source=obj_if') {
  stubBackend({ [root]: list, [stored]: snapshot, ...overrides });
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/network" element={<NetworkList />} />
    <Route path="/network/:objectId" element={<InterfaceDetail />} />
  </Routes></MemoryRouter>);
  return vi.mocked(fetch);
}

it('enters from Network, reads only the chosen snapshot and follows exact Connectivity navigation', async () => {
  const calls = open({}, '/network');
  await userEvent.click(await screen.findByRole('link', { name: 'Uplinks' }));
  expect(calls.mock.calls.some(([input]) => urlOf(input).endsWith('/connectivity'))).toBe(false);
  const lead = screen.getByRole('heading', { name: 'Uplinks' }).closest('section')!;
  expect(lead).toContainElement(screen.getByRole('table', { name: 'Uplink interfaces' }));
  expect(lead.querySelector('section')).toBeNull();
  expect(lead.parentElement).toContainElement(screen.getByRole('heading', { name: 'Backup and management' }));
  const interfaces = within(screen.getByRole('table', { name: 'Uplink interfaces' }));
  const read = interfaces.getByRole('button', { name: /Read routes from .*obj_if/ });
  read.focus();
  await userEvent.keyboard('{Enter}');
  const table = await screen.findByRole('table', { name: 'IPv4 installed defaults' });
  expect(within(table).getAllByText(/tied/)).toHaveLength(2);
  expect(table).toHaveTextContent('cell7 → 192.0.2.1 · weight 2');
  expect(table).toHaveTextContent('wifi3');
  expect(table).toHaveTextContent('blackhole');
  expect(table).not.toHaveTextContent('12345');
  expect(within(table).queryByRole('link')).toBeNull();
  expect(interfaces.queryByText('Lookup egress')).toBeNull();
  expect(interfaces.queryByText('0')).toBeNull();
  expect(screen.getByLabelText('Read stored routes from')).toHaveValue('obj_if');
  await userEvent.click(screen.getByText(/Policy rules · 1 reported/));
  expect(screen.getByRole('table', { name: 'Recorded policy rules' })).toHaveTextContent('from 192.0.2.0/24');
  expect(screen.getByRole('table', { name: 'IPv6 installed defaults' })).toHaveTextContent('fe80::a');
  expect(screen.getByText(/Backup usability unknown/)).toBeInTheDocument();
  expect(screen.getByText(/transport_peer_local/)).toBeInTheDocument();
  expect(calls.mock.calls.filter(([input]) => urlOf(input).endsWith('/connectivity'))).toHaveLength(1);
  await userEvent.click(screen.getByRole('link', { name: /Open .*Connectivity · obj_if/ }));
  expect(await screen.findByRole('tab', { name: 'Connectivity' })).toHaveAttribute('aria-selected', 'true');
  expect(calls.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
});

it('keeps conflicting stale partial coverage separate and drops a disappeared source on reread', async () => {
  open({ [`${root}/uplinks/connectivity`]: { ...snapshot, object_id: 'uplinks',
    routes: { evidence: { ...evidence, freshness: 'stale', completeness: 'partial', gaps: ['family unreadable'] }, value: [] } } });
  await screen.findByRole('table', { name: 'IPv6 installed defaults' });
  await userEvent.selectOptions(screen.getByLabelText('Read stored routes from'), 'uplinks');
  expect(await screen.findByText(/differ from the snapshot/)).toBeInTheDocument();
  expect(screen.getByText(/partial · stale/, { selector: 'p' })).toHaveTextContent('family unreadable');
  expect(screen.getByText(/IPv6 default unknown/)).toBeInTheDocument();
  expect(screen.queryByText('fe80::a')).toBeNull();
  expect(screen.getByRole('link', { name: /Open cell7/ })).toHaveAttribute('href', '/network/uplinks?tab=connectivity');
  stubBackend();
  act(refreshAll);
  expect(await screen.findByText(/no longer listed/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Look up route' })).toBeNull();
});

it('distinguishes retained names before opening a record and exposes keyboard scroll regions', async () => {
  const old = { ...radio, name: first.name, observed_in_latest_sweep: false };
  const calls = open({ [root]: { ...list, interfaces: [first, old] } }, '/network?view=uplinks');
  const scroll = await screen.findByRole('region', { name: 'Scroll Uplink interfaces' });
  expect(scroll.tabIndex).toBe(0);
  for (const item of [first, old]) {
    const identity = within(scroll).getByText(item.object_id);
    expect(identity).toBeVisible();
    expect(identity.closest('a')).toHaveAttribute('href', `/network/${item.object_id}`);
  }
  expect(calls.mock.calls.some(([input]) => urlOf(input).endsWith('/connectivity'))).toBe(false);
});

it('posts only an explicit numeric lookup, invalidates edits including pending answers, and expires a negative', async () => {
  const calls = open();
  const input = await screen.findByLabelText('Numeric IPv4 or IPv6 destination');
  await screen.findByRole('table', { name: 'IPv6 installed defaults' });
  const button = screen.getByRole('button', { name: 'Look up route' });
  const edit = (value: string) => fireEvent.change(input, { target: { value } });
  edit('host.invalid');
  expect(button).toBeDisabled();
  edit(answer.destination);
  const respond = (body: Partial<RouteResult>) => new Response(JSON.stringify({ ...answer, ...body, observed_at: new Date().toISOString() }));
  calls.mockImplementationOnce(async () => respond({ metric: 0 }));
  fireEvent.click(button);
  expect(await screen.findByRole('link', { name: 'cell7' })).toHaveAttribute('href', '/network/uplinks?tab=connectivity');
  const interfaces = within(screen.getByRole('table', { name: 'Uplink interfaces' }));
  const selected = interfaces.getByRole('row', { name: /Lookup egress/ });
  expect(selected).toHaveTextContent('cell7');
  expect(within(selected).getByText('0')).toBeInTheDocument();
  edit('2001:db8::1');
  expect(interfaces.queryByText('Lookup egress')).toBeNull();
  expect(interfaces.queryByText('0')).toBeNull();
  edit(answer.destination);
  calls.mockImplementationOnce(async () => respond({ egress_object_id: null, metric: 42 }));
  fireEvent.click(button);
  await screen.findByText(/interface identity unknown/);
  expect(interfaces.queryByText('Lookup egress')).toBeNull();
  expect(interfaces.queryByText('42')).toBeNull();
  expect(calls).toHaveBeenCalledWith(`${stored}/route`, expect.objectContaining({ method: 'POST', body: JSON.stringify({ destination: answer.destination }) }));
  let release!: (response: Response) => void;
  calls.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fireEvent.click(button);
  edit('2001:db8::1');
  edit(answer.destination);
  await act(async () => release(respond({})));
  expect(screen.queryByText(/Selected route/)).toBeNull();
  vi.useFakeTimers();
  calls.mockImplementationOnce(async () => respond({ status: 'no_route', egress_interface: null,
    egress_ifindex: null, egress_object_id: null, table: null, source: null, gateway: null, route_type: null }));
  await act(async () => { fireEvent.click(button); });
  expect(screen.getByText(/No matching route/)).toBeInTheDocument();
  act(() => { vi.advanceTimersByTime(31_000); });
  expect(screen.getByText(/Lookup expired/)).toBeInTheDocument();
});

it('names failed and unavailable outcomes even with generic detail, then retires the idle inventory', async () => {
  const calls = open();
  const input = await screen.findByLabelText('Numeric IPv4 or IPv6 destination');
  await screen.findByRole('table', { name: 'IPv6 installed defaults' });
  fireEvent.change(input, { target: { value: answer.destination } });
  const button = screen.getByRole('button', { name: 'Look up route' });
  const detail = 'Kernel route selection is not a reachability or management-path check.';
  for (const status of ['error', 'unavailable']) {
    calls.mockImplementationOnce(async () => new Response(JSON.stringify({ ...answer, status, detail })));
    fireEvent.click(button);
    expect(await screen.findByText(new RegExp(`lookup ${status === 'error' ? 'failed' : status} for ${answer.destination}`)))
      .toHaveTextContent('look up again');
  }
  vi.useFakeTimers();
  vi.advanceTimersByTime(58_000);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(screen.getByText(/Inventory freshness expired/)).toBeInTheDocument();
  expect(button).not.toBeInTheDocument();
});

it('rejects stale, mismatched and contradictory results, including ifindex reuse', () => {
  const now = Date.parse(answer.observed_at!);
  const check = (patch: Partial<RouteResult>) => checkAnswer({ ...answer, ...patch }, list, first.object_id, answer.destination, now, now);
  expect(check({})).toBeNull();
  for (const patch of [{ object_id: 'other' }, { host_id: 'other' }, { agent_instance_id: null },
    { observed_at: new Date(now - 1).toISOString() }, { destination: '::1' }, { route_type: 'blackhole' },
    { egress_ifindex: 4 }, { egress_object_id: 'gone' }, { egress_interface: 'renamed' }]) expect(check(patch)).toBeTruthy();
  expect(currentRecord({ ...list, interfaces: [first, { ...radio, link: first.link }] }, first)).toBe(false);
});
