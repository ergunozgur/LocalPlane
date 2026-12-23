import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@/App';
import type { SystemdUnit, SystemdUnitList } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { PreferencesProvider } from '@/preferences/preferences';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { UnitDetail } from './UnitDetail';

const units = '/api/v1/systemd/units';
const detail = `${units}/obj_unit`;
const base = BACKEND[detail] as SystemdUnit;
const list = BACKEND[units] as SystemdUnitList;
const handler: SystemdUnit = {
  ...base, object_id: 'notify:#1', canonical_id: 'notify.service', names: ['notify.service', 'alert.service'],
  observation: { ...base.observation!, observation_id: 'obs_handler', method: 'dbus' },
};
const wall = Date.parse('2026-08-27T21:46:50Z') * 1000;
const failed: SystemdUnit = {
  ...base, active_state: 'failed', sub_state: 'failed', health: null,
  observation: { ...base.observation!, method: 'dbus' },
  service: {
    ...base.service!, result: 'exit-code', exec_main_code: 1, exec_main_status: 42, main_pid: null,
    exec_main_start_timestamp_monotonic: 200, n_restarts: 3, restart_usec: 500000,
  },
  timestamps: {
    inactive_exit_timestamp: wall, inactive_exit_timestamp_monotonic: 100,
    active_exit_timestamp: wall + 517, active_exit_timestamp_monotonic: 617,
    state_change_timestamp: wall + 517, state_change_timestamp_monotonic: 617,
  },
  relationships: [{
    kind: 'OnFailure', group: 'outcome', target_unit: 'alert.service', canonical_target: handler.canonical_id,
    target_object_id: handler.object_id, resolution: 'resolved', estate_state: 'current', source: 'systemd.dbus',
  }],
};
const inventory = {
  ...list, last_sweep: { ...list.last_sweep!, provider: 'systemd', capability: 'systemd.units.observe', object_count: 2 },
  units: [failed, handler], count: 2,
};
const panel = () => screen.findByRole('tabpanel', { name: 'Timeline' });
const calls = () => vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url));
afterEach(() => vi.unstubAllGlobals());

function open(unit: SystemdUnit, records: SystemdUnitList | Response = inventory) {
  stubBackend({ [detail]: unit, [units]: records, [`${units}/other`]: { ...base, object_id: 'other', timestamps: {} } });
  render(<MemoryRouter initialEntries={['/system/obj_unit?fromTimer=origin&tab=timeline']}>
    <Link to="/system/other?tab=timeline">Replacement</Link>
    <Routes><Route path="system/:objectId" element={<UnitDetail />} /></Routes>
  </MemoryRouter>);
}

function Back() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>History back</button>;
}

it('traces a failure from Services to Journal and back without fetching on handoff', async () => {
  stubBackend({ [detail]: failed, [units]: inventory });
  const user = userEvent.setup();
  render(<PreferencesProvider><MemoryRouter initialEntries={['/system?type=service']}>
    <Back /><AuthenticationProvider><App /></AuthenticationProvider>
  </MemoryRouter></PreferencesProvider>);
  const back = screen.getByRole('button', { name: 'History back' });
  await user.click(await screen.findByRole('link', { name: failed.canonical_id }));
  const trace = await screen.findByRole('link', { name: 'Trace execution timeline' });
  const before = calls();
  trace.focus();
  await user.keyboard('{Enter}');
  const timeline = await panel();
  expect(timeline).toHaveTextContent('failed / failed');
  expect(timeline).toHaveTextContent('exit-code');
  expect(timeline).toHaveTextContent('exited (status 42)');
  expect(timeline).toHaveTextContent('ExecMainCode 1 · ExecMainStatus 42');
  expect(timeline).toHaveTextContent('3 automatic restarts reported');
  expect(timeline).toHaveTextContent('on-failure · delay 500 ms');
  expect(timeline).toHaveTextContent('not a failure count');
  expect(timeline).toHaveTextContent('2026-08-27T21:47:01Z');
  const markers = within(timeline).getByRole('table', { name: 'Recorded service markers' });
  expect(markers).toHaveTextContent(/Inactive exit.*Main start.*200 µs.*Active exit.*21:46:50.000517Z.*Last state change/);
  expect(timeline).toHaveTextContent('No main exit timestamp');
  expect(timeline).toHaveTextContent('Boot ID unavailable');
  expect(timeline).toHaveTextContent('Ties do not establish order');
  await user.click(within(timeline).getByRole('link', { name: 'Open service journal' }));
  expect(await screen.findByRole('button', { name: /acknowledge and read journal/i })).toBeEnabled();
  expect(calls()).toEqual(before);
  fireEvent.click(back);
  await panel();
  fireEvent.click(back);
  await screen.findByRole('tabpanel', { name: 'Overview' });
  fireEvent.click(back);
  expect(await screen.findByLabelText('Unit type')).toHaveValue('service');
  expect(calls().some(url => url.includes('/journal'))).toBe(false);
});

