import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Installation, InstallationBuild } from '@/api/types';
import { InstallationPlate } from './Settings';

afterEach(() => vi.unstubAllGlobals());

const time = '2026-11-09T08:00:00Z';
const earlier = '2026-11-09T07:15:00Z';
const backendId = `sha256:${'b'.repeat(64)}`;
const agentId = `sha256:${'a'.repeat(64)}`;
const build = (name: string): InstallationBuild => ({
  status: 'packaged', build_id: name === 'backend' ? backendId : agentId, version: '0.1.0', source_commit: 'base-commit',
  source_tree: null, source_dirty: true, source_digest: `sha256:source-${name}`, reasons: [],
  process: name, manifest_sha256: null, console_digest: null, file_count: null,
  migration_count: null, dependencies: [], platform: null, loaded_at: time,
});
function fixture(): Installation {
  return {
    generated_at: time, backend: build('backend'),
    agent: { reachable: true, source: 'live', as_of: time, agent_instance_id: 'process-2',
      build: build('agent'), error: null, maintenance: null, agent_version: '0.1.0', pid: null, started_at: null },
    console: { status: 'matched', actual_digest: 'sha256:loaded-console', manifest_digest: 'sha256:loaded-console',
      matches: true, asset_count: 1, reasons: [] },
    schema_identity: { status: 'matched', applied: [{ version: 1, name: 'init', checksum: 'schema-checksum' }],
      manifest_migrations: {}, matches: true, reasons: [] },
    maintenance: { status: 'active', active: true, window: { window_id: 'window-one', state: 'active',
      generation: 1, opened_at: time, closed_at: null, accepted_at: null, release_build_id: null,
      snapshot_id: null, reason: null, outcome: null }, refusal: null, root_id: null, as_of: time },
    providers: { source: 'recorded', as_of: time, capabilities: [], reasons: ['cached_not_live_health'] },
    gaps: [],
  };
}
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const comparison = () => screen.getByRole('region', { name: 'Component comparison' });

function fencedPair(): Installation {
  const data = fixture();
  data.agent.build = { ...build('agent'), build_id: backendId, loaded_at: earlier };
  data.maintenance.window!.release_build_id = agentId;
  data.agent.maintenance = structuredClone(data.maintenance);
  return data;
}

function openDiagnostics() {
  const rendered = render(<StrictMode><InstallationPlate /></StrictMode>);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Read installation diagnostics' }));
  expect(fetch).toHaveBeenCalledTimes(1);
  return rendered;
}

async function show(data: Installation) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(data)));
  openDiagnostics();
  return screen.findByRole('region', { name: 'Component comparison' });
}

it('keeps backend, agent, loaded console, schema and fence identities separate', async () => {
  const fetch = vi.fn().mockResolvedValue(response(fixture()));
  vi.stubGlobal('fetch', fetch);
  openDiagnostics();
  expect(await screen.findByText(backendId)).toBeInTheDocument();
  expect(within(screen.getByRole('region', { name: 'Agent build' })).getByText(agentId)).toBeInTheDocument();
  expect(screen.getAllByText('0.1.0')).toHaveLength(2);
  expect(comparison()).toHaveTextContent('Packaged buildsBackend and agent differ');
  expect(comparison()).toHaveTextContent('FencesUnknown for agent');
  expect(screen.getByText(`Backend process · ${time}`)).toBeVisible();
  expect(screen.getByText(`Live agent · ${time}`)).toBeVisible();
  expect(screen.getAllByText('sha256:loaded-console')).toHaveLength(2);
  expect(screen.getByText('window-one')).toBeInTheDocument();
  expect(screen.getByText('cached_not_live_health')).toBeInTheDocument();
  expect(screen.getByText(/unknown; no capability evidence/)).toBeInTheDocument();
  expect(screen.queryByText(/all providers ready/i)).not.toBeInTheDocument();
  await userEvent.click(screen.getByText('Applied schema checksums'));
  expect(screen.getByText('schema-checksum')).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe('/api/v1/installation');
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', credentials: 'same-origin' });
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Re-read']);
});

it('compares running builds, not the release at window open, without clearing the fence or separate checks', async () => {
  const data = fencedPair();
  data.console = { ...data.console, status: 'mismatched', matches: false, actual_digest: 'other' };
  data.schema_identity = { ...data.schema_identity, status: 'unknown', matches: null };
  const result = await show(data);
  expect(result).toHaveTextContent('Packaged buildsMatchFencesBoth activeWindow IDsMatchGenerationsMatch');
  expect(result).toHaveTextContent('Loaded console: mismatched · Schema: unknown');
  expect(result).toHaveTextContent('Intended bundleNot checked here');
  expect(screen.getByText(/fresh read, compare both build IDs/)).toHaveTextContent(/migration checksums offline.*release.json/);
  expect(screen.getByText(/sign in again and re-read/)).toHaveTextContent(/do not verify the update/);
  expect(screen.queryByText(agentId)).not.toBeInTheDocument();
});

