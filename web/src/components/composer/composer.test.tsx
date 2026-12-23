import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { RunDetail } from '@/routes/operations/RunDetail';
import { RunComposer } from './RunComposer';
import { ServicePlan } from './ServicePlan';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { WATCH_BUDGET, WATCH_INTERVAL } from '@/hooks/durableOperation';
import type { Change, Run, SystemdUnit } from '@/api/types';
import fixture from '@/test/fixtures/systemd-run.json';
import backendSuccess from '@/test/fixtures/systemd-restart-succeeded.json';
import { BACKEND } from '@/test/backend';

let sequence = 0;
function planned(): Run {
  const run = structuredClone(fixture) as unknown as Run;
  run.run_id = `composer_${++sequence}`;
  run.preview.how = { ...run.preview.how, provider: 'systemd', availability: 'available', eligibility: 'eligible', blockers: [], note: 'Eligible ordinary service action.' };
  run.preview.protection = { ...run.preview.protection, status: 'clear', unresolved: [], missing_evidence: [] };
  run.preview.confirmation = { ...run.preview.confirmation, method: 'acknowledge', required: true, satisfiable: true, satisfied: false, unsatisfiable_reason: null };
  return run;
}
function confirmed(run: Run): Run {
  return { ...run, preview: { ...run.preview, confirmation: { ...run.preview.confirmation, satisfied: true } }, confirmation: {
    confirmation_id: 'confirmation', preview_id: run.preview.preview_id, preview_digest: run.preview.preview_digest,
    required_method: run.preview.confirmation.method, method: run.preview.confirmation.method, typed_statement: null,
    policy: run.preview.confirmation.policy, source: 'authenticated_request', satisfied_at: '2026-08-27T21:50:00Z',
    consumed: false, consumed_at: null, consumed_by_attempt_id: null,
  } };
}
function operatorSuccess(run: Run): Run {
  const result = succeeded(confirmed(run));
  result.confirmation = { ...result.confirmation!, policy: 'operator-choice/1',
    method: 'acknowledge', required_method: 'acknowledge', typed_statement: null,
    consumed_by_attempt_id: result.change!.mutation.attempt_id };
  return result;
}
function succeeded(run: Run): Run {
  const base = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  const began = '2026-08-27T21:50:01Z';
  const finished = '2026-08-27T21:50:02Z';
  const change: Change = {
    ...base,
    change_id: `change_${run.run_id}`, run_id: run.run_id, preview_id: run.preview.preview_id,
    host_id: run.host_id, object_id: run.object_id, object_name: run.object_name, operation: run.operation,
    checkpoint_id: null, change_kind: 'action', field: null, before_value: null, desired_value: null,
    action: run.preview.what.action ?? null, observed_state: run.preview.what.observed_state ?? null,
    expected_state: run.preview.what.expected_state ?? null,
    host_effect: 'written', host_mutated: true, result: 'succeeded', finished_at: finished, events: [],
    mutation: { outcome: 'written', attempt_id: 'apl_restart', provider: 'systemd', method: 'restart',
      reason: null, dispatch_began_at: began, settled_at: finished, detail: {} },
    verification: { outcome: 'verified', observation_id: 'post_write_observation', observed_value: null,
      expected_value: null, observed_state: 'active', expected_state: run.preview.what.expected_state ?? null, reason: null },
    rollback: { ...base.rollback, restores_value: null, verification: { ...base.rollback.verification, expected_value: null } },
    recovery: { ...base.recovery, required: false, state: 'not_required', reason: null, known: {}, unknown: [],
      object_write_locked: false, revision: 0, confirmation_requirement: { method: 'none', object_name: run.object_name, policy: '' }, available_actions: [] },
  };
  return { ...run, state: 'succeeded', host_effect: 'written', host_mutated: true, change_created: true,
    change_id: change.change_id, change, finished_at: finished,
    confirmation: { ...run.confirmation!, consumed: true, consumed_at: began, consumed_by_attempt_id: 'att_confirmation_consumption' } };
}
const applyWarning = /An apply request was attempted from this tab/;
const applyName = 'Apply restart to ModemManager.service';
const confirmationWarning = /A confirmation request was attempted/;
const budgetWarning = /Automatic read budget reached/;
const staleWarning = /Retained Run data may be stale/;
const confirmationIntent = (run: Run) => `Confirming:${run.preview.preview_id}:${run.preview.preview_digest}`;
const intentKey = (run: Run) => `localplane.run-intents:${run.run_id}`;
function show(run: Run) {
  return render(<MemoryRouter initialEntries={[`/operations/runs/${run.run_id}`]}><Routes>
    <Route path="/operations/runs/:runId" element={<RunDetail />} />
    <Route path="/operations" element={<p>Operations list</p>} />
  </Routes></MemoryRouter>);
}
function showComposer(run: Run) {
  const controller: React.ComponentProps<typeof RunComposer>['controller'] = {
    run, data: run, pending: null, reading: false, readCurrent: true, readError: null, readDenied: false,
    actionError: null, applyResponseLoss: null, applyAttempted: false, confirmationAttempted: false,
    intents: [], watchStopped: false, act: vi.fn(), refresh: vi.fn(),
  };
  return render(<MemoryRouter><RunComposer run={run} controller={controller} /></MemoryRouter>);
}
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); sessionStorage.clear(); });

it.each(['start', 'stop', 'restart'] as const)('plans %s with only typed operation and object identity', async (verb) => {
  const run = planned();
  const unit = BACKEND['/api/v1/systemd/units/obj_unit'] as SystemdUnit;
  run.object_id = unit.object_id;
  run.operation = `systemd.service.${verb}`;
  const fetch = vi.fn().mockResolvedValueOnce(response(BACKEND['/api/v1/management-path']))
    .mockResolvedValueOnce(response(run, 201)); vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><ServicePlan unit={unit} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: `Plan ${verb}` }));
  await screen.findByRole('link', { name: /Open Composer/ });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/v1/management-path', expect.objectContaining({ method: 'GET' }));
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/v1/runs', expect.objectContaining({ method: 'POST' }));
  expect(JSON.parse(fetch.mock.calls[1]?.[1].body as string)).toEqual({ operation: { type: `systemd.service.${verb}`, object_id: unit.object_id } });
});