it('keeps contradictory clocks and unplaced wall evidence distinct from the main start', async () => {
  open({
    ...failed, active_state: 'active', sub_state: 'running',
    service: { ...failed.service!, exec_main_code: 2, exec_main_status: 9, result: 'signal' },
    timestamps: { ...failed.timestamps, inactive_enter_timestamp: wall + 50,
      state_change_timestamp_monotonic: 500, state_change_timestamp: wall + 600 },
  });
  const timeline = await panel();
  expect(timeline).toHaveTextContent('State and result differ');
  expect(timeline).toHaveTextContent('terminated by a signal (status 9)');
  expect(timeline).toHaveTextContent('disagree on order');
  expect(timeline).toHaveTextContent('after the last state change');
  expect(timeline).toHaveTextContent(/not placed in boot order:.*Inactive enter.*000050Z/);
  expect(within(timeline).getByRole('table')).not.toHaveTextContent('Inactive enter');
  expect(timeline).not.toHaveTextContent('1970');
  await userEvent.click(screen.getByRole('tab', { name: 'Timestamps' }));
  expect(screen.getByRole('tabpanel')).toHaveTextContent('500 µs');
  expect(screen.getByRole('tabpanel')).not.toHaveTextContent('1970');
});

it('does not infer failure from inactive oneshot, a zero status, or a previous restart', async () => {
  open({
    ...failed, active_state: 'inactive', sub_state: 'dead',
    service: { ...failed.service!, type: 'oneshot', result: 'success', exec_main_code: 1, exec_main_status: 0,
      exec_main_start_timestamp_monotonic: null, restart: 'on-failure', n_restarts: 1 },
    timestamps: { inactive_exit_timestamp: wall, inactive_enter_timestamp: wall + 1 },
  });
  const timeline = await panel();
  expect(timeline).toHaveTextContent('successful oneshot can normally return to inactive');
  expect(timeline).toHaveTextContent('exited (status 0)');
  expect(timeline).toHaveTextContent('Ordered by wall time only');
  expect(timeline).toHaveTextContent('1 automatic restart reported');
  expect(timeline).not.toHaveTextContent('State and result differ');
});

it('keeps a load failure distinct from a successful oneshot result', async () => {
  open({
    ...failed, load_state: 'not-found', active_state: 'inactive', sub_state: 'dead',
    service: { ...failed.service!, type: 'oneshot', result: 'success', exec_main_code: 1, exec_main_status: 0 },
  });
  const timeline = await panel();
  expect(timeline).toHaveTextContent('load not-found');
  expect(timeline).toHaveTextContent('success');
  expect(timeline).not.toHaveTextContent('normally return to inactive');
});

