import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@/App';
import type { NetworkInterfaceList, SystemdUnit, SystemdUnitList } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { ViewerProvider } from '@/identity/viewer';
import { PreferencesProvider } from '@/preferences/preferences';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';

afterEach(() => vi.unstubAllGlobals());

function HistoryControls() {
  const navigate = useNavigate();
  const location = useLocation();
  return <button onClick={() => navigate(-1)}>Back from {location.pathname}{location.search}</button>;
}

it('opens real tabs and returns in the same shell without collecting output or staging a change', async () => {
  const list = BACKEND['/api/v1/systemd/units'] as SystemdUnitList;
  const selected: SystemdUnit = {
    ...list.units[0]!, object_id: 'chosen/id?#', canonical_id: 'web.service', names: ['site.service'],
    active_state: 'failed', sub_state: 'failed', service: { ...list.units[0]!.service!, result: 'exit-code' },
  };
  const network = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
  const sweep = { ...network.last_sweep!, provider: 'linux.network' };
  const modem = { ...network.interfaces[0]!, name: 'wwan0', interface_kind: 'wwan',
    observation: { ...network.interfaces[0]!.observation!, provider: sweep.provider } };
  const installation = '/api/v1/installation';
  stubBackend({
    [installation]: new Response(JSON.stringify({
      error: { code: 'diagnostic_unavailable', message: 'Try a later read', detail: {} },
    }), { status: 503 }),
    '/api/v1/observations/sweeps': { host_id: network.host_id, count: 1, sweeps: [sweep] },
    '/api/v1/network/interfaces': { ...network, last_sweep: sweep, interfaces: [modem] },
    '/api/v1/network/interfaces/obj_if': modem,
    '/api/v1/history/runs': { host_id: network.host_id, total_count: 0, runs: [] },
    '/api/v1/history/changes': { host_id: network.host_id, total_count: 0, changes: [] },
    '/api/v1/systemd/units': { ...list, count: 2, units: [{ ...selected, object_id: 'other' }, selected] },
    [`/api/v1/systemd/units/${encodeURIComponent(selected.object_id)}`]: selected,
  });
  const user = userEvent.setup();
  render(
    <PreferencesProvider>
      <MemoryRouter initialEntries={['/storage']}>
        <AuthenticationProvider>
          <ViewerProvider><App /><HistoryControls /></ViewerProvider>
        </AuthenticationProvider>
      </MemoryRouter>
    </PreferencesProvider>,
  );
  const trigger = await screen.findByRole('button', { name: /Search objects/ });
  const requests = () => vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url));
  const open = async (value: string) => {
    await user.click(trigger);
    const palette = within(screen.getByRole('dialog', { name: 'Search objects and records' }));
    const input = palette.getByRole('combobox');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value } });
    await palette.findByRole('option', { selected: true });
  };

  await open('site.service journal');
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName('Open System tab Journal · web.service, chosen/id?#');
  await user.keyboard('{Enter}');
  await screen.findByRole('button', { name: 'Acknowledge and read journal' });
  expect(screen.getByRole('tab', { name: 'Journal', selected: true })).toBeVisible();
  expect(trigger).toHaveFocus();
  const journal = 'Back from /system/chosen%2Fid%3F%23?tab=journal';
  expect(screen.getByRole('button', { name: journal })).toBeInTheDocument();

  const storedStart = requests().length;
  await open('settings');
  await user.keyboard('{Enter}');
  await screen.findByRole('heading', { name: 'Settings' });
  const trace = screen.getByRole('link', { name: 'Trace host record' });
  expect(trace).toHaveAttribute('href', '/settings?trail=host');
  const checkTrailAndBack = async () => {
    await screen.findByRole('heading', { name: 'Host record' });
    // The same observation also has a link inside the collapsed sweep details.
    const links = await screen.findAllByRole('link', { name: 'Trace interface obj_if' });
    const inventory = links.find(link => !link.closest('details'));
    expect(inventory).toBeVisible();
    expect(inventory).toHaveAttribute('href', '/settings?trail=host&host=host_1&object=obj_if&observation=obs_1&sweep=swp_1');
    await user.click(screen.getByRole('button', { name: 'Back from /settings?trail=host' }));
    await screen.findByRole('heading', { name: 'Settings' });
    expect(screen.getByRole('button', { name: 'Back from /settings' })).toBeVisible();
  };
  await user.click(trace);
  await checkTrailAndBack();
  await open('host record');
  expect(screen.getByRole('option', { selected: true })).toHaveAccessibleName('Open Host view Host record');
  await user.keyboard('{Enter}');
  await checkTrailAndBack();
  const storedPaths = new Set([
    '/api/v1/network/interfaces', '/api/v1/systemd/units', '/api/v1/docker/containers',
    '/api/v1/runs', '/api/v1/changes', '/api/v1/findings', '/api/v1/host', '/api/v1/observations/sweeps',
  ]);
  expect(new Set(requests().slice(storedStart))).toEqual(storedPaths);
  expect(requests()).not.toContain(installation);
  await user.click(screen.getByRole('button', { name: 'Read installation diagnostics' }));
  await screen.findByText(/diagnostic_unavailable/);
  expect(requests().filter(path => path === installation)).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Back from /settings' }));
  await screen.findByRole('button', { name: 'Acknowledge and read journal' });
  await user.click(screen.getByRole('button', { name: journal }));
  await screen.findByRole('button', { name: 'Observe filesystems' });

  const beforeTimeline = requests().length;
  await open('timeline site.service');
  await user.keyboard('{ArrowDown}{Enter}');
  expect(await screen.findByRole('tabpanel', { name: 'Timeline' })).toHaveTextContent('exit-code');
  const handoff = screen.getByRole('link', { name: 'Open service journal' });
  expect(handoff).toHaveAttribute('href', '/system/chosen%2Fid%3F%23?tab=journal');
  await user.click(handoff);
  expect(await screen.findByRole('button', { name: 'Acknowledge and read journal' })).toBeEnabled();
  expect(screen.getByRole('button', { name: journal })).toBeVisible();
  expect(requests().slice(beforeTimeline).filter(path => !storedPaths.has(path))).toEqual([
    '/api/v1/systemd/units/chosen%2Fid%3F%23',
  ]);

  await open('logs grafana');
  await user.keyboard('{Enter}');
  await screen.findByRole('button', { name: 'Read recent logs' });
  expect(screen.getByRole('tab', { name: 'Logs', selected: true })).toBeVisible();
  await open('obj_if addressing');
  await user.keyboard('{Enter}');
  await screen.findByRole('tab', { name: /Addressing/, selected: true });
  await open('configure wwan0');
  await user.keyboard('{Enter}');
  await screen.findByRole('tab', { name: 'Configure', selected: true });
  expect(screen.getByRole('button', { name: 'Back from /network/obj_if?tab=configure' })).toBeVisible();
  await open('apn wwan0');
  await user.keyboard('{Enter}');
  await screen.findByRole('tab', { name: 'Modem', selected: true });
  expect(screen.getByRole('button', { name: 'Back from /network/obj_if?tab=radio' })).toBeVisible();
  await open('unfinished runs');
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('button', { name: 'Find unfinished runs' })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: 'Back from /operations?work=find' })).toBeVisible();
  await open('storage');
  await user.keyboard('{Enter}');
  await screen.findByRole('button', { name: 'Observe filesystems' });
  expect(screen.getByRole('button', { name: /Search objects/ })).toBe(trigger);
  expect(requests().filter(path => path === installation)).toHaveLength(1);
  expect(requests().filter((path) => path === '/api/v1/agent')).toHaveLength(1);
  expect(requests().filter((path) => /\/(journal|logs|usage|observe|refresh|apply|radio|diagnostics)(\/|$)/.test(path))).toEqual([]);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
}, 15000);
