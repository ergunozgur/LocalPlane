import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { NetworkInterface, NetworkInterfaceList, RadioObservation } from '@/api/types';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { formatTimestamp } from '@/domain/format';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, stubBackend } from '@/test/backend';
import { InterfaceDetail } from './InterfaceDetail';
import { NetworkList } from './NetworkList';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const path = '/api/v1/network/interfaces/obj_if';
const base = BACKEND[path] as NetworkInterface;
const reading: RadioObservation = {
  object_id: 'obj_if', observation_id: 'obs_1', status: 'observed', valid_for_seconds: 30,
  read_at: '2026-08-27T21:47:01Z', access_denied: false,
  network: { ipv4: 0, ipv6: 0, defaults4: 0, defaults6: 0 }, wifi: null,
  cellular: {
    model: 'Module K7', operator: 'Test Mobile', enabled: true, sim_object: true, lock: 'None required',
    registration: 'Registered · roaming', technologies: ['LTE'], quality: 0, recent: false,
    lte: { rsrp: -99.5, snr: 3, rsrq: null, rssi: null }, nr5g: null,
    capabilities: {
      modes: [{ allowed: 8, preferred: 0 }, { allowed: 24, preferred: 8 }, { allowed: 24, preferred: 16 }],
      current_mode: { allowed: 24, preferred: 8 }, ip_families: ['IPv4', 'IPv4v6'],
      modes_status: 'reported', current_mode_status: 'reported', ip_families_status: 'reported', nm_auto: 'available',
    },
    bearers: { matching: [{ connected: false, suspended: false, multiplexed: false }],
      other: 1, unbound: 0, unbound_disconnected: 0, unknown_interface: 0 },
  },
};

function open(kind: string, result = reading, current = true, entry = '/network/obj_if?tab=radio') {
  const iface = { ...base, interface_kind: kind, observed_in_latest_sweep: current,
    identity: { basis: 'device_path', value: 'usb/2-5:1.9', confidence: 'high' },
    link: { ...base.link, mac_address: null, mac_is_permanent: false, device_path: 'usb/2-5:1.9' } };
  const list = '/api/v1/network/interfaces';
  stubBackend({
    [list]: { ...BACKEND[list] as NetworkInterfaceList, interfaces: [iface] },
    [path]: iface,
    [path + '/radio']: result,
  });
  const locations = vi.fn();
  function TrackLocation() {
    locations(useLocation());
    return null;
  }
  render(<MemoryRouter initialEntries={[entry]}>
    <TrackLocation />
    <Routes>
      <Route path="/network" element={<NetworkList />} />
      <Route path="/network/:objectId" element={<InterfaceDetail />} />
    </Routes>
  </MemoryRouter>);
  return locations;
}

