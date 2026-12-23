import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ManagementPath, SystemdUnit } from '@/api/types';
import { refreshAll } from '@/hooks/useResource';
import { BACKEND, urlOf } from '@/test/backend';
import fixture from '@/test/fixtures/systemd-run.json';
import { ServicePlan } from './ServicePlan';

const unit = BACKEND['/api/v1/systemd/units/obj_unit'] as SystemdUnit;
const path = BACKEND['/api/v1/management-path'] as ManagementPath;
const missing = { ...path, reason: 'management_path_unobserved',
  transport: { ...path.transport, usable: true, peer_address: '192.0.2.1', local_endpoint_address: '192.0.2.2' } };
const confirmed = { ...missing, state: 'confirmed', object_id: 'eth', object_name: 'eth0',
  reason: 'management_path_confirmed', missing_evidence: [], evidence: { observed_at: path.as_of } };
const observe = '/api/v1/management-path/observations/refresh';
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const button = () => screen.getByRole('button', { name: 'Observe management path' });
const plan = () => screen.getByRole('button', { name: 'Plan restart' });

function mount(post: () => Promise<Response>, stored: unknown = missing) {
  const writes: [string, RequestInit][] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = urlOf(input);
    if (init?.method !== 'POST') return response(stored);
    writes.push([url, init]);
    if (url === observe) return post();
    return response({ ...fixture, object_id: unit.object_id, run_id: `run_${writes.length}` }, 201);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<MemoryRouter><ServicePlan unit={unit} /></MemoryRouter>);
  return writes;
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('uses an explicit bodyless same-origin observation and only a new Plan creates another Run', async () => {
  let finish!: (r: Response) => void;
  const writes = mount(() => new Promise(resolve => { finish = resolve; }));
  await screen.findByText('Not observed');
  act(refreshAll);
  expect(writes).toEqual([]);
  fireEvent.click(plan());
  const earlier = await screen.findByRole('link', { name: /Open Composer/ });
  expect(earlier).toHaveAttribute('href', '/operations/runs/run_1');
  expect(plan()).toBeDisabled();
  expect(screen.getByText(/To plan again here/)).toHaveTextContent('or reopen Lifecycle');
  expect(screen.getByRole('link', { name: 'Operations → Runs and changes → Runs' })).toHaveAttribute('href', '/operations');
  fireEvent.click(button()); fireEvent.click(button());
  expect(plan()).toBeDisabled();
  expect(screen.getByText('Observing management path…')).toBeInTheDocument();
  expect(writes[1]).toEqual([observe, expect.objectContaining({ method: 'POST', credentials: 'same-origin',
    headers: { accept: 'application/json' } })]);
  expect(writes[1]![1]).not.toHaveProperty('body');
  finish(response({ recorded: true, management_path: confirmed }));
  await screen.findByText('Confirmed at reading');
  expect(screen.getByText(/Choose Plan for a new Run/)).toBeVisible();
  expect(screen.getByText(/via eth0/)).toHaveTextContent('192.0.2.1 → 192.0.2.2');
  expect(earlier).toHaveAttribute('href', '/operations/runs/run_1');
  expect(writes).toHaveLength(2);
  fireEvent.click(plan());
  await screen.findByText(/Open Composer/, { selector: 'a[href="/operations/runs/run_3"]' });
  expect(writes.map(([url]) => url)).toEqual(['/api/v1/runs', observe, '/api/v1/runs']);
});

it('expires a reading without posting or planning', async () => {
  vi.useFakeTimers();
  const writes = mount(async () => response({}), confirmed);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText('Confirmed at reading')).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
  expect(screen.getByText('Stale')).toBeInTheDocument();
  expect(writes).toEqual([]);
});

it.each([
  [path, false, 'Not recorded', 'transport_peer_local'],
  [{ ...confirmed, state: 'unresolved', reason: 'route_lookup_failed', missing_evidence: ['route.observe'] }, true, 'Partial', 'Missing: route.observe'],
  [{ ...confirmed, state: 'unresolved', reason: 'interface_observation_stale' }, true, 'Stale', 'interface_observation_stale'],
] as const)('distinguishes unresolved observation results: %s', async (reading, recorded, label, detail) => {
  mount(async () => response({ recorded, management_path: reading }));
  await screen.findByText('Not observed');
  fireEvent.click(button());
  await screen.findByText(new RegExp(label));
  expect(screen.getByRole('status')).toHaveTextContent(detail);
  expect(screen.queryByText('Confirmed at reading')).toBeNull();
});

it('does not present earlier success as a new result on failure or retry automatically', async () => {
  const writes = mount(async () => response({}, 503), confirmed);
  await screen.findByText('Confirmed at reading');
  fireEvent.click(button());
  await screen.findByText(/Observation failed/);
  expect(screen.queryByText('Confirmed at reading')).toBeNull();
  expect(button()).toBeEnabled();
  expect(writes).toHaveLength(1);
});

it('keeps malformed evidence unavailable and does not unlock a previous plan on failure', async () => {
  const writes = mount(async () => response({ recorded: true, management_path: {} }), {});
  await screen.findByText(/Stored path unavailable/);
  fireEvent.click(plan());
  await screen.findByRole('link', { name: /Open Composer/ });
  fireEvent.click(button());
  await screen.findByText(/Observation failed/);
  expect(plan()).toBeDisabled();
  expect(writes.map(([url]) => url)).toEqual(['/api/v1/runs', observe]);
});
