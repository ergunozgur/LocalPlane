import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { reconcileMtu } from '@/api/interfaceManagement';
import type { Change, NetworkInterface, ProfileStatus, Run } from '@/api/types';
import { formatTimestamp } from '@/domain/format';
import * as runHooks from '@/hooks/useRun';
import { BACKEND } from '@/test/backend';
import restart from '@/test/fixtures/systemd-restart-succeeded.json';
import { matchesSelection } from '../network/mtuPolicy';
import { RunDetail } from './RunDetail';

let sequence = 0;
function service(): Run {
  const run = structuredClone(restart) as unknown as Run;
  run.run_id = `run_requirements_${++sequence}`;
  run.change!.run_id = run.run_id;
  return run;
}

function preview(confirmed = false): Run {
  const run = service();
  run.preview.confirmation.satisfied = confirmed;
  return { ...run, change: null, change_id: null, change_created: false, state: 'preview', finished_at: null,
    host_effect: 'none', host_mutated: false, events: [],
    confirmation: confirmed ? { ...run.confirmation!, consumed: false, consumed_at: null, consumed_by_attempt_id: null } : null };
}

const iface = BACKEND['/api/v1/network/interfaces/obj_if'] as NetworkInterface;
function mtu(written: boolean): Run {
  const { object_id, name: object_name } = iface;
  const observation = iface.observation!;
  const at = '2026-08-27T21:49:57Z';
  const run: Run = {
    run_id: `run_${(++sequence).toString(16).padStart(32, '0')}`, host_id: 'host_1', object_id, object_name,
    operation: reconcileMtu, created_at: at, state: 'preview', cancelled_at: null, finished_at: null,
    host_effect: 'none', host_mutated: false, change_created: false, change_id: null, change: null,
    checkpoint: null, guard: null, confirmation: null, events: [], note: '',
    preview: {
      preview_id: 'pv_1', preview_digest: `sha256:${'a'.repeat(64)}`, digest_version: 6, published_at: at,
      operation: { type: reconcileMtu, summary: 'Reconcile MTU', target_kind: 'network.interface' },
      what: { object_id, object_name, kind: 'field', field: 'mtu', value_type: 'integer', current: 1500, desired: 1400, expected_after: 1400 },
      why: { reason: 'controlled_field_differs', intent_id: 'intent', intent_version: 1, drift_finding_id: null },
      evidence: { observation, intent: { intent_id: 'intent', version: 1, provider: observation.provider, capability: observation.capability },
        ownership: { state: 'attributed', reason: 'host_kernel_only', claims: [], evidence_gaps: [], provider_readings: {} } },
      how: { availability: 'available', eligibility: 'guarded', blockers: ['target_is_management_path'],
        required_capability: 'network.interface.set_mtu', capability_declared_by_agent: true, provider: 'linux.link', note: '' },
      protection: { status: 'protected', management_path: 'on_management_path', evidence_id: 'path1',
        reasons: ['management_path'], reason: 'target_is_management_path', unresolved: [], missing_evidence: [] },
      guard: { availability: 'available', reason: 'guarded_execution_available', armed: false,
        window_s: 120, prerequisites: [], unmet: [], guarantee: 'agent attempts reversal' },
      risk: { tier: 'high', factors: [] },
      confirmation: { ...restart.preview.confirmation, satisfied: false, reasons: ['high risk — policy requires confirmation from medium'] },
      verification: { executed: false, provider: observation.provider, capability: observation.capability, field: 'mtu', expect: 1400, condition: 'Read back MTU' },
      recovery: { mode: 'auto', rollback_possible: true, restores_field: 'mtu', restores_value: 1500, armed: false, guarantee: 'none', reason: '' },
      validity: { state: 'current', as_of: '2026-08-27T21:50:04Z', reasons: [] },
    },
  };
  if (!written) return run;

  const p = run.preview;
  run.state = 'guarded';
  run.host_mutated = run.change_created = p.confirmation.satisfied = true;
  run.host_effect = 'written';
  run.confirmation = { confirmation_id: 'confirmation', preview_id: p.preview_id, preview_digest: p.preview_digest,
    required_method: 'typed', method: 'typed', typed_statement: object_name, policy: p.confirmation.policy,
    source: 'authenticated_request', satisfied_at: at, consumed: true, consumed_at: at, consumed_by_attempt_id: 'consume' };
  p.validity.state = 'stale';
  run.checkpoint = { checkpoint_id: 'ckpt_1', field: 'mtu', restores_value: 1500, desired_value: 1400,
    observation_id: observation.observation_id, observed_at: observation.observed_at, intent_id: 'intent', intent_version: 1,
    management_path: 'on_management_path', evidence_id: p.protection.evidence_id!, execution_correlation: {}, armed_at: at };
  run.guard = { phase: 'armed', guard_id: 'guard', holder_id: 'agent', window_s: 120, armed_at: at,
    expires_at: '2026-08-27T21:51:57Z', window_lapsed: false, restores_value: 1500, reversal_attempt_id: 'reversal',
    kept_at: null, kept_evidence_id: null, settled_at: null, settled_reason: null, fired_at: null,
    reversal_outcome: null, reversal_reason: null };
  const change = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  run.change_id = change.change_id;
  run.change = { ...change, run_id: run.run_id, host_effect: 'written', host_mutated: true, result: 'in_flight', finished_at: null,
    mutation: { ...change.mutation, outcome: 'written', reason: null, settled_at: p.validity.as_of },
    verification: { ...change.verification, outcome: 'verified', observation_id: 'after', reason: null, observed_value: 1400 },
    recovery: { ...change.recovery, required: false, state: 'not_required', reason: null, unknown: [], available_actions: [] } };
  return run;
}

