import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { Change, RecoveryHolds, Run, SystemdUnit } from '@/api/types';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { ChangeDetail } from '@/routes/operations/ChangeDetail';
import { BACKEND, urlOf } from '@/test/backend';
import runFixture from '@/test/fixtures/systemd-run.json';

const now = '2026-08-27T21:52:30Z';
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let sequence = 0;
afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear(); });

function setup(action = 'restart') {
  const c = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  const run = structuredClone(runFixture) as Run;
  const unit = structuredClone(BACKEND['/api/v1/systemd/units/obj_unit']) as SystemdUnit;
  unit.identity.basis = 'provider_id';
  const holds = structuredClone(BACKEND['/api/v1/changes/recovery-holds']) as RecoveryHolds;
  const expected_state = action === 'restart' ? 'active_with_new_invocation_id' : action === 'start' ? 'active' : 'inactive';
  const p = run.preview;
  const operation = `systemd.service.${action}`;
  const target = { object_id: unit.object_id, object_name: unit.canonical_id };
  Object.assign(p.what, { ...target, action, expected_state, expected_after: expected_state });
  p.operation.type = operation;
  p.how = { ...p.how, availability: 'available', eligibility: 'eligible', blockers: [] };
  p.confirmation.satisfied = true;
  Object.assign(c, target, { change_id: `held+service${++sequence}`, preview_id: p.preview_id, checkpoint_id: null,
    operation, change_kind: 'action', action, expected_state, field: null, before_value: null, desired_value: null });
  Object.assign(holds.changes[0]!, c, { recovery_reason: c.recovery.reason });
  Object.assign(run, target, { run_id: c.run_id, host_id: c.host_id, change_id: c.change_id, change_created: true,
    operation, change: c, state: 'recovery_required', finished_at: now, events: c.events });
  run.confirmation = { confirmation_id: 'apply', required_method: 'acknowledge', method: 'acknowledge',
    policy: 'operator-choice/1', source: 'authenticated_request', preview_id: c.preview_id,
    preview_digest: p.preview_digest, typed_statement: null, satisfied_at: now, consumed: true,
    consumed_at: now, consumed_by_attempt_id: c.mutation.attempt_id };
  const r = c.recovery;
  r.confirmation_requirement = { method: 'typed', object_name: c.object_name, policy: p.confirmation.policy };
  r.available_actions = ['assess', 'confirm_retry', 'retry', 'resolve'];
  function record(event: string, detail: Record<string, unknown> = {}) {
    r.revision = c.events.length + 1;
    c.events.push({ sequence: r.revision, event, change_id: c.change_id, detail, state_from: null, state_to: null, occurred_at: now });
  }
  record('recovery_required');
  function legacyGrant() {
    r.authority = { confirmation_id: 'waiting', required_method: 'typed', method: 'typed',
      policy: p.confirmation.policy, source: 'authenticated_request', satisfied_at: now };
    r.available_actions = ['assess', 'retry', 'resolve'];
    record('recovery_confirmation_satisfied', { confirmation_id: 'waiting', method: 'typed',
      recovery_reason: r.reason, source: 'authenticated_request' });
  }
  function attempt(kind: 'retry' | 'assess' | 'resolve') {
    const release = kind !== 'retry';
    const proof = kind === 'assess';
    const attempt_id = `attempt-${r.attempts.length + 1}`;
    r.attempts.push({ attempt_id, sequence: r.attempts.length + 1, kind, started_at: now, finished_at: now,
      outcome: proof ? 'proven' : release ? 'resolved' : 'not_proven', refusal_code: null,
      releases_hold: release, management_path: 'unknown', protection_evidence_id: null,
      host_effect: release ? 'none' : 'written', evidence: { ...c.verification, outcome: proof ? 'verified' : 'mismatch', expected_state },
      mutation: release ? null : { ...c.mutation, outcome: 'written', attempt_id: `write-${attempt_id}`, settled_at: now },
      verification: release ? null : { ...c.verification, outcome: 'mismatch' },
      confirmation_id: release ? null : r.authority?.confirmation_id ?? `grant-${attempt_id}`,
      operator_statement: null, note: kind === 'resolve' ? 'Checked separately' : null });
    if (release) {
      Object.assign(r, { state: 'resolved', object_write_locked: false, released_by: kind,
        released_at: now, released_by_attempt_id: attempt_id, available_actions: [] });
      holds.changes = [];
      holds.count = holds.total_count = 0;
    } else {
      r.authority = null;
      r.available_actions = ['assess', 'confirm_retry', 'retry', 'resolve'];
    }
    record('recovery_retry_finished', { attempt_id });
  }
  const url = `/api/v1/changes/${encodeURIComponent(c.change_id)}`;
  const posts: { path: string; revision: string | null; body: unknown }[] = [];
  const server = {
    lost: false,
    unitStatus: 200,
    deniedPath: '',
    changeStatus: 200,
    reply: (path: string): Response | Promise<Response> => {
      attempt(path.endsWith('/assess') ? 'assess' : path.endsWith('/operator-release') ? 'resolve' : 'retry');
      return response(c);
    },
  };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const path = urlOf(input);
    if (path === '/api/v1/session') {
      server.lost = false;
      return response(BACKEND[path]);
    }
    if (server.lost) return response({ error: { code: 'session_invalid', message: 'Sign in' } }, 401);
    if (init?.method === 'POST') {
      const headers = new Headers(init.headers);
      posts.push({ path, revision: headers.get('If-Recovery-Revision'),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      return server.reply(path);
    }
    if (path === server.deniedPath) return response({ error: { code: 'forbidden', message: 'Access denied' } }, 403);
    if (path === '/api/v1/changes/recovery-holds') return response(holds);
    if (path === url) return response(c, server.changeStatus);
    if (path === `/api/v1/runs/${c.run_id}`) return response(run);
    if (path === '/api/v1/systemd/units/obj_unit') return response(unit, server.unitStatus);
    throw new Error(`Unexpected request: ${path}`);
  }));
  const show = (auth = false) => {
    const routes = <Routes><Route path="/operations/changes/:changeId" element={<ChangeDetail />} /></Routes>;
    return render(<MemoryRouter initialEntries={[`/operations/changes/${encodeURIComponent(c.change_id)}`]}>
      {auth ? <AuthenticationProvider>{routes}</AuthenticationProvider> : routes}
    </MemoryRouter>);
  };
  return { c, r, run, unit, holds, posts, url, show, server, legacyGrant, record, attempt };
}