it('shows only detail when the list carries a different invocation and does not infer a clean exit from status zero', async () => {
  open({
    ...failed, invocation_id: 'changed',
    service: { ...failed.service!, type: 'notify', result: 'protocol', exec_main_code: null, exec_main_status: 0 },
  });
  const timeline = await panel();
  expect(await within(timeline).findByText(/Inventory and detail differ/)).toBeVisible();
  expect(timeline).toHaveTextContent('protocol');
  expect(timeline).toHaveTextContent('execution code unavailable; manager status 0');
  expect(timeline).not.toHaveTextContent(/exit-code|exited \(|inv_1/);
  expect(within(timeline).queryByRole('link', { name: 'alert.service' })).toBeNull();
});

it.each([
  [null, 'execution code unavailable; manager status 12'],
  [0, 'no recorded main-process termination (status 12)'],
  [3, 'core-dumped (status 12)'],
  [78, 'unrecognised execution code 78 (status 12)'],
] as const)('retains the reported status with code %s and incomplete timing', async (code, outcome) => {
  open({
    ...failed, observed_in_latest_sweep: false,
    observation: { ...failed.observation!, freshness: 'stale', fidelity: 'partial', gaps: ['access denied'] },
    timestamps: { active_enter_timestamp: Number.MAX_VALUE, inactive_exit_timestamp_monotonic: -2 },
    service: { ...failed.service!, exec_main_code: code, exec_main_status: 12, exec_main_start_timestamp_monotonic: 0 },
  });
  const timeline = await panel();
  expect(timeline).toHaveTextContent(outcome);
  expect(timeline).toHaveTextContent('stale · partial evidence · not seen');
  expect(timeline).toHaveTextContent('access denied');
  expect(timeline).toHaveTextContent('No usable timestamps');
  expect(timeline).not.toHaveTextContent('1970');
  expect(within(timeline).queryByRole('link', { name: 'alert.service' })).toBeNull();
});

it('retains unit evidence without service facts or a usable observation time', async () => {
  open({ ...failed, service: null, observation: { ...failed.observation!, freshness: 'never_observed' } },
    new Response('{}', { status: 403 }));
  const timeline = await panel();
  expect(timeline).toHaveTextContent('Service facts unavailable');
  expect(timeline).toHaveTextContent('Inventory unavailable');
  expect(timeline).toHaveTextContent('Access denied');
  expect(timeline).toHaveTextContent('Journal unavailable');
  expect(timeline).not.toHaveTextContent(failed.observation!.observed_at);
  expect(timeline).not.toHaveTextContent(/never observed/i);
  expect(timeline).toHaveTextContent('Active exit');
  expect(screen.queryByRole('tab', { name: 'Journal' })).toBeNull();
});

it('checks alias ownership and exact recorded target, and drops a replaced name on refresh', async () => {
  open(failed);
  const timeline = await panel();
  const link = await within(timeline).findByRole('link', { name: 'alert.service' });
  expect(link).toHaveAttribute('href', '/system/notify%3A%231');
  expect(timeline).toHaveTextContent('OnFailure');
  expect(timeline).toHaveTextContent('whether a handler ran');
  expect(within(timeline).getByRole('link', { name: 'Open service journal' })).toHaveAttribute('href',
    '/system/obj_unit?fromTimer=origin&tab=journal');
  stubBackend({ [detail]: failed, [units]: { ...inventory, units: [failed, { ...handler, object_id: 'other' }] } });
  act(() => refreshAll());
  await waitFor(() => expect(screen.queryByText(/Refreshing stored records/)).toBeNull());
  await screen.findByText(/target unverified/);
  expect(screen.queryByRole('link', { name: 'alert.service' })).toBeNull();
  await userEvent.click(screen.getByRole('link', { name: 'Inspect all relationships' }));
  expect(await screen.findByRole('table', { name: 'Unit relationships' })).toHaveTextContent('OnFailure');
});

it('keeps denied Timeline evidence hidden during a pending stored retry', async () => {
  open(failed);
  expect(await panel()).toHaveTextContent('exit-code');
  stubBackend({ [detail]: new Response('', { status: 403 }), [units]: inventory });
  act(refreshAll);
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const backend = fetch;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, options) =>
    urlOf(input) === detail ? pending : backend(input, options)));
  act(refreshAll);
  expect(screen.getByText('Reading unit…')).toBeVisible();
  expect(screen.queryByRole('tabpanel', { name: 'Timeline' })).toBeNull();
  await act(async () => release(new Response(JSON.stringify({ ...failed, invocation_id: 'new-invocation' }))));
  expect(await panel()).toHaveTextContent('new-invocation');
  expect(calls()).not.toContain(`${detail}/journal`);
});

it('replaces execution and reference evidence on a settled refresh of the same unit ID', async () => {
  open(failed);
  await screen.findByRole('link', { name: 'alert.service' });
  const replacement: SystemdUnit = {
    ...base, timestamps: {}, relationships: [], invocation_id: 'inv_replacement',
    observation: { ...failed.observation!, observation_id: 'obs_replacement' },
    service: { ...base.service!, result: 'success', exec_main_code: 0, exec_main_status: 0, n_restarts: 0 },
  };
  stubBackend({ [detail]: replacement, [units]: { ...inventory, units: [replacement, handler] } });
  act(() => refreshAll());
  await screen.findByText('inv_replacement');
  await waitFor(() => expect(screen.queryByText(/Refreshing stored records/)).toBeNull());
  const updated = await panel();
  expect(updated).toHaveTextContent('no recorded main-process termination');
  expect(updated).not.toHaveTextContent(/alert.service|exit-code|inv_1|status 42|3 automatic restarts|000517Z/);
  expect(calls().some(url => url.includes('/journal'))).toBe(false);
});

it('does not follow ambiguous aliases or carry failure evidence to another object with the same name', async () => {
  open(failed, { ...inventory, count: 3, units: [...inventory.units,
    { ...handler, canonical_id: 'another.service', object_id: 'other', names: ['alert.service'] }] });
  expect(await panel()).toHaveTextContent('target unverified');
  expect(screen.queryByRole('link', { name: 'alert.service' })).toBeNull();
  await userEvent.click(screen.getByRole('link', { name: 'Replacement' }));
  const next = await panel();
  expect(next).not.toHaveTextContent(/alert.service|exit-code|status 42/);
  expect(next).toHaveTextContent('No usable timestamps');
  expect(next).toHaveTextContent('Coverage may be incomplete');
});

it('shows recorded activation declarations without following a historical ID on a partial sweep', async () => {
  const unit = { ...failed, relationships: [{
    ...failed.relationships[0]!, kind: 'TriggeredBy', group: 'activation', resolution: 'referenced', estate_state: 'not_observed',
  }] };
  open(unit, { ...inventory, last_sweep: { ...inventory.last_sweep, status: 'partial' }, units: [unit, handler] });
  const timeline = await panel();
  expect(await within(timeline).findByText(/Partial inventory/)).toBeVisible();
  expect(timeline).toHaveTextContent('TriggeredBy');
  expect(timeline).toHaveTextContent('target unverified');
  expect(within(timeline).queryByRole('link', { name: 'alert.service' })).toBeNull();
});
