import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { Change, Run } from '@/api/types';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import runFixture from '@/test/fixtures/systemd-run.json';
import { ChangeDetail } from './ChangeDetail';

afterEach(() => vi.unstubAllGlobals());

const start = '2026-08-27T21:51:00Z';
const finish = '2026-08-27T21:51:30Z';
const release = '2026-08-27T21:52:00Z';
let sequence = 0;

function record() {
  const run = structuredClone(runFixture) as Run;
  run.run_id = 'run+audit';
  run.change_id = `audit_${++sequence}`;
  run.change_created = true;
  run.state = 'recovery_required';
  run.preview.confirmation.satisfied = true;
  run.confirmation = {
    confirmation_id: 'apply-grant', preview_id: run.preview.preview_id, preview_digest: run.preview.preview_digest,
    required_method: 'typed', method: 'typed', typed_statement: 'private statement', policy: run.preview.confirmation.policy,
    source: 'authenticated_request', satisfied_at: '2026-08-27T21:49:00Z',
    consumed: true, consumed_at: '2026-08-27T21:49:30Z', consumed_by_attempt_id: 'execution-1',
  };
  const change = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  Object.assign(change, {
    change_id: run.change_id, run_id: run.run_id, host_id: run.host_id, object_id: run.object_id,
    object_name: run.object_name, operation: run.operation, change_kind: 'action', action: 'restart',
    preview_id: run.preview.preview_id,
  });
  change.events = [];
  change.mutation.attempt_id = 'dispatch-1';
  change.mutation.detail = { payload: 'private payload' };
  run.change = change;
  change.recovery.revision = 3;
  const retry: Change['recovery']['attempts'][number] = {
    attempt_id: 'retry-1', sequence: 1, kind: 'retry', started_at: start, finished_at: finish, outcome: 'interrupted',
    refusal_code: null, releases_hold: false, management_path: 'unknown', protection_evidence_id: null,
    evidence: change.verification, host_effect: 'write_unknown', confirmation_id: 'retry-grant',
    mutation: { ...change.mutation, attempt_id: 'dispatch-2', dispatch_began_at: start, settled_at: finish },
    verification: { ...change.verification, outcome: 'not_attempted' }, note: null, operator_statement: null,
  };
  change.recovery.attempts = [retry];
  return { change, run, retry };
}

function openChange(change: Change, run: Run | Response) {
  stubBackend({
    [`/api/v1/changes/${change.change_id}`]: change,
    '/api/v1/runs/run%2Baudit': run, '/api/v1/changes/recovery-holds': { total_count: 0, changes: [] },
  });
  render(<MemoryRouter initialEntries={[`/operations/changes/${change.change_id}`]}>
    <Routes>
      <Route path="/operations/changes/:changeId" element={<ChangeDetail />} />
      <Route path="/operations/runs/:runId" element={<p>Run detail</p>} />
    </Routes>
  </MemoryRouter>);
}

function show(change: Change, run: Run | Response) {
  openChange(change, run);
  return screen.findByRole('region', { name: 'Change audit' });
}

