import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectivitySnapshot, NetworkInterfaceList } from '@/api/types';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { CONNECTIVITY, CONNECTIVITY_EVIDENCE } from '@/test/connectivity';
import { InterfaceDetail } from '../InterfaceDetail';
import { NetworkList } from '../NetworkList';

afterEach(() => { vi.unstubAllGlobals(); });

const root = '/api/v1/network/interfaces';
const stored = `${root}/obj_if/connectivity`;
const base = BACKEND[root] as NetworkInterfaceList;
const first = base.interfaces[0]!;
const old = { ...first, object_id: 'old/retained-0000001', observed_in_latest_sweep: false };
const other = { ...old, object_id: 'other/retained-0000001' };
const list = { ...base, interfaces: [first, old, other], count: 3 };
const evidence = { ...CONNECTIVITY_EVIDENCE, host_id: base.host_id, agent_instance_id: base.last_sweep!.agent_instance_id ?? null };
const snapshot: ConnectivitySnapshot = {
  ...CONNECTIVITY,
  routes: { evidence: { ...evidence, source: 'iproute2.routes' }, value: [
    { family: 'ipv4', destination: 'default', table: 'main', metric: 0, nexthops: [{ interface: 'ppp0' }] },
    { family: 'ipv4', destination: '0.0.0.0/0', table: 'main', metric: 0, nexthops: [
      { interface: 'wan1', gateway: '192.0.2.1', weight: 2 }, { interface: 'wan2', weight: 1 }] },
    { family: 'ipv4', destination: 'default', table: '200', protocol: 'static', metric: 90,
      nexthops: [{ interface: 'tun1', gateway: '198.51.100.1' }] },
    { family: 'ipv4', destination: '203.0.113.0/24', table: '200', metric: 5, route_type: 'blackhole' },
    { family: 'ipv6', destination: '::/0', table: 'main', metric: 0, nexthops: [{ gateway: 'fe80::a' }] },
    { family: 'ipv6', destination: '2001:db8::/32' },
  ] },
  rules: { evidence: { ...evidence, source: 'iproute2.rules' }, value: [
    { family: 'ipv4', priority: 32766, table: 'main', source: 'all', action: 'lookup' },
    { family: 'ipv4', priority: 50, table: '200', source: 'all', action: 'lookup',
      fwmark: '0x80', fwmask: '0xff', suppress_prefix_length: 0 },
    { family: 'ipv6', priority: 0, action: 'prohibit', incoming_interface: 'vpn6' },
  ] },
};

function Navigation() {
  const navigate = useNavigate();
  const location = useLocation();
  return <><button onClick={() => navigate(-1)}>Back</button>
    <output data-testid="url">{location.search}{location.hash}</output></>;
}

function open(overrides = {}, path = '/network?view=routes&source=obj_if') {
  stubBackend({ [root]: list, [stored]: snapshot, ...overrides });
  render(<MemoryRouter initialEntries={[path]}><Navigation /><Routes>
    <Route path="/network" element={<NetworkList />} />
    <Route path="/network/:objectId" element={<InterfaceDetail />} />
  </Routes></MemoryRouter>);
  return vi.mocked(fetch);
}

const table = () => screen.findByRole('table', { name: 'Recorded routes' });
const source = () => screen.getByRole('combobox', { name: 'Interface record' });
const defaults = () => screen.getByRole('region', { name: 'Default path' });
const policy = () => screen.getByRole('region', { name: 'Policy rules' });
const reread = () => screen.getByRole('button', { name: 'Re-read stored' });