it('offers no plan on an unloaded unit or non-service', () => {
  const unit = BACKEND['/api/v1/systemd/units/obj_unit'] as SystemdUnit;
  const view = render(<MemoryRouter><ServicePlan unit={{ ...unit, unit_type: 'socket' }} /></MemoryRouter>);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  view.rerender(<MemoryRouter><ServicePlan unit={{ ...unit, load_state: 'not-found' }} /></MemoryRouter>);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('does not open a different service returned by planning or by the first Composer read', async () => {
  const unit = BACKEND['/api/v1/systemd/units/obj_unit'] as SystemdUnit;
  const run = planned();
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith('/management-path')) return response(BACKEND['/api/v1/management-path']);
    if (url.endsWith('/runs')) return response({ ...run, object_id: unit.object_id }, 201);
    return response(run);
  });
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><Routes>
    <Route path="/" element={<ServicePlan unit={unit} />} />
    <Route path="/operations/runs/:runId" element={<RunDetail />} />
  </Routes></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Plan restart' }));
  fireEvent.click(await screen.findByRole('link', { name: /Open Composer/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('does not match the selected service');
  expect(screen.queryByRole('button', { name: applyName })).toBeNull();
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
});

it('shows interruption beside a keyboard Apply and sends only the exact operator decision once', async () => {
  const user = userEvent.setup();
  const run = planned(); let current = run;
  run.preview.confirmation.method = 'typed';
  run.preview.how.eligibility = 'self_impact_override_required';
  run.preview.how.blockers = ['protected:management_path'];
  run.preview.protection.status = 'protected';
  run.preview.self_impact = { ...backendSuccess.preview.self_impact, status: 'proven', outage: 'indefinite_possible' };
  const fetch = vi.fn(async (path: string, _options: RequestInit) => {
    if (path.endsWith('/operator-apply')) current = operatorSuccess(run);
    return response(current);
  }); vi.stubGlobal('fetch', fetch); show(run);
  const apply = await screen.findByRole('button', { name: applyName });
  expect(apply).toHaveAccessibleDescription(/Expect downtime.*No automatic rollback/);
  expect(screen.getByText(/Expect downtime/)).toHaveTextContent('LocalPlane may disconnect indefinitely');
  expect(screen.getByText(/Expect downtime/)).toHaveTextContent('No automatic rollback');
  expect(screen.getByText(/active → active with new invocation id/i)).toBeVisible();
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  screen.getByRole('button', { name: 'Cancel before write' }).focus();
  await user.tab({ shift: true });
  expect(apply).toHaveFocus();
  await user.keyboard('{Enter}');
  await screen.findByText(/Recorded state: succeeded/);
  expect(screen.getByText('acknowledge · operator-choice/1')).toBeVisible();
  const posts = fetch.mock.calls.filter(([, options]) => options.method === 'POST');
  expect(posts).toEqual([[`/api/v1/runs/${run.run_id}/operator-apply`, expect.objectContaining({ credentials: 'same-origin' })]]);
  expect(JSON.parse(posts[0]![1].body as string)).toEqual({ preview_id: run.preview.preview_id,
    expected_preview_digest: run.preview.preview_digest, accept_outcomes: true });
  expect(screen.queryByRole('button', { name: 'Cancel before write' })).not.toBeInTheDocument();
});

it.each([false, true])('retires attempted-request prompts after recorded verified success (apply response lost: %s), including on reopen without replay', async (loseApplyResponse) => {
  const run = planned();
  const path = `/api/v1/runs/${run.run_id}`;
  let current = run;
  let failRead = false;
  const fetch = vi.fn(async (url: string, { method }: RequestInit) => {
    if (method === 'POST' && url === `${path}/operator-apply`) {
      current = operatorSuccess(current);
      if (loseApplyResponse) throw new TypeError('apply response lost');
    }
    else if (method !== 'GET' || url !== path) throw new Error(`Unexpected request: ${method} ${url}`);
    else if (failRead) throw new TypeError('Run read unavailable');
    return response(current);
  });
  vi.stubGlobal('fetch', fetch);
  show(run);
  const apply = await screen.findByRole('button', { name: applyName });
  await waitFor(() => expect(apply).toBeEnabled());
  fireEvent.click(apply);

  const expectSettled = async () => {
    expect(await screen.findByLabelText('Recorded outcome')).toHaveTextContent('Change result: succeeded · Mutation: written · Verification: verified');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh Run' })).toBeEnabled());
    expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${current.change_id}`);
    expect(screen.queryByRole('button', { name: /apply|confirm|cancel/i })).not.toBeInTheDocument();
    expect.soft(screen.queryByText(applyWarning)).not.toBeInTheDocument();
    expect.soft(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
    if (loseApplyResponse) expect.soft(screen.getByText(/apply response lost/)).toBeInTheDocument();
  };
  await expectSettled();
  expect(JSON.parse(sessionStorage.getItem(intentKey(run))!)).toEqual(['Applying']);

  // A failed refresh makes even a retained success insufficient to retire the warnings.
  failRead = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  expect(await screen.findByText(staleWarning)).toBeInTheDocument();
  expect(screen.getByLabelText('Recorded outcome')).toBeInTheDocument();
  expect(screen.getByText(applyWarning)).toBeInTheDocument();
  expect(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();

  failRead = false;
  fireEvent.click(screen.getByRole('link', { name: 'Close Composer' }));
  await screen.findByText('Operations list');
  show(run);
  await expectSettled();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  await expectSettled();
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST').map(([url]) => url)).toEqual([`${path}/operator-apply`]);
});

it.each(['lost', 'malformed'])('retains the %s apply response through a manual verifying read and automatic verified success', async (failure) => {
  vi.useFakeTimers();
  const run = planned();
  const path = `/api/v1/runs/${run.run_id}`;
  const failureMessage = failure === 'malformed' ? 'the backend answered with a body this build could not read as JSON' : 'apply response lost';
  const settled = operatorSuccess(run);
  const verifying: Run = { ...settled, state: 'verifying', finished_at: null, change: {
    ...settled.change!, result: 'verifying', finished_at: null,
    verification: { ...settled.change!.verification, outcome: 'not_run', observation_id: null },
  } };
  let current = run;
  const fetch = vi.fn(async (url: string, { method }: RequestInit) => {
    if (method === 'POST' && url === `${path}/operator-apply`) {
      current = verifying;
      if (failure === 'malformed') return new Response('unreadable apply response', { status: 200 });
      throw new TypeError(failureMessage);
    } else if (method !== 'GET' || url !== path) throw new Error(`Unexpected request: ${method} ${url}`);
    return response(current);
  });
  vi.stubGlobal('fetch', fetch);
  show(run);
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: applyName })); });
  expect(screen.getByRole('alert')).toHaveTextContent(failureMessage);
  expect(screen.getByText(/Recorded state: verifying/)).toBeInTheDocument();

  const refresh = screen.getByRole('button', { name: 'Refresh Run' });
  const calls = fetch.mock.calls.length;
  await act(async () => { fireEvent.click(refresh); });
  expect(fetch.mock.calls.slice(calls).map(([url, { method }]) => [url, method])).toEqual([[path, 'GET']]);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByText(/Recorded state: verifying/)).toBeInTheDocument();
  expect(screen.getByText(applyWarning)).toBeInTheDocument();
  expect(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();

  current = settled;
  await act(async () => vi.advanceTimersByTimeAsync(WATCH_INTERVAL));
  expect(fetch.mock.calls.slice(calls + 1).map(([url, { method }]) => [url, method])).toEqual([[path, 'GET']]);
  expect(screen.getByLabelText('Recorded outcome')).toHaveTextContent('Change result: succeeded · Mutation: written · Verification: verified');
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${settled.change_id}`);
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST').map(([url]) => url)).toEqual([`${path}/operator-apply`]);
  expect(sessionStorage.getItem(intentKey(run))).toBe(JSON.stringify(['Applying']));
  expect(screen.getByText(`The apply response was unavailable (${failureMessage}). The current Run and Change record a verified outcome.`)).toBeInTheDocument();
});

it('retires the exhausted polling warning only after an accepted verified success on reopen', async () => {
  vi.useFakeTimers();
  const settled = succeeded(confirmed(planned()));
  const run: Run = { ...settled, state: 'verifying', change: null, change_id: null, change_created: false, finished_at: null };
  let current = run;
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => response(current));
  vi.stubGlobal('fetch', fetch);
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run), 'Applying']));
  show(run);
  await act(async () => {});
  expect(screen.getByText(/Recorded state: verifying/)).toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(WATCH_INTERVAL * (WATCH_BUDGET + 1)));
  expect(fetch).toHaveBeenCalledTimes(WATCH_BUDGET + 1);
  expect(screen.getByText(budgetWarning)).toBeInTheDocument();
  expect(screen.getByText(applyWarning)).toBeInTheDocument();
  expect(screen.getByText(confirmationWarning)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('link', { name: 'Close Composer' }));
  expect(screen.getByText('Operations list')).toBeInTheDocument();
  current = settled;
  show(run);
  expect(screen.getByText(/Reading the Run/)).toBeInTheDocument();
  expect(screen.getByText(budgetWarning)).toBeInTheDocument();
  await act(async () => {});
  expect(screen.getByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
  expect(screen.getByRole('button', { name: 'Refresh Run' })).toBeEnabled();
  expect.soft(screen.queryByText(budgetWarning)).not.toBeInTheDocument();
  expect.soft(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect.soft(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(WATCH_INTERVAL));
  expect(fetch).toHaveBeenCalledTimes(WATCH_BUDGET + 2);
  expect(fetch.mock.calls.every(([url, options]) => url === `/api/v1/runs/${run.run_id}` && options.method === 'GET')).toBe(true);
});

