import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import type { ConnectivitySnapshot, NetworkInterface, ProfileFields, ProfilePlan } from '@/api/types';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend } from '@/test/backend';
import { CONNECTIVITY, ROUTE, TCP } from '@/test/connectivity';
import { InterfaceDetail } from './InterfaceDetail';
import { NetworkProfileEditor } from './NetworkProfileEditor';

const iface = BACKEND['/api/v1/network/interfaces/obj_if'] as NetworkInterface;
const saved: ProfileFields = { method: 'auto', addresses: [], dns_servers: [], ignore_auto_dns: false, route_metric: -1, routes: [] };
const digest = 'a'.repeat(64);
const uuid = iface.ownership.configured_by!.owner.instance!;
const evidence = { ...CONNECTIVITY.profile.evidence, provider_version: '1.46.0', source: 'NetworkManager' };
const expires = new Date(Date.now() + 60000).toISOString();
const snapshot: ConnectivitySnapshot = {
  ...CONNECTIVITY,
  profile: { evidence, value: {
    provider: 'NetworkManager', name: 'LAN', uuid, version: '22', device_identity: '/device/1', device_ifindex: 4,
    bound_interface: iface.name, state: 'saved', addresses: [],
  } },
  applied: { evidence, value: { provider: 'NetworkManager', bound_interface: iface.name, version: '9', uuid } },
  profile_editor: { digest, observation_id: 'obs_1', expires_at: expires, families: [
    { family: 'ipv4', saved, addresses_editable: true, routes_editable: true, dns_editable: true, never_default: null },
    { family: 'ipv6', saved: { method: 'manual', addresses: ['2001:db8::4/64'] }, addresses_editable: true, routes_editable: false, dns_editable: false, never_default: null },
  ] },
};
const view = (s = snapshot, selected = iface) => <NetworkProfileEditor iface={selected} snapshot={s} blocked={false} />;
const diff: ProfilePlan = {
  digest, family: 'ipv4', before: saved, after: { ...saved, method: 'manual', addresses: ['192.0.2.3/24'],
    gateway: '192.0.2.1', route_metric: 100, ignore_auto_dns: true, dns_servers: ['192.0.2.53'] },
  execution: 'unavailable', changed: ['method', 'addresses', 'gateway', 'route_metric', 'ignore_auto_dns', 'dns_servers'],
  expires_at: expires, impacts: ['Access could be interrupted.'],
};
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('opens Configure from Overview, discards, previews one change and reaches the separate guarded controls', async () => {
  const user = userEvent.setup();
  stubBackend();
  const read = vi.spyOn(endpoints, 'connectivity').mockResolvedValue(snapshot);
  const preview = vi.spyOn(endpoints, 'previewNetworkProfile').mockResolvedValue({
    ...diff, changed: ['dns_servers'], after: { ...saved, dns_servers: ['192.0.2.53'] },
  });
  function Detail() {
    const navigate = useNavigate();
    return <><InterfaceDetail /><button onClick={() => navigate(-1)}>Browser Back</button></>;
  }
  render(<MemoryRouter initialEntries={['/network/obj_if?filter=lan']}>
    <Routes><Route path="/network/:objectId" element={<Detail />} /></Routes>
  </MemoryRouter>);
  const overview = await screen.findByRole('tab', { name: 'Overview' });
  screen.getByRole('link', { name: 'Configure' }).focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('tab', { name: 'Configure' })).toHaveFocus();
  const form = within(await screen.findByRole('form', { name: 'IPv4 profile' }));
  const panel = screen.getByRole('tabpanel', { name: 'Configure' });
  expect(Array.from(panel.querySelectorAll('h3'), h => h.textContent)).toEqual(['Link settings', 'IP configuration']);
  expect(panel.querySelector('section section')).toBeNull();
  expect(form.getByRole('heading', { name: 'IP method' })).toBeVisible();
  expect(form.getByRole('heading', { name: 'DNS' })).toBeVisible();
  expect(within(panel).queryByRole('button', { name: /apply/i })).toBeNull();
  const submit = form.getByRole('button', { name: 'Preview IPv4 changes' });
  expect(submit).toBeDisabled();
  await user.click(form.getByText('Additional static addresses'));
  await user.type(form.getByLabelText(/^Static addresses/), '192.0.2.2/24');
  expect(form.getByLabelText(/^Static addresses/)).toHaveValue('192.0.2.2/24');
  await user.clear(form.getByLabelText(/^Static addresses/));
  expect(form.getByLabelText(/^Static addresses/)).toHaveFocus();
  expect(form.getByLabelText(/^Static addresses/)).toBeVisible();
  await user.type(form.getByLabelText(/^Static addresses/), '192.0.2.2/24');
  expect(form.getByText('Was · Empty list')).toBeVisible();
  form.getByText('Discard draft').focus();
  await user.keyboard('{Enter}');
  expect(screen.getByText(/^IPv4 · /).closest('summary')).toHaveFocus();
  expect(form.getByLabelText(/^Static addresses/)).toHaveValue('');
  expect(submit).toBeDisabled();
  expect(preview).not.toHaveBeenCalled();
  // Browser history changes without first focusing an in-page button.
  fireEvent.click(screen.getByRole('button', { name: 'Browser Back' }));
  expect(overview).toHaveFocus();
  await user.keyboard('{ArrowRight}');
  expect(screen.getByRole('tab', { name: 'Configure' })).toHaveFocus();
  const reopened = within(screen.getByRole('form', { name: 'IPv4 profile' }));
  await user.type(reopened.getByLabelText(/^Configured DNS/), '192.0.2.53');
  await user.click(reopened.getByRole('button', { name: 'Preview IPv4 changes' }));
  expect(preview).toHaveBeenCalledWith('obj_if', { digest, family: 'ipv4', changes: { dns_servers: ['192.0.2.53'] } });
  expect(await reopened.findByRole('status')).toHaveTextContent('Not saved or applied');
  await user.click(screen.getByRole('link', { name: /Connectivity · evidence/ }));
  const configure = screen.getByRole('link', { name: /Configure · network profile/ });
  expect(configure).toHaveAttribute('href', '/network/obj_if?filter=lan&tab=configure');
  await user.click(configure);
  expect(screen.getAllByLabelText(/^Configured DNS/)[0]).toHaveValue('');
  await user.click(screen.getByRole('link', { name: /MTU controls/ }));
  expect(await screen.findByRole('heading', { name: 'Reconcile MTU' })).toBeVisible();
  expect(read).toHaveBeenCalledTimes(1);
  expect(preview).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it.each([401, 403])('removes all profile drafts on a %i preview refusal and requires a fresh read even after tab return', async status => {
  stubBackend();
  vi.spyOn(endpoints, 'connectivity').mockResolvedValue(snapshot);
  vi.spyOn(endpoints, 'previewNetworkProfile').mockRejectedValue(new ApiError({
    kind: 'backend', path: '/preview', status, message: 'Refused',
  }));
  render(<MemoryRouter initialEntries={['/network/obj_if?tab=configure']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const form = within(await screen.findByRole('form', { name: 'IPv4 profile' }));
  fireEvent.change(form.getByLabelText(/^Configured DNS/), { target: { value: '192.0.2.53' } });
  await userEvent.click(form.getByText('Preview IPv4 changes'));
  expect(await screen.findByText(/Access lost/)).toBeVisible();
  await userEvent.click(screen.getByRole('tab', { name: 'Overview' }));
  await userEvent.click(screen.getByRole('tab', { name: 'Configure' }));
  expect(screen.queryByLabelText('Gateway')).toBeNull();
  await userEvent.click(screen.getByText('Re-read stored evidence'));
  expect((await screen.findAllByLabelText(/^Configured DNS/))[0]).toHaveValue('');
});

it('does not let an obsolete preview refusal discard the next read’s draft', async () => {
  stubBackend();
  vi.spyOn(endpoints, 'connectivity').mockResolvedValueOnce(snapshot).mockResolvedValue({
    ...snapshot, profile_editor: { ...snapshot.profile_editor!, digest: 'c'.repeat(64) },
  });
  let reject!: (error: ApiError) => void;
  const pending = new Promise<ProfilePlan>((_, fail) => { reject = fail; });
  vi.spyOn(endpoints, 'previewNetworkProfile').mockReturnValue(pending);
  render(<MemoryRouter initialEntries={['/network/obj_if?tab=configure']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const earlier = within(await screen.findByRole('form', { name: 'IPv4 profile' }));
  fireEvent.change(earlier.getByLabelText(/^Configured DNS/), { target: { value: '192.0.2.53' } });
  await userEvent.click(earlier.getByText('Preview IPv4 changes'));
  expect(earlier.getByLabelText(/^Configured DNS/)).toBeDisabled();
  await userEvent.click(screen.getByText('Re-read stored evidence'));
  const next = within(await screen.findByRole('form', { name: 'IPv4 profile' }));
  fireEvent.change(next.getByLabelText(/^Configured DNS/), { target: { value: '192.0.2.54' } });
  await act(async () => reject(new ApiError({ kind: 'backend', path: '/preview', status: 409,
    code: 'stale_profile_evidence', message: 'Expired' })));
  expect(next.getByLabelText(/^Configured DNS/)).toBeVisible();
  expect(next.getByLabelText(/^Configured DNS/)).toHaveValue('192.0.2.54');
});

it('cannot recover refused evidence from a failed concurrent reread', async () => {
  stubBackend();
  let deny!: (error: ApiError) => void;
  let failRead!: (error: Error) => void;
  vi.spyOn(endpoints, 'connectivity').mockResolvedValueOnce(snapshot)
    .mockReturnValueOnce(new Promise((_, fail) => { failRead = fail; }));
  vi.spyOn(endpoints, 'previewNetworkProfile').mockReturnValue(new Promise((_, fail) => { deny = fail; }));
  render(<MemoryRouter initialEntries={['/network/obj_if?tab=configure']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const form = within(await screen.findByRole('form', { name: 'IPv4 profile' }));
  fireEvent.change(form.getByLabelText(/^Configured DNS/), { target: { value: '192.0.2.53' } });
  await userEvent.click(form.getByText('Preview IPv4 changes'));
  await userEvent.click(screen.getByText('Re-read stored evidence'));
  await act(async () => deny(new ApiError({ kind: 'backend', path: '/preview', status: 403, message: 'Refused' })));
  await act(async () => failRead(new Error('Read failed')));
  await userEvent.click(screen.getByRole('tab', { name: 'Connectivity' }));
  expect(screen.getByText(/Stored read failed/)).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Profile configuration' })).toBeNull();
});

it.each(['observe', 'tcp'])('ignores a pending %s result after preview access is lost', async action => {
  stubBackend();
  const read = vi.spyOn(endpoints, 'connectivity').mockResolvedValue(snapshot);
  let deny!: (error: ApiError) => void;
  let finish!: () => void;
  const gate = new Promise<void>(done => { finish = done; });
  vi.spyOn(endpoints, 'observeConnectivity').mockImplementation(async () => { await gate; return snapshot; });
  vi.spyOn(endpoints, 'connectivityDiagnostic').mockImplementation(async () => { await gate; return TCP; });
  vi.spyOn(endpoints, 'previewNetworkProfile').mockReturnValue(new Promise((_, fail) => { deny = fail; }));
  render(<MemoryRouter initialEntries={['/network/obj_if?tab=configure']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  const form = within(await screen.findByRole('form', { name: 'IPv4 profile' }));
  fireEvent.change(form.getByLabelText(/^Configured DNS/), { target: { value: '192.0.2.53' } });
  await userEvent.click(form.getByText('Preview IPv4 changes'));
  await userEvent.click(screen.getByRole('tab', { name: 'Connectivity' }));
  if (action === 'tcp') {
    await userEvent.selectOptions(screen.getByLabelText('Configured TCP endpoint'), '[2001:db8::20]:443');
    await userEvent.click(screen.getByText('Check TCP endpoint'));
    expect(endpoints.connectivityDiagnostic).toHaveBeenCalledTimes(1);
  } else {
    await userEvent.click(screen.getByText('Observe connectivity'));
    expect(endpoints.observeConnectivity).toHaveBeenCalledTimes(1);
  }
  await act(async () => deny(new ApiError({ kind: 'backend', path: '/preview', status: 403, message: 'Refused' })));
  await act(async () => finish());
  expect(read).toHaveBeenCalledTimes(action === 'observe' ? 2 : 1);
  expect(screen.queryByText(`TCP handshake · ${TCP.outcome}`)).toBeNull();
  await userEvent.click(screen.getByRole('tab', { name: 'Configure' }));
  expect(screen.queryByRole('form')).toBeNull();
  expect(screen.getByText('Re-read stored evidence')).toBeEnabled();
});

it('forgets stored profile evidence when workspace access is refused even outside Configure', async () => {
  stubBackend();
  const read = vi.spyOn(endpoints, 'connectivity').mockResolvedValue(snapshot);
  render(<MemoryRouter initialEntries={['/network/obj_if?tab=configure']}>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
  await screen.findByRole('form', { name: 'IPv4 profile' });
  await userEvent.click(screen.getByRole('tab', { name: 'Overview' }));
  vi.spyOn(endpoints, 'interfaceProtection').mockRejectedValueOnce(new ApiError({
    kind: 'backend', path: '/protection', status: 403, message: 'Refused',
  }));
  await act(async () => refreshAll());
  await userEvent.click(screen.getByRole('tab', { name: 'Configure' }));
  expect(await screen.findByText(/Workspace access denied/)).toBeVisible();
  await userEvent.click(screen.getByRole('tab', { name: 'Connectivity' }));
  expect(screen.getByText('Observe connectivity')).toBeDisabled();
  expect(screen.getByText('Re-read stored evidence')).toBeDisabled();
  vi.spyOn(endpoints, 'connectivityRoute').mockResolvedValue(ROUTE);
  fireEvent.change(screen.getByLabelText('Numeric route destination'), { target: { value: '192.0.2.1' } });
  await userEvent.click(screen.getByText('Look up route'));
  expect(await screen.findByText('Route lookup · selected')).toBeVisible();
  await userEvent.click(screen.getByRole('tab', { name: 'Configure' }));
  await act(async () => refreshAll());
  expect(await screen.findByText(/Access lost/)).toBeVisible();
  expect(screen.queryByRole('form')).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByText('Re-read stored evidence'));
  expect(await screen.findByRole('form', { name: 'IPv4 profile' })).toBeVisible();
});

it('plans DHCP to static with gateway, metric and manual DNS, then invalidates on edit and conflicting refresh', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify(diff)));
  vi.stubGlobal('fetch', fetch);
  const openRun = vi.fn();
  const { rerender } = render(<NetworkProfileEditor iface={iface} snapshot={snapshot} blocked={false} openRun={openRun} />);
  expect(screen.getByText('192.0.2.20/24')).toBeInTheDocument();
  const form = within(screen.getByRole('form', { name: 'IPv4 profile' }));
  await user.selectOptions(form.getByLabelText('Addressing'), 'manual');
  const addresses = form.getByLabelText(/^Static addresses/);
  expect(addresses).toHaveValue('');
  expect(form.getByText('Was · Automatic (DHCP)')).toBeVisible();
  await user.type(addresses, '192.0.2.3/24');
  await user.type(form.getByLabelText('Gateway'), '192.0.2.1');
  await user.click(form.getByText(/^Advanced/));
  await user.clear(form.getByLabelText(/^Route metric/));
  await user.type(form.getByLabelText(/^Route metric/), '100');
  await user.selectOptions(form.getByLabelText('DNS source'), 'explicit');
  await user.type(form.getByLabelText(/^Configured DNS/), '192.0.2.53');
  await user.click(form.getByRole('button', { name: 'Preview IPv4 changes' }));
  expect(await form.findByRole('status')).toHaveTextContent('Empty list → 192.0.2.3/24');
  expect(form.getByRole('status')).toHaveTextContent('Access could be interrupted.');
  expect(form.getByRole('status')).toHaveTextContent('Not reported → 192.0.2.1');
  expect(form.getByRole('status')).toHaveTextContent('Automatic (−1) → 100');
  expect(form.getByRole('status')).toHaveTextContent('Allow when supplied → Ignore');
  expect(form.getByRole('status')).toHaveTextContent('Empty list → 192.0.2.53');
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, options] = fetch.mock.calls[0]!;
  expect(url).toBe('/api/v1/network/interfaces/obj_if/connectivity/profile/preview');
  fetch.mockResolvedValue(new Response(JSON.stringify({
    run_id: 'run_ipv4', object_id: iface.object_id, state: 'preview', change_id: null, plan_expires_at: expires,
  })));
  await user.click(form.getByRole('button', { name: 'Review IPv4 Apply' }));
  expect(openRun).toHaveBeenCalledWith('run_ipv4');
  expect(fetch.mock.calls[1]?.[0]).toBe('/api/v1/network/interfaces/obj_if/connectivity/profile/plan');
  expect(fetch.mock.calls[1]?.[1]?.body).toBe(options?.body);
  expect(options?.method).toBe('POST');
  expect(JSON.parse(options?.body as string)).toEqual({ digest, family: 'ipv4', changes: {
    method: 'manual', addresses: ['192.0.2.3/24'], gateway: '192.0.2.1', route_metric: 100,
    ignore_auto_dns: true, dns_servers: ['192.0.2.53'],
  } });
  await user.clear(form.getByLabelText('Gateway'));
  expect(form.queryByRole('status')).toBeNull();
  await user.click(form.getByText('Discard draft'));
  expect(form.getByLabelText('Addressing')).toHaveValue('auto');
  expect(form.getByLabelText(/^Static addresses/)).toHaveValue('');
  expect(screen.queryByRole('button', { name: /apply|save/i })).toBeNull();
  await user.click(form.getByText('Additional static addresses'));
  await user.type(form.getByLabelText(/^Static addresses/), '192.0.2.4/24');
  rerender(view({ ...snapshot, profile_editor: null, profile_blocker: 'Saved and applied IP settings differ.' }));
  expect(screen.getByText(/Saved and applied IP settings differ/)).toBeInTheDocument();
  expect(screen.queryByRole('form')).toBeNull();
  rerender(view());
  expect(screen.getAllByLabelText(/^Static addresses/)[0]).toHaveValue('');
});

it('sends explicit DNS mode separately from an empty list and keeps route metrics numeric', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({
    error: { code: 'invalid_profile_draft', message: 'Invalid next hop.' },
  }), { status: 422 }));
  vi.stubGlobal('fetch', fetch);
  render(view());
  const form = within(screen.getByRole('form', { name: 'IPv4 profile' }));
  await user.selectOptions(form.getByLabelText('DNS source'), 'explicit');
  await user.click(form.getByText(/^Advanced/));
  await user.click(form.getByText('Add static route'));
  await user.type(form.getByLabelText('Network / prefix'), '198.51.100.0/24');
  await user.type(form.getByLabelText('Metric (optional)'), '0');
  await user.click(form.getByText('Preview IPv4 changes'));
  expect(await form.findByRole('alert')).toHaveTextContent('Invalid next hop');
  expect(JSON.parse(fetch.mock.calls[0]![1]?.body as string).changes).toEqual({
    ignore_auto_dns: true, routes: [{ destination: '198.51.100.0/24', gateway: null, metric: 0 }],
  });
  await user.click(form.getByText('Remove route 1'));
  expect(form.queryByLabelText('Network / prefix')).toBeNull();
  await user.click(screen.getByText(/^IPv6 ·/));
  const v6 = within(screen.getByRole('form', { name: 'IPv6 profile' }));
  expect(v6.getByLabelText(/^Static addresses/)).toHaveValue('2001:db8::4/64');
  expect(v6.getByRole('option', { name: 'DHCPv6 only' })).toBeInTheDocument();
  expect(v6.queryByText('Add static route')).toBeNull();
});

it('invalidates both families on a stale rejection and supports explicitly empty unreported DNS', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(JSON.stringify(diff)))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: 'stale_profile_evidence', message: 'Stale' },
    }), { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  render(view({ ...snapshot, profile_editor: { ...snapshot.profile_editor!,
    families: snapshot.profile_editor!.families.map(f => ({ ...f, dns_editable: true })) } }));
  const form = within(screen.getByRole('form', { name: 'IPv4 profile' }));
  await user.type(form.getByLabelText(/^Configured DNS/), '192.0.2.53');
  await user.click(screen.getByText('Preview IPv4 changes'));
  expect(await screen.findByText('Access could be interrupted.')).toBeInTheDocument();
  await user.click(screen.getByText(/^IPv6 ·/));
  await user.click(screen.getByText('Set empty DNS list'));
  await user.click(screen.getByText('Preview IPv6 changes'));
  expect(JSON.parse(fetch.mock.calls[1]![1]?.body as string).changes).toEqual({ dns_servers: [] });
  expect(await screen.findByRole('alert')).toHaveTextContent('Profile evidence changed');
  expect(screen.queryByText('Access could be interrupted.')).toBeNull();
  expect(screen.queryByText(/^IPv4 ·/)).toBeNull();
});