it.each(['fence', 'window', 'generation'])('identifies a difference in just the %s', async (field) => {
  const data = fencedPair();
  const agent = data.agent.maintenance!;
  if (field === 'fence') {
    agent.status = agent.window!.state = 'closed';
    agent.active = false;
  }
  if (field === 'window') agent.window!.window_id = 'window-two';
  if (field === 'generation') agent.window!.generation = 2;
  agent.as_of = '2026-11-09T08:00:01Z';
  const result = await show(data);
  expect(result).toHaveTextContent('Packaged buildsMatch');
  expect(result).toHaveTextContent(`Fences${field === 'fence' ? 'Backend and agent differ' : 'Both active'}`);
  expect(result).toHaveTextContent(`Window IDs${field === 'window' ? 'Backend and agent differ' : 'Match'}`);
  expect(result).toHaveTextContent(`Generations${field === 'generation' ? 'Backend and agent differ' : 'Match'}`);
  const detail = screen.getByRole('region', { name: 'Agent build' });
  expect(detail).toHaveTextContent(`As of ${agent.as_of}`);
  expect(detail).toHaveTextContent(`Window${agent.window!.window_id}Generation${agent.window!.generation}`);
});

it('preserves independent differences when source builds and partial windows cannot be compared', async () => {
  const data = fencedPair();
  data.backend = { ...data.backend, status: 'unbundled', build_id: null };
  data.agent.maintenance!.window!.generation = 0;
  data.agent.maintenance!.window!.window_id = 'different';
  const result = await show(data);
  expect(result).toHaveTextContent('Packaged buildsUnknown for backend');
  expect(result).toHaveTextContent('Window IDsBackend and agent differGenerationsUnknown for agent');
  expect(screen.getByText('unbundled')).toBeVisible();
});

it('does not equate missing build IDs, unknown fences or empty windows', async () => {
  const data = fencedPair();
  data.backend.build_id = data.agent.build!.build_id = null;
  data.maintenance = { ...data.maintenance, status: 'unknown', window: null };
  data.agent.maintenance = data.maintenance;
  const result = await show(data);
  expect(within(result).getAllByText('Unknown for both components')).toHaveLength(4);
});

it('keeps window differences visible when backend marker inspection fails after reading the window', async () => {
  const data = fencedPair();
  data.maintenance.status = 'unknown';
  data.maintenance.active = false;
  data.maintenance.refusal = { code: 'marker_unreadable', message: 'Cannot read marker', detail: {} };
  data.maintenance.window!.window_id = 'another-window';
  data.maintenance.window!.generation = 3;
  const result = await show(data);
  expect(result).toHaveTextContent('FencesUnknown for backendWindow IDsBackend and agent differGenerationsBackend and agent differ');
  expect(screen.getByText('marker_unreadable — Cannot read marker')).toBeVisible();
});

it.each(['recorded', 'live'] as const)('does not compare older %s agent facts even with identical IDs', async (source) => {
  const data = fencedPair();
  data.agent = { ...data.agent, source, reachable: source === 'live', as_of: earlier };
  const result = await show(data);
  expect(result).toHaveTextContent('No live agent evidence for this read');
  expect(within(result).getAllByText('Unknown for agent')).toHaveLength(4);
  expect(screen.getByText(`${source === 'live' ? 'Unconfirmed agent response' : source} · ${earlier}`)).toBeVisible();
});

it('withdraws just the older fence and window comparisons even within a millisecond', async () => {
  const data = fencedPair();
  const before = '2026-11-09T08:00:00.001001Z';
  data.generated_at = data.agent.as_of = data.maintenance.as_of = '2026-11-09T08:00:00.001002Z';
  data.agent.maintenance!.as_of = before;
  data.agent.maintenance!.refusal = { code: 'pending', message: 'Restore incomplete', detail: {} };
  data.schema_identity.status = 'mismatched';
  const result = await show(data);
  expect(result).toHaveTextContent('Packaged buildsMatch');
  expect(within(result).getAllByText('Unknown for agent')).toHaveLength(3);
  expect(result).toHaveTextContent('Loaded console: matched · Schema: mismatched');
  expect(screen.getByText('pending — Restore incomplete')).toBeVisible();
  expect(screen.getByText(`As of ${before}`)).toBeVisible();
  expect(screen.getByText(/active · not confirmed for this read/)).toBeVisible();
});

it('labels unavailable agent evidence and unknown fence, never false all-clear', async () => {
  const data = fixture();
  data.agent = { ...data.agent, reachable: false, source: 'unavailable', build: null,
    error: { code: 'agent_unreachable', message: 'No live response', detail: {} } };
  data.maintenance = { ...data.maintenance, status: 'unknown', active: false, window: null,
    refusal: { code: 'witness_malformed', message: 'Cannot prove fence state', detail: {} } };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(data)));
  openDiagnostics();
  expect(await screen.findByText('agent_unreachable — No live response')).toBeInTheDocument();
  const agent = screen.getByRole('region', { name: 'Agent build' });
  expect(within(agent).queryByText(backendId)).not.toBeInTheDocument();
  expect(comparison()).toHaveTextContent('Packaged buildsUnknown for agent');
  expect(screen.getByText('witness_malformed — Cannot prove fence state')).toBeInTheDocument();
  expect(screen.queryByText('healthy')).not.toBeInTheDocument();
});