it('keeps stale and attempted-request warnings when a lower-sequence wrong-Run refresh is discarded', async () => {
  const run = succeeded(confirmed(planned()));
  run.events = [{ sequence: 2, event: 'verified', state_from: 'verifying', state_to: 'succeeded',
    occurred_at: run.finished_at!, change_id: run.change_id, detail: {} }];
  const wrongRun = { ...run, run_id: 'other_run', events: [{ ...run.events[0]!, sequence: 1 }] };
  const fetch = vi.fn().mockResolvedValueOnce(response(run))
    .mockRejectedValueOnce(new TypeError('Run read unavailable'))
    .mockResolvedValueOnce(response(wrongRun))
    .mockResolvedValueOnce(response(wrongRun))
    .mockResolvedValueOnce(response(run));
  vi.stubGlobal('fetch', fetch);
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run), 'Applying']));
  show(run);
  await screen.findByText(/Recorded state: succeeded/);
  const refresh = screen.getByRole('button', { name: 'Refresh Run' });
  fireEvent.click(refresh);
  expect(await screen.findByText(staleWarning)).toBeInTheDocument();
  expect(await screen.findByRole('alert')).toHaveTextContent('Delivery and outcome are unknown');
  expect(screen.getByText(applyWarning)).toBeInTheDocument();
  expect(screen.getByText(confirmationWarning)).toBeInTheDocument();

  fireEvent.click(refresh);
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByText('other_run')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
  expect.soft(screen.queryByText(staleWarning)).toBeInTheDocument();
  expect.soft(screen.queryByText(applyWarning)).toBeInTheDocument();
  expect(screen.getByText(confirmationWarning)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('link', { name: 'Close Composer' }));
  await screen.findByText('Operations list');
  show(run);
  const reopenedRefresh = screen.getByRole('button', { name: 'Refresh Run' });
  await waitFor(() => expect(reopenedRefresh).toBeEnabled());
  expect(fetch).toHaveBeenCalledTimes(4);
  expect.soft(screen.queryByText(staleWarning)).toBeInTheDocument();
  expect.soft(screen.queryByText(applyWarning)).toBeInTheDocument();
  expect(screen.getByText(confirmationWarning)).toBeInTheDocument();

  fireEvent.click(reopenedRefresh);
  await waitFor(() => expect(reopenedRefresh).toBeEnabled());
  expect(fetch).toHaveBeenCalledTimes(5);
  expect(screen.queryByText(staleWarning)).not.toBeInTheDocument();
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect.soft(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
});

it('does not reconcile cached success after a silently discarded reopen read with no earlier error', async () => {
  // Backend Run GET representation from test_systemd_write's offline restart estate,
  // with stable fixture IDs, digest and timestamps. Only the rejected reads are altered.
  const run: Run = backendSuccess;
  const older = { ...run, events: run.events.slice(0, -1) };
  const fetch = vi.fn().mockResolvedValueOnce(response(run))
    .mockResolvedValueOnce(response({ ...older, run_id: 'other_run' }))
    .mockResolvedValueOnce(response(older))
    .mockResolvedValueOnce(response(run));
  vi.stubGlobal('fetch', fetch);
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run), 'Applying']));
  show(run);
  await screen.findByText(/Recorded state: succeeded/);
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: 'Close Composer' }));
  await screen.findByText('Operations list');

  show(run);
  const refresh = screen.getByRole('button', { name: 'Refresh Run' });
  const expectRetainedWarnings = async (count: number) => {
    await waitFor(() => expect(refresh).toBeEnabled());
    expect(fetch).toHaveBeenCalledTimes(count);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('other_run')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
    expect.soft(screen.queryByText(staleWarning)).toBeInTheDocument();
    expect.soft(screen.queryByText(applyWarning)).toBeInTheDocument();
    expect.soft(screen.queryByText(confirmationWarning)).toBeInTheDocument();
  };
  await expectRetainedWarnings(2);
  fireEvent.click(refresh);
  await expectRetainedWarnings(3);
  fireEvent.click(refresh);
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(screen.queryByText(staleWarning)).not.toBeInTheDocument();
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
});

