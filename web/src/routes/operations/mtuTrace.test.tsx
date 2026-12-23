import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@/App';
import type { Change, ChangeSummary, Finding, NetworkInterfaceList, Run } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { ViewerProvider } from '@/identity/viewer';
import { PreferencesProvider } from '@/preferences/preferences';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import runFixture from '@/test/fixtures/systemd-run.json';

const finding = {
  ...BACKEND['/api/v1/findings/find_1'] as Finding, finding_type: 'network.interface.drift',
  evidence: { intent_id: 'int_1', field: 'mtu', comparison: 'differs', reason: 'observed_differs_from_intended',
    observation: 'obs_1', sweep: 'sweep1', intended: { value_type: 'integer', value: 1400 },
    observed: { value_type: 'integer', value: 1500 } },
};
const row = (BACKEND['/api/v1/changes'] as { changes: ChangeSummary[] }).changes[0]!;
const history = { host_id: finding.host_id, count: 1, changes: [row] };
const path = '/operations/findings/find_1';
const scopedHistory = '/api/v1/changes?object_id=obj_if&limit=50';
const armed = '2026-08-27T21:50:00Z';
const expired = '2026-08-27T21:52:00Z';
const op = 'network.interface.reconcile_mtu';
const original = { ...row, run_id: 'run+old', change_id: 'change#old' };

function stored(id: string): Run {
  const change = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  const { host_id, object_id, object_name } = change;
  change.run_id = id;
  change.change_id = original.change_id;
  change.recovery.revision = 3;
  const run = structuredClone(runFixture) as Run;
  const { preview } = run;
  preview.preview_id = change.preview_id;
  preview.operation = { type: op, summary: 'Reconcile MTU', target_kind: 'network.interface' };
  preview.what = { kind: 'field', object_id, object_name, field: 'mtu', value_type: 'integer',
    current: 1500, desired: 1400, expected_after: 1400 };
  preview.why = { intent_id: 'int_1', intent_version: 1, drift_finding_id: 'find_1', reason: 'controlled_field_differs' };
  preview.how = { ...preview.how, eligibility: 'guarded', availability: 'available', note: '',
    required_capability: 'network.interface.set_mtu', blockers: ['target_is_management_path'] };
  preview.guard = { ...preview.guard, availability: 'available', window_s: 120 };
  preview.verification = { ...preview.verification, condition: 'Read back MTU', expect: 1400 };
  preview.systemd_lifecycle_context = null;
  return { ...run, run_id: id, operation: op, host_id, object_id, object_name, change,
    change_id: change.change_id, change_created: true, host_effect: change.host_effect, state: change.result,
    guard: { guard_id: 'guard1', phase: 'armed', holder_id: 'holder1', armed_at: armed,
      window_s: 120, expires_at: expired, window_lapsed: true, restores_value: 1500, reversal_attempt_id: 'rev1',
      kept_at: null, kept_evidence_id: null, settled_at: null, settled_reason: null, fired_at: null,
      reversal_outcome: null, reversal_reason: null },
  };
}

function show(route: string, overrides: Record<string, unknown> = {}) {
  stubBackend({ '/api/v1/findings/find_1': finding, ...overrides });
  // The navigation shell also reads unfiltered counts. Only the exact scoped GET
  // supplies this history (or its one-use error response).
  const backend = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>((url, options) => {
    if (url !== scopedHistory) return backend(url, options);
    const body = overrides[scopedHistory] ?? history;
    return Promise.resolve(body instanceof Response ? body : new Response(JSON.stringify(body)));
  }));
  render(<ViewerProvider><PreferencesProvider><AuthenticationProvider>
    <MemoryRouter initialEntries={[route]}><App /></MemoryRouter>
  </AuthenticationProvider></PreferencesProvider></ViewerProvider>);
}