it('opens a listed modem and requires a new read after reconnect, without restoring a temporary APN', async () => {
  open('wwan', reading, true, '/network');
  const read = vi.spyOn(endpoints, 'observeRadio');
  const inventory = await screen.findByRole('table', { name: 'Network interfaces' });
  await userEvent.click(within(inventory).getByRole('link', { name: base.name }));
  expect(await screen.findByRole('tab', { name: 'Intent and drift' })).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Connectivity' })).toBeVisible();
  await userEvent.click(screen.getByRole('tab', { name: 'Modem' }));
  expect(read).not.toHaveBeenCalled();
  const button = screen.getByRole('button', { name: 'Read modem' });
  await userEvent.click(button);
  await userEvent.selectOptions(await screen.findByLabelText('APN source'), 'manual');
  fireEvent.change(screen.getByLabelText('Manual APN'), { target: { value: 'local.example' } });
  await userEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
  expect(screen.getByText('Unknown → local.example · manual')).toBeVisible();
  fireEvent(window, new Event('offline'));
  fireEvent(window, new Event('online'));
  expect(screen.getByText(/Earlier result/)).toBeVisible();
  expect(screen.queryByText(/local.example/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('APN source')).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValueOnce({ ...reading, cellular: null, status: 'unsupported' });
  await userEvent.click(button);
  expect(await screen.findByText(/not supported for this interface or agent/)).toBeVisible();
  expect(screen.queryByText('Test Mobile')).not.toBeInTheDocument();
  await userEvent.click(button);
  expect(await screen.findByLabelText('APN source')).toHaveValue('keep');
  expect(read).toHaveBeenCalledTimes(3);
});

it('does not revive a late pre-disconnect answer or retain private evidence after refusal', async () => {
  open('wwan');
  const button = await screen.findByRole('button', { name: 'Read modem' });
  let finish!: (value: RadioObservation) => void;
  const read = vi.spyOn(endpoints, 'observeRadio').mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await userEvent.click(button);
  fireEvent(window, new Event('offline'));
  await act(async () => finish(reading));
  expect(screen.queryByText('Test Mobile')).not.toBeInTheDocument();
  await userEvent.click(button);
  expect(await screen.findByText('Test Mobile')).toBeVisible();
  read.mockRejectedValueOnce(new ApiError({ kind: 'unreachable', status: 403, message: 'private error', path }));
  await userEvent.click(button);
  expect(await screen.findByText(/Radio request refused/)).toBeVisible();
  expect(screen.queryByText('Test Mobile')).not.toBeInTheDocument();
  expect(screen.queryByText(/private error/)).not.toBeInTheDocument();
});

it('drops pending radio evidence on inventory refusal even if the same record returns', async () => {
  open('wwan');
  let finish!: (value: RadioObservation) => void;
  vi.spyOn(endpoints, 'observeRadio').mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await userEvent.click(await screen.findByRole('button', { name: 'Read modem' }));
  vi.spyOn(endpoints, 'interfaces').mockRejectedValueOnce(new ApiError({ path, kind: 'backend', status: 403, message: 'denied' }));
  act(refreshAll);
  await screen.findByText(/Network access lost/);
  act(refreshAll);
  await screen.findByRole('button', { name: 'Read modem' });
  await act(async () => finish(reading));
  expect(screen.queryByText('Test Mobile')).toBeNull();
  expect(screen.queryByLabelText('APN source')).toBeNull();
});

it('reads only on demand; separates registration, matched bearer, signal, IP, routes and verification', async () => {
  const modem = reading.cellular!;
  open('wwan', { ...reading, cellular: { ...modem,
    capabilities: { ...modem.capabilities, current_mode: { allowed: 24, preferred: 16 } },
  } });
  const button = await screen.findByRole('button', { name: 'Read modem' });
  const posts = () => vi.mocked(globalThis.fetch).mock.calls.filter(([, options]) => options?.method === 'POST');
  expect(posts()).toHaveLength(0);
  await userEvent.click(button);
  expect(await screen.findByText('Registered · roaming')).toBeInTheDocument();
  expect(screen.getByText('Supported radios').nextElementSibling).toHaveTextContent(/^4G LTE · 5G NR$/);
  expect(screen.getByText('Applied APN').nextElementSibling).toHaveTextContent(/^Unknown$/);
  expect(screen.getByText('Current mode').nextElementSibling).toHaveTextContent('4G LTE + 5G NR · prefer 5G NR');
  expect(screen.getByText('Current access').nextElementSibling).toHaveTextContent(/^LTE$/);
  expect(screen.getByText(/Disconnected · not suspended/)).toBeInTheDocument();
  expect(screen.getByText('not recent').parentElement).toHaveTextContent('0%');
  const signal = screen.getByRole('region', { name: 'Signal measurements' });
  expect(signal).toHaveAttribute('tabindex', '0');
  expect(signal.closest('section')).toHaveTextContent(formatTimestamp(reading.read_at)!);
  expect(within(signal).getByRole('row', { name: /RSRP/ })).toHaveTextContent('RSRP-99.5 dBmUnknown');
  expect(screen.getByText('-99.5 dBm')).toBeInTheDocument();
  expect(screen.getByText('3 dB')).toBeInTheDocument();
  expect(screen.getByText(/No default route reported/)).toHaveTextContent('Internet access and backup readiness are unverified');
  await userEvent.click(screen.getByRole('tab', { name: /Addressing/ }));
  await userEvent.click(screen.getByRole('tab', { name: 'Modem' }));
  expect(screen.getByText('Test Mobile')).toBeInTheDocument();
  expect(posts()).toEqual([[path + '/radio', expect.objectContaining({
    method: 'POST', credentials: 'same-origin', body: JSON.stringify({ observation_id: 'obs_1' }),
  })]]);
});

const wireless: RadioObservation = {
  ...reading, cellular: null, wifi: { enabled: true, hardware_enabled: true, active_ap: false,
    mode: 'Infrastructure', frequency_mhz: null, strength: null, bitrate_kbps: null,
    wireless_capabilities: 0x80000328 },
};

it('keeps unspecified generations, missing measurements and partial routes unknown, then retires a replaced modem', async () => {
  const modem = reading.cellular!;
  open('wwan', { ...reading, status: 'partial', network: { defaults4: 0 }, cellular: {
    ...modem, quality: null, recent: null, enabled: null, lte: null, bearers: null, technologies: null,
    capabilities: { ...modem.capabilities, modes: [{ allowed: 0xffffffff, preferred: 0 }], current_mode: null,
      current_mode_status: 'unknown' },
  } });
  const button = await screen.findByRole('button', { name: 'Read modem' });
  await userEvent.click(button);
  expect((await screen.findByText('Supported radios')).nextElementSibling).toHaveTextContent('Any · generations unknown');
  expect(screen.getByText('Current access').nextElementSibling).toHaveTextContent('Unknown');
  expect(screen.getByText('Quality').nextElementSibling).toHaveTextContent('Unknown');
  expect(screen.getByText('Default routes').nextElementSibling).toHaveTextContent('IPv4: 0 · IPv6: unknown');
  expect(screen.queryByText(/No default route reported/)).not.toBeInTheDocument();
  expect(screen.getByText('Bearer state unknown.')).toBeVisible();
  expect(screen.queryByRole('table', { name: 'Modem readings' })).toBeNull();
  await userEvent.selectOptions(screen.getByLabelText('APN source'), 'manual');
  fireEvent.change(screen.getByLabelText('Manual APN'), { target: { value: 'radio.example' } });
  vi.spyOn(endpoints, 'observeRadio').mockResolvedValueOnce({ ...reading, observation_id: 'changed' });
  await userEvent.click(button);
  expect(await screen.findByText(/identity changed or was ambiguous/)).toBeVisible();
  expect(screen.queryByDisplayValue('radio.example')).toBeNull();
  expect(screen.queryByText('Module K7')).toBeNull();
});

it('keeps recent quality distinct from measured LTE power and retires the indicator after a failed retry', async () => {
  open('wwan', { ...reading, cellular: { ...reading.cellular!, recent: true, quality: 81 } });
  const button = await screen.findByRole('button', { name: 'Read modem' });
  await userEvent.click(button);
  expect(await screen.findByRole('img', { name: /Modem Enabled/ })).toBeVisible();
  expect(screen.getByText('recent').parentElement).toHaveTextContent('81%');
  expect(screen.getByText(/Recency applies to quality only/)).toBeVisible();
  vi.spyOn(endpoints, 'observeRadio').mockResolvedValueOnce({ ...reading, status: 'busy' });
  await userEvent.click(button);
  expect(await screen.findByText(/Earlier result/)).toBeVisible();
  expect(screen.getByText('recent at read time')).toBeVisible();
  expect(screen.getByText('Earlier access').nextElementSibling).toHaveTextContent('LTE');
  expect(screen.queryByRole('img', { name: /Modem Enabled/ })).toBeNull();
  expect(screen.queryByLabelText('APN source')).toBeNull();
});

it('checks a Wi-Fi uplink draft against recorded families and follows the selected interface to Connectivity', async () => {
  open('wireless', { ...wireless, wifi: { ...wireless.wifi!, active_ap: true, strength: 0, frequency_mhz: 2412 },
    network: { ipv4: 1, ipv6: 2, addresses: ['192.0.2.1/24', '2001:db8::1/64', '2001:db8::2/64'],
      defaults4: 1, defaults6: 2, default_routes: [
        { family: 'IPv4', gateway: '192.0.2.254', table: 'main', metric: 0 },
        { family: 'IPv6', gateway: 'fe80::1', table: 'main', metric: 600 },
        { family: 'IPv6', gateway: null, table: '100', metric: null },
      ] },
  });
  const button = await screen.findByRole('button', { name: 'Read Wi-Fi' });
  button.focus();
  await userEvent.keyboard('{Enter}');
  expect(await screen.findByText('AP reported')).toBeVisible();
  expect(screen.getByText('Reported bands').nextElementSibling).toHaveTextContent(/^2.4 GHz$/);
  expect(screen.getByText('Security flags').nextElementSibling).toHaveTextContent('RSN · CCMP');
  expect(screen.getByText('Strength').nextElementSibling).toHaveTextContent('0%');
  expect(screen.getByText(/via 192.0.2.254 · table main · metric 0/)).toBeVisible();
  await userEvent.click(screen.getByText(/More addresses/));
  await userEvent.click(screen.getByText(/More default hops/));
  expect(screen.getByText('2001:db8::2/64')).toBeVisible();
  expect(screen.getByText(/Gateway not reported · table 100 · metric unknown/)).toBeVisible();
  const requests = vi.mocked(fetch);
  requests.mockClear();
  const route = screen.getByLabelText('Default route');
  expect(screen.queryByLabelText(/route metric/)).toBeNull();
  await userEvent.selectOptions(route, 'IPv6');
  const metric = screen.getByLabelText('IPv6 route metric');
  expect(metric).toHaveAccessibleDescription(/Changing the default route clears this metric/);
  fireEvent.change(metric, { target: { value: '4294967296' } });
  expect(metric).toBeInvalid();
  expect(screen.getByText(/IPv6 defaults on/)).toHaveTextContent(': 2 · all tables. Enter a whole metric');
  fireEvent.change(metric, { target: { value: '4294967295' } });
  expect(metric).toBeValid();
  fireEvent.change(metric, { target: { value: '0' } });
  expect(metric).toBeValid();
  await userEvent.selectOptions(route, 'IPv4');
  expect(screen.getByLabelText('IPv4 route metric')).toHaveValue('');
  expect(screen.getByText(/IPv4 defaults on/)).toHaveTextContent(': 1 · all tables');
  await userEvent.click(screen.getByRole('button', { name: 'Clear draft' }));
  expect(screen.queryByLabelText(/route metric/)).toBeNull();
  expect(requests).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('link', { name: 'Check route selection' }));
  expect(screen.getByRole('tab', { name: 'Connectivity' })).toHaveAttribute('aria-selected', 'true');
  expect(requests.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
});

it('opens Wi-Fi from inventory and checks a temporary join draft locally against the selected device', async () => {
  const locations = open('wireless', wireless, true, '/network');
  const inventory = await screen.findByRole('table', { name: 'Network interfaces' });
  await userEvent.click(within(inventory).getByRole('link', { name: base.name }));
  await userEvent.click(await screen.findByRole('tab', { name: 'Wi-Fi' }));
  const requests = vi.mocked(globalThis.fetch);
  expect(requests.mock.calls.some(([url]) => url === path + '/radio')).toBe(false);
  await userEvent.click(screen.getByRole('button', { name: 'Read Wi-Fi' }));
  const ssid = await screen.findByLabelText('SSID');
  expect(requests.mock.calls.filter(([url]) => url === path + '/radio')).toEqual([
    [path + '/radio', expect.objectContaining({ method: 'POST', body: JSON.stringify({ observation_id: 'obs_1' }) })],
  ]);
  requests.mockClear();
  locations.mockClear();
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  const history = vi.spyOn(window.history, 'pushState');
  const replace = vi.spyOn(window.history, 'replaceState');
  const name = ` ${'é'.repeat(15)} `;
  expect(screen.getByText('Enter a network name.')).toBeVisible();
  fireEvent.change(ssid, { target: { value: name + 'x' } });
  expect(ssid).toBeInvalid();
  expect(screen.getByText(/33\/32 UTF-8 bytes/)).toBeVisible();
  fireEvent.change(ssid, { target: { value: name } });
  expect(ssid).toHaveValue(name);
  expect(ssid).toBeValid();
  expect(screen.getByText(/32\/32 UTF-8 bytes/)).toBeVisible();
  const band = screen.getByLabelText('Desired band');
  const security = screen.getByLabelText('Security family');
  await userEvent.selectOptions(band, '5 GHz');
  await userEvent.selectOptions(security, 'wpa2');
  expect(screen.getByText(/Contradicted · 5 GHz/)).toBeVisible();
  expect(screen.getByText(/Supported · RSN and CCMP/)).toBeVisible();
  await userEvent.selectOptions(band, '2.4 GHz');
  expect(screen.getByText(/Supported · the radio reports 2.4 GHz/)).toBeVisible();
  await userEvent.selectOptions(band, '6 GHz');
  expect(screen.getByText(/Unknown · older providers/)).toBeVisible();
  expect(screen.getByText(/Plan conflict · 6 GHz excludes/)).toBeVisible();
  expect(screen.getByText(/Supported · RSN and CCMP/)).toBeVisible();
  await userEvent.selectOptions(security, 'sae');
  expect(screen.queryByText(/Plan conflict/)).not.toBeInTheDocument();
  expect(screen.getByText(/Unknown · RSN cannot confirm WPA3/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /apply|connect|scan|save/i })).not.toBeInTheDocument();
  expect(document.querySelector('input[type="password"]')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Clear draft' }));
  expect(ssid).toHaveValue('');
  expect(band).toHaveValue('');
  expect(security).toHaveValue('');
  expect(writes).not.toHaveBeenCalled();
  expect(history).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(locations).not.toHaveBeenCalled();
  expect(requests).not.toHaveBeenCalled();
});

it.each([0x2100, 0x900])('opens plans from Configure without collecting data and separates band flags from use (%s)', async flags => {
  const user = userEvent.setup();
  open('wireless', { ...wireless, wifi: { ...wireless.wifi!, wireless_capabilities: flags } },
    true, '/network/obj_if?tab=configure');
  const link = await screen.findByRole('link', { name: 'Wi-Fi · join and hotspot plans' });
  expect(screen.getByRole('link', { name: 'Neighbours · passive cache' })).toHaveAttribute('href', '/network?view=neighbours&source=obj_if');
  link.focus();
  await user.keyboard('{Enter}');
  const button = await screen.findByRole('button', { name: 'Read Wi-Fi' });
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  await user.click(button);
  expect((await screen.findByText('Reported bands')).nextElementSibling).toHaveTextContent(flags === 0x900 ? '6 GHz' : 'None listed');
  expect(screen.getByText('Active AP').nextElementSibling).toHaveTextContent('None reported');
  await user.selectOptions(screen.getByLabelText('Desired band'), '6 GHz');
  expect(screen.getByText(flags === 0x900 ? /Supported · the radio reports 6 GHz/ : /Unknown · older providers/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Hotspot plan' }));
  const plan = within(screen.getByRole('region', { name: 'Hotspot plan' }));
  if (flags === 0x900) expect(plan.getByRole('option', { name: '6 GHz' })).toBeInTheDocument();
  else expect(plan.queryByLabelText('Band')).toBeNull();
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(1);
});

it('plans a hotspot on a station reporting an active AP, checks both prefix sources and discards locally', async () => {
  open('wireless', { ...wireless, wifi: { ...wireless.wifi!, wireless_capabilities: 0xf68, active_ap: true, frequency_mhz: 5180 },
    network: { addresses: ['10.0.0.2/16', '2001:db8::1/64'], ipv4: 1, ipv6: 1 } });
  const read = await screen.findByRole('button', { name: 'Read Wi-Fi' });
  expect(screen.queryByRole('button', { name: 'Hotspot plan' })).toBeNull();
  await userEvent.click(read);
  const plan = await screen.findByRole('button', { name: 'Hotspot plan' });
  const requests = vi.mocked(globalThis.fetch);
  requests.mockClear();
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  fireEvent.change(screen.getByLabelText('SSID'), { target: { value: 'Join only' } });
  plan.focus();
  await userEvent.keyboard('{Enter}');
  expect(plan).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByLabelText('SSID')).toHaveValue('');
  const panel = within(screen.getByRole('region', { name: 'Hotspot plan' }));
  expect(panel.getByText(/Advertised · mode: Infrastructure/)).toBeVisible();
  expect(panel.getByText(/Active AP reported in station mode · switching could interrupt the link/)).toBeVisible();
  expect(panel.getByText(/concurrency, channel rules/)).toBeVisible();
  expect(panel.queryByRole('combobox', { name: /channel/i })).toBeNull();
  const edit = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } });
  edit('SSID', 'é'.repeat(17));
  expect(panel.getByLabelText('SSID')).toBeInvalid();
  edit('SSID', 'Rescue');
  edit('Security family', 'wpa2');
  edit('Band', '6 GHz');
  expect(panel.getByLabelText('Security family')).toBeInvalid();
  edit('Security family', 'open');
  expect(panel.getByLabelText('Security family')).toBeInvalid();
  edit('Band', '2.4 GHz');
  edit('Security family', 'wpa2');
  expect(panel.getByLabelText('Security family')).toBeValid();
  expect(panel.getByText(/A key is required but not collected/)).toBeVisible();
  edit('Private IPv4 subnet', '10.0.1.0/24');
  expect(panel.getByText(/Overlaps 10.0.0.2\/16/)).toBeVisible();
  edit('Private IPv4 subnet', '192.168.1.128/25');
  expect(panel.getByText(/Overlaps 192.168.1.42\/24/)).toBeVisible();
  edit('Private IPv4 subnet', '192.168.9.0/24');
  await userEvent.click(panel.getByRole('button', { name: 'Fill gateway and DHCP range' }));
  expect(panel.getByLabelText('Gateway')).toHaveValue('192.168.9.1');
  expect(panel.getByLabelText('DHCP start')).toHaveValue('192.168.9.2');
  expect(panel.getByLabelText('DHCP end')).toHaveValue('192.168.9.201');
  expect(panel.getByText('Proposed DHCP leases: 200.')).toBeVisible();
  edit('Gateway', '192.168.9.80');
  expect(panel.getByLabelText('Gateway')).toBeInvalid();
  expect(panel.getByLabelText('Uplink')).toHaveValue('local');
  edit('Uplink', 'shared');
  expect(panel.getByText(/DHCP and DNS, forwards traffic and uses NAT/)).toBeVisible();
  expect(document.querySelector('input[type="password"]')).toBeNull();
  await userEvent.click(panel.getByRole('button', { name: 'Discard' }));
  expect(panel.getByLabelText('SSID')).toHaveValue('');
  expect(panel.getByLabelText('Gateway')).toHaveValue('');
  expect(panel.getByLabelText('Uplink')).toHaveValue('local');
  expect(panel.queryByText(/Proposed DHCP leases/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Join plan' }));
  expect(screen.getByLabelText('SSID')).toHaveValue('Join only');
  expect(requests).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
});

it('keeps hotspot evidence gaps explicit and retires drafts on expiry, access loss and changed identity', async () => {
  open('wireless', { ...wireless, status: 'partial', wifi: { ...wireless.wifi!, active_ap: null, enabled: null,
    wireless_capabilities: null, frequency_mhz: 5180 } });
  const read = await screen.findByRole('button', { name: 'Read Wi-Fi' });
  async function draft() {
    await userEvent.click(read);
    await userEvent.click(await screen.findByRole('button', { name: 'Hotspot plan' }));
    const ssid = screen.getByLabelText('SSID');
    expect(ssid).toHaveValue('');
    fireEvent.change(ssid, { target: { value: 'local' } });
  }
  await draft();
  expect(screen.getByText(/Unknown · mode: Infrastructure/)).toBeVisible();
  expect(screen.getByText(/Enablement unknown. Active AP unknown/)).toBeVisible();
  expect(screen.getByRole('status', { name: 'Hotspot checks' })).toHaveTextContent(/Partial coverage/);
  expect(screen.queryByLabelText('Band')).toBeNull();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  fireEvent(window, new Event('focus'));
  clock.mockRestore();
  expect(screen.queryByLabelText('SSID')).toBeNull();
  await draft();
  fireEvent(window, new Event('offline'));
  expect(screen.queryByLabelText('SSID')).toBeNull();
  fireEvent(window, new Event('online'));
  await draft();
  const observe = vi.spyOn(endpoints, 'observeRadio');
  observe.mockResolvedValueOnce({ ...wireless, status: 'partial', access_denied: true });
  await userEvent.click(read);
  expect(await screen.findByText(/Hotspot plan unavailable/)).toBeVisible();
  expect(screen.queryByLabelText('SSID')).toBeNull();
  await draft();
  observe.mockResolvedValueOnce({ ...wireless, object_id: 'changed' });
  await userEvent.click(read);
  expect(await screen.findByText(/identity changed or was ambiguous/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Hotspot plan' })).toBeNull();
});

it('replaces legacy link readings only on an explicit read and never sends the join draft', async () => {
  const legacy = { ...wireless.wifi!, frequency_mhz: 2412 };
  delete legacy.wireless_capabilities;
  open('wireless', { ...wireless, wifi: legacy });
  const button = await screen.findByRole('button', { name: 'Read Wi-Fi' });
  const requests = vi.mocked(fetch);
  requests.mockClear();
  await userEvent.click(button);
  expect(await screen.findByText('2412 MHz')).toBeVisible();
  expect(screen.getByText(/Radio capabilities unknown/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('SSID'), { target: { value: 'local-only' } });
  await userEvent.selectOptions(screen.getByLabelText('Desired band'), '5 GHz');
  await userEvent.selectOptions(screen.getByLabelText('Security family'), 'sae');
  expect(requests).toHaveBeenCalledTimes(1);
  requests.mockResolvedValueOnce(Response.json({ ...wireless,
    wifi: { ...wireless.wifi!, frequency_mhz: 5180, wireless_capabilities: 0x500 } }));
  await userEvent.click(button);
  expect(await screen.findByText('5180 MHz')).toBeVisible();
  expect(screen.queryByText('2412 MHz')).toBeNull();
  expect(screen.getByLabelText('SSID')).toHaveValue('');
  expect(screen.getByLabelText('Desired band')).toHaveValue('');
  expect(screen.getByLabelText('Security family')).toHaveValue('');
  await userEvent.selectOptions(screen.getByLabelText('Desired band'), '5 GHz');
  expect(screen.getByText(/Supported · the radio reports 5 GHz/)).toBeVisible();
  expect(requests).toHaveBeenCalledTimes(2);
  for (const [url, init] of requests.mock.calls) {
    expect(url).toBe(path + '/radio');
    expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ observation_id: 'obs_1' }) });
    expect(JSON.stringify(init)).not.toContain('local-only');
  }
});