it('drops drafts and late previews across profile/device changes, refuses mismatched ownership', async () => {
  let resolve!: (value: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal('fetch', vi.fn(() => pending));
  const { rerender } = render(view());
  const form = within(screen.getByRole('form', { name: 'IPv4 profile' }));
  fireEvent.change(form.getByLabelText('Gateway'), { target: { value: '192.0.2.1' } });
  fireEvent.click(form.getByText('Preview IPv4 changes'));
  rerender(view({ ...snapshot, profile: { evidence, value: { ...snapshot.profile.value!, device_identity: '/device/2' } },
    profile_editor: { ...snapshot.profile_editor!, digest: 'b'.repeat(64) } }));
  await act(async () => { resolve(new Response(JSON.stringify(diff))); await pending; });
  expect(screen.queryByText('Access could be interrupted.')).toBeNull();
  expect(screen.getAllByLabelText('Gateway')[0]).toHaveValue('');
  rerender(view({ ...snapshot, profile: { evidence, value: { ...snapshot.profile.value!, uuid: 'other' } } }));
  expect(screen.queryByText(/^IPv4 ·/)).toBeNull();
  rerender(view(snapshot, { ...iface, name: 'other' }));
  expect(screen.queryByText(/^IPv4 ·/)).toBeNull();
});

it('refuses missing zones and expires an open draft without a provider request', async () => {
  vi.useFakeTimers();
  const { rerender } = render(view({ ...snapshot, profile_editor: { ...snapshot.profile_editor!, expires_at: expires.slice(0, -1) } }));
  expect(screen.queryByText(/^IPv4 ·/)).toBeNull();
  rerender(view());
  expect(screen.getByText(/^IPv4 ·/)).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(60001); });
  expect(screen.queryByText(/^IPv4 ·/)).toBeNull();
});