it('shows loading and retains timestamped previous evidence after manual read failure', async () => {
  let resolve: (value: Response) => void = () => {};
  const fetch = vi.fn().mockImplementationOnce(() => new Promise<Response>((r) => { resolve = r; }))
    .mockResolvedValueOnce(response({ error: { code: 'diagnostic_unavailable', message: 'Try a later read', detail: {} } }, 503))
    .mockResolvedValueOnce(response(fixture()));
  vi.stubGlobal('fetch', fetch);
  openDiagnostics();
  expect(screen.getByRole('button', { name: 'Reading…' })).toBeDisabled();
  expect(screen.getByText('Reading installation diagnostics…')).toBeInTheDocument();
  await act(async () => resolve(response(fencedPair())));
  expect(comparison()).toHaveTextContent('Packaged buildsMatch');
  const user = userEvent.setup();
  const reread = screen.getByRole('button', { name: 'Re-read' });
  reread.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent('diagnostic_unavailable');
  expect(screen.getByText(/Previous diagnostic read — not refreshed/)).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Component comparison' })).not.toBeInTheDocument();
  expect(screen.queryByText(/Live agent/)).not.toBeInTheDocument();
  expect(screen.getByText(`Previous response · ${time}`)).toBeVisible();
  expect(screen.getAllByText(backendId)).toHaveLength(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  await user.click(reread);
  expect(comparison()).toHaveTextContent('Packaged buildsBackend and agent differFencesUnknown for agent');
  expect(screen.queryByText(/Previous diagnostic read/)).not.toBeInTheDocument();
});

it('restores identical results only with the new read’s own evidence after a failed refresh', async () => {
  const next = fencedPair();
  const after = '2026-11-09T09:00:00Z';
  next.generated_at = next.agent.as_of = next.maintenance.as_of = next.agent.maintenance!.as_of = after;
  let finish: (value: Response) => void = () => {};
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(fencedPair()))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(response(next)));
  openDiagnostics();
  const user = userEvent.setup();
  expect(await screen.findByText(`Live agent · ${time}`)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Re-read' }));
  expect(screen.queryByRole('region', { name: 'Component comparison' })).not.toBeInTheDocument();
  expect(screen.getByText(`Previous response · ${time}`)).toBeVisible();
  await act(async () => finish(response({}, 503)));
  expect(screen.getByRole('alert')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Re-read' }));
  expect(await screen.findByText(`Live agent · ${after}`)).toBeVisible();
  expect(screen.getAllByText(`As of ${after}`)).toHaveLength(2);
  expect(screen.queryByText(`Previous response · ${time}`)).not.toBeInTheDocument();
  expect(comparison()).toHaveTextContent('Packaged buildsMatchFencesBoth active');
});

it.each([null, {}, { backend: { build_id: 'fake' } }])('refuses malformed/empty diagnostic response %s', async (body) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body)));
  openDiagnostics();
  expect(await screen.findByRole('alert')).toHaveTextContent('unavailable or incompatible');
  expect(screen.queryByText('fake')).not.toBeInTheDocument();
});

it('aborts a pending read on unmount without attempting a mutation', () => {
  const fetch = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));
  vi.stubGlobal('fetch', fetch);
  const rendered = openDiagnostics();
  const signal = fetch.mock.calls[0]?.[1]?.signal as AbortSignal;
  rendered.unmount();
  expect(signal.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['agent_cached', 'recorded', 'unavailable'] as const)('keeps %s provider source with unknown timestamp explicit', async (source) => {
  const data = fixture();
  data.providers = { source, as_of: null, capabilities: [], reasons: ['not_live_health'] };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(data)));
  openDiagnostics();
  expect(await screen.findByText(`${source} · timestamp unknown`)).toBeInTheDocument();
  expect(screen.getByText('not_live_health')).toBeInTheDocument();
});

it('refuses a fictitious live provider-health source', async () => {
  const data = fixture();
  const incompatible = { ...data, providers: { ...data.providers, source: 'live' } };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(incompatible)));
  openDiagnostics();
  expect(await screen.findByRole('alert')).toHaveTextContent('unavailable or incompatible');
});

it('surfaces the final diagnostic contract gaps without inventing readiness', async () => {
  const data = fixture();
  data.gaps = ['agent_identity_unavailable', 'provider_capabilities_cached'];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(data)));
  openDiagnostics();
  expect(await screen.findByText('Diagnostic gaps: agent_identity_unavailable · provider_capabilities_cached')).toBeInTheDocument();
});