it('follows a policy lookup to a non-main table, opens exact Connectivity and restores the selection on Back', async () => {
  const user = userEvent.setup();
  const calls = open({}, '/network?keep=one&keep=two#here');
  await user.click(await screen.findByRole('link', { name: 'Routes' }));
  expect(calls.mock.calls.some(([url]) => urlOf(url).endsWith('/connectivity'))).toBe(false);
  expect(within(source()).getAllByRole('option').map(o => o.textContent).slice(-2)).toEqual([
    `${first.name} · ${old.object_id} · not seen in latest inventory`,
    `${first.name} · ${other.object_id} · not seen in latest inventory`,
  ]);
  await user.selectOptions(source(), 'obj_if');
  const ledger = await table();
  expect(screen.getByTestId('url')).toHaveTextContent('?keep=one&keep=two&view=routes&source=obj_if#here');
  expect(screen.getByRole('region', { name: 'Scroll Recorded routes' }).tabIndex).toBe(0);
  expect(within(ledger).getByRole('row', { name: /ppp0/ })).toHaveTextContent('defaultIPv4—ppp0');
  expect(ledger).toHaveTextContent('wan1 · weight 2wan2 · weight 1');
  expect(within(ledger).queryByRole('link')).toBeNull();
  expect(defaults().textContent?.match(/tied/g)).toHaveLength(2);
  expect(defaults()).toHaveTextContent('tun1 → 198.51.100.1');
  expect(defaults()).not.toHaveTextContent(/selected|winner|active/i);
  expect(policy()).toHaveTextContent(/50.*fwmark 0x80 mask 0xff suppress_prefixlength 0 lookup 200.*32766/);
  expect(policy()).toHaveTextContent('iif vpn6 prohibit');
  screen.getByRole('button', { name: 'Show ipv4 table 200' }).focus();
  await user.keyboard('{Enter}');
  expect(within(ledger).getAllByRole('row')).toHaveLength(3);
  expect(ledger).not.toHaveTextContent('ppp0');
  expect(ledger).toHaveTextContent(/blackhole.*tun1.*static.*90/);
  expect(defaults()).not.toHaveTextContent('tied');
  expect(policy()).toHaveTextContent('32766');
  expect(policy()).not.toHaveTextContent('vpn6');
  await user.selectOptions(screen.getByLabelText('Sort'), 'destination');
  expect(screen.getByLabelText('Sort')).toHaveValue('destination');
  expect(calls.mock.calls.filter(([url]) => urlOf(url).endsWith('/connectivity'))).toHaveLength(1);
  await user.click(screen.getByRole('link', { name: /Connectivity/ }));
  expect(await screen.findByRole('tab', { name: 'Connectivity' })).toHaveAttribute('aria-selected', 'true');
  expect(await screen.findByRole('button', { name: 'Observe connectivity' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Back' }));
  expect(await table()).toHaveTextContent('tun1');
  expect(screen.getByLabelText('Table')).toHaveValue('table:200');
  expect(screen.getByLabelText('Sort')).toHaveValue('destination');
  expect(screen.getByRole('button', { name: 'IPv4' })).toHaveAttribute('aria-pressed', 'true');
  expect(calls.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('sorts numerically, keeps device-less and unreported-table routes and shows independent partial evidence', async () => {
  open({ [stored]: { ...snapshot,
    routes: { ...snapshot.routes, evidence: { ...evidence, freshness: 'stale', completeness: 'partial', gaps: ['missing attributes'] } },
    rules: { evidence: { ...evidence, status: 'unavailable', completeness: 'unknown', gaps: ['rules unreadable'] } },
  } });
  const ledger = await table();
  await userEvent.selectOptions(screen.getByLabelText('Sort'), 'metric');
  expect(ledger).toHaveTextContent(/ppp0.*fe80::a.*blackhole.*tun1.*2001:db8/);
  expect(defaults()).toHaveTextContent('partial · stale at read');
  expect(policy()).toHaveTextContent(/unavailable.*rules unreadable/);
  expect(screen.getByText('missing attributes')).toBeVisible();
  expect(ledger.closest('section')).toHaveTextContent(evidence.observed_at!);
  await userEvent.click(screen.getByRole('button', { name: 'IPv6' }));
  await userEvent.selectOptions(screen.getByLabelText('Table'), 'unknown');
  expect(ledger).toHaveTextContent('2001:db8::/32');
  expect(ledger).not.toHaveTextContent('fe80::a');
  expect(defaults()).toHaveTextContent('Default path unknown');
});

it('distinguishes no collection from no matches and offers the observation path without a live action', async () => {
  const empty = { evidence: { status: 'not_observed', completeness: 'unknown', freshness: 'unknown', gaps: ['Not collected'] } };
  const calls = open({ [stored]: { ...snapshot, routes: empty, rules: empty } });
  expect(await screen.findByText(/Routes unknown/)).toHaveTextContent('Observe connectivity');
  expect(screen.getByRole('link', { name: /Connectivity/ })).toHaveAttribute('href', '/network/obj_if?tab=connectivity');
  expect(policy()).toHaveTextContent('Routing rules unknown');
  expect(calls.mock.calls.map(([url]) => urlOf(url)).sort()).toEqual(['/api/v1/host', root, stored]);
});

it.each([
  { object_id: 'another' },
  { routes: { ...snapshot.routes, evidence: { ...evidence, host_id: null } } },
  { routes: { evidence, value: [{ family: 'ipv4', destination: 'default', nexthops: [null] }] } },
  { rules: { ...snapshot.rules, evidence: { ...evidence, host_id: 'another' } } },
  { rules: { ...snapshot.rules, evidence: { ...evidence, vantage: 'elsewhere' } } },
])('withholds both sections on an unbound or malformed reply %#', async change => {
  open({ [stored]: { ...snapshot, ...change } });
  expect(await screen.findByRole('alert')).toHaveTextContent('invalid or does not match');
  expect(screen.queryByText('ppp0')).toBeNull();
  expect(policy()).not.toHaveTextContent('fwmark');
});

it('never reads ambiguous sources and ignores the earlier response after switching A → retained B → A', async () => {
  const calls = open({}, '/network?view=routes&source=obj_if&source=other');
  await screen.findByText(/not uniquely listed/);
  expect(calls.mock.calls.some(([url]) => urlOf(url).endsWith('connectivity'))).toBe(false);
  let release!: (response: Response) => void;
  calls.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fireEvent.change(source(), { target: { value: 'obj_if' } });
  calls.mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, object_id: old.object_id,
    routes: { ...snapshot.routes, value: [] } })));
  fireEvent.change(source(), { target: { value: old.object_id } });
  await screen.findByText(/No routes reported/);
  expect(calls.mock.calls.map(([url]) => urlOf(url))).toContain(`${root}/old%2Fretained-0000001/connectivity`);
  fireEvent.change(source(), { target: { value: 'obj_if' } });
  await table();
  await act(async () => release(new Response(JSON.stringify({ ...snapshot, routes: { evidence, value: [] } }))));
  expect(screen.getByRole('table', { name: 'Recorded routes' })).toHaveTextContent('tun1');
  expect(calls.mock.calls.filter(([url]) => urlOf(url) === stored)).toHaveLength(2);
});

it('keeps installed defaults outside the visible page and a family gap alongside available routes', async () => {
  const routes = {
    evidence: { ...evidence, completeness: 'partial', gaps: ['ipv6 routes inventory unavailable'] },
    value: [
      ...Array.from({ length: 50 }, (_, i) => ({ family: 'ipv4', table: 'main', destination: `192.0.2.${i}/32`, metric: i })),
      { family: 'ipv4', table: 'main', destination: 'default', metric: 300, nexthops: [{ interface: 'ppp9' }] },
    ],
  };
  open({ [stored]: { ...snapshot, routes } });
  expect(await table()).not.toHaveTextContent('ppp9');
  expect(defaults()).toHaveTextContent('ppp9');
  expect(screen.getByText('ipv6 routes inventory unavailable')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  expect(await table()).toHaveTextContent('ppp9');
  fireEvent.click(screen.getByRole('button', { name: 'IPv6' }));
  expect(defaults()).toHaveTextContent('Default path unknown');
  expect(screen.getByText('No matching recorded routes · coverage incomplete.')).toBeVisible();
  expect(screen.queryByText(/No routes match this family/)).toBeNull();
  expect(screen.getByText('ipv6 routes inventory unavailable')).toBeVisible();
});

it('clears evidence on refusal, including a retry, and drops the source list on inventory access loss', async () => {
  const calls = open();
  await table();
  calls.mockResolvedValueOnce(new Response(null, { status: 403 }));
  fireEvent.click(reread());
  expect(await screen.findByRole('alert')).toHaveTextContent('Access lost');
  expect(screen.queryByRole('table')).toBeNull();
  expect(policy()).not.toHaveTextContent('fwmark');
  fireEvent.click(reread());
  expect(screen.queryByRole('table')).toBeNull();
  await table();
  stubBackend({ [root]: new Response(null, { status: 403 }), [stored]: snapshot });
  act(refreshAll);
  expect(await screen.findByRole('alert')).toHaveTextContent('Network access lost');
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByLabelText('Interface record')).toBeNull();
  stubBackend({ [root]: new Response(null, { status: 500 }) });
  fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
  await screen.findByText(/Stored interface read failed/);
  expect(screen.queryByLabelText('Interface record')).toBeNull();
  expect(vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url))).toEqual([root]);
  stubBackend({ [root]: list, [stored]: snapshot });
  fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
  expect(await table()).toHaveTextContent('tun1');
  expect(source()).toHaveValue('obj_if');
});