it('keeps an absent Run hidden after an older matching GET and restores it at the last accepted sequence', async () => {
  const run = succeeded(confirmed(planned()));
  run.events = [{ sequence: 11, event: 'verified', state_from: 'verifying', state_to: 'succeeded',
    occurred_at: run.finished_at!, change_id: run.change_id, detail: {} }];
  const older = { ...run, events: [{ ...run.events[0]!, sequence: 10 }] };
  const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(response(run))
    .mockResolvedValueOnce(response({ error: { code: 'run_not_found', message: 'No such Run', detail: {} } }, 404))
    .mockResolvedValueOnce(response(older))
    .mockResolvedValueOnce(response(run));
  vi.stubGlobal('fetch', fetch);
  const intents = JSON.stringify([confirmationIntent(run), 'Applying']);
  sessionStorage.setItem(intentKey(run), intents);
  show(run);
  await screen.findByText(/Recorded state: succeeded/);
  const refresh = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' })); }); };

  await refresh();
  expect(screen.getByRole('alert')).toHaveTextContent('run_not_found');
  expect(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
  await refresh();
  expect.soft(screen.queryByRole('alert')).toHaveTextContent('run_not_found');
  expect.soft(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
  expect.soft(screen.queryByRole('link', { name: 'Inspect Change outcome and verification' })).not.toBeInTheDocument();

  await refresh();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${run.change_id}`);
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
  expect(fetch.mock.calls.map(([url, { method }]) => [url, method])).toEqual(Array.from({ length: 4 }, () => [`/api/v1/runs/${run.run_id}`, 'GET']));
  expect(sessionStorage.getItem(intentKey(run))).toBe(intents);
});

it.each(['same-sequence Change B', 'higher-sequence Change B', 'conflicting embedded Change', 'foreign embedded Run', 'missing bound Change ID'])(
  'retains the bound Change and its warnings on reopen with %s, then accepts a matching read',
  async (kind) => {
    const run = succeeded(confirmed(planned()));
    run.events = [{ sequence: 2, event: 'verified', state_from: 'verifying', state_to: 'succeeded',
      occurred_at: run.finished_at!, change_id: run.change_id, detail: {} }];
    const rejected = structuredClone(run);
    if (kind === 'same-sequence Change B' || kind === 'higher-sequence Change B') {
      rejected.change_id = rejected.change!.change_id = rejected.events[0]!.change_id = 'change_B';
    }
    if (kind === 'higher-sequence Change B') rejected.events[0]!.sequence = 3;
    if (kind === 'conflicting embedded Change') rejected.change!.change_id = 'change_B';
    if (kind === 'foreign embedded Run') rejected.change!.run_id = 'other_run';
    if (kind === 'missing bound Change ID') {
      rejected.change_id = rejected.change = null;
      rejected.change_created = false;
    }
    if (rejected.change) rejected.change.mutation.reason = 'Discarded response payload';
    const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(response(run))
      .mockResolvedValueOnce(response(rejected))
      .mockResolvedValueOnce(response(run));
    vi.stubGlobal('fetch', fetch);
    const intents = JSON.stringify([confirmationIntent(run), 'Applying']);
    sessionStorage.setItem(intentKey(run), intents);
    const checkIdentity = () => expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${run.change_id}`);
    show(run);
    await screen.findByText(/Recorded state: succeeded/);
    checkIdentity();
    expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Close Composer' }));
    await screen.findByText('Operations list');

    show(run);
    const refresh = screen.getByRole('button', { name: 'Refresh Run' });
    await waitFor(() => expect(refresh).toBeEnabled());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect.soft(screen.queryByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${run.change_id}`);
    expect.soft(screen.queryByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
    expect.soft(screen.queryByText('Discarded response payload')).not.toBeInTheDocument();
    expect.soft(screen.queryByText(staleWarning)).toBeInTheDocument();
    expect.soft(screen.queryByText(applyWarning)).toBeInTheDocument();
    expect.soft(screen.queryByText(confirmationWarning)).toBeInTheDocument();

    fireEvent.click(refresh);
    await waitFor(() => expect(refresh).toBeEnabled());
    expect(fetch).toHaveBeenCalledTimes(3);
    checkIdentity();
    expect.soft(screen.queryByText(staleWarning)).not.toBeInTheDocument();
    expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
    expect(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
    expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
    expect(sessionStorage.getItem(intentKey(run))).toBe(intents);
  },
);

it.each([
  'foreign embedded preview', 'preview object ID', 'preview name', 'preview operation',
  'Change name', 'substituted host', 'same-name target', 'replacement preview',
  'replacement digest', 'replacement preview and target', 'replacement without embedding',
  'unembedded ID', 'replaced observation', 'replaced protection evidence',
])('discards a higher-sequence first Change with %s without blocking the correct Change', async (kind) => {
  const plan = planned();
  if (kind === 'replaced protection evidence') {
    plan.preview.protection.assessed = [{ reason: 'management_path', status: 'clear', detail: '', evidence_id: 'known_reading' }];
  }
  const settled = succeeded(confirmed(plan));
  settled.events = [{ sequence: 10, event: 'verified', state_from: 'verifying', state_to: 'succeeded',
    occurred_at: settled.finished_at!, change_id: settled.change_id, detail: {} }];
  const wrong = structuredClone(settled);
  wrong.change_id = wrong.change!.change_id = wrong.events[0]!.change_id = 'change_B';
  if (kind === 'foreign embedded preview') wrong.change!.preview_id = 'foreign_preview';
  if (kind === 'preview object ID') wrong.preview.what.object_id = 'another_object';
  if (kind === 'preview name') wrong.preview.what.object_name = 'another.service';
  if (kind === 'preview operation') wrong.preview.operation.type = 'systemd.service.stop';
  if (kind === 'Change name') wrong.change!.object_name = 'another.service';
  if (kind === 'unembedded ID') wrong.change = null;
  if (kind === 'replaced observation') {
    wrong.change!.verification.observation_id = plan.preview.evidence.observation.observation_id;
    wrong.preview.evidence.observation.observation_id = 'different_reading';
  }
  if (kind === 'replaced protection evidence') {
    wrong.change!.verification.observation_id = 'known_reading';
    wrong.preview.protection.assessed![0]!.evidence_id = 'different_reading';
  }
  if (kind === 'substituted host') wrong.host_id = wrong.change!.host_id = 'another_host';
  if (kind === 'same-name target' || kind === 'replacement preview and target') {
    wrong.object_id = wrong.preview.what.object_id = wrong.change!.object_id = 'another_object';
  }
  if (kind.startsWith('replacement')) {
    if (kind !== 'replacement digest') wrong.preview.preview_id = wrong.change!.preview_id = wrong.confirmation!.preview_id = 'another_preview';
    wrong.preview.preview_digest = wrong.confirmation!.preview_digest = 'another_digest';
    if (kind === 'replacement without embedding') wrong.change = null;
  }
  wrong.events[0]!.sequence = 11;
  const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(response(plan))
    .mockResolvedValueOnce(response(wrong))
    .mockResolvedValueOnce(response(settled));
  vi.stubGlobal('fetch', fetch);
  const intents = JSON.stringify([confirmationIntent(plan), 'Applying']);
  sessionStorage.setItem(intentKey(plan), intents);
  show(plan);
  await screen.findByText(applyWarning);
  const refresh = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' })); }); };

  await refresh();
  expect.soft(screen.queryByRole('link', { name: 'Inspect Change outcome and verification' })).not.toBeInTheDocument();
  expect.soft(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
  expect.soft(screen.queryByText(staleWarning)).toBeInTheDocument();
  expect.soft(screen.queryByText(applyWarning)).toBeInTheDocument();
  expect.soft(screen.queryByText(confirmationWarning)).toBeInTheDocument();

  await refresh();
  expect.soft(screen.queryByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${settled.change_id}`);
  expect.soft(screen.queryByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
  expect.soft(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect.soft(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
  expect(fetch.mock.calls.map(([url, { method }]) => [url, method])).toEqual(Array.from({ length: 3 }, () => [`/api/v1/runs/${plan.run_id}`, 'GET']));
  expect(sessionStorage.getItem(intentKey(plan))).toBe(intents);
});

it('rejects a mismatched preview target on first open, then recovers the actual backend Change', async () => {
  const run: Run = structuredClone(backendSuccess);
  run.run_id = run.change!.run_id = `composer_${++sequence}`;
  const wrong = structuredClone(run);
  wrong.preview.what.object_id = 'same_name_different_id';
  wrong.change_id = wrong.change!.change_id = 'wrong_change';
  const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(response(wrong)).mockResolvedValueOnce(response(run));
  vi.stubGlobal('fetch', fetch);
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run), 'Applying']));
  show(run);
  await act(async () => {});
  expect.soft(screen.queryByRole('alert')).toHaveTextContent('The response did not match the requested record.');
  expect.soft(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' })); });
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${run.change_id}`);
  expect(screen.getByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'GET']);
});

it('treats a first-open Change link without an embedding as provisional until a complete read', async () => {
  const run = succeeded(confirmed(planned()));
  const incomplete = { ...run, change: null, change_id: 'provisional', events: [
    { sequence: 12, event: 'run_finished', state_from: 'verifying', state_to: 'succeeded',
      occurred_at: run.finished_at, change_id: 'provisional', detail: {} },
  ] };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(incomplete)).mockResolvedValueOnce(response(run)));
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run), 'Applying']));
  show(run);
  expect(await screen.findByText(applyWarning)).toBeInTheDocument();
  expect(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' })); });
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${run.change_id}`);
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
});

