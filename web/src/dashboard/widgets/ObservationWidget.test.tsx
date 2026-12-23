import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@/App';
import type { Sweep } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { ViewerProvider } from '@/identity/viewer';
import { PreferencesProvider } from '@/preferences/preferences';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { ObservationWidget } from './ObservationWidget';

afterEach(() => vi.unstubAllGlobals());

const interfaces = '/api/v1/network/interfaces';
const units = '/api/v1/systemd/units';
const containers = '/api/v1/docker/containers';
const history = '/api/v1/observations/sweeps';
const network: Sweep = {
  sweep_id: 'swp_net', capability: 'network.observe', provider: 'linux.network', provider_version: '1',
  status: 'ok', scope: 'inventory', agent_instance_id: 'agent_1', object_count: 1, missing: [], issues: [],
  started_at: '2026-08-27T21:47:00Z', completed_at: '2026-08-27T21:47:01.123456Z',
  received_at: '2026-08-27T21:47:05Z', freshness: 'current',
};
const system: Sweep = {
  ...network, sweep_id: 'swp_sys', capability: 'systemd.units.observe', provider: 'systemd',
  completed_at: '2026-08-22T21:47:01Z', freshness: 'stale',
};
const docker: Sweep = {
  ...network, sweep_id: 'swp_ct', capability: 'docker.containers.observe', provider: 'docker',
  completed_at: '2026-08-23T21:47:01Z', freshness: 'stale',
};
const list = (path: string, last_sweep: Sweep | null) => ({ ...BACKEND[path] as object, last_sweep });
const recent = (...sweeps: Sweep[]) => ({ host_id: 'host_1', count: sweeps.length, sweeps });
const records = {
  [interfaces]: list(interfaces, network), [units]: list(units, system),
  [containers]: list(containers, docker), [history]: recent(network, system, docker),
};
const denied = () => new Response(JSON.stringify({
  error: { code: 'permission_denied', message: 'Not allowed', detail: {} },
}), { status: 403 });

function row(source: string) {
  return screen.getByRole('link', { name: `Open ${source} inventory` }).closest('dt')!.parentElement!;
}

function show(overrides: Record<string, unknown> = {}) {
  stubBackend({ ...records, ...overrides });
  render(<MemoryRouter><ObservationWidget /></MemoryRouter>);
  return within(screen.getByRole('region', { name: 'Inventory observations' }));
}

it('keeps quiet sources visible outside a full mixed window and does not use receipt or object time', async () => {
  const busy = Array.from({ length: 19 }, (_, i) => ({ ...network, sweep_id: `net_${i}` }));
  const panel = show({ [history]: recent(network, ...busy) });
  await panel.findByText(/20 recent sweeps/);
  expect(panel.getAllByRole('link')).toHaveLength(3);
  expect(row('System')).toHaveTextContent(`${system.completed_at} · stale`);
  expect(row('Docker')).toHaveTextContent(`${docker.completed_at} · stale`);
  expect(panel.queryByText(/Records disagree/)).toBeNull();
  expect(panel.getAllByText(network.completed_at)).toHaveLength(1);
  expect(panel.queryByText(network.received_at)).toBeNull();
});

it.each(['partial', 'failed'])('separates a %s attempt from the previous OK inventory in receipt order', async status => {
  const attempt = { ...network, status, object_count: 0 };
  const tied = { ...network, sweep_id: 'swp_tied' };
  const targeted = { ...network, sweep_id: 'targeted', scope: 'targeted', completed_at: docker.completed_at };
  const wrong = { ...network, sweep_id: 'other', provider: 'other', completed_at: system.completed_at };
  show({ [interfaces]: list(interfaces, attempt), [history]: recent(targeted, attempt, wrong, tied) });
  await within(row('Network')).findByText(status);
  expect(row('Network')).toHaveTextContent(`Attempt ended ${network.completed_at} · current`);
  expect(row('Network')).toHaveTextContent(`Prior OK by receipt: ${tied.completed_at} · current`);
  expect(row('Network')).not.toHaveTextContent(/0 objects|Records disagree/);
});

it('keeps an older OK distinct from a later failure and does not infer a previous OK beyond the window', async () => {
  const failed = { ...network, status: 'failed' };
  const prior = { ...network, sweep_id: 'swp_prior', completed_at: system.completed_at, freshness: 'stale' as const };
  const panel = show({
    [interfaces]: list(interfaces, failed), [containers]: list(containers, { ...docker, status: 'partial' }),
    [history]: recent(failed, prior),
  });
  await panel.findByText(/2 recent sweeps/);
  expect(row('Network')).toHaveTextContent(`Prior OK by receipt: ${prior.completed_at} · stale`);
  expect(row('Docker')).toHaveTextContent('Prior OK by receipt: unknown');
});

it('preserves verified prior OK on a retryable list failure, even when completion and receipt orders differ', async () => {
  const failed = { ...network, status: 'failed', received_at: '2026-08-27T21:47:09Z' };
  const prior = { ...network, sweep_id: 'swp_prior', completed_at: '2026-08-27T21:47:03Z' };
  const sweeps = recent({ ...docker, received_at: '2026-08-27T21:47:10Z' }, failed, prior);
  const panel = show({ [interfaces]: list(interfaces, failed), [history]: sweeps });
  await panel.findByText(prior.completed_at);
  expect(row('Network')).toHaveTextContent(`Attempt ended ${failed.completed_at} · current`);
  expect(row('Network')).not.toHaveTextContent('Records disagree');
  stubBackend({ ...records, [interfaces]: new Response('', { status: 503 }), [history]: sweeps });
  act(refreshAll);
  await panel.findByText(/Stored read failed.*Earlier record/);
  await panel.findByText(prior.completed_at);
  expect(row('Network')).toHaveTextContent(`Attempt ended ${failed.completed_at} · freshness unknown`);
  expect(row('Network')).toHaveTextContent(`Prior OK by receipt: ${prior.completed_at} · current`);
  stubBackend({ ...records, [interfaces]: denied(), [history]: sweeps });
  act(refreshAll);
  await panel.findByText(/Stored read failed \(permission_denied\)/);
  expect(row('Network')).not.toHaveTextContent(prior.completed_at);
});