async function button(name: string) {
  const control = await screen.findByRole('button', { name });
  await waitFor(() => expect(control).toBeEnabled());
  return control;
}
const refresh = () => fireEvent.click(screen.getByText('Refresh recorded status'));

it('keeps focus and the optional note through a same-revision background read', async () => {
  const { show, posts } = setup();
  show();
  await button('Release hold');
  const input = screen.getByLabelText(/Recorded note/);
  input.focus();
  fireEvent.change(input, { target: { value: 'Separate inspection' } });
  act(() => refreshAll());
  await button('Release hold');
  expect(input).toHaveFocus();
  expect(input).toHaveValue('Separate inspection');
  expect(posts).toEqual([]);
});

it('keeps a posted retry across navigation and accepts its delayed receipt once', async () => {
  const { show, posts, server, c, attempt } = setup();
  let finish!: (value: Response) => void;
  server.reply = () => new Promise<Response>(resolve => { finish = resolve; });
  const view = show();
  fireEvent.click(await button('Retry restart once'));
  await waitFor(() => expect(posts).toHaveLength(1));
  view.unmount();
  show();
  await screen.findByText(/No request will be replayed/);
  expect(screen.queryByText('Retry restart once')).toBeNull();
  attempt('retry');
  finish(response(c));
  await screen.findAllByText('retry · not_proven');
  expect(posts).toHaveLength(1);
});

it('dismisses the generic alert on manual read but never reopens an older revision', async () => {
  const { show, posts, server, r, c } = setup();
  server.reply = () => { throw new Error('assessment response lost'); };
  show();
  fireEvent.click(await button('Assess current service state'));
  await screen.findByText(/assessment response lost/);
  await button('Refresh recorded status');
  r.revision = 1;
  await act(async () => { refresh(); });
  expect(screen.getByText(/Recorded revision: 2/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('Assess current service state')).toBeNull();
  expect(sessionStorage.getItem(`localplane.recovery-intents:${c.change_id}`)).toContain('assess:2');
  expect(posts).toHaveLength(1);
});

it('hides the retained Change after a related read is denied until a successful reread', async () => {
  const { show, server, posts } = setup();
  show();
  await button('Retry restart once');
  server.deniedPath = '/api/v1/changes/recovery-holds';
  refresh();
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByRole('region', { name: 'Change audit' })).toBeNull();
  server.deniedPath = '';
  refresh();
  await button('Retry restart once');
  expect(posts).toEqual([]);
});