it('clears Wi-Fi drafts on tab switch, new evidence, partial denial, refusal and replacement', async () => {
  open('wireless', wireless);
  const button = await screen.findByRole('button', { name: 'Read Wi-Fi' });
  const read = vi.spyOn(endpoints, 'observeRadio');
  async function draft() {
    const ssid = await screen.findByLabelText('SSID');
    expect(ssid).toHaveValue('');
    fireEvent.change(ssid, { target: { value: 'local network' } });
    expect(ssid).toHaveValue('local network');
  }
  await userEvent.click(button);
  await draft();
  await userEvent.click(screen.getByRole('tab', { name: /Addressing/ }));
  await userEvent.click(screen.getByRole('tab', { name: 'Wi-Fi' }));
  await draft();
  const refresh = screen.getByRole('button', { name: 'Read Wi-Fi' });
  read.mockResolvedValueOnce({ ...wireless, wifi: { ...wireless.wifi!, wireless_capabilities: 0x900,
    hardware_enabled: false } });
  await userEvent.click(refresh);
  await draft();
  expect(screen.getByText(/hardware disabled/)).toBeVisible();
  await userEvent.selectOptions(screen.getByLabelText('Desired band'), '6 GHz');
  expect(screen.getByText(/Supported · the radio reports 6 GHz/)).toBeVisible();
  read.mockResolvedValueOnce({ ...wireless, status: 'partial', access_denied: true });
  await userEvent.click(refresh);
  expect(await screen.findByText(/Join plan unavailable/)).toBeVisible();
  expect(screen.queryByLabelText('SSID')).not.toBeInTheDocument();
  await userEvent.click(refresh);
  await draft();
  read.mockRejectedValueOnce(new ApiError({ kind: 'unreachable', status: 403, message: 'private error', path }));
  await userEvent.click(refresh);
  expect(await screen.findByText(/Radio request refused/)).toBeVisible();
  expect(screen.queryByLabelText('SSID')).not.toBeInTheDocument();
  await userEvent.click(refresh);
  await draft();
  read.mockResolvedValueOnce({ ...wireless, observation_id: 'replaced' });
  await userEvent.click(refresh);
  expect(await screen.findByText(/identity changed or was ambiguous/)).toBeVisible();
  expect(screen.queryByLabelText('SSID')).not.toBeInTheDocument();
});