it('traces Apply and an interrupted recovery write through a later manual release, then follows the exact Run', async () => {
  const user = userEvent.setup();
  const { change, run, retry } = record();
  change.recovery.attempts.push({
    ...retry, attempt_id: 'manual-2', sequence: 2, kind: 'resolve', started_at: release, finished_at: release,
    outcome: 'resolved', releases_hold: true, mutation: null, verification: null, confirmation_id: null,
    host_effect: 'none', note: 'private note', operator_statement: 'private operator statement',
  });
  Object.assign(change.recovery, {
    state: 'resolved', released_at: release, released_by: 'resolve', released_by_attempt_id: 'manual-2', object_write_locked: false,
  });
  const audit = await show(change, run);
  expect(audit).toHaveTextContent('Apply dispatch-1');
  expect(audit).toHaveTextContent('apply-grant for preview');
  expect(audit).toHaveTextContent('Consumed by execution execution-1');
  expect(audit).toHaveTextContent('Original result: recovery_required');
  expect(audit).toHaveTextContent('Released by manual-2');
  expect(audit).toHaveTextContent('manual release, not repair');
  await user.click(within(audit).getByText('Recovery attempts and confirmations', { selector: 'summary span' }));
  const table = within(audit).getByRole('table', { name: 'Recovery attempts and confirmations' });
  expect(table).toBeVisible();
  const interrupted = within(table).getByRole('row', { name: /interrupted/ });
  for (const value of ['retry-1', 'dispatch-2', 'retry-grant', start, finish, 'write_unknown', 'After: not_attempted']) {
    expect(interrupted).toHaveTextContent(value);
  }
  expect(within(table).getByRole('row', { name: /manual-2/ })).not.toHaveTextContent('retry-grant');
  expect(audit).not.toHaveTextContent('private');
  expect(vi.mocked(fetch).mock.calls.map(([url, init]) => [urlOf(url), init?.method])).toEqual([
    [`/api/v1/changes/${change.change_id}`, 'GET'], ['/api/v1/changes/recovery-holds', 'GET'],
    ['/api/v1/runs/run%2Baudit', 'GET'],
  ]);
  const link = screen.getByRole('link', { name: /Original Run/ });
  expect(link).toHaveAttribute('href', '/operations/runs/run%2Baudit');
  await user.click(link);
  expect(screen.getByText('Run detail')).toBeVisible();
});

it.each(['digest', 'target', 'consumption', 'confirmation', 'time', 'backlink'] as const)('does not attribute Apply with a wrong or absent %s', async fault => {
  const { change, run } = record();
  if (fault === 'digest') run.confirmation!.preview_digest = 'different';
  if (fault === 'target') run.object_id = 'replacement';
  if (fault === 'consumption') run.confirmation!.consumed_by_attempt_id = null;
  if (fault === 'confirmation') run.confirmation = null;
  if (fault === 'time') run.confirmation!.consumed_at = 'not-a-time';
  if (fault === 'backlink') run.change = null;
  const audit = await show(change, run);
  expect(audit).not.toHaveTextContent('apply-grant');
  expect(audit).toHaveTextContent(/Conflict:|not established|No Apply confirmation/);
  expect(audit).toHaveTextContent('Unresolved · object still held');
});

it.each(['change', 'run', 'nested', 'matching'])('checks Apply execution against the %s transcript', async source => {
  const { change, run } = record();
  run.change = structuredClone(change);
  const transcript = source === 'change' ? change.events : source === 'nested' ? run.change.events : run.events;
  transcript.push({ sequence: 1, event: 'confirmation_consumed', occurred_at: start,
    change_id: null, state_from: null, state_to: null,
    detail: { purpose: 'apply', confirmation_id: 'apply-grant',
      attempt_id: source === 'matching' ? 'execution-1' : 'different-execution' } });
  const audit = await show(change, run);
  if (source === 'matching') expect(audit).toHaveTextContent('Consumed by execution execution-1');
  else {
    expect(audit).toHaveTextContent('Conflict: Apply confirmation or execution');
    expect(audit).not.toHaveTextContent('Consumed by execution');
  }
  expect(audit).toHaveTextContent('Apply dispatch-1');
});

it.each(['exact', 'statement', 'required method', 'source', 'digest', 'attempt'] as const)('checks the exact operator acknowledgement: %s', async fault => {
  const { change, run } = record();
  const grant = run.confirmation!;
  Object.assign(grant, { policy: 'operator-choice/1', method: 'acknowledge', required_method: 'acknowledge', typed_statement: null });
  if (fault !== 'attempt') grant.consumed_by_attempt_id = change.mutation.attempt_id;
  if (fault === 'statement') grant.typed_statement = 'not a click';
  if (fault === 'required method') grant.required_method = 'typed';
  if (fault === 'source') grant.source = 'automation';
  if (fault === 'digest') grant.preview_digest = 'different';
  const audit = await show(change, run);
  if (fault === 'exact') {
    expect(audit).toHaveTextContent('Operator acknowledgement · operator-choice/1');
    expect(audit).toHaveTextContent('Consumed by execution dispatch-1');
    expect(audit).not.toHaveTextContent('separate IDs');
    expect(audit).toHaveTextContent('write_unknown');
  } else {
    expect(audit).toHaveTextContent('Conflict: confirmation');
    expect(audit).not.toHaveTextContent('Operator acknowledgement');
  }
});