it('binds a refreshed preview, rejecting a late Apply reply for the previous one even if the follow-up read fails', async () => {
  const original = confirmed(planned());
  const replacement = confirmed({ ...original, preview: { ...original.preview, preview_id: 'accepted_preview', preview_digest: 'accepted_digest' } });
  const late = succeeded(original);
  late.change_id = late.change!.change_id = 'late_change';
  const correct = succeeded(replacement);
  let finish!: (value: Response) => void;
  let current = original;
  let offline = false;
  const fetch = vi.fn(async (_url: string, { method }: RequestInit) => {
    if (method === 'POST') return new Promise<Response>((resolve) => { finish = resolve; });
    if (offline) throw new TypeError('read failed');
    return response(current);
  });
  vi.stubGlobal('fetch', fetch);
  show(original);
  const refresh = await screen.findByRole('button', { name: 'Refresh Run' });
  current = replacement;
  await act(async () => { fireEvent.click(refresh); });
  expect(screen.getByText('accepted_preview')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: applyName }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' })); });
  offline = true;
  await act(async () => finish(response(late)));
  expect.soft(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
  expect.soft(screen.queryByText('accepted_preview')).toBeInTheDocument();
  expect(screen.getByText(staleWarning)).toBeInTheDocument();
  expect(screen.getByText(applyWarning)).toBeInTheDocument();
  current = correct;
  offline = false;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' })); });
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${correct.change_id}`);
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
});

it('keeps the approved preview through a lost Apply, a substituted pre-write read and a temporary absence', async () => {
  const run = confirmed(planned());
  const settled = succeeded(run);
  const substitute = confirmed({ ...run, preview: { ...run.preview, preview_id: 'unapproved', preview_digest: 'other_digest' } });
  let current = run;
  let missing = false;
  const fetch = vi.fn(async (_url: string, { method }: RequestInit) => {
    if (method === 'POST') {
      current = substitute;
      throw new TypeError('apply response lost');
    }
    if (missing) return response({ error: { code: 'run_not_found', message: 'No such Run', detail: {} } }, 404);
    return response(current);
  });
  vi.stubGlobal('fetch', fetch);
  show(run);
  const apply = await screen.findByRole('button', { name: applyName });
  await act(async () => { fireEvent.click(apply); });
  expect(screen.getByText(staleWarning)).toBeInTheDocument();
  expect(screen.getByText(run.preview.preview_id)).toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('apply response lost');
  const refresh = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' })); }); };
  missing = true;
  await refresh();
  expect(screen.getByRole('alert')).toHaveTextContent('No such Run');
  missing = false;
  current = succeeded(substitute);
  await refresh();
  expect(screen.getByRole('alert')).toHaveTextContent('did not match');
  expect(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
  current = settled;
  await refresh();
  expect(screen.getByText(/apply response was unavailable.*apply response lost.*verified outcome/)).toBeInTheDocument();
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
});

it('reconciles by GET when the apply response conflicts with the Change bound while it was pending', async () => {
  const run = confirmed(planned());
  const settled = succeeded(run);
  const conflicting = structuredClone(settled);
  conflicting.change_id = conflicting.change!.change_id = 'change_B';
  conflicting.events = [{ sequence: 10, event: 'verified', state_from: 'verifying', state_to: 'succeeded',
    occurred_at: settled.finished_at!, change_id: 'change_B', detail: {} }];
  let current = run;
  let finish!: (value: Response) => void;
  const fetch = vi.fn((url: string, { method }: RequestInit) => method === 'POST' && url.endsWith('/operator-apply')
    ? new Promise<Response>((resolve) => { finish = resolve; })
    : Promise.resolve(response(current)));
  vi.stubGlobal('fetch', fetch);
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run)]));
  show(run);
  fireEvent.click(await screen.findByRole('button', { name: applyName }));
  current = settled;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  expect(await screen.findByLabelText('Recorded outcome')).toHaveTextContent('Verification: verified');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh Run' })).toBeEnabled());
  expect(screen.getByText(applyWarning)).toBeInTheDocument();

  await act(async () => finish(response(conflicting)));
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${settled.change_id}`);
  expect(screen.queryByText(staleWarning)).not.toBeInTheDocument();
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(screen.queryByText(confirmationWarning)).not.toBeInTheDocument();
  expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
  expect(JSON.parse(sessionStorage.getItem(intentKey(run))!)).toEqual([confirmationIntent(run), 'Applying']);
});

