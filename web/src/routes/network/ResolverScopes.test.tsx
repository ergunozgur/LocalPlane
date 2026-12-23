import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectivitySnapshot } from '@/api/types';
import { stubBackend } from '@/test/backend';
import { CONNECTIVITY } from '@/test/connectivity';
import { ConnectivitySnapshotView } from './ConnectivitySnapshotView';
import { InterfaceDetail } from './InterfaceDetail';
import { explainScopes, isUnicastName } from './compareResolverScopes';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const link = {
  interface: 'eth0', servers: ['192.0.2.53'], domains: null,
  routing_domains: [{ name: 'corp.example', route_only: true }],
  current_server: '192.0.2.53', dns_default_route: false,
};
// The collector emits one link, null string lists and structured routing domains.
const recorded = {
  global_servers: ['192.0.2.54'], global_domains: null,
  global_routing_domains: [{ name: '.', route_only: true }],
  current_server: '192.0.2.53', current_server_ifindex: 2, links: [link],
};
const snapshot: ConnectivitySnapshot = {
  ...CONNECTIVITY,
  resolver: { evidence: { ...CONNECTIVITY.resolver.evidence, source: 'systemd-resolved' }, value: recorded },
};
const target = 'x.corp.example.';
const path = '/network/obj_if?tab=connectivity';
const comparison = 'Recorded DNS scope comparison';

function Location() {
  const { pathname, search, hash } = useLocation();
  return <span data-testid="location">{pathname}{search}{hash}</span>;
}