it.each([false, true])('distinguishes a recorded grant from later consumption even without an actionable hold: %s', async consumed => {
  const { change, run, retry } = record();
  change.recovery.attempts = [];
  change.recovery.available_actions = ['retry'];
  change.recovery.confirmation_requirement = { method: 'typed', object_name: change.object_name, policy: 'typed policy' };
  change.recovery.authority = { ...run.confirmation!, confirmation_id: 'retry-grant', policy: 'typed policy' };
  if (consumed) {
    run.change = structuredClone(change);
    run.change.recovery.authority = null;
    run.change.recovery.revision++;
    run.change.recovery.attempts = [retry];
  }
  const audit = await show(change, run);
  expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  if (consumed) {
    expect(audit).toHaveTextContent('Conflict: outstanding grant');
    expect(screen.getByText(/Refresh recorded status before retrying/)).toBeVisible();
    expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  } else {
    expect(audit).toHaveTextContent('Outstanding retry-grant');
    expect(audit).toHaveTextContent('not evidence of a retry');
  }
});

it.each(['read', 'write', 'conflict'])('reconciles a later release by exact attempt and evidence: %s', async mode => {
  const { change, run, retry } = record();
  const verified = { ...change.verification, outcome: 'verified', observation_id: 'later-proof', reason: null };
  if (mode === 'read') {
    Object.assign(retry, { outcome: 'proven', mutation: null, host_effect: 'none', confirmation_id: null,
      evidence: verified, verification: null });
  } else {
    retry.outcome = 'verified';
    retry.mutation!.outcome = 'written';
    retry.host_effect = 'written';
    retry.verification = verified;
  }
  retry.releases_hold = true;
  Object.assign(change.recovery, {
    state: 'resolved', released_at: finish, released_by: 'retry', object_write_locked: false,
    released_by_attempt_id: mode === 'conflict' ? 'different' : retry.attempt_id,
  });
  const audit = await show(change, run);
  expect(audit).toHaveTextContent('Original result: recovery_required');
  if (mode === 'conflict') {
    expect(audit).toHaveTextContent('could not be reconciled');
    expect(audit).not.toHaveTextContent('Released by');
  } else {
    expect(audit).toHaveTextContent('Released by retry-1');
    expect(audit).toHaveTextContent(mode === 'read' ? 'later proof without a write' : 'later retry verified');
  }
});

it.each(['grant', 'dispatch', 'change', 'run', 'nested', 'matching'] as const)(
  'checks the whole retry binding in both histories: %s', async fault => {
    const { change, run, retry } = record();
    const event = { sequence: 3, event: 'recovery_confirmation_consumed', occurred_at: start,
      change_id: fault === 'change' ? 'other' : change.change_id, state_from: null, state_to: null,
      detail: { attempt_id: ['grant', 'dispatch', 'run'].includes(fault) ? 'other' : retry.attempt_id,
        mutation_attempt_id: fault === 'grant' ? 'other-write' : retry.mutation!.attempt_id,
        confirmation_id: fault === 'dispatch' ? 'other-grant' : retry.confirmation_id } };
    if (fault === 'run') run.events.push(event);
    else if (fault === 'nested') {
      run.change = structuredClone(change);
      run.change.recovery.attempts[0]!.attempt_id = 'other';
    } else change.events.push(event);
    const audit = await show(change, run);
    const history = screen.getByRole('region', { name: 'Recovery console' });
    if (fault === 'matching') {
      expect(audit).toHaveTextContent('Recorded with dispatch');
      expect(history).toHaveTextContent('retry-grant');
    } else {
      expect(audit).toHaveTextContent('ID conflict');
      expect(history).toHaveTextContent('Unconfirmed · see Change audit');
      expect(document.body).not.toHaveTextContent('retry-grant');
    }
  });