it('does not call an OK interface read with provider gaps complete or borrow another host’s history', async () => {
  const gaps = { ...network, issues: [{ source: 'docker.networks', code: 'unavailable', message: 'No reply' }] };
  const panel = show({
    [interfaces]: list(interfaces, gaps),
    [history]: { ...recent(gaps, { ...network, sweep_id: 'earlier' }), host_id: 'other' },
    [units]: { ...list(units, system), host_id: 'other' },
    [containers]: list(containers, { ...docker, scope: 'targeted' }),
  });
  await panel.findByText('ok with gaps');
  expect(row('Network')).toHaveTextContent(/unavailable.*Prior OK by receipt: unknown/);
  expect(row('System')).toHaveTextContent(/Host mismatch/);
  expect(row('Docker')).toHaveTextContent(/scope mismatch/);
  expect(panel.queryAllByRole('time')).toHaveLength(1);
});

it('isolates denied reads, missing stamps and invalid times without fabricating absence or freshness', async () => {
  const panel = show({
    [units]: denied(), [history]: denied(), '/api/v1/agent': denied(),
    [interfaces]: list(interfaces, null),
    [containers]: list(containers, { ...docker, completed_at: 'invalid' }),
  });
  await panel.findByText(/Recent history unavailable \(permission_denied\)/);
  expect(row('System')).toHaveTextContent(/Stored read failed \(permission_denied\)/);
  expect(row('Network')).toHaveTextContent(/No inventory stamp · latest unknown/);
  expect(row('Docker')).toHaveTextContent('time unknown · freshness unknown');
  expect(panel.getAllByRole('link')).toHaveLength(3);
  expect(panel.queryByText(/0 objects|nothing has been read|never observed/i)).toBeNull();
});

it('flags conflicting reads rather than attaching a different head to the inventory', async () => {
  show({ [history]: recent({ ...network, sweep_id: 'another', status: 'failed' }, network) });
  await within(row('Network')).findByText(/Records disagree · latest unknown/);
  expect(row('Network')).not.toHaveTextContent(/Prior OK by receipt:/);
});

it('discards the prior stamp when a refusal arrives without a readable body', async () => {
  const panel = show();
  await panel.findByText(system.completed_at);
  const refusal = denied();
  vi.spyOn(refusal, 'text').mockRejectedValue(new Error('Body lost'));
  stubBackend({ ...records, [units]: refusal });
  act(refreshAll);
  await panel.findByText(/Stored read failed \(http_403\)/);
  expect(row('System')).not.toHaveTextContent(system.completed_at);
});

it('marks retained records after a transport failure, fences denial and recovers on stored reads', async () => {
  const panel = show();
  await panel.findByText(system.completed_at);
  stubBackend({ ...records, [units]: new Response('', { status: 503 }) });
  act(refreshAll);
  await panel.findByText(/Earlier record/);
  expect(row('System')).toHaveTextContent(system.completed_at);
  stubBackend({ ...records, [units]: denied() });
  act(refreshAll);
  await panel.findByText(/Stored read failed \(permission_denied\)/);
  expect(row('System')).not.toHaveTextContent(system.completed_at);
  stubBackend(records);
  act(refreshAll);
  await panel.findByText(system.completed_at);
});

it.each([
  ['Network', '/network', 'Observe network', interfaces],
  ['System', '/system', 'Observe units', units],
  ['Docker', '/workloads', 'Refresh Docker inventory', containers],
])('Home → %s reaches the explicit control without observing', async (source, path, action, endpoint) => {
  const user = userEvent.setup();
  stubBackend(records);
  render(<PreferencesProvider><MemoryRouter><AuthenticationProvider>
    <ViewerProvider><App /></ViewerProvider>
  </AuthenticationProvider></MemoryRouter></PreferencesProvider>);
  const panel = within(await screen.findByRole('region', { name: 'Inventory observations' }));
  await panel.findByText(network.completed_at);
  const calls = (path: string) => vi.mocked(fetch).mock.calls.filter(([input]) => urlOf(input) === path);
  for (const read of [history, interfaces, units, containers]) expect(calls(read)).toHaveLength(1);
  const agentCalls = calls('/api/v1/agent').length;
  const capabilityCalls = calls('/api/v1/agent/capabilities').length;
  await user.click(screen.getByRole('button', { name: /Re-read stored records/ }));
  await waitFor(() => expect(calls(history)).toHaveLength(2));
  await panel.findByText(/3 recent sweeps/);
  expect(row('Network')).toHaveTextContent(network.completed_at);
  expect(calls('/api/v1/agent')).toHaveLength(agentCalls);
  expect(calls('/api/v1/agent/capabilities')).toHaveLength(capabilityCalls);
  expect(row(source)).toHaveTextContent(action);
  const link = panel.getByRole('link', { name: `Open ${source} inventory` });
  expect(link).toHaveAttribute('href', path);
  link.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('button', { name: action })).toBeEnabled();
  expect(calls(endpoint)).toHaveLength(3);
  expect(calls(history)).toHaveLength(2);
  expect(calls('/api/v1/agent')).toHaveLength(agentCalls);
  expect(calls('/api/v1/agent/capabilities')).toHaveLength(capabilityCalls);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => (options?.method ?? 'GET') === 'GET')).toBe(true);
});