it('compares in the interface workspace without a request, navigation, persistence or diagnostic target change', async () => {
  const endpoint = '/api/v1/network/interfaces/obj_if/connectivity';
  stubBackend({ [endpoint]: snapshot, [`${endpoint}/observations/refresh`]: snapshot });
  render(<MemoryRouter initialEntries={[path]}>
    <Location />
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const resolver = within(await screen.findByRole('region', { name: 'Resolver evidence' }));
  const input = resolver.getByLabelText('Absolute DNS name');
  expect(input).toHaveAttribute('autocomplete', 'off');
  expect(input).toHaveAttribute('spellcheck', 'false');
  expect(input).not.toHaveAttribute('name');
  const fetch = vi.mocked(globalThis.fetch);
  const requests = fetch.mock.calls.length;
  const save = vi.spyOn(Storage.prototype, 'setItem');
  const logs = (['log', 'info', 'debug', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method));
  const user = userEvent.setup();
  await user.type(input, 'private.corp.example.');
  expect(resolver.queryByRole('table', { name: comparison })).toBeNull();
  await user.keyboard('{Enter}');
  const table = resolver.getByRole('table', { name: comparison });
  expect(table).toHaveTextContent(/eth0~corp.example · route-only · 2 labels192.0.2.53Best recorded match/);
  expect(table).toHaveTextContent(/Global~\. · route-only · 0 labels192.0.2.54Less specific/);
  expect(resolver.getByText(/Partial coverage/)).toHaveTextContent(/selected link in sequence. Other links could tie/);
  expect(resolver.getByText(/freshness stale/)).toHaveTextContent('2026-11-09T12:00:00Z');
  expect(screen.getByLabelText('Authorized DNS name')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Resolve name' })).toBeDisabled();
  expect(screen.getByTestId('location')).toHaveTextContent(path);
  expect(within(table).queryByRole('link')).toBeNull();
  await user.keyboard('{Backspace}');
  expect(table).not.toBeInTheDocument();
  await user.click(resolver.getByRole('button', { name: 'Compare scopes' }));
  expect(resolver.getByRole('alert')).toHaveTextContent(/final dot/);
  await user.click(resolver.getByRole('button', { name: 'Clear' }));
  expect(input).toHaveValue('');
  expect(resolver.queryByRole('alert')).toBeNull();
  fireEvent.change(input, { target: { value: 'private.corp.example.' } });
  await user.click(resolver.getByRole('button', { name: 'Compare scopes' }));
  expect(resolver.getByRole('table', { name: comparison })).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledTimes(requests);
  await user.click(screen.getByRole('button', { name: 'Observe connectivity' }));
  await waitFor(() => expect(resolver.getByLabelText('Absolute DNS name')).toHaveValue(''));
  expect(resolver.queryByRole('table', { name: comparison })).toBeNull();
  expect(fetch.mock.calls[requests]).toMatchObject({ 0: `${endpoint}/observations/refresh`, 1: { method: 'POST' } });
  expect(fetch.mock.calls[requests + 1]).toMatchObject({ 0: endpoint, 1: { method: 'GET' } });
  expect(JSON.stringify(fetch.mock.calls)).not.toContain('private.corp');
  expect(save).not.toHaveBeenCalled();
  for (const log of logs) expect(log.mock.calls.flat().join(' ')).not.toContain('private.corp');
});

function view(data = snapshot) {
  return <MemoryRouter><ConnectivitySnapshotView snapshot={data} readAt={new Date('2026-11-10T12:00:00Z')} /></MemoryRouter>;
}
function compare(name: string) {
  fireEvent.change(screen.getByLabelText('Absolute DNS name'), { target: { value: name } });
  fireEvent.submit(screen.getByRole('form', { name: 'Offline DNS routing' }));
  return screen.getByRole('table', { name: comparison });
}

it('shows both equally specific links over root, clears on scope changes and never merges observations', () => {
  const pair = { ...recorded, links: [link, { ...link, interface: 'vpn0', servers: ['2001:db8::53'] }] };
  const { rerender } = render(view({ ...snapshot, resolver: { ...snapshot.resolver, value: pair } }));
  const table = compare('X.Corp.EXAMPLE.');
  expect(within(table).getAllByText('Tied best match')).toHaveLength(2);
  expect(table).toHaveTextContent(/vpn0~corp.example.*2001:db8::53/);
  expect(table).toHaveTextContent('Less specific');
  rerender(view());
  expect(screen.getByLabelText('Absolute DNS name')).toHaveValue('');
  expect(table).not.toBeInTheDocument();
  expect(compare(target)).not.toHaveTextContent(/vpn0|Tied/);
  expect(screen.getByText(/Partial coverage/)).toBeInTheDocument();
  rerender(view({ ...snapshot, object_id: 'obj_other' }));
  expect(screen.getByLabelText('Absolute DNS name')).toHaveValue('');
  expect(screen.queryByRole('table', { name: comparison })).toBeNull();
});

it('keeps global search domains, exact names and less specific domains in one comparison per scope', () => {
  const value = { ...recorded, global_routing_domains: [
    { name: 'example', route_only: true }, { name: 'CORP.example.', route_only: false },
  ] };
  render(view({ ...snapshot, resolver: { ...snapshot.resolver, value } }));
  const table = compare('corp.example.');
  expect(table).toHaveTextContent('CORP.example. · search · 2 labels');
  expect(table).toHaveTextContent('~example · route-only · 1 label');
  expect(within(table).getAllByText('Tied best match')).toHaveLength(2);
});

it('does not confuse a partial label with a suffix or root with default routing', () => {
  const result = explainScopes({ ...recorded, links: [{ ...link, dns_default_route: true }] }, 'notcorp.example.')!;
  expect(result.best).toBe(0);
  expect(result.fallback).toBe(false);
  expect(result.rows.map((row) => row.reason)).toEqual(['Best recorded match', 'No recorded match']);
  expect(result.rows[1]!.matches).toHaveLength(0);
  expect(explainScopes({ ...recorded, links: [{ ...link, routing_domains: null, domains: ['~corp.example.'] }] }, target)?.best).toBe(2);
  expect(explainScopes({ ...recorded, links: [{ ...link, routing_domains: [], domains: ['~corp.example.'] }] }, target)?.best).toBe(0);
});

it('separates global fallback and DNS default routes, including false, missing and serverless links', () => {
  const value = { ...recorded, global_routing_domains: [], links: [
    link, { ...link, interface: 'vpn0', dns_default_route: true },
    { ...link, interface: 'vpn1', dns_default_route: null },
    { ...link, interface: 'vpn2', dns_default_route: true, servers: [] },
  ] };
  const result = explainScopes(value, 'notcorp.example.')!;
  expect(result.rows.map((row) => row.reason)).toEqual([
    'Global fallback candidate', 'Not a DNS default route', 'DNS default-route candidate',
    'DNS default route unknown', 'No servers reported',
  ]);
});

it('does not count missing or empty server lists, duplicate domains or current server as extra candidates', () => {
  const result = explainScopes({ ...recorded, links: [
    { ...link, servers: null }, { ...link, interface: 'vpn0', servers: [] },
    { ...link, interface: 'vpn1', routing_domains: [...link.routing_domains, ...link.routing_domains] },
  ] }, target)!;
  expect(result.tied).toBe(false);
  expect(result.rows.map((row) => row.reason)).toEqual([
    'Less specific', 'Servers unknown', 'No servers reported', 'Best recorded match',
  ]);
});

it('retains the more specific rule when only a broader match has recorded servers', () => {
  const value = { ...recorded, links: [{ ...link, servers: null }] };
  render(view({ ...snapshot, resolver: { ...snapshot.resolver, value } }));
  const table = compare(target);
  expect(table).toHaveTextContent(/eth0~corp.example · route-only · 2 labelsUnknownMore specific · servers unknown/);
  expect(table).toHaveTextContent('Best recorded match');
  expect(table).not.toHaveTextContent('192.0.2.53');
});

it('does not infer fallback from an unread domain list, missing links, malformed domains or absent server evidence', () => {
  for (const links of [null, [], [{ ...link, routing_domains: null }], [{ ...link, servers: null }],
    [{ ...link, routing_domains: [{ name: 'bad..suffix' }] }]]) {
    const result = explainScopes({ ...recorded, global_routing_domains: [], links }, target)!;
    expect(result.best).toBe(-1);
    expect(result.fallback).toBe(false);
    expect(result.rows[0]!.reason).toBe('Fallback unknown');
  }
});

it('keeps missing resolver evidence and access failures separate from profile, applied and stub data', () => {
  const denied = { ...snapshot.resolver.evidence, status: 'unavailable' as const, gaps: ['Resolver access denied'] };
  const { rerender } = render(view({ ...snapshot, resolver: { evidence: denied, value: null } }));
  expect(screen.getByText('Resolver access denied')).toBeInTheDocument();
  expect(screen.queryByLabelText('Absolute DNS name')).toBeNull();
  rerender(view({ ...snapshot, resolver: { ...snapshot.resolver, value: { current_server: '192.0.2.53' } } }));
  const table = compare('nas.example.internal.');
  expect(table).toHaveTextContent('Servers unknown');
  expect(table).toHaveTextContent('Some domains unknown');
  expect(table).not.toHaveTextContent(/192\.0\.2|127\.0\.0|candidate/);
  expect(screen.getByText(/Link coverage unknown/)).toBeInTheDocument();
});

it('requires a bounded absolute host name without search expansion or special resolution', () => {
  for (const invalid of ['', '.', 'host.', 'corp.example', 'corp..example.', 'corp.example..', ' test.example.',
    '192.0.2.1.', '::1.', 'printer.local.', 'foo.localhost.', 'localhost.localdomain.', 'x.onion.',
    '1.0.0.127.in-addr.arpa.', 'x.ip6.arpa.', '_gateway.', 'café.example.', 'https://x.example.',
    '-x.example.', 'x-.example.', `${'a'.repeat(64)}.example.`, `${'a'.repeat(63)}.`.repeat(4)]) {
    expect(isUnicastName(invalid), invalid).toBe(false);
  }
  expect(isUnicastName(`${'a'.repeat(63)}.example.`)).toBe(true);
  const prefix = `${'a'.repeat(63)}.`.repeat(3);
  expect(isUnicastName(`${prefix}${'a'.repeat(61)}.`)).toBe(true);
  expect(isUnicastName(`${prefix}${'a'.repeat(62)}.`)).toBe(false);
});