it('discards the Wi-Fi draft when the reading expires without another request', async () => {
  open('wireless', wireless);
  const read = vi.spyOn(endpoints, 'observeRadio');
  await userEvent.click(await screen.findByRole('button', { name: 'Read Wi-Fi' }));
  const ssid = await screen.findByLabelText('SSID');
  fireEvent.change(ssid, { target: { value: ' ' } });
  expect(screen.getByText(/Valid length/)).toBeVisible();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  fireEvent(window, new Event('focus'));
  expect(screen.getByText(/Reading expired/)).toBeVisible();
  expect(screen.queryByLabelText('SSID')).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([0, 0x80000000, 0x2400, null])('requires valid frequency evidence and ignores unrelated bits (%s)', async flags => {
  open('wireless', { ...wireless, wifi: { ...wireless.wifi!, wireless_capabilities: flags } });
  await userEvent.click(await screen.findByRole('button', { name: 'Read Wi-Fi' }));
  await userEvent.selectOptions(await screen.findByLabelText('Desired band'), '5 GHz');
  await userEvent.selectOptions(screen.getByLabelText('Security family'), 'wpa2');
  expect(screen.getByText(/Unknown · no valid frequency list/)).toBeVisible();
  expect(screen.getByText(/Unknown · no RSN or CCMP/)).toBeVisible();
});

it.each([
  [0x20, /Contradicted · RSN is reported without the required CCMP/],
  [0x08, /Contradicted · CCMP is reported without the required RSN/],
] as const)('checks Wi-Fi security flags individually (%s) and keeps a band conflict separate', async (flags, reason) => {
  open('wireless', { ...wireless, wifi: { ...wireless.wifi!, wireless_capabilities: flags } });
  await userEvent.click(await screen.findByRole('button', { name: 'Read Wi-Fi' }));
  const security = await screen.findByLabelText('Security family');
  await userEvent.selectOptions(security, 'wpa2');
  expect(screen.getByText(reason)).toBeVisible();
  await userEvent.selectOptions(security, 'open');
  await userEvent.selectOptions(screen.getByLabelText('Desired band'), '6 GHz');
  expect(screen.getByText(/Unknown · these flags do not verify open access/)).toBeVisible();
  expect(screen.getByText(/Plan conflict · 6 GHz excludes/)).toBeVisible();
});

it('keeps old-agent Wi-Fi capabilities unknown despite current link evidence and distinguishes a failed retry', async () => {
  open('wireless', { ...reading, cellular: null, wifi: { enabled: true, hardware_enabled: true,
    active_ap: true, mode: 'Infrastructure', frequency_mhz: 5180, strength: 72, bitrate_kbps: 54000 } });
  const button = await screen.findByRole('button', { name: 'Read Wi-Fi' });
  await userEvent.click(button);
  expect(await screen.findByText('5180 MHz')).toBeInTheDocument();
  expect(screen.getByText('Active AP').parentElement).toHaveTextContent('Reported');
  expect(screen.getByText('72%')).toBeInTheDocument();
  expect(screen.getByText('54000 kbit/s')).toBeInTheDocument();
  expect(screen.getByText(/Radio capabilities unknown/)).toBeVisible();
  await userEvent.selectOptions(screen.getByLabelText('Desired band'), '5 GHz');
  expect(screen.getByText(/Unknown · no valid frequency list/)).toBeVisible();
  vi.spyOn(endpoints, 'observeRadio').mockRejectedValue(new Error('private error'));
  await userEvent.click(button);
  expect(await screen.findByText(/Earlier result/)).toBeInTheDocument();
  expect(screen.queryByLabelText('SSID')).not.toBeInTheDocument();
  expect(screen.queryByText(/private error/)).not.toBeInTheDocument();
});

it.each([[false, 'None reported'], [null, 'Unknown']] as const)(
  'distinguishes manager-wide Wi-Fi flags from active AP evidence (%s)', async (active_ap, expected) => {
    open('wireless', { ...reading, status: 'partial', cellular: null, wifi: {
      enabled: true, hardware_enabled: null, mode: 'Infrastructure', active_ap,
      frequency_mhz: null, strength: null, bitrate_kbps: null,
    } });
    await userEvent.click(await screen.findByRole('button', { name: 'Read Wi-Fi' }));
    expect((await screen.findByText('Active AP')).parentElement).toHaveTextContent(expected);
    expect(screen.getAllByText('NetworkManager-wide')).toHaveLength(2);
    expect(screen.getByText('Hardware').parentElement).toHaveTextContent('Unknown');
    expect(screen.queryByText(/associated/i)).not.toBeInTheDocument();
  },
);

it('blocks reads against retained inventory', async () => {
  open('wwan', reading, false);
  expect(await screen.findByRole('button', { name: 'Read modem' })).toBeDisabled();
  expect(screen.getByText(/inventory is stale/)).toBeInTheDocument();
});

it('does not turn a connected bearer or installed route into Internet or backup verification', async () => {
  open('wwan', { ...reading, status: 'partial', access_denied: true,
    network: { ipv4: 1, ipv6: 0, defaults4: 1, defaults6: null, addresses: ['192.0.2.4/24'],
      default_routes: [{ family: 'IPv4', gateway: '192.0.2.1', table: '100', metric: 404 }] },
    cellular: { ...reading.cellular!, lte: null, bearers: {
      matching: [{ connected: true, suspended: true, multiplexed: true }],
      other: 0, unbound: 1, unbound_disconnected: 1, unknown_interface: 0,
    } },
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Read modem' }));
  expect(await screen.findByText(/Connected · suspended · multiplexed/)).toBeInTheDocument();
  expect(screen.getByText(/some properties denied/)).toBeInTheDocument();
  expect(screen.getByText(/confirmed disconnected/)).toBeInTheDocument();
  expect(screen.getByText('192.0.2.4/24')).toBeInTheDocument();
  expect(screen.getByText(/via 192.0.2.1 · table 100 · metric 404/)).toBeInTheDocument();
  expect(screen.getByText(/does not establish path selection/)).toHaveTextContent('Internet access and backup readiness are unverified');
});

it('previews only exact reported options with multiple temporary APNs; sends and persists nothing', async () => {
  open('wwan');
  await userEvent.click(await screen.findByRole('button', { name: 'Read modem' }));
  const source = await screen.findByRole('combobox', { name: 'APN source' });
  const preview = screen.getByRole('button', { name: 'Preview changes' });
  const modes = screen.getByRole('combobox', { name: 'Allowed and preferred modes' });
  expect(within(modes).queryByRole('option', { name: /^5G NR ·/ })).not.toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'IPv6' })).toBeDisabled();
  expect(screen.getByRole('combobox', { name: 'Authentication' })).toBeDisabled();
  expect(preview).toBeDisabled();
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  const requests = vi.mocked(globalThis.fetch);
  requests.mockClear();
  await userEvent.selectOptions(source, 'manual');
  const input = screen.getByRole('textbox', { name: 'Manual APN' });
  for (const invalid of ['', 'a..b', 'operator@secret', '-private', 'x'.repeat(64), 'x.123456789012']) {
    fireEvent.change(input, { target: { value: invalid } });
    expect(preview).toBeDisabled();
  }
  for (const value of ['one.example', 'two.example']) {
    await userEvent.selectOptions(source, 'manual');
    fireEvent.change(screen.getByRole('textbox', { name: 'Manual APN' }), { target: { value } });
    await userEvent.click(screen.getByRole('button', { name: 'Add temporary choice' }));
  }
  await userEvent.selectOptions(source, 'choice:0');
  await userEvent.selectOptions(modes, '24:16');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Bearer IP family' }), 'IPv4v6');
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Roaming policy' }), 'home');
  expect(screen.getByText(/prevents data service on visited networks/)).toBeInTheDocument();
  await userEvent.click(preview);
  expect(screen.getByText('Unknown → one.example · temporary draft')).toBeInTheDocument();
  expect(screen.getByText(/prefer 4G LTE → 4G LTE \+ 5G NR · prefer 5G NR/)).toBeInTheDocument();
  expect(screen.getByText('Unknown → home only')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /apply|submit/i })).not.toBeInTheDocument();
  await userEvent.selectOptions(source, 'auto');
  expect(screen.queryByText(/Before → proposed/)).not.toBeInTheDocument();
  await userEvent.click(preview);
  expect(screen.getByText('Unknown → NetworkManager automatic · APN unset')).toBeInTheDocument();
  expect(writes).not.toHaveBeenCalled();
  expect(requests).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Read modem' }));
  expect(await screen.findByRole('combobox', { name: 'APN source' })).toHaveValue('keep');
  expect(screen.queryByText(/one.example/)).not.toBeInTheDocument();
});

