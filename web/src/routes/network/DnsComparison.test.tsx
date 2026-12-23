import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import type { DnsResult, ManagementPath, NetworkInterface } from '@/api/types';
import { BACKEND, stubBackend } from '@/test/backend';
import { CONNECTIVITY, DNS } from '@/test/connectivity';
import { compareDnsAnswers } from './compareDnsAnswers';
import { ConnectivityWorkspace } from './ConnectivityWorkspace';
import { InterfaceDetail } from './InterfaceDetail';
import { useConnectivity } from './useConnectivity';

const first = { ...DNS, truncated: false };
const second = { ...first, answers: ['192.0.2.21', '192.0.2.22'],
  started_at: '2026-11-09T12:02:00Z', ended_at: '2026-11-09T12:02:01Z' };
const path = '/network/obj_if?tab=connectivity';
const management = { ...BACKEND['/api/v1/management-path'] as ManagementPath, host_id: 'fixture-host' };
const iface = BACKEND['/api/v1/network/interfaces/obj_if'] as NetworkInterface;
const comparison = () => screen.queryByRole('region', { name: 'DNS answer comparison' });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('ignores order, duplicates and IPv6 spelling without losing real changes', () => {
  const aaaa: DnsResult = { ...first, record_type: 'AAAA', answers: ['2001:db8::a', '::1'] };
  expect(compareDnsAnswers(aaaa, { ...aaaa, answers: ['::1', '2001:0DB8::A', '::1'] }))
    .toEqual({ added: [], removed: [], unchanged: ['2001:db8::a', '::1'] });
  expect(compareDnsAnswers(first, second)).toEqual({ added: ['192.0.2.22'], removed: ['192.0.2.20'], unchanged: ['192.0.2.21'] });
});

it.each([
  { record_type: 'AAAA' }, { name: 'other.example.' }, { vantage: 'other namespace' },
  { vantage: null }, { truncated: true }, { truncated: null }, { answers: null },
  { answers: ['::1'] }, { answers: [] }, { started_at: null },
] satisfies Partial<DnsResult>[])('withholds both directions for incomplete or mismatched evidence %j', change => {
  const other = { ...second, ...change };
  expect(compareDnsAnswers(first, other)).toEqual({ reason: expect.any(String) });
  expect(compareDnsAnswers(other, first)).toEqual({ reason: expect.any(String) });
});

function Location() {
  const { pathname, search, hash } = useLocation();
  return <span data-testid="location">{pathname}{search}{hash}</span>;
}

