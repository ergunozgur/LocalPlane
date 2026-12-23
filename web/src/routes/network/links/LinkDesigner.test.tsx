import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { NetworkInterfaceList } from '@/api/types';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { NetworkList } from '../NetworkList';
import { LinkDesigner } from './LinkDesigner';

const list = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
const port = list.interfaces[0]!;
const open = () => fireEvent.click(screen.getByText(/Design link profiles/));
const review = () => screen.getByRole('button', { name: 'Preview keyfiles' });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps the finder independent and downloads the exact reviewed bridge and port without an API call', async () => {
  const user = userEvent.setup();
  stubBackend();
  render(<MemoryRouter><NetworkList /></MemoryRouter>);
  const search = await screen.findByRole('searchbox', { name: 'Find interfaces' });
  // Traffic history starts only once the list has supplied a host.
  const requests = () => vi.mocked(fetch).mock.calls.map(([url, init]) => `${init?.method} ${urlOf(url)}`).sort();
  const reads = ['GET /api/v1/host', 'GET /api/v1/network/interfaces', 'GET /api/v1/network/traffic'];
  await waitFor(() => expect(requests()).toEqual(reads));
  await user.type(search, 'no-match');
  open();
  await user.click(screen.getByRole('button', { name: 'Bridge' }));
  expect(screen.getByRole('region', { name: 'Scroll Ethernet members' })).toHaveAttribute('tabindex', '0');
  await user.type(screen.getByLabelText('New interface name'), 'br-lab');
  await user.selectOptions(screen.getByLabelText('Spanning tree (STP)'), 'true');
  await user.click(screen.getByRole('checkbox', { name: /obj_if/ }));
  expect(review()).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('IP on controller'), 'disabled');
  await user.click(review());
  const region = screen.getByRole('region', { name: 'Keyfile preview' });
  expect(region).toHaveFocus();
  const picker = screen.getByRole('combobox', { name: 'Keyfile' });
  expect(picker.querySelectorAll('option')).toHaveLength(2);
  expect(screen.getByText(/bridge port on br-lab/)).toHaveTextContent('192.168.1.42/24');
  expect(screen.getByText(/Management access and reachability are unverified/)).toBeVisible();
  const texts = [];
  for (const index of ['0', '1']) {
    await user.selectOptions(picker, index);
    const link = screen.getByRole('link', { name: /Download lp-/ });
    const text = decodeURIComponent(link.getAttribute('href')!.split(',')[1]!);
    expect(text).toBe(region.querySelector('pre')!.textContent);
    expect(link.getAttribute('download')).toMatch(/\.nmconnection$/);
    texts.push(text);
  }
  const root = texts[0]!.match(/uuid=(.*)/)![1];
  expect(texts[1]).toContain(`master=${root}`);
  await user.selectOptions(screen.getByLabelText('Spanning tree (STP)'), 'false');
  expect(screen.queryAllByRole('link', { name: /Download lp-/ })).toHaveLength(0);
  expect(screen.getByText(/broadcast loop/)).toBeVisible();
  expect(search).toHaveValue('no-match');
  expect(requests()).toEqual(reads);
});

it('invalidates downloads while refreshing, on failure, and after a renamed target is reread', async () => {
  const user = userEvent.setup();
  const props = { list, fetchedAt: new Date(), pending: false, failed: false };
  const { rerender } = render(<LinkDesigner {...props} />);
  open();
  await user.click(screen.getByRole('button', { name: 'VLAN' }));
  await user.type(screen.getByLabelText('New interface name'), 'lab24');
  await user.type(screen.getByLabelText('802.1Q VLAN ID'), '24');
  await user.selectOptions(screen.getByLabelText('IP on profile'), 'dual');
  await user.click(screen.getByRole('radio'));
  await user.click(review());
  expect(screen.getByRole('link')).toBeVisible();
  rerender(<LinkDesigner {...props} pending />);
  expect(screen.queryByRole('link')).toBeNull();
  rerender(<LinkDesigner {...props} failed />);
  expect(review()).toBeDisabled();
  expect(screen.queryByRole('link')).toBeNull();
  rerender(<LinkDesigner {...props} list={{ ...list, interfaces: [{ ...port, name: 'renamed0' }] }} />);
  expect(screen.getByRole('radio', { name: /renamed0/ })).not.toBeChecked();
  expect(review()).toBeDisabled();
  expect(screen.queryByRole('link')).toBeNull();
});

it('clears incompatible Ethernet overrides, previews only the active mode and resets the draft', () => {
  render(<LinkDesigner list={list} fetchedAt={new Date()} pending={false} failed={false} />);
  open();
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const reset = screen.getByRole('button', { name: 'Reset draft' });
  expect(reset).toBeDisabled();
  fireEvent.click(screen.getByRole('radio'));
  change('MTU (bytes)', '1500');
  change('IP on profile', 'dual');
  change('Speed negotiation', 'fixed');
  change('Speed (Mb/s)', '100');
  expect(screen.getByRole('status')).toHaveTextContent('Choose both speed and duplex');
  expect(review()).toBeDisabled();
  change('Duplex', 'half');
  fireEvent.click(review());
  expect(screen.getByRole('region', { name: 'Keyfile preview' })).toHaveTextContent('auto-negotiate=false speed=100 duplex=half');
  change('Speed negotiation', 'advertise');
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByLabelText('Speed (Mb/s)')).toHaveValue('');
  expect(screen.getByLabelText('Duplex')).toBeDisabled();
  change('Speed (Mb/s)', '1000');
  expect(screen.queryByRole('option', { name: 'Half' })).toBeNull();
  change('Duplex', 'full');
  change('Speed (Mb/s)', '100');
  expect(screen.getByLabelText('Duplex')).toHaveValue('');
  change('Speed negotiation', 'auto');
  expect(screen.queryByLabelText('Speed (Mb/s)')).toBeNull();
  fireEvent.click(review());
  expect(screen.getByRole('region', { name: 'Keyfile preview' })).not.toHaveTextContent(/speed=|duplex=/);
  fireEvent.click(reset);
  expect(reset).toBeDisabled();
  expect(screen.getByRole('radio')).not.toBeChecked();
  expect(screen.getByLabelText('MTU (bytes)')).toHaveValue('');
  expect(screen.queryByRole('link')).toBeNull();
});