it('distinguishes NR-only support, unknown IP and unverified defaults', async () => {
  open('wwan', { ...reading, cellular: { ...reading.cellular!, nr5g: { rsrp: -86 },
    capabilities: { ...reading.cellular!.capabilities, modes: [{ allowed: 16, preferred: 0 }],
      current_mode: null, current_mode_status: 'unknown', ip_families: null, ip_families_status: 'denied', nm_auto: 'conflict' } } });
  await userEvent.click(await screen.findByRole('button', { name: 'Read modem' }));
  expect(await screen.findByRole('option', { name: '5G NR · no preference' })).toBeEnabled();
  expect(screen.getByText('-86 dBm')).toBeInTheDocument();
  expect(screen.getByRole('option', { name: /NetworkManager automatic/ })).toBeDisabled();
  expect(screen.getByRole('combobox', { name: 'Bearer IP family' })).toBeDisabled();
  expect(screen.getByRole('combobox', { name: 'Roaming policy' })).toBeDisabled();
});

it('discards the plan and draft on returning after expiry, without polling', async () => {
  open('wwan');
  const read = vi.spyOn(endpoints, 'observeRadio');
  await userEvent.click(await screen.findByRole('button', { name: 'Read modem' }));
  await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'APN source' }), 'auto');
  await userEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
  expect(screen.getByText(/Before → proposed/)).toBeInTheDocument();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.queryByText(/Before → proposed/)).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: 'APN source' })).not.toBeInTheDocument();
  expect(screen.getByText(/Reading expired/)).toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);
});

it('does not open a planner when a slow response exhausted its proof', async () => {
  open('wwan');
  const now = vi.spyOn(Date, 'now');
  vi.spyOn(endpoints, 'observeRadio').mockImplementation(async () => {
    now.mockReturnValue(Date.now() + 31_000);
    return reading;
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Read modem' }));
  expect(await screen.findByText(/Reading expired/)).toBeInTheDocument();
  expect(screen.queryByRole('combobox', { name: 'APN source' })).not.toBeInTheDocument();
});

it('does not show a radio tab on a wired interface', async () => {
  open('ethernet');
  expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.queryByRole('tab', { name: /Modem|Wi-Fi/ })).not.toBeInTheDocument();
});

it('discards an answer for a different selection', async () => {
  open('wwan', { ...reading, object_id: 'replaced' });
  await userEvent.click(await screen.findByRole('button', { name: 'Read modem' }));
  expect(await screen.findByText(/identity changed or was ambiguous/)).toBeInTheDocument();
  expect(screen.queryByText('Test Mobile')).not.toBeInTheDocument();
});