it.each(['recovery_required', 'succeeded'])('accepts a terminal %s on a refresh of the same in-flight Change', async result => {
  const { c, r, run, show, posts } = setup();
  const finished = structuredClone(c);
  Object.assign(c, { result: 'in_flight', finished_at: null });
  Object.assign(r, { state: 'not_required', reason: null, required: false, revision: 0 });
  show();
  expect(await screen.findByRole('region', { name: 'Recovery console' })).toHaveTextContent('in_flight');
  Object.assign(c, finished, { result });
  run.state = result;
  if (result === 'succeeded') Object.assign(c.recovery, { state: 'not_required', reason: null, required: false, object_write_locked: false });
  refresh();
  if (result === 'recovery_required') await button('Retry restart once');
  else await screen.findByText('Released / not held');
  expect(posts).toEqual([]);
});

it.each(['change', 'run', 'holds', 'target'])('withholds cached evidence after click-time access loss on %s', async which => {
  const { c, url, show, server, posts } = setup();
  const view = show();
  const retry = await button('Retry restart once');
  server.deniedPath = which === 'change' ? url : which === 'run' ? `/api/v1/runs/${c.run_id}` :
    which === 'holds' ? '/api/v1/changes/recovery-holds' : '/api/v1/systemd/units/obj_unit';
  fireEvent.click(retry);
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByRole('region', { name: 'Change audit' })).toBeNull();
  server.deniedPath = '';
  server.changeStatus = 503;
  view.unmount();
  show();
  await screen.findByText(/HTTP 503/);
  expect(screen.queryByRole('region', { name: 'Recovery console' })).toBeNull();
  server.changeStatus = 200;
  refresh();
  await button('Retry restart once');
  expect(posts).toEqual([]);
});

it.each(['blocked', 'future', 'path risk', 'agent risk', 'self interruption'])('separates technical route refusal from risk: %s', async kind => {
  const { run, show, posts } = setup();
  run.preview.how.eligibility = kind === 'future' ? 'future' : 'blocked';
  run.preview.how.blockers = [kind === 'path risk' ? 'protected:management_path' : 'execution_not_implemented'];
  if (kind === 'agent risk') run.preview.how.blockers = ['protection_unresolved:management_path', 'protection_unresolved:localplane_agent'];
  if (kind === 'self interruption') Object.assign(run.preview.how, {
    eligibility: 'self_impact_override_required', blockers: ['protected:management_path'],
  });
  show();
  await button('Assess current service state');
  if (kind === 'agent risk') expect(screen.getByText(/agent may stop responding/)).toBeVisible();
  if (kind !== 'blocked' && kind !== 'future') expect(await button('Retry restart once')).toBeEnabled();
  else expect(screen.queryByText('Retry restart once')).toBeNull();
  expect(posts).toEqual([]);
});

it.each(['start', 'stop', 'restart'])('reviews and retries %s once by keyboard without a typed grant', async action => {
  const { c, posts, show, url } = setup(action);
  const user = userEvent.setup();
  show();
  const retry = await button(`Retry ${action} once`);
  expect(posts).toEqual([]);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getAllByRole('textbox')).toHaveLength(1);
  const outcome = screen.getByRole('region', { name: 'Retry outcome' });
  expect(outcome).toHaveTextContent(c.object_name);
  expect(outcome).toHaveTextContent(/lose this management connection.*agent may stop responding/);
  expect(outcome).toHaveTextContent(/No automatic rollback/);
  expect(outcome).toHaveTextContent(action === 'start' ? /expose listeners/ : action === 'stop' ? /lose access/ : /downtime/);
  retry.focus();
  await user.keyboard('{Enter}');
  await screen.findAllByText('retry · not_proven');
  expect(posts).toEqual([{ path: `${url}/recovery/operator-retry`, revision: '2',
    body: { expected_recovery_reason: c.recovery.reason, accept_outcomes: true } }]);
  expect(await button(`Retry ${action} once`)).toBeEnabled();
  expect(posts).toHaveLength(1);
});