it('rechecks bond membership when mode changes and expires earlier port evidence independently', () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const other = {
    ...port, object_id: 'obj_b', name: 'eth8',
    identity: { ...port.identity, basis: 'device_path', value: 'slot-b' },
    link: { ...port.link!, ifindex: 8, device_path: 'slot-b', mac_is_permanent: false, speed_mbps: 100 },
    observation: { ...port.observation!, age_seconds: 58 },
  };
  const pair = { ...list, count: 2, interfaces: [port, other], last_sweep: { ...list.last_sweep!, object_count: 2 } };
  const props = { list: pair, fetchedAt: new Date(), pending: false, failed: false };
  const { rerender } = render(<LinkDesigner {...props} />);
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Bond' }));
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change('New interface name', 'bond5');
  change('Bond mode', 'active-backup');
  change('MII monitoring (ms)', '100');
  change('IP on controller', 'disabled');
  const first = screen.getByRole('checkbox', { name: /obj_if/ });
  const second = screen.getByRole('checkbox', { name: /obj_b/ });
  fireEvent.click(first);
  fireEvent.click(second);
  fireEvent.click(review());
  expect(screen.getByRole('link')).toBeVisible();
  change('Bond mode', '802.3ad');
  expect(screen.getByText(/Port files do not set speed or duplex/)).toBeVisible();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('LACP');
  expect(second).toBeEnabled();
  fireEvent.click(second);
  expect(second).toBeDisabled();
  expect(second).toHaveAccessibleName(/same speed/);
  change('Bond mode', 'active-backup');
  expect(second).toBeEnabled();
  vi.setSystemTime(Date.now() - 60000);
  act(() => { vi.advanceTimersByTime(2000); });
  expect(second).toHaveAccessibleName(/expired/);
  expect(second).toBeDisabled();
  expect(first).toBeChecked();
  rerender(<LinkDesigner {...props} list={{ ...pair, interfaces: [{ ...port, observed_in_latest_sweep: false }, other],
    last_sweep: { ...pair.last_sweep, object_count: 1 } }} />);
  expect(first).not.toBeChecked();
  expect(first).toBeDisabled();
  expect(review()).toBeDisabled();
});

it('explains competing configuration at selection and export for a managed port', async () => {
  const managed = {
    ...port, management: { state: 'managed' as const, reason: 'adopted' },
    intent: { intent_id: 'intent_a', version: 1, created_at: '2026-08-27T21:40:00Z', controlled_fields: ['mtu'] },
  };
  const props = { fetchedAt: new Date(), pending: false, failed: false };
  render(<LinkDesigner {...props} list={{ ...list, interfaces: [managed] }} />);
  open();
  const portChoice = await screen.findByRole('radio', { name: /NetworkManager may restore different settings/ });
  expect(portChoice).toHaveAccessibleName(/retained fields: mtu/);
  fireEvent.click(portChoice);
  expect(screen.getByText(/conflict with retained LocalPlane intent/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('MTU (bytes)'), { target: { value: '1500' } });
  fireEvent.change(screen.getByLabelText('IP on profile'), { target: { value: 'dual' } });
  fireEvent.change(screen.getByLabelText('Speed negotiation'), { target: { value: 'auto' } });
  fireEvent.click(review());
  const preview = screen.getByRole('region', { name: 'Keyfile preview' });
  expect(preview).toHaveTextContent('NetworkManager may restore different settings');
  expect(preview).toHaveTextContent('Local download only');
  expect(screen.getByRole('link')).toHaveAttribute('download');
});

it('shows prior membership, blocks a busy port and expires a preview even without a new read', async () => {
  const busy = { ...port, name: 'eth8', object_id: 'obj_busy', link: { ...port.link!, master: 'br-old' } };
  const props = { fetchedAt: new Date(), pending: false, failed: false };
  const { rerender } = render(<LinkDesigner {...props} list={{ ...list, interfaces: [busy] }} />);
  open();
  expect(await screen.findByRole('radio', { name: /br-old/ })).toBeDisabled();
  vi.useFakeTimers();
  rerender(<LinkDesigner {...props} list={list} fetchedAt={new Date(Date.now() - 56000)} />);
  fireEvent.click(screen.getByRole('radio'));
  fireEvent.change(screen.getByLabelText('MTU (bytes)'), { target: { value: '1500' } });
  fireEvent.change(screen.getByLabelText('Speed negotiation'), { target: { value: 'auto' } });
  fireEvent.change(screen.getByLabelText('IP on profile'), { target: { value: 'ipv4' } });
  fireEvent.click(review());
  expect(screen.getByRole('link')).toBeVisible();
  vi.setSystemTime(Date.now() + 2000);
  expect(fireEvent.click(screen.getByRole('link'))).toBe(false);
  expect(screen.queryByRole('link')).toBeNull();
  expect(review()).toBeDisabled();
});