function open(run: Run, profile?: ProfileStatus) {
  const get = vi.fn(async (url: string, _init: RequestInit) =>
    Response.json(url === `/api/v1/runs/${run.run_id}/profile-status` ? profile : run));
  vi.stubGlobal('fetch', get);
  render(<MemoryRouter initialEntries={[`/operations/runs/${run.run_id}`]}><Routes>
    <Route path="/operations/runs/:runId" element={<RunDetail />} />
  </Routes></MemoryRouter>);
  return get;
}
const summary = () => screen.findByRole('region', { name: 'Run requirements' });
const refresh = () => screen.getByRole('button', { name: 'Refresh Run' });

afterEach(() => {
  const requests = vi.mocked(fetch).mock.calls;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  expect(requests.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('follows one service preview through confirmation and a changed plan on explicit reads only', async () => {
  const user = userEvent.setup();
  const run = preview();
  run.state = 'awaiting_confirmation';
  const get = open(run);
  const panel = await summary();
  expect(panel).toHaveTextContent('Review outcomes · alpha.service');
  expect(panel).toHaveTextContent('medium risk');
  expect(panel).toHaveTextContent('no automatic rollback or connection guard');
  expect(panel).toHaveTextContent(formatTimestamp(run.preview.validity.as_of)!);
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeEnabled();
  expect(screen.getByTitle(/Service protection uses the effect graph/)).toBeVisible();
  expect(within(panel).queryByRole('button')).toBeNull();
  expect(get).toHaveBeenCalledTimes(1);

  run.preview.confirmation.satisfied = true;
  run.confirmation = preview(true).confirmation;
  refresh().focus();
  await user.keyboard('{Enter}');
  await within(panel).findByText(/Confirmation recorded/);
  expect(panel).toHaveTextContent(formatTimestamp(run.confirmation!.satisfied_at)!);
  expect(panel).toHaveTextContent('systemd decides authorization at dispatch');
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeEnabled();

  run.preview.validity.state = 'stale';
  run.preview.validity.reasons = [{ code: 'protection_changed', detail: {} },
    { code: 'plan_digest_changed', detail: { published: run.preview.preview_digest, current: 'private-comparison' } }];
  await user.keyboard('{Enter}');
  await within(panel).findByText(/Stale preview/);
  expect(panel).toHaveTextContent('protection changed');
  expect(panel).not.toHaveTextContent('before Apply');
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeDisabled();
  expect(document.body).not.toHaveTextContent(run.preview.preview_digest);
  expect(document.body).not.toHaveTextContent('private-comparison');
  expect(get.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(`/api/v1/runs/${run.run_id}`));
});

it.each(['digest', 'missing', 'consumed', 'statement', 'policy', 'method', 'spent'])('does not present a conflicting %s as unused approval', async kind => {
  const run = preview(true);
  if (kind === 'digest') run.confirmation!.preview_digest = 'different';
  if (kind === 'missing') run.confirmation = null;
  if (kind === 'consumed') run.confirmation!.consumed = true;
  if (kind === 'statement') run.confirmation!.typed_statement = 'never-display-this';
  if (kind === 'policy') run.confirmation!.policy = 'different';
  if (kind === 'method') run.confirmation!.required_method = 'acknowledge';
  if (kind === 'spent') run.confirmation!.consumed_at = run.confirmation!.satisfied_at;
  open(run);
  const panel = await summary();
  expect(panel).toHaveTextContent(kind === 'consumed' ? 'Confirmation consumed' : 'Confirmation mismatch');
  expect(panel).not.toHaveTextContent('before Apply');
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeDisabled();
  expect(document.body).not.toHaveTextContent('never-display-this');
  if (kind === 'digest') expect(screen.getByText(/preview digest mismatch/)).toBeVisible();
  if (kind === 'statement') expect(panel).toHaveTextContent('Do not apply');
});

it('does not offer Apply with a retained confirmation attempt for another preview', async () => {
  const run = preview(true);
  sessionStorage.setItem(`localplane.run-intents:${run.run_id}`, '["Confirming:other:other"]');
  open(run);
  expect(await summary()).toHaveTextContent('Request status unclear');
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeDisabled();
});

it('marks a retained confirmation stale on temporary read failure and disables Apply', async () => {
  const get = open(preview(true));
  const panel = await summary();
  expect(panel).toHaveTextContent('Confirmation recorded');
  get.mockResolvedValueOnce(Response.json({ error: { code: 'unavailable', message: 'Read failed' } }, { status: 503 }));
  fireEvent.click(refresh());
  expect(await screen.findByRole('alert')).toHaveTextContent('Read failed');
  expect(panel).toBeVisible();
  expect(panel).toHaveTextContent('Earlier Run evidence');
  expect(panel).toHaveTextContent('The latest read did not establish current status.');
  expect(panel).not.toHaveTextContent('Confirmation recorded');
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeDisabled();
});

it('hides the confirmed preview after denial until a matching Run read succeeds', async () => {
  const run = preview(true);
  const get = open(run);
  expect(await summary()).toHaveTextContent('Confirmation recorded');
  for (const [status, message] of [[403, 'Not allowed'], [503, 'Read failed']] as const) {
    get.mockResolvedValueOnce(Response.json({ error: { code: 'read_failed', message } }, { status }));
    fireEvent.click(refresh());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    if (status === 403) expect(alert).toHaveTextContent('Authorization / Origin refusal');
    expect(screen.queryByRole('region', { name: 'Run requirements' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Change Composer' })).toBeNull();
    expect(document.body).not.toHaveTextContent(/alpha\.service|Confirmation recorded|Earlier Run evidence/);
    expect(screen.queryByRole('button', { name: /Apply|Confirm/ })).toBeNull();
  }
  fireEvent.click(refresh());
  expect(await summary()).toHaveTextContent('Confirmation recorded');
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeEnabled();
  expect(get.mock.calls.map(([url]) => url)).toEqual(Array(4).fill(`/api/v1/runs/${run.run_id}`));
});

it('names lifecycle blockers even when confirmation is satisfiable', async () => {
  const run = preview();
  run.preview.how.eligibility = 'blocked';
  run.preview.how.blockers = ['protection_unresolved:localplane_agent', 'required_capability_undeclared'];
  run.preview.how.capability_declared_by_agent = false;
  run.preview.protection.status = 'unknown';
  open(run);
  const panel = await summary();
  expect(screen.getByRole('region', { name: 'Change Composer' })).toHaveTextContent('protection unresolved: localplane agent');
  expect(panel).toHaveTextContent('Agent did not declare systemd.service.lifecycle');
  expect(screen.getByRole('button', { name: 'Apply restart to alpha.service' })).toBeDisabled();
});

it('explains why this MTU preview needs a guard without claiming it is armed', async () => {
  const run = mtu(false);
  expect(matchesSelection(run, run, iface)).toBe(true);
  open(run);
  const panel = await summary();
  expect(panel).toHaveTextContent(`Review outcomes · ${iface.name}`);
  expect(panel).toHaveTextContent('carried the management connection');
  expect(panel).toHaveTextContent('no arming is recorded');
  expect(panel).toHaveTextContent('120 s of arming');
  expect(panel).toHaveTextContent('MTU Runs');
  expect(screen.getByText(/No guard record on this Run/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Keep|Apply|Confirm/ })).toBeNull();
});

it('does not mistake an additional blocker for a guarded-only plan', async () => {
  const run = mtu(false);
  run.preview.how.eligibility = 'blocked';
  run.preview.how.blockers.push('ownership_evidence_incomplete');
  open(run);
  expect(await summary()).toHaveTextContent('ownership evidence incomplete');
});

it('separates proof over the changed path from expired, missing or settled guard evidence', async () => {
  const run = mtu(true);
  expect(matchesSelection(run, run, iface)).toBe(true);
  open(run);
  const panel = await summary();
  expect(panel).toHaveTextContent('Connection proof outstanding');
  expect(panel).toHaveTextContent(formatTimestamp(run.guard!.expires_at)!);
  expect(panel).not.toHaveTextContent('Stale preview');
  run.guard!.window_lapsed = true;
  fireEvent.click(refresh());
  await within(panel).findByText(/Guard deadline passed/);
  expect(panel).toHaveTextContent('not proved by expiry');
  run.guard!.phase = 'fired';
  run.guard!.window_lapsed = null;
  fireEvent.click(refresh());
  await within(panel).findByText(/Recorded guard: fired/);
  expect(panel).toHaveTextContent('Guard outcome unknown');
  run.guard = null;
  fireEvent.click(refresh());
  await within(panel).findByText(/No guard record verifies arming/);
  expect(screen.queryByRole('button', { name: /Keep|Apply|Confirm/ })).toBeNull();
});

it('retains the guard obligation after a lost Apply response and a matching guarded read', async () => {
  const run = mtu(true);
  const useRun = runHooks.useRun;
  vi.spyOn(runHooks, 'useRun').mockImplementation(function useLostApply(id) {
    return { ...useRun(id), actionError: new Error('Lost Apply reply') };
  });
  sessionStorage.setItem(`localplane.run-intents:${run.run_id}`, '["Applying"]');
  open(run);
  const panel = await summary();
  expect(panel).toHaveTextContent('Connection proof outstanding');
  expect(panel).toHaveTextContent(formatTimestamp(run.guard!.expires_at)!);
  expect(screen.getByRole('alert')).toHaveTextContent('Lost Apply reply');
});

it.each(['Keeping:0', 'Applying'])('distinguishes a bound %s refusal from an uncertain request', async action => {
  const run = mtu(action === 'Keeping:0');
  sessionStorage.setItem(`localplane.run-intents:${run.run_id}`, JSON.stringify([action]));
  const marker = `localplane.mtu-refusal:${run.run_id}:${run.preview.preview_id}:${action}`;
  sessionStorage.setItem(marker, 'other-digest');
  open(run);
  const panel = await summary();
  expect(panel).toHaveTextContent('Do not repeat an uncertain request');
  sessionStorage.setItem(marker, run.preview.preview_digest);
  fireEvent.click(refresh());
  await within(panel).findByText(action === 'Applying' ? /Review Cancel Run/ : /Keep was refused/);
  expect(screen.queryByRole('button', { name: /Keep|Apply|Cancel/ })).toBeNull();
});

it('withholds connection guidance on a checkpoint for a different intent', async () => {
  const run = mtu(true);
  run.checkpoint!.intent_version = 2;
  expect(matchesSelection(run, run, iface)).toBe(false);
  open(run);
  expect(await summary()).toHaveTextContent('Guard outcome unknown');
});

it('does not turn a consumed confirmation into a verified effect or repeat request', async () => {
  const run = service();
  run.state = run.change!.result = 'recovery_required';
  run.host_effect = run.change!.host_effect = run.change!.mutation.outcome = 'write_unknown';
  run.host_mutated = run.change!.host_mutated = false;
  run.change!.verification.outcome = 'observation_unavailable';
  open(run);
  const panel = await summary();
  expect(panel).toHaveTextContent('write may have reached the host');
  expect(panel).toHaveTextContent('Inspect the Change for verification and hold status');
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toBeVisible();
  expect(screen.queryByRole('button', { name: /Apply|Confirm/ })).toBeNull();
});

it('does not invent a local control for an unknown operation with an eligible preview', async () => {
  const run = preview();
  run.operation = run.preview.operation.type = 'future.operation';
  open(run);
  expect(await summary()).toHaveTextContent('Read-only here');
  expect(screen.queryByRole('button', { name: /Apply|Confirm/ })).toBeNull();
});

it('requires matching profile status for IPv4 Apply, not just an eligible Run preview', async () => {
  const profileOperation = 'network.profile.ipv4_static';
  const run = mtu(false);
  run.operation = profileOperation;
  const p = run.preview;
  p.operation = { type: profileOperation, summary: 'Replace automatic IPv4', target_kind: 'network.interface' };
  p.what = { object_id: run.object_id, object_name: run.object_name, kind: 'profile', expected_after: 'saved and applied static IPv4' };
  p.why = { reason: 'operator_requested_action', drift_finding_id: null };
  p.evidence.intent = null;
  p.how = { ...p.how, eligibility: 'profile_checkpoint', blockers: [], provider: 'networkmanager', required_capability: profileOperation };
  p.guard = { ...p.guard, availability: 'unavailable', reason: 'operation_has_no_unattended_reversal', window_s: 0, guarantee: 'No unattended inverse.' };
  p.recovery = { ...p.recovery, mode: 'operator', restores_field: null, restores_value: null };
  p.verification = { executed: false, provider: 'networkmanager', capability: profileOperation, field: null,
    expect: p.what.expected_after, condition: 'Read back saved and applied IPv4; prove the new endpoint before Keep.' };
  const status: ProfileStatus = {
    run_id: run.run_id, change_id: null, preview_id: p.preview_id, preview_digest: p.preview_digest,
    object_id: run.object_id, interface: run.object_name, profile_uuid: '12345678-1234-1234-1234-123456789abc',
    prior_saved_version: '2', prior_applied_version: '3',
    prior: { method: 'auto', address: null, gateway: null, metric: 100, dns: [], manual_dns: false },
    requested: { method: 'manual', address: '192.0.2.3/24', gateway: '192.0.2.254', metric: 125, dns: ['192.0.2.53'], manual_dns: true },
    ownership_gaps: [], state: 'preview', result: null, reason: null, locked: false,
    plan_expires_at: new Date(Date.now() + 60000).toISOString(), checkpoint_expires_at: null,
    seconds_left: null, blocker: null, review_token: 'a'.repeat(64),
  };
  const get = open(run, { ...status, review_token: null, blocker: 'Use the device-bound TLS console.' });
  const panel = await screen.findByRole('region', { name: 'Ethernet IPv4 decision' });
  expect(await within(panel).findByText('Use the device-bound TLS console.')).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Run requirements' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Change Composer' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Apply|Confirm|Keep/ })).toBeNull();

  get.mockResolvedValueOnce(Response.json(status));
  fireEvent.click(refresh());
  expect(await within(panel).findByRole('button', { name: 'Apply static IPv4' })).toBeEnabled();
  expect(panel).toHaveTextContent('DHCP → 192.0.2.3/24');
  expect(screen.queryByRole('button', { name: /Keep|Confirm/ })).toBeNull();

  get.mockResolvedValueOnce(Response.json({ ...status, preview_digest: `sha256:${'b'.repeat(64)}` }));
  fireEvent.click(refresh());
  expect(await within(panel).findByRole('alert')).toHaveTextContent('Run or Change mismatch.');
  expect(panel).not.toHaveTextContent('192.0.2.3');
  expect(screen.queryByRole('button', { name: /Apply|Confirm|Keep/ })).toBeNull();
  const url = `/api/v1/runs/${run.run_id}`;
  expect(get.mock.calls.map(([path]) => path)).toEqual([url, ...Array(3).fill(`${url}/profile-status`)]);
});