it.each([
  'missing Change', 'foreign Change', 'foreign Run', 'foreign preview', 'wrong requested Run',
  'unsettled write', 'failed verification', 'missing verification observation', 'reused preview observation',
  'reused provider reading', 'reused checkpoint observation', 'reused checkpoint protection observation',
  'reused checkpoint correlation observation',
  'reused top-level protection observation', 'reused assessed protection observation',
])('keeps reconciliation prompts with %s despite a succeeded Run', async (kind) => {
  const plan = planned();
  const run = succeeded(confirmed(plan));
  const requested = kind === 'wrong requested Run' ? planned() : run;
  if (kind === 'missing Change') run.change = null;
  if (kind === 'foreign Change') run.change!.change_id = 'other_change';
  if (kind === 'foreign Run') run.change!.run_id = 'other_run';
  if (kind === 'foreign preview') run.change!.preview_id = 'other_preview';
  if (kind === 'unsettled write') run.change!.mutation.outcome = null;
  if (kind === 'failed verification') run.change!.verification.outcome = 'mismatch';
  if (kind === 'missing verification observation') run.change!.verification.observation_id = null;
  if (kind === 'reused preview observation') run.change!.verification.observation_id = run.preview.evidence.observation.observation_id;
  if (kind === 'reused provider reading') {
    run.preview.evidence.ownership.provider_readings.systemd = 'pre_write_provider_reading';
    run.change!.verification.observation_id = 'pre_write_provider_reading';
  }
  if (kind === 'reused checkpoint observation' || kind === 'reused checkpoint protection observation' || kind === 'reused checkpoint correlation observation') {
    run.checkpoint = {
      checkpoint_id: 'checkpoint', field: 'mtu', restores_value: 1500, desired_value: 1400,
      observation_id: 'checkpoint_observation', observed_at: run.created_at, intent_id: 'intent', intent_version: 1,
      management_path: 'not_on_management_path', evidence_id: 'checkpoint_protection_observation',
      execution_correlation: { observation_id: 'checkpoint_correlation_observation' }, armed_at: run.created_at,
    };
    run.change!.verification.observation_id = kind === 'reused checkpoint correlation observation'
      ? 'checkpoint_correlation_observation' : kind === 'reused checkpoint observation' ? run.checkpoint.observation_id : run.checkpoint.evidence_id;
  }
  if (kind === 'reused top-level protection observation') {
    run.preview.protection.evidence_id = 'top_level_protection_observation';
    run.change!.verification.observation_id = run.preview.protection.evidence_id;
  }
  if (kind === 'reused assessed protection observation') {
    run.preview.protection.evidence_id = 'different_top_level_protection_observation';
    run.preview.protection.assessed = [
      { reason: 'management_path', status: 'clear', detail: '', evidence_id: 'different_assessment' },
      { reason: 'localplane_agent', status: 'clear', detail: '', evidence_id: 'assessed_protection_observation' },
    ];
    run.change!.verification.observation_id = 'assessed_protection_observation';
  }
  sessionStorage.setItem(intentKey(requested), JSON.stringify([confirmationIntent(run), 'Applying']));
  const fetch = vi.fn(async () => response(run));
  const wrongIdentity = requested !== run || kind === 'foreign Change' || kind === 'foreign Run' || kind === 'foreign preview';
  if (wrongIdentity) fetch.mockResolvedValueOnce(response(run)).mockResolvedValueOnce(response({ ...plan, run_id: requested.run_id }));
  vi.stubGlobal('fetch', fetch);
  show(requested);
  if (wrongIdentity) {
    expect(await screen.findByRole('alert')).toHaveTextContent('The response did not match the requested record.');
    expect(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /apply|confirm|cancel/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
    await screen.findByText(`Recorded state: ${plan.state}; host effect: none.`);
  } else {
    await screen.findByText(/Recorded state: succeeded/);
    if (kind === 'missing Change') {
      expect(screen.queryByLabelText('Recorded outcome')).not.toBeInTheDocument();
      expect(screen.queryByText(staleWarning)).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${run.change_id}`);
    }
  }
  expect.soft(screen.queryByText(applyWarning)).toBeInTheDocument();
  expect.soft(screen.queryByText(confirmationWarning)).toBeInTheDocument();
});

it('keeps the confirmation prompt when the consumed confirmation has a different preview digest', async () => {
  const run = succeeded(confirmed(planned()));
  run.confirmation!.preview_digest = 'other_digest';
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run), 'Applying']));
  vi.stubGlobal('fetch', vi.fn(async () => response(run)));
  show(run);
  await screen.findByText(/Recorded state: succeeded/);
  expect(screen.queryByText(applyWarning)).not.toBeInTheDocument();
  expect(screen.getByText(confirmationWarning)).toBeInTheDocument();
});

describe('operator Apply checks technical prerequisites and bound records', () => {
  it.each(['guarded', 'blocked', 'not_implemented', 'unsatisfiable', 'stale', 'no-capability', 'wrong-unit', 'wrong-action', 'wrong-check', 'unsupported-method', 'wrong-preview', 'wrong-digest', 'consumed'])('%s', async (kind) => {
    const run = confirmed(planned());
    if (kind === 'guarded' || kind === 'blocked') run.preview.how.eligibility = kind;
    if (kind === 'not_implemented') run.preview.how.availability = kind;
    if (kind === 'unsatisfiable') run.preview.confirmation.satisfiable = false;
    if (kind === 'stale') run.preview.validity.state = 'stale';
    if (kind === 'no-capability') run.preview.how.capability_declared_by_agent = false;
    if (kind === 'wrong-unit') run.preview.systemd_lifecycle_context!.target_unit = 'other.service';
    if (kind === 'wrong-action') run.preview.authorization!.verb = 'stop';
    if (kind === 'wrong-check') run.preview.verification.expect = 'inactive';
    if (kind === 'unsupported-method') run.preview.confirmation.method = 'future';
    if (kind === 'wrong-preview') run.confirmation!.preview_id = 'other';
    if (kind === 'wrong-digest') run.confirmation!.preview_digest = 'other';
    if (kind === 'consumed') run.confirmation!.consumed = true;
    const fetch = vi.fn().mockResolvedValue(response(run)); vi.stubGlobal('fetch', fetch); show(run);
    const apply = await screen.findByRole('button', { name: applyName });
    expect(apply).toBeDisabled(); fireEvent.click(apply); expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('explains the exact loopback gap without applying an ordinary policy veto', async () => {
    const run = confirmed(planned());
    run.preview.how.eligibility = 'blocked';
    run.preview.how.blockers = ['protection_unresolved:management_path'];
    run.preview.protection.status = 'unknown';
    run.preview.systemd_lifecycle_context = {
      status: 'partial', target_unit: run.object_name, action: 'restart', effect_units: [], effect_edges: [], effect_complete: false,
      active_activation_sources: [], active_upholding_sources: [], management_units: [], management_complete: false,
      connection_unit: null, connection_unit_type: null, agent_unit: null, agent_complete: false, agent_unit_type: null,
      gaps: ['management_path.loopback_transport'], restart_baseline_invocation_id: 'baseline', runtime_owner: null,
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(run))); show(run);
    expect(await screen.findByText(/This connection cannot establish management-path protection/)).toBeInTheDocument();
    expect(screen.queryByText(/Unresolved protection blocks execution/)).toBeNull();
    expect(screen.queryByTitle(/Unresolved protection blocks execution|Changing this is guarded or refused/)).toBeNull();
    expect(screen.getByText(/Some service effects are unknown/)).toBeVisible();
    expect(screen.getByRole('button', { name: applyName })).toBeEnabled();
  });

  it.each([
    null,
    ['management_path.other_transport'],
  ])('does not infer connection guidance or eligibility from non-loopback lifecycle context %j', async (gaps) => {
    const run = confirmed(planned());
    run.preview.how.eligibility = 'blocked';
    run.preview.protection.status = 'unknown';
    if (gaps) {
      run.preview.systemd_lifecycle_context = {
        status: 'partial', target_unit: run.object_name, action: 'restart', effect_units: [], effect_edges: [], effect_complete: false,
        active_activation_sources: [], active_upholding_sources: [], management_units: [], management_complete: false,
        connection_unit: null, connection_unit_type: null, agent_unit: null, agent_complete: false, agent_unit_type: null,
        gaps, restart_baseline_invocation_id: null, runtime_owner: null,
      };
    } else run.preview.systemd_lifecycle_context = null;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(run))); show(run);
    expect(await screen.findByRole('button', { name: applyName })).toBeDisabled();
    expect(screen.queryByText(/This connection cannot establish management-path protection/)).not.toBeInTheDocument();
  });

  it.each([
    undefined,
    'management_path.loopback_transport',
  ])('treats malformed lifecycle gaps %j as no connection guidance and leaves the published block intact', async (gaps) => {
    const run = confirmed(planned());
    run.preview.how.eligibility = 'blocked';
    run.preview.protection.status = 'unknown';
    const context = {
      status: 'partial', target_unit: run.object_name, action: 'restart', effect_units: [], effect_edges: [], effect_complete: false,
      active_activation_sources: [], active_upholding_sources: [], management_units: [], management_complete: false,
      connection_unit: null, connection_unit_type: null, agent_unit: null, agent_complete: false, agent_unit_type: null,
      gaps, restart_baseline_invocation_id: null, runtime_owner: null,
    };
    run.preview.systemd_lifecycle_context = context as never;
    showComposer(run);
    expect(await screen.findByRole('button', { name: applyName })).toBeDisabled();
    expect(screen.queryByText(/This connection cannot establish management-path protection/)).not.toBeInTheDocument();
  });
  it.each(['docker.container.start', 'docker.container.stop', 'docker.container.restart', 'network.interface.reconcile_mtu', 'systemd.service.self-impact-override', 'shell.session', 'command'])('has no %s mutation controls', async (operation) => {
    const run = confirmed(planned()); run.operation = run.preview.operation.type = operation;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(run))); show(run);
    await screen.findByRole('region', { name: 'Change Composer' });
    expect(screen.queryByRole('button', { name: /apply|confirm|cancel/i })).not.toBeInTheDocument();
  });
});

it.each(['start', 'stop'])('offers the named %s action with its own verified state', async action => {
  const run = planned();
  const p = run.preview;
  run.operation = p.operation.type = `systemd.service.${action}`;
  p.what.action = p.authorization!.verb = p.systemd_lifecycle_context!.action = action;
  p.what.observed_state = action === 'start' ? 'inactive' : 'active';
  p.what.expected_state = p.what.expected_after = p.verification.expect = action === 'start' ? 'active' : 'inactive';
  p.verification.condition = `Read ${p.what.expected_state}`;
  vi.stubGlobal('fetch', vi.fn(async () => response(run))); show(run);
  expect(await screen.findByRole('button', { name: `Apply ${action} to ${run.object_name}` })).toBeEnabled();
  expect(screen.getByText(`${p.what.observed_state} → ${p.what.expected_state}`)).toBeVisible();
});

it('does not transfer the focused Apply control to a replacement preview', async () => {
  const run = planned(); let current = run;
  vi.stubGlobal('fetch', vi.fn(async () => response(current))); show(run);
  const apply = await screen.findByRole('button', { name: applyName });
  apply.focus();
  current = { ...run, preview: { ...run.preview, preview_id: 'replacement' } };
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  await waitFor(() => expect(apply).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: applyName })).not.toHaveFocus();
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it.each(['lost', 'stale', 'origin', 'provider'])('shows %s apply failure and only rereads the same Run', async (kind) => {
  const run = confirmed(planned());
  const codes = { stale: 'preview_stale', origin: 'origin_invalid', provider: 'provider_unavailable' };
  const fetch = vi.fn(async (path: string) => {
    if (path.endsWith('/operator-apply')) {
      if (kind === 'lost') throw new TypeError('connection lost');
      return response({ error: { code: codes[kind as keyof typeof codes], message: 'Request refused', detail: {} } }, kind === 'origin' ? 403 : kind === 'stale' ? 409 : 503);
    }
    return response(run);
  }); vi.stubGlobal('fetch', fetch);
  const view = show(run); fireEvent.click(await screen.findByRole('button', { name: applyName }));
  expect(await screen.findByRole('alert')).toHaveTextContent(kind === 'lost' ? 'outcome are unknown' : codes[kind as keyof typeof codes]);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: applyName })).toBeDisabled();
  view.unmount(); show(run);
  expect(await screen.findByRole('button', { name: applyName })).toBeDisabled();
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/operator-apply'))).toHaveLength(1);
});

it('closing during a pending apply does not cancel or repeat it', async () => {
  const run = confirmed(planned()); let finish!: (value: Response) => void;
  const fetch = vi.fn((path: string) => path.endsWith('/operator-apply') ? new Promise<Response>((resolve) => { finish = resolve; }) : Promise.resolve(response(run)));
  vi.stubGlobal('fetch', fetch); show(run);
  const apply = await screen.findByRole('button', { name: applyName });
  fireEvent.click(apply);
  fireEvent.click(apply);
  expect(apply).toBeDisabled();
  expect(screen.getByText(/Applying… The backend owns this Run/)).toBeInTheDocument();
  expect(screen.queryByText(staleWarning)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('link', { name: 'Close Composer' }));
  await screen.findByText('Operations list'); finish(response({ ...run, state: 'succeeded' }));
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/cancel'))).toHaveLength(0);
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/operator-apply'))).toHaveLength(1);
});

it('cancels only before write and shows the retained cancelled Run', async () => {
  const run = planned(); const fetch = vi.fn(async (path: string) => response(path.endsWith('/cancel') ? { ...run, state: 'cancelled' } : run));
  vi.stubGlobal('fetch', fetch); show(run);
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel before write' }));
  await screen.findByText(/Recorded state: cancelled/);
  expect(screen.queryByRole('button', { name: 'Cancel before write' })).not.toBeInTheDocument();
  expect(fetch.mock.calls.filter(([path]) => path.endsWith('/operator-apply'))).toHaveLength(0);
});

it('keeps an uncertain cancellation blocking after a manual read and reopen', async () => {
  const run = confirmed(planned());
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'POST' && path.endsWith('/cancel')) throw new TypeError('cancel response lost');
    return response(run);
  });
  vi.stubGlobal('fetch', fetch);
  const view = show(run);
  const apply = () => screen.getByRole('button', { name: applyName });
  const cancel = () => screen.getByRole('button', { name: 'Cancel before write' });
  const refresh = () => screen.getByRole('button', { name: 'Refresh Run' });
  await waitFor(() => expect(apply()).toBeEnabled());
  fireEvent.click(cancel());
  await screen.findByRole('alert');
  await waitFor(() => expect(refresh()).toBeEnabled());
  fireEvent.click(refresh());
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  function checkBlocked() {
    expect(screen.getByRole('region', { name: 'Run requirements' })).toHaveTextContent('Cancellation not confirmed');
    expect(apply()).toBeDisabled();
    expect(cancel()).toBeDisabled();
    fireEvent.click(apply());
    fireEvent.click(cancel());
  }
  checkBlocked();
  view.unmount();
  show(run);
  await waitFor(() => expect(refresh()).toBeEnabled());
  checkBlocked();
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST').map(([path]) => path))
    .toEqual([`/api/v1/runs/${run.run_id}/cancel`]);
});

it('retains an ambiguous planning failure without silently creating another Run', async () => {
  const fetch = vi.fn().mockRejectedValue(new TypeError('response lost')); vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><ServicePlan unit={BACKEND['/api/v1/systemd/units/obj_unit'] as SystemdUnit} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Plan restart' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('a Run may already have been created');
  expect(screen.getByRole('button', { name: 'Plan restart' })).toBeDisabled();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(1, '/api/v1/management-path', expect.objectContaining({ method: 'GET' }));
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/v1/runs', expect.objectContaining({ method: 'POST' }));
});

it('refuses apply before dispatch when the attempt marker cannot be stored', async () => {
  const run = confirmed(planned()); const fetch = vi.fn().mockResolvedValue(response(run)); vi.stubGlobal('fetch', fetch);
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage denied'); });
  show(run);
  fireEvent.click(await screen.findByRole('button', { name: applyName }));
  expect(await screen.findByRole('alert')).toHaveTextContent('No apply request was sent');
  expect(fetch).toHaveBeenCalledTimes(1); write.mockRestore();
});

it('treats a body lost after response headers as delivery unknown', async () => {
  const run = confirmed(planned());
  const fetch = vi.fn(async (path: string) => path.endsWith('/operator-apply')
    ? { ok: true, status: 200, text: () => Promise.reject(new Error('body lost')) }
    : response(run));
  vi.stubGlobal('fetch', fetch); show(run);
  fireEvent.click(await screen.findByRole('button', { name: applyName }));
  expect(await screen.findByRole('alert')).toHaveTextContent('request delivery is unknown');
  expect(screen.getByRole('button', { name: applyName })).toBeDisabled();
});

it('renders an embedded uncertain mutation and failed verification without success claims', async () => {
  const run = succeeded(confirmed(planned()));
  const change = run.change!;
  run.state = change.result = 'recovery_required';
  run.host_effect = change.host_effect = 'write_unknown';
  run.host_mutated = change.host_mutated = false;
  change.mutation.outcome = 'write_unknown';
  change.mutation.reason = 'provider_response_lost';
  change.verification.outcome = 'observation_unavailable';
  change.verification.observation_id = null;
  change.recovery.reason = 'end_state_unproven';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(run))); show(run);
  expect(await screen.findByLabelText('Recorded outcome')).toHaveTextContent('Mutation: write_unknown · Verification: observation_unavailable');
  expect(screen.queryByRole('button', { name: /apply|cancel|confirm/i })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Inspect Change outcome and verification' })).toHaveAttribute('href', `/operations/changes/${run.change_id}`);
});


it('does not mount service planning controls before authentication', async () => {
  const fetch = vi.fn().mockResolvedValue(response({ error: { code: 'authentication_required', message: 'Sign in', detail: {} } }, 401));
  vi.stubGlobal('fetch', fetch);
  render(<AuthenticationProvider><MemoryRouter><ServicePlan unit={BACKEND['/api/v1/systemd/units/obj_unit'] as SystemdUnit} /></MemoryRouter></AuthenticationProvider>);
  await screen.findByRole('button', { name: 'Sign in' });
  expect(screen.queryByRole('button', { name: /Plan/ })).not.toBeInTheDocument();
  expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
});


it('hides the retained service preview on a denied Run read', async () => {
  const run = planned();
  const fetch = vi.fn().mockResolvedValueOnce(response(run))
    .mockResolvedValueOnce(response({ error: { code: 'forbidden', message: 'Access denied', detail: {} } }, 403))
    .mockResolvedValueOnce(response(run));
  vi.stubGlobal('fetch', fetch);
  show(run);
  await screen.findByRole('button', { name: applyName });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  await screen.findByRole('alert');
  expect(screen.queryByRole('button', { name: applyName })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  expect(await screen.findByRole('button', { name: applyName })).toBeEnabled();
  expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
});

it('rereads the Run through the shell refresh signal without issuing a write', async () => {
  const run = planned(); let current = run;
  const fetch = vi.fn(async () => response(current)); vi.stubGlobal('fetch', fetch); show(run);
  await screen.findByRole('button', { name: applyName });
  current = { ...run, state: 'cancelled' };
  act(() => refreshAll());
  await screen.findByText(/Recorded state: cancelled/);
  expect(fetch.mock.calls).toHaveLength(2);
});


it('shows every execution blocker even when the backend reports more than twelve', async () => {
  const run = planned(); run.preview.how.eligibility = 'blocked';
  run.preview.how.blockers = Array.from({ length: 15 }, (_, n) => `execution_blocker_${n}`);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(run))); show(run);
  await screen.findByText('execution_blocker_14');
  for (const code of run.preview.how.blockers) expect(screen.getByText(code)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: applyName })).toBeDisabled();
});

it.each([false, true])('pre-handler auth refusal allows only a new deliberate click (legacy approval: %s)', async (legacy) => {
  const run = planned(); let current = legacy ? confirmed(run) : run;
  const kind = 'operator-apply';
  let refused = false; let lost = false;
  const fetch = vi.fn(async (path: string, _options: RequestInit) => {
    if (path === '/api/v1/session') {
      if (lost) {
        current = { ...current, preview: { ...current.preview, preview_id: 'preview_after_auth', preview_digest: 'digest_after_auth' } };
        if (legacy) current = confirmed(current);
      }
      lost = false; return response({ authenticated: true, expires_at: '2026-11-08T20:00:00Z' });
    }
    if (path.endsWith(`/${kind}`)) {
      if (!refused) { refused = true; lost = true; return response({ error: { code: 'authentication_required', message: 'Sign in again', detail: {} } }, 401); }
      current = { ...current, state: 'succeeded', host_effect: 'written' };
    }
    return response(current);
  });
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter initialEntries={[`/operations/runs/${run.run_id}`]}><AuthenticationProvider><Routes><Route path="/operations/runs/:runId" element={<RunDetail />} /></Routes></AuthenticationProvider></MemoryRouter>);
  const send = () => fireEvent.click(screen.getByRole('button', { name: applyName }));
  await screen.findByRole('region', { name: 'Change Composer' }); send();
  await screen.findByRole('button', { name: 'Sign in' });
  fireEvent.change(screen.getByLabelText('Master credential'), { target: { value: 'fixture-only-credential' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByRole('region', { name: 'Change Composer' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh Run' })).toBeEnabled());
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(fetch.mock.calls.filter(([path]) => path.endsWith(`/${kind}`))).toHaveLength(1);
  expect(fetch.mock.calls.filter(([path, options]) => path !== '/api/v1/session' && options.method === 'GET').every(([path]) => path === `/api/v1/runs/${run.run_id}`)).toBe(true);
  send();
  await waitFor(() => expect(fetch.mock.calls.filter(([path]) => path.endsWith(`/${kind}`))).toHaveLength(2));
  const post = fetch.mock.calls.filter(([path]) => path.endsWith(`/${kind}`)).at(-1)!;
  expect(JSON.parse(post[1].body as string)).toEqual({ preview_id: 'preview_after_auth', expected_preview_digest: 'digest_after_auth', accept_outcomes: true });
});

it('a lost Run confirmation remains nonrenewable after a successful same-ID reread and remount', async () => {
  const run = planned();
  sessionStorage.setItem(intentKey(run), JSON.stringify([confirmationIntent(run)]));
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => response(run));
  vi.stubGlobal('fetch', fetch); const view = show(run);
  expect(await screen.findByRole('button', { name: applyName })).toBeDisabled();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh Run' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  view.unmount(); show(run);
  expect(await screen.findByRole('button', { name: applyName })).toBeDisabled();
  expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
});