it('assesses independently of an outstanding grant and rereads the host count', async () => {
  const { show, legacyGrant, posts, url } = setup();
  legacyGrant();
  show();
  fireEvent.click(await button('Assess current service state'));
  await screen.findByText(/Authoritative unresolved holds on this host: 0/);
  expect(posts).toEqual([{ path: `${url}/recovery/assess`, revision: '3', body: undefined }]);
  expect(screen.getByText(/later proof without a write/)).toBeVisible();
});

it('records only the optional release note, leaving original uncertainty and no typed statement', async () => {
  const { c, posts, show, url } = setup();
  show();
  const release = await button('Release hold');
  const note = await screen.findByLabelText(/Recorded note/);
  fireEvent.change(note, { target: { value: 'Checked separately' } });
  fireEvent.click(release);
  fireEvent.click(release);
  await screen.findByText(/manual release, not repair/);
  expect(posts).toEqual([{ path: `${url}/recovery/operator-release`, revision: '2',
    body: { expected_recovery_reason: c.recovery.reason, accept_outcomes: true, note: 'Checked separately' } }]);
  const panel = screen.getByRole('region', { name: 'Recovery console' });
  expect(panel).toHaveTextContent('recovery_required');
  expect(panel).toHaveTextContent('Typed release statementnone');
  expect(panel).toHaveTextContent('Checked separately');
});

it.each([404, 403])('distinguishes a missing unit from access loss for release: %s', async status => {
  const { show, server, posts, url } = setup();
  server.unitStatus = status;
  show();
  await screen.findByText(/Target record unavailable/);
  expect(screen.queryByText('Retry restart once')).toBeNull();
  if (status === 403) {
    expect(screen.getByRole('button', { name: 'Release hold' })).toBeDisabled();
    expect(posts).toHaveLength(0);
  } else {
    fireEvent.click(await button('Release hold'));
    await screen.findByText(/manual release, not repair/);
    expect(posts.map(p => p.path)).toEqual([`${url}/recovery/operator-release`]);
  }
});

it('rereads a delivered retry after response loss without calling it verified or submitting again', async () => {
  const { show, server, attempt, posts } = setup();
  server.reply = () => {
    attempt('retry');
    return response({ error: { code: 'unknown', message: 'Response lost' } }, 502);
  };
  show();
  fireEvent.click(await button('Retry restart once'));
  await screen.findAllByText('retry · not_proven');
  const panel = screen.getByRole('region', { name: 'Recovery console' });
  expect(panel).toHaveTextContent('Host effect: written · Hold released: no');
  expect(panel).toHaveTextContent('mismatch');
  expect(screen.queryByText('Retry restart once')).toBeNull();
  await waitFor(() => expect(screen.getByText('Refresh recorded status')).toBeEnabled());
  refresh();
  await button('Retry restart once');
  expect(posts).toHaveLength(1);
});

it.each(['Assess current service state', 'Retry restart once', 'Release hold'])('never replays lost %s on refresh or remount', async name => {
  const { show, posts, server } = setup();
  server.reply = () => { throw new Error('reply lost'); };
  const view = show();
  fireEvent.click(await button(name));
  await screen.findByText(/reply lost/);
  await waitFor(() => expect(screen.getByText('Refresh recorded status')).toBeEnabled());
  refresh();
  await screen.findByText(/Delivery is uncertain/);
  act(() => refreshAll());
  view.unmount();
  show();
  await screen.findByText(/Delivery is uncertain/);
  expect(screen.queryByRole('button', { name })).toBeNull();
  expect(posts).toHaveLength(1);
});

it.each(['action', 'target', 'revision', 'hold', 'job', 'digest', 'missing provider', 'blocked', 'future'] as const)('rejects a changed %s before posting', async fault => {
  const { c, run, unit, holds, record, show, posts } = setup();
  show();
  const retry = await button('Retry restart once');
  if (fault === 'target') unit.canonical_id = 'replacement.service';
  if (fault === 'action') c.action = 'stop';
  if (fault === 'revision') record('recovery_assessment');
  if (fault === 'hold') holds.changes[0]!.object_id = 'different';
  if (fault === 'job') Object.assign(unit, { current_job: { id: 1 } });
  if (fault === 'digest') run.preview.preview_digest = 'different';
  if (fault === 'missing provider') run.preview.how.capability_declared_by_agent = false;
  if (fault === 'blocked' || fault === 'future') run.preview.how.eligibility = fault;
  fireEvent.click(retry);
  await screen.findByText(/Nothing submitted/);
  expect(posts).toEqual([]);
});