it('flags reused and contradictory recovery IDs instead of attributing the outstanding grant', async () => {
  const { change, run, retry } = record();
  change.recovery.authority = { ...run.confirmation!, confirmation_id: 'retry-grant' };
  change.recovery.attempts.push({ ...retry, sequence: 2, attempt_id: 'retry-2', confirmation_id: 'wrong',
    mutation: { ...retry.mutation!, attempt_id: 'dispatch-3' } });
  change.events.push({ sequence: 3, event: 'recovery_confirmation_consumed', occurred_at: start,
    change_id: change.change_id, state_from: null, state_to: null,
    detail: { attempt_id: 'retry-2', mutation_attempt_id: 'dispatch-3', confirmation_id: 'different' } });
  const audit = await show(change, run);
  expect(audit).toHaveTextContent('Conflict: outstanding grant');
  fireEvent.click(within(audit).getByText(/ID conflict/));
  expect(within(audit).getAllByText(/Conflict: confirmation or attempt IDs/)).toHaveLength(2);
  expect(audit).not.toHaveTextContent('Recorded with dispatch');
});

it('hides the Change audit when access to the linked Run is denied', async () => {
  const { change } = record();
  openChange(change, new Response('denied', { status: 403 }));
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByRole('region', { name: 'Change audit' })).toBeNull();
  expect(document.body).not.toHaveTextContent(/apply-grant|dispatch-1|retry-1/);
});

it('distinguishes refusal from spending an outstanding grant without an accessible Run', async () => {
  const { change, run, retry } = record();
  change.recovery.authority = { ...run.confirmation!, confirmation_id: 'waiting' };
  Object.assign(retry, { outcome: 'refused', mutation: null, host_effect: 'none', confirmation_id: null, verification: null });
  // An unavailable Run can leave a readable Change; denial hides the whole snapshot.
  const audit = await show(change, new Response('unavailable', { status: 503 }));
  expect(audit).toHaveTextContent('Linked Run unavailable');
  expect(audit).toHaveTextContent('Outstanding waiting');
  expect(audit).toHaveTextContent('Refused before dispatch');
  expect(audit).not.toHaveTextContent('Consumed by');
});

it('keeps a boundary with no dispatch or finish distinct from a written result and a recovery hold', async () => {
  const { change, run } = record();
  change.finished_at = null;
  change.result = 'in_flight';
  Object.assign(change.mutation, { dispatch_began_at: null, outcome: null });
  Object.assign(change.recovery, { attempts: [], required: false, state: 'not_required' });
  const audit = await show(change, run);
  expect(audit).toHaveTextContent('No dispatch marker recorded · write unsettled');
  expect(audit).toHaveTextContent('in_flight · no finish recorded');
  expect(audit).not.toHaveTextContent(/released|unlocked/i);
});

it('hides retained non-MTU evidence across denial, retry and failure until a successful read', async () => {
  const { change, run } = record();
  await show(change, run);
  const mock = vi.mocked(fetch);
  const original = mock.getMockImplementation()!;
  const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh recorded status' }));
  for (const status of [403, 503]) {
    mock.mockResolvedValueOnce(new Response('unavailable', { status }));
    refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent(`HTTP ${status}`);
    expect(document.body).not.toHaveTextContent(/apply-grant|dispatch-1|retry-1/);
    expect(screen.queryByRole('region', { name: 'Recovery console' })).toBeNull();
  }
  mock.mockImplementation(original);
  refresh();
  expect(screen.queryByRole('region', { name: 'Change audit' })).toBeNull();
  expect(await screen.findByRole('region', { name: 'Change audit' })).toHaveTextContent('apply-grant');
});