it('keeps offline names local and sends only requested policy lookups across radio tab changes', async () => {
  const endpoint = '/api/v1/network/interfaces/obj_if';
  const resolver = CONNECTIVITY.resolver;
  stubBackend({
    '/api/v1/management-path': management,
    [endpoint]: { ...iface, interface_kind: 'wwan', link: { ...iface.link, device_path: 'usb/2-5:1.9' } },
    [`${endpoint}/connectivity`]: { ...CONNECTIVITY,
      resolver: { ...resolver, evidence: { ...resolver.evidence, source: 'systemd-resolved' } } },
    [`${endpoint}/connectivity/diagnostics`]: first,
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={[`${path}&keep=a%2Bb`]}><Location />
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const offline = 'private.example.internal.';
  fireEvent.change(await screen.findByLabelText('Absolute DNS name'), { target: { value: offline } });
  await user.click(screen.getByRole('button', { name: 'Compare scopes' }));
  expect(screen.getByRole('table', { name: 'Recorded DNS scope comparison' })).toBeVisible();
  const resolve = screen.getByRole('button', { name: 'Resolve name' });
  expect(resolve).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Authorized DNS name'), DNS.name);
  const calls = vi.mocked(fetch).mock.calls;
  const posts = () => calls.filter(([, init]) => init?.method === 'POST');
  expect(posts()).toHaveLength(0);
  await user.click(resolve);
  await user.click(resolve);
  expect(await screen.findByRole('table', { name: 'DNS request evidence' })).toBeVisible();
  const before = calls.length;
  await user.click(screen.getByRole('tab', { name: 'Modem' }));
  expect(screen.getByRole('button', { name: 'Read modem' })).toBeEnabled();
  await user.click(screen.getByRole('tab', { name: 'Connectivity' }));
  expect(comparison()).toBeNull();
  expect(screen.getByLabelText('Absolute DNS name')).toHaveValue('');
  expect(screen.getByTestId('location')).toHaveTextContent(`${path}&keep=a%2Bb`);
  expect(calls).toHaveLength(before);
  expect(JSON.stringify(calls)).not.toContain(offline);
  const request = [`${endpoint}/connectivity/diagnostics`, expect.objectContaining({
    body: JSON.stringify({ kind: 'dns', name: DNS.name, record_type: 'A', policy_digest: CONNECTIVITY.policy.digest }),
  })];
  expect(posts()).toEqual([request, request]);
});

it('compares only explicit requests in the interface tab; clear and navigation never fetch or revive pending replies', async () => {
  stubBackend({ '/api/v1/management-path': management, '/api/v1/network/interfaces/obj_if/connectivity': CONNECTIVITY });
  const lookup = vi.spyOn(endpoints, 'connectivityDiagnostic').mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={[path]}><Location />
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const form = within(await screen.findByRole('form', { name: 'Authorized DNS lookup' }));
  const resolve = form.getByRole('button', { name: 'Resolve name' });
  const calls = vi.mocked(fetch).mock.calls.length;
  const save = vi.spyOn(Storage.prototype, 'setItem');
  await user.selectOptions(form.getByLabelText('Authorized DNS name'), DNS.name);
  expect(lookup).not.toHaveBeenCalled();
  await user.click(resolve);
  expect(comparison()).toHaveTextContent('First request');
  await user.click(resolve);
  const table = screen.getByRole('table', { name: 'DNS request evidence' });
  expect(table).toHaveTextContent('fixture agent');
  expect(table).toHaveTextContent(first.started_at!);
  expect(table).toHaveTextContent(second.ended_at);
  expect(comparison()).toHaveTextContent('Added192.0.2.22Removed192.0.2.20Unchanged192.0.2.21');
  expect(comparison()).toHaveTextContent(/may be cached/);
  expect(screen.getByTestId('location')).toHaveTextContent(path);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenCalledWith('obj_if', { kind: 'dns', name: DNS.name, record_type: 'A', policy_digest: CONNECTIVITY.policy.digest });
  await user.click(screen.getByRole('button', { name: 'Clear DNS results' }));
  expect(comparison()).toBeNull();
  expect(screen.queryByText('DNS lookup · resolved')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(2);
  let finish!: (value: DnsResult) => void;
  lookup.mockReturnValueOnce(new Promise<DnsResult>(done => { finish = done; }));
  await user.click(resolve);
  await user.click(screen.getByRole('tab', { name: /Addressing/ }));
  await user.click(screen.getByRole('tab', { name: 'Connectivity' }));
  await act(async () => finish(first));
  expect(comparison()).toBeNull();
  expect(screen.queryByText('DNS lookup · resolved')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(save).not.toHaveBeenCalled();
});

function Harness({ host = management.host_id, generation = 'obs_1' }) {
  const controller = useConnectivity('obj_if');
  return <MemoryRouter><ConnectivityWorkspace controller={controller}
    iface={{ ...iface, observation: { ...iface.observation!, observation_id: generation } }}
    managementPath={{ status: 'success', data: { ...management, host_id: host }, fetchedAt: new Date(), refreshing: false }}
    protection={{ status: 'idle' }} /></MemoryRouter>;
}

async function setup() {
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue(CONNECTIVITY);
  const lookup = vi.spyOn(endpoints, 'connectivityDiagnostic').mockResolvedValue(first);
  const view = render(<Harness />);
  await screen.findByRole('option', { name: DNS.name });
  fireEvent.change(screen.getByLabelText('Authorized DNS name'), { target: { value: DNS.name } });
  const submit = () => fireEvent.submit(screen.getByRole('form', { name: 'Authorized DNS lookup' }));
  submit();
  await screen.findByText(/First request · resolved/);
  return { ...view, lookup, submit };
}

it('keeps standalone DNS diagnostics without attributing them to the management host when stored host evidence is missing', async () => {
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue({
    ...CONNECTIVITY, resolver: { ...CONNECTIVITY.resolver, evidence: { ...CONNECTIVITY.resolver.evidence, host_id: null } },
  });
  const lookup = vi.spyOn(endpoints, 'connectivityDiagnostic').mockResolvedValue(first);
  render(<Harness host="another-host" />);
  await screen.findByRole('option', { name: DNS.name });
  fireEvent.change(screen.getByLabelText('Authorized DNS name'), { target: { value: DNS.name } });
  const form = screen.getByRole('form', { name: 'Authorized DNS lookup' });
  expect(form).toHaveTextContent('Comparison needs host evidence');
  await act(async () => { fireEvent.submit(form); });
  await act(async () => { fireEvent.submit(form); });
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(screen.getByText('DNS lookup · resolved')).toBeInTheDocument();
  expect(comparison()).toBeNull();
});

it('discards a pending second DNS response on clear and starts the next pair from scratch', async () => {
  const { lookup, submit } = await setup();
  let finish!: (value: DnsResult) => void;
  lookup.mockReturnValueOnce(new Promise<DnsResult>(done => { finish = done; }));
  submit();
  fireEvent.click(screen.getByRole('button', { name: 'Clear DNS results' }));
  await act(async () => finish(second));
  expect(comparison()).toBeNull();
  expect(screen.queryByText('DNS lookup · resolved')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(2);
  await act(async () => { submit(); });
  expect(comparison()).toHaveTextContent('First request');
});

it('compares recorded negative outcomes and missing coverage without treating them as address loss', async () => {
  const { lookup, submit } = await setup();
  for (const outcome of ['no_data', 'not_found', 'refused', 'unavailable'] as const) {
    lookup.mockResolvedValueOnce({ ...second, outcome, answers: null, truncated: null,
      detail: `Result: ${outcome}`, ...(outcome === 'unavailable' ? { started_at: null, ended_at: null, vantage: null } : {}) });
    await act(async () => { submit(); });
    const table = screen.getByRole('table', { name: 'DNS request evidence' });
    expect(table).toHaveTextContent(outcome.replaceAll('_', ' '));
    expect(table).toHaveTextContent(`Result: ${outcome}`);
    expect(comparison()).toHaveTextContent('Both requests must resolve');
    expect(comparison()).not.toHaveTextContent('Same address set');
    expect(comparison()).not.toHaveTextContent('Removed');
  }
  lookup.mockResolvedValueOnce(DNS);
  await act(async () => { submit(); });
  expect(comparison()).toHaveTextContent('Truncated answers');
  expect(comparison()).not.toHaveTextContent('Removed');
  lookup.mockResolvedValueOnce({ ...first, outcome: 'policy_mismatch', answers: null });
  await act(async () => { submit(); });
  expect(comparison()).toBeNull();
  expect(screen.getByRole('button', { name: 'Resolve name' })).toBeDisabled();
});

it('breaks the pair on scope, policy and target changes, discards late results, and drops evidence on access loss', async () => {
  const { lookup, submit, rerender } = await setup();
  rerender(<Harness generation="obs_2" />);
  expect(comparison()).toBeNull();
  await act(async () => { submit(); });
  expect(comparison()).toHaveTextContent('First request');
  rerender(<Harness host="other" generation="obs_2" />);
  expect(comparison()).toBeNull();
  rerender(<Harness />);
  expect(comparison()).toBeNull();
  await act(async () => { submit(); });
  vi.mocked(endpoints.connectivity).mockResolvedValue({ ...CONNECTIVITY, policy: { ...CONNECTIVITY.policy, digest: 'c'.repeat(64) } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Re-read stored evidence' })); });
  expect(comparison()).toBeNull();
  let finish!: (value: DnsResult) => void;
  lookup.mockReturnValueOnce(new Promise<DnsResult>(done => { finish = done; }));
  submit();
  const type = screen.getByLabelText('DNS record type');
  fireEvent.change(type, { target: { value: 'AAAA' } });
  fireEvent.change(type, { target: { value: 'A' } });
  await act(async () => finish(second));
  expect(comparison()).toBeNull();
  await act(async () => { submit(); });
  expect(comparison()).toHaveTextContent('First request');
  lookup.mockRejectedValueOnce(new ApiError({ kind: 'backend', status: 403, path: '/fixture', message: 'Forbidden' }));
  await act(async () => { submit(); });
  expect(comparison()).toBeNull();
  expect(screen.queryByText('DNS lookup · resolved')).toBeNull();
  expect(screen.getByRole('button', { name: 'Resolve name' })).toBeDisabled();
});