afterEach(() => {
  const requests = vi.mocked(fetch).mock.calls;
  vi.unstubAllGlobals();
  sessionStorage.clear();
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('follows Operations → finding → earlier candidate → exact Run and Change without selecting a cause', async () => {
  const user = userEvent.setup();
  const run = stored(original.run_id);
  const later = { ...row, created_at: '2026-08-28T10:00:00Z' };
  const list = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
  run.change!.recovery.attempts = [{
    attempt_id: 'a1', sequence: 1, kind: 'assess', started_at: expired, finished_at: expired,
    outcome: 'not_proven', releases_hold: false, refusal_code: 'target_absent', host_effect: 'none',
    evidence: { ...run.change!.verification, observation_id: 'assessment1', observed_value: 1490, outcome: 'mismatch' },
    verification: null, mutation: null, management_path: 'unknown', protection_evidence_id: null,
    confirmation_id: null, note: null, operator_statement: null,
  }];
  show('/operations', {
    '/api/v1/network/interfaces': { ...list, interfaces: [{ ...list.interfaces[0], object_id: 'replacement' }] },
    [scopedHistory]: { ...history, count: 2, changes: [later, original] },
    '/api/v1/history/runs': { host_id: finding.host_id, total_count: 0, runs: [] },
    '/api/v1/history/changes': { host_id: finding.host_id, total_count: 0, changes: [] },
    '/api/v1/runs/run%2Bold': run, '/api/v1/changes/change%23old': run.change,
  });
  await user.click(await screen.findByRole('link', { name: /Findings/ }));
  await user.click(await screen.findByRole('link', { name: finding.summary }));
  const candidates = await screen.findByRole('table', { name: 'Same-object MTU candidates' });
  expect(screen.getByText(/identifies no specific Change/)).toBeVisible();
  expect(screen.queryByRole('link', { name: finding.object_name })).toBeNull();
  expect(within(candidates).getAllByRole('link')).toHaveLength(4);
  expect(within(candidates).getByRole('link', { name: 'Change change#old' })).toHaveAttribute('href', '/operations/changes/change%23old');
  const calls = vi.mocked(fetch).mock.calls;
  expect(calls.filter(([url]) => url === scopedHistory)).toHaveLength(1);
  expect(calls.some(([url]) => urlOf(url).includes('/runs/'))).toBe(false);
  within(candidates).getByRole('link', { name: 'Run run+old' }).focus();
  await user.keyboard('{Enter}');
  const trace = await screen.findByRole('region', { name: 'Change Composer' });
  expect(within(trace).getByRole('heading', { name: 'MTU guard' })).toBeVisible();
  expect(trace).toHaveTextContent('write_unknown');
  expect(trace).toHaveTextContent('observation_unavailable');
  expect(trace).toHaveTextContent('unresolved · object lock: Held');
  expect(within(trace).getByRole('link', { name: /Finding addressed/ })).toHaveAttribute('href', path);
  await user.click(within(trace).getByRole('link', { name: /Change change#old/ }));
  const recovery = await screen.findByRole('region', { name: 'Recovery console' });
  expect(recovery).toHaveTextContent('whether_the_write_reached_the_kernel');
  expect(recovery).toHaveTextContent('assess · not_proven');
  expect(recovery).toHaveTextContent('read 1490 bytes');
  expect(recovery).toHaveTextContent('target_absent');
  expect(within(recovery).getAllByRole('button')).toHaveLength(1);
  await user.click(within(recovery).getByRole('link', { name: /Original Run/ }));
  expect(await screen.findByRole('region', { name: 'Change Composer' })).toHaveTextContent('Run run+old');
  expect(calls.some(([url]) => /\/(runs\/run_1|changes\/chg_1)$/.test(urlOf(url)))).toBe(false);
});

it('does not replay a possibly lost Keep or turn a lapsed guard and verified Apply into a restoration', async () => {
  const run = stored('pending');
  run.state = 'guarded';
  run.host_effect = 'written';
  const change = run.change!;
  change.result = 'in_flight';
  change.mutation.outcome = 'written';
  change.verification = { ...change.verification, outcome: 'verified', observation_id: 'after', observed_value: 1400, reason: null };
  change.recovery.state = 'not_required';
  const key = 'localplane.run-intents:pending';
  sessionStorage.setItem(key, '["Keeping:0"]');
  show('/operations/runs/pending', { '/api/v1/runs/pending': run });
  const trace = await screen.findByRole('region', { name: 'Change Composer' });
  expect(trace).toHaveTextContent('Guard phasearmed');
  expect(trace).toHaveTextContent(`${expired} · deadline passed at last read`);
  expect(trace).toHaveTextContent('Restore target1500 bytes');
  expect(trace).toHaveTextContent('Earlier request in this tab: Keep');
  expect(trace).toHaveTextContent('Guard pending. Final outcome unknown.');
  expect(trace).toHaveTextContent('Restoration checknot_attempted');
  expect(within(trace).getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByText(/no controls for this operation in this build/)).toBeNull();
  run.guard = { ...run.guard!, phase: 'fired', fired_at: expired, settled_at: expired, reversal_outcome: 'written', window_lapsed: null };
  run.state = 'recovery_required';
  change.rollback.verification = { ...change.verification, outcome: 'mismatch', observation_id: 'reversal-read', expected_value: 1500 };
  fireEvent.click(within(trace).getByRole('button', { name: 'Refresh Run' }));
  await within(trace).findByText('fired');
  expect(trace).toHaveTextContent('Restoration checkmismatch');
  expect(trace).toHaveTextContent('reversal-read');
  expect(sessionStorage.getItem(key)).toBe('["Keeping:0"]');
});

it.each([403, 503])('distinguishes a denied Run from an unavailable Run for a released hold (HTTP %s)', async status => {
  const run = stored(`released-run-${status}`);
  const change = run.change!;
  run.change_id = change.change_id = `released-change-${status}`;
  change.recovery = { ...change.recovery, state: 'resolved', object_write_locked: false,
    released_by: 'resolve', released_at: expired, released_by_attempt_id: 'manual-1', available_actions: [] };
  const runUrl = `/api/v1/runs/${run.run_id}`;
  const changeUrl = `/api/v1/changes/${change.change_id}`;
  const error = status === 403 ? { code: 'forbidden', message: 'Access denied' } : { code: 'unavailable', message: 'Run unavailable' };
  show(`/operations/changes/${change.change_id}`, {
    [changeUrl]: change, [runUrl]: Response.json({ error }, { status }),
  });
  if (status === 403) {
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403 · forbidden · Access denied');
    expect(screen.queryByRole('region', { name: 'Recovery console' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Change audit' })).toBeNull();
    expect(document.body).not.toHaveTextContent(/manual-1|Not held by this Run|whether_the_write_reached_the_kernel/);
    expect(screen.queryByRole('link', { name: /Original Run/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry|Release hold|Keep/ })).toBeNull();

    const mock = vi.mocked(fetch);
    const original = mock.getMockImplementation()!;
    mock.mockImplementation((input, options) => input === runUrl ? Promise.resolve(Response.json(run)) : original(input, options));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh recorded status' }));
  }
  const panel = await screen.findByRole('region', { name: 'Recovery console' });
  if (status === 503) {
    expect(within(panel).getByRole('alert')).toHaveTextContent('HTTP 503 · unavailable · Run unavailable');
    expect(panel).not.toHaveTextContent('armed · expiry');
  } else {
    expect(screen.queryByRole('alert')).toBeNull();
    expect(panel).toHaveTextContent('armed · expiry');
  }
  expect(panel).toHaveTextContent('Original outcomerecovery_required');
  expect(panel).toHaveTextContent('Recovery holdresolved');
  expect(panel).toHaveTextContent('Current object write lockNot held by this Run');
  expect(panel).toHaveTextContent('A released hold does not prove repair or change the original outcome.');
  expect(panel).toHaveTextContent('manual-1');
  expect(panel).toHaveTextContent('No recovery attempts recorded.');
  expect(screen.getByRole('region', { name: 'Change audit' })).toHaveTextContent('release attempt, time or lock could not be reconciled');
  expect(within(panel).getAllByRole('button')).toHaveLength(1);
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === runUrl || url === changeUrl).map(([url]) => url))
    .toEqual(status === 403 ? [changeUrl, runUrl, changeUrl, runUrl] : [changeUrl, runUrl]);
});

it.each([
  [{ ...history, host_id: 'different' }, /does not match the host/],
  [{ ...history, changes: [{ ...row, object_id: 'replacement' }] }, /does not match the selected object/],
  [{ ...history, count: 2 }, /incomplete/],
  [{ ...history, changes: [{ ...row, run_id: '..' }] }, /unambiguous record identities/],
  [new Response(JSON.stringify({ error: { code: 'host_unknown', message: 'No host identified', detail: {} } }), { status: 404 }), /HTTP 404 · host_unknown/],
] as const)('does not offer links for unavailable or mismatched history %#', async (page, message) => {
  show(path, { [scopedHistory]: page });
  const panel = await screen.findByRole('region', { name: 'MTU history candidates' });
  expect(await within(panel).findByRole('alert')).toHaveTextContent(message);
  expect(within(panel).queryByRole('link')).toBeNull();
  expect(panel).not.toHaveTextContent('No MTU Changes');
});

it('limits the empty claim to the returned page and identifies possible truncation', async () => {
  show(path, { [scopedHistory]: { ...history, count: 50, changes: Array(50).fill({ ...row, operation: 'other' }) } });
  await screen.findByText('No MTU Changes in this read.');
  expect(screen.getByText(/Older Changes may be missing/)).toBeVisible();
});

it('reopens a verified restoration from the Runs table, not from an expiry calculation', async () => {
  const run = stored('restored');
  run.state = 'rolled_back';
  run.guard = { ...run.guard!, phase: 'fired', reversal_outcome: 'written', fired_at: expired,
    settled_at: expired, window_lapsed: null };
  const change = run.change!;
  change.result = 'rolled_back';
  change.rollback = { ...change.rollback, required: true, attempt_id: 'rev1', outcome: 'written', reason: null,
    verification: { ...change.rollback.verification, outcome: 'verified', observation_id: 'after-reversal',
      observed_value: 1500, expected_value: 1500 } };
  change.recovery = { ...change.recovery, required: false, state: 'not_required', object_write_locked: false };
  show('/operations', {
    '/api/v1/history/runs': { host_id: run.host_id, total_count: 1, runs: [run] },
    '/api/v1/history/changes': { host_id: run.host_id, total_count: 0, changes: [] },
    '/api/v1/runs/restored': run,
  });
  const table = await screen.findByRole('table', { name: 'Runs' });
  fireEvent.click(within(table).getByRole('link', { name: op }));
  const panel = await screen.findByRole('region', { name: 'Change Composer' });
  expect(panel).toHaveTextContent('Restoration checkverified · read 1500 bytes · expected 1500 bytes · observation after-reversal');
  expect(panel).not.toHaveTextContent('deadline passed at last read');
});

it('keeps absent guard, Change and finding evidence distinct from the plan', async () => {
  const run = stored('preview-only');
  run.preview.why.drift_finding_id = null;
  show('/operations/runs/preview-only', { '/api/v1/runs/preview-only': {
    ...run, state: 'preview', change_created: false, change_id: null, change: null, guard: null, host_effect: 'none',
  } });
  const panel = await screen.findByRole('region', { name: 'Change Composer' });
  expect(panel).toHaveTextContent('No guard record on this Run');
  expect(panel).toHaveTextContent('No finding linked');
  expect(panel).toHaveTextContent('No usable Change link');
  expect(within(panel).queryByRole('link')).toBeNull();
  expect(screen.queryByRole('button', { name: /apply|keep|confirm|cancel/i })).toBeNull();
});

it('retains an uncertain Apply warning when the stored Run still shows a preview', async () => {
  const run = stored('uncertain');
  sessionStorage.setItem('localplane.run-intents:uncertain', '["Applying"]');
  show('/operations/runs/uncertain', { '/api/v1/runs/uncertain': {
    ...run, state: 'preview', change_created: false, change_id: null, change: null, guard: null, host_effect: 'none',
  } });
  const panel = await screen.findByRole('region', { name: 'Change Composer' });
  expect(panel).toHaveTextContent('Earlier request in this tab: Apply');
  expect(panel).toHaveTextContent('do not repeat an uncertain request');
  expect(within(panel).getAllByRole('button')).toHaveLength(1);
});

it('qualifies the last recorded lock when a Change refresh fails', async () => {
  const run = stored('held');
  const change = run.change!;
  change.change_id = run.change_id = 'chg-held';
  const url = '/api/v1/changes/chg-held';
  const overrides = { [url]: change, '/api/v1/runs/held': run };
  show('/operations/changes/chg-held', overrides);
  const panel = await screen.findByRole('region', { name: 'Recovery console' });
  expect(panel).toHaveTextContent('Current object write lockHeld');
  const mock = vi.mocked(fetch);
  const previous = mock.getMockImplementation()!;
  mock.mockImplementation((input, options) => input === url
    ? Promise.resolve(new Response(JSON.stringify({ error: { code: 'read_failed', message: 'Unavailable' } }), { status: 503 }))
    : previous(input, options));
  fireEvent.click(within(panel).getByRole('button', { name: 'Refresh recorded status' }));
  expect(await within(panel).findByRole('alert')).toHaveTextContent('HTTP 503');
  expect(panel).toHaveTextContent('Object write lock at last readHeld');
  expect(panel).not.toHaveTextContent('Current object write lock');
});

it.each([
  ['runs', 'MTU guard', 'Refresh Run'],
  ['changes', 'MTU recovery', 'Refresh recorded status'],
])('keeps denied %s hidden until a matching read succeeds', async (kind, title, refresh) => {
  const run = stored('restricted-run');
  run.change_id = run.change!.change_id = 'restricted-change';
  const path = `/${kind}/${kind === 'runs' ? run.run_id : run.change_id}`;
  show(`/operations${path}`, {
    '/api/v1/runs/restricted-run': run, '/api/v1/changes/restricted-change': run.change,
  });
  const heading = () => screen.queryByRole('heading', { name: title });
  const retry = () => fireEvent.click(screen.getByRole('button', { name: refresh }));
  await screen.findByRole('heading', { name: title });
  const mock = vi.mocked(fetch);
  const original = mock.getMockImplementation()!;
  for (const status of [403, 503]) {
    const message = `Refused ${status}`;
    mock.mockImplementation((input, options) => input === `/api/v1${path}`
      ? Promise.resolve(new Response(JSON.stringify({ error: { code: 'read_failed', message, detail: {} } }), { status }))
      : original(input, options));
    retry();
    if (status === 503) expect(heading()).toBeNull();
    await screen.findByText(new RegExp(message));
    expect(heading()).toBeNull();
  }
  mock.mockImplementation(original);
  retry();
  expect(heading()).toBeNull();
  expect(await screen.findByRole('heading', { name: title })).toBeVisible();
});

it('does not equate no required recovery with an unlocked object during execution', async () => {
  show('/operations', {
    '/api/v1/history/runs': { host_id: finding.host_id, total_count: 0, runs: [] },
    '/api/v1/history/changes': { host_id: finding.host_id, total_count: 1,
      changes: [{ ...row, result: 'in_flight', recovery_state: 'not_required' }] },
  });
  const table = await screen.findByRole('table', { name: 'Changes' });
  expect(within(table).getByTitle(/in-flight Run may still lock the object/)).toHaveTextContent('not required');
});