it.each(['revision', 'confirmation', 'unknown method', 'unsupported', 'profile', 'legacy intent', 'consumed grant'] as const)(
  'does not enable Retry with %s', async fault => {
    const { c, r, show, posts, legacyGrant } = setup();
    if (fault === 'revision') Reflect.deleteProperty(r, 'revision');
    if (fault === 'confirmation') Reflect.deleteProperty(r, 'confirmation_requirement');
    if (fault === 'unknown method') r.confirmation_requirement.method = 'future';
    if (fault === 'unsupported') c.operation = 'docker.container.restart';
    if (fault === 'profile') c.change_kind = 'profile';
    if (fault === 'legacy intent') sessionStorage.setItem(`localplane.recovery-intents:${c.change_id}`, '["confirm"]');
    if (fault === 'consumed grant') { legacyGrant(); r.authority!.confirmation_id = 'apply'; }
    show();
    const panel = await screen.findByRole('region', { name: fault === 'profile' ? 'IPv4 recovery' : 'Recovery console' });
    if (['revision', 'unsupported', 'profile'].includes(fault)) {
      expect(screen.queryByRole('button', { name: /retry|release|assess|check ipv4/i })).toBeNull();
    } else await button('Assess current service state');
    expect(within(panel).queryByRole('button', { name: /retry/i })).toBeNull();
    expect(posts).toEqual([]);
  });

it('allows a verified existing grant but does not send its ID or request another', async () => {
  const { legacyGrant, posts, show, url, c } = setup();
  legacyGrant();
  show();
  fireEvent.click(await button('Retry restart once'));
  await screen.findAllByText('retry · not_proven');
  expect(posts).toEqual([{ path: `${url}/recovery/operator-retry`, revision: '3',
    body: { expected_recovery_reason: c.recovery.reason, accept_outcomes: true } }]);
  expect(screen.getByRole('region', { name: 'Recovery console' })).toHaveTextContent('Grantwaiting');
});

it.each(['Retry restart once', 'Release hold', 'Assess current service state'])('requires a new click after session loss: %s', async name => {
  const { show, server, posts, record } = setup();
  server.reply = () => {
    server.lost = true;
    return response({ error: { code: 'session_invalid', message: 'Sign in again', detail: {} } }, 401);
  };
  show(true);
  fireEvent.click(await button(name));
  await screen.findByRole('button', { name: 'Sign in' });
  expect(screen.queryByRole('region', { name: 'Recovery console' })).toBeNull();
  record('recovery_assessment');
  server.reply = () => response({ error: { code: 'generic_conflict', message: 'Refused' } }, 409);
  fireEvent.change(screen.getByLabelText('Master credential'), { target: { value: 'fixture-only-credential' } });
  fireEvent.click(await button('Sign in'));
  const next = await button(name);
  expect(posts).toHaveLength(1);
  fireEvent.click(next);
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]?.revision).toBe('3');
});

it.each(['refused', 'ambiguous', 'malformed', 'server error'] as const)('reconciles an operator retry across a revised read: %s', async fault => {
  const { show, server, posts, record } = setup();
  server.reply = () => {
    record('recovery_assessment');
    return fault === 'malformed' ? new Response('unreadable', { status: 409 })
      : response({ error: { code: fault === 'ambiguous' ? 'provider_write_unknown' : 'recovery_revision_mismatch',
        message: 'Review again', detail: {} } }, fault === 'server error' ? 500 : 409);
  };
  show();
  fireEvent.click(await button('Retry restart once'));
  await screen.findByText(/Recorded revision: 3/);
  if (fault === 'refused') {
    expect(await button('Retry restart once')).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent('recovery_revision_mismatch');
  } else {
    await waitFor(() => expect(screen.getByText('Refresh recorded status')).toBeEnabled());
    refresh();
    await screen.findByText(/Delivery is uncertain/);
    expect(screen.queryByText('Retry restart once')).toBeNull();
  }
  expect(posts).toHaveLength(1);
});
