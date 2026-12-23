import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { Change, NetworkInterfaceList, RecoveryHolds, Run } from '@/api/types';
import { BACKEND, urlOf } from '@/test/backend';
import runFixture from '@/test/fixtures/systemd-run.json';
import { ChangeDetail } from './ChangeDetail';

const now = '2026-08-27T21:52:30Z';
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let sequence = 0;
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

function setup(guarded = false) {
  const c = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  c.change_id = `held+${++sequence}`;
  const { host_id, object_id, object_name, operation, change_id, run_id, recovery: r } = c;
  const method = guarded ? 'typed' : 'acknowledge';
  const policy = 'Review the original target';
  r.confirmation_requirement = { method, object_name, policy };
  r.available_actions = ['assess', 'confirm_retry', 'retry', 'resolve'];
  r.reason = 'rollback_verification_unavailable';
  c.rollback = { ...c.rollback, required: true, attempt_id: 'reverse', outcome: 'written', reason: null,
    verification: { ...c.verification, expected_value: 1500 } };
  function record(event: string, detail: Record<string, unknown> = {}) {
    r.revision = c.events.length + 1;
    c.events.push({ sequence: r.revision, event, change_id, detail, state_from: null, state_to: null, occurred_at: now });
  }
  record('recovery_required', { reason: r.reason });
  const run = structuredClone(runFixture) as Run;
  const p = run.preview;
  Object.assign(run, { host_id, object_id, object_name, operation, change_id, run_id,
    state: 'recovery_required', change_created: true, finished_at: now, change: c, events: c.events });
  p.preview_id = c.preview_id;
  p.operation = { type: operation, target_kind: 'network.interface', summary: 'Reconcile MTU' };
  p.what = { object_id, object_name, kind: 'field', field: 'mtu', value_type: 'integer', current: 1500, desired: 1400, expected_after: 1400 };
  p.why = { intent_id: 'intent', intent_version: 1, reason: 'controlled_field_differs', drift_finding_id: null };
  p.how = { ...p.how, eligibility: guarded ? 'guarded' : 'eligible', availability: 'available',
    required_capability: 'network.interface.set_mtu', capability_declared_by_agent: true };
  p.verification = { ...p.verification, field: 'mtu', expect: 1400, provider: 'linux_network', capability: 'network.observe' };
  p.protection.management_path = guarded ? 'on_management_path' : 'not_on_management_path';
  p.protection.evidence_id = 'original-path';
  p.confirmation = { ...p.confirmation, policy, method, required: true, satisfied: true };
  run.confirmation = { confirmation_id: 'apply', required_method: method, method, policy, source: 'authenticated_request',
    preview_id: c.preview_id, preview_digest: p.preview_digest, typed_statement: guarded ? object_name : null,
    satisfied_at: now, consumed: true, consumed_at: now, consumed_by_attempt_id: 'execution' };
  const observation_id = p.evidence.observation.observation_id;
  run.checkpoint = { checkpoint_id: 'ckpt_1', field: 'mtu', restores_value: 1500, desired_value: 1400,
    intent_id: 'intent', intent_version: 1, observation_id, observed_at: now, armed_at: now,
    management_path: p.protection.management_path, evidence_id: 'original-path',
    execution_correlation: { observation_id, interface_name: object_name, ifindex: 4 } };
  if (guarded) run.guard = { guard_id: 'guard', holder_id: 'holder', phase: 'fired', armed_at: c.created_at,
    expires_at: now, fired_at: now, settled_at: now, window_s: 120, window_lapsed: null, restores_value: 1500,
    reversal_attempt_id: 'reverse', reversal_outcome: 'written', reversal_reason: null, settled_reason: null,
    kept_at: null, kept_evidence_id: null };
  const holds = structuredClone(BACKEND['/api/v1/changes/recovery-holds']) as RecoveryHolds;
  Object.assign(holds.changes[0]!, { change_id, recovery_reason: r.reason });
  const inventory = structuredClone(BACKEND['/api/v1/network/interfaces']) as NetworkInterfaceList;
  const iface = inventory.interfaces[0]!;
  iface.identity.basis = 'permanent_mac';
  iface.management.state = 'managed';
  iface.ownership = { ...iface.ownership, configured_by: null, reason: 'host_kernel_only',
    adoption: { eligible: false, reason: 'already_managed' } };
  iface.intent = { intent_id: 'intent', version: 1, controlled_fields: ['mtu'], created_at: now };
  const path = { host_id, state: 'confirmed', object_id: 'other', missing_evidence: [], transport: { usable: true },
    evidence: { host_id, observation_id: 'separate-path', agent_instance_id: 'agent_1' } };
  function assess() {
    iface.observation!.observation_id = 'fresh';
    r.attempts.push({ attempt_id: 'assessment', sequence: 1, kind: 'assess', outcome: 'refused',
      started_at: now, finished_at: now, management_path: 'not_on_management_path', protection_evidence_id: 'separate-path',
      refusal_code: 'assessment_inconclusive', releases_hold: false, host_effect: 'none', mutation: null,
      evidence: { ...c.verification, outcome: 'mismatch', observation_id: 'fresh', observed_value: 1500, reason: 'observed_value_differs' },
      verification: null, confirmation_id: null, operator_statement: null, note: null });
    record('recovery_retry_finished', { attempt_id: 'assessment', outcome: 'refused' });
  }
  function confirm() {
    r.authority = { confirmation_id: 'one-use', required_method: method, method, policy, source: 'authenticated_request', satisfied_at: now };
    r.available_actions = ['assess', 'retry', 'resolve'];
    record('recovery_confirmation_satisfied', { confirmation_id: 'one-use', method, recovery_reason: r.reason, source: 'authenticated_request' });
  }
  const url = `/api/v1/changes/${encodeURIComponent(change_id)}`;
  const posts: { url: string; revision: string | null; grant: string | null; body: unknown }[] = [];
  const server = {
    reads: 0,
    mixedDenial: '',
    reply: (endpoint: string): Response => {
      if (endpoint.endsWith('/assess')) assess();
      if (endpoint.endsWith('/operator-release')) {
        r.attempts.push({ attempt_id: 'release', sequence: 1, kind: 'resolve', outcome: 'resolved',
          started_at: now, finished_at: now, management_path: 'unknown', protection_evidence_id: null,
          refusal_code: null, releases_hold: true, host_effect: 'none', mutation: null,
          evidence: c.verification, verification: null, confirmation_id: null, operator_statement: null, note: null });
        Object.assign(r, { state: 'resolved', object_write_locked: false, released_by: 'resolve', released_at: now,
          released_by_attempt_id: 'release', authority: null, available_actions: [] });
        record('recovery_hold_released');
      }
      if (endpoint.endsWith('/operator-retry')) {
        r.attempts.push({ ...r.attempts[0]!, kind: 'retry', sequence: 2, attempt_id: 'retry', outcome: 'verified',
          refusal_code: null, releases_hold: true, confirmation_id: 'one-use', host_effect: 'written',
          mutation: { ...c.mutation, outcome: 'written', attempt_id: 'dispatch-2', settled_at: now },
          verification: { ...c.verification, outcome: 'verified', observation_id: 'after', observed_value: 1400, reason: null } });
        Object.assign(r, { state: 'resolved', object_write_locked: false, released_by: 'retry', released_at: now,
          released_by_attempt_id: 'retry', authority: null, available_actions: [] });
        record('recovery_hold_released');
      }
      return response(c);
    },
  };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const endpoint = urlOf(input);
    if (init?.method === 'POST') {
      const headers = new Headers(init.headers);
      posts.push({ url: endpoint, revision: headers.get('If-Recovery-Revision'), grant: headers.get('If-Recovery-Confirmation'),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      return server.reply(endpoint);
    }
    if (server.mixedDenial === 'record') {
      if (endpoint === url) return response({}, 503);
      if (endpoint.endsWith('/recovery-holds')) return response({}, 403);
    }
    if (server.mixedDenial === 'target') {
      if (endpoint.endsWith('/interfaces')) return response({}, 503);
      if (endpoint.endsWith('/management-path')) return response({}, 403);
    }
    if (endpoint === url) { server.reads++; return response(c); }
    if (endpoint === `/api/v1/runs/${run_id}`) return response(run);
    if (endpoint === '/api/v1/changes/recovery-holds') return response(holds);
    if (endpoint === '/api/v1/network/interfaces') return response(inventory);
    if (endpoint === '/api/v1/management-path') return response(path);
    throw new Error(`Unexpected request: ${endpoint}`);
  }));
  const show = () => render(<MemoryRouter initialEntries={[`/operations/changes/${encodeURIComponent(change_id)}`]}>
    <Routes><Route path="/operations/changes/:changeId" element={<ChangeDetail />} /></Routes>
  </MemoryRouter>);
  return { c, run, iface, inventory, path, assess, confirm, record, server, posts, url, show };
}

const assessment = () => screen.findByRole('button', { name: 'Assess current MTU' });

it('keeps guard reversal distinct from Assess and a single keyboard Retry toward the original desired MTU', async () => {
  const user = userEvent.setup();
  const { c, posts, show, url } = setup(true);
  show();
  (await assessment()).focus();
  expect(posts).toEqual([]);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  expect(screen.getByText(/fired · expiry/)).toBeVisible();
  const outcome = screen.getByRole('region', { name: 'Retry outcome' });
  expect(outcome).toHaveTextContent(/Retry may rewrite 1400 bytes .*not restore 1500 bytes/);
  expect(outcome).toHaveTextContent('You may lose access.');
  expect(outcome).toHaveTextContent('The original guard does not cover Retry.');
  expect(screen.getByText('Retry has no automatic rollback or Keep, even if a new Apply would be guarded.')).toBeVisible();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByLabelText(/^Type /)).toBeNull();
  await user.keyboard('{Enter}');
  await screen.findByText('assess · refused');
  const retry = await screen.findByRole('button', { name: 'Retry MTU once' });
  expect(posts).toHaveLength(1);
  retry.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByText('retry · verified')).toBeVisible();
  expect(posts).toEqual([
    { url: `${url}/recovery/assess`, revision: '2', grant: null, body: undefined },
    { url: `${url}/recovery/operator-retry`, revision: '3', grant: null,
      body: { accept_outcomes: true, expected_recovery_reason: c.recovery.reason } },
  ]);
  expect(screen.getByRole('region', { name: 'Recovery console' })).toHaveTextContent('recovery_required');
  expect(screen.getByText(/MTU readback does not verify traffic delivery/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /assess|retry|release/i })).toBeNull();
});

it('releases only the exact hold for a missing interface without a target, statement or retry', async () => {
  const { inventory, c, show, posts, url } = setup();
  inventory.interfaces = [];
  inventory.last_sweep!.object_count = inventory.count = 0;
  show();
  await screen.findByRole('link', { name: 'Inspect interface and path' });
  expect(screen.queryByRole('button', { name: /retry|assess/i })).toBeNull();
  expect(screen.getByText(/No host write, verification/)).toHaveTextContent(c.object_id);
  const button = screen.getByRole('button', { name: 'Release hold' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByText(/manual release, not repair/)).toBeVisible();
  expect(posts).toEqual([{ url: `${url}/recovery/operator-release`, revision: '2', grant: null,
    body: { accept_outcomes: true, expected_recovery_reason: c.recovery.reason } }]);
});

it('keeps an expired reversal with no readback unresolved and allows separate manual disposition', async () => {
  const { assess, c, show, posts } = setup(true);
  assess();
  c.recovery.attempts[0]!.evidence = c.verification;
  show();
  await assessment();
  const panel = screen.getByRole('region', { name: 'Recovery console' });
  expect(panel).toHaveTextContent('Restoration checkobservation_unavailable');
  expect(panel).toHaveTextContent('Current object write lockHeld');
  expect(screen.getByText('Retry MTU once')).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Release hold' })).toBeEnabled();
  expect(posts).toEqual([]);
});

it.each(['lost', 'unreachable'])('allows disposition, not a write, after guard settlement as %s', async phase => {
  const { show, run, posts } = setup(true);
  run.guard!.phase = phase;
  show();
  await screen.findByRole('link', { name: 'Inspect interface and path' });
  expect(screen.queryByText('Retry MTU once')).toBeNull();
  expect(screen.getByRole('button', { name: 'Release hold' })).toBeEnabled();
  expect(posts).toEqual([]);
});

it.each(['replacement', 'slot', 'index', 'path', 'stale revision', 'different host'] as const)(
  'refuses a changed or unproven target before posting: %s', async which => {
    const { c, iface, show, path, posts } = setup();
    show();
    const button = await assessment();
    if (which === 'replacement') iface.object_id = 'replacement';
    if (which === 'slot') iface.identity.basis = 'device_path';
    if (which === 'index') iface.link!.ifindex = 7;
    if (which === 'path') path.object_id = c.object_id;
    if (which === 'stale revision') c.recovery.revision++;
    if (which === 'different host') c.host_id = 'wrong';
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing submitted');
    expect(posts).toEqual([]);
  });

it('rejects a spent Apply grant and a changed Run revision', async () => {
  const { c, run, show, assess, confirm, posts } = setup();
  assess();
  confirm();
  c.recovery.authority!.confirmation_id = run.confirmation!.confirmation_id;
  show();
  await screen.findByText(/Retry grant also appears in history/);
  expect(screen.queryByText('Retry MTU once')).toBeNull();
  run.change = structuredClone(c);
  run.change.recovery.revision++;
  fireEvent.click(screen.getByText('Refresh recorded status'));
  await screen.findByText(/revision or history disagrees/);
  expect(screen.queryByRole('button', { name: /assess|grant|retry|release/i })).toBeNull();
  expect(posts).toEqual([]);
});

it.each(['collapsed MAC', 'targeted replacement', 'partial', 'degraded', 'clock skew'] as const)(
  'withholds controls before a click on ambiguous or inadequate evidence: %s', async which => {
  const { inventory, iface, posts, show } = setup();
  if (which === 'collapsed MAC') inventory.last_sweep!.object_count++;
  else if (which === 'partial' || which === 'degraded') iface.observation!.fidelity = which;
  else if (which === 'clock skew') iface.observation!.age_seconds = -1;
  else {
    const replacement = structuredClone(iface);
    replacement.object_id = 'new-link';
    replacement.observed_in_latest_sweep = false;
    replacement.identity.value = replacement.link!.mac_address = '02:00:00:00:00:88';
    replacement.observation = { ...iface.observation!, observation_id: 'newer', sweep_id: 'targeted', received_at: now };
    inventory.interfaces.push(replacement);
    inventory.count++;
  }
  show();
  await screen.findByRole('link', { name: 'Inspect interface and path' });
  expect(screen.queryByRole('button', { name: /assess|grant|retry/i })).toBeNull();
  expect(screen.getByRole('button', { name: 'Release hold' })).toBeEnabled();
  expect(posts).toEqual([]);
});

it('does not trust conflicting assessment values at the same revision and attempt ID', async () => {
  const { c, run, assess, confirm, show, posts } = setup();
  assess();
  confirm();
  run.change = structuredClone(c);
  run.change.recovery.attempts[0]!.evidence.observed_value = c.desired_value;
  show();
  await screen.findByText(/revision or history disagrees/);
  expect(screen.queryByRole('button', { name: /assess|grant|retry|release/i })).toBeNull();
  expect(posts).toEqual([]);
});

it('warns about the connection and external manager without requiring a grant or assessment', async () => {
  const { c, path, iface, posts, show, run } = setup(true);
  path.object_id = c.object_id;
  Object.assign(run.confirmation!, { policy: 'operator-choice/1', method: 'acknowledge',
    required_method: 'acknowledge', typed_statement: null, consumed_by_attempt_id: c.mutation.attempt_id });
  Object.assign(run.preview.how, { eligibility: 'blocked', blockers: ['externally_configured', 'target_is_management_path'] });
  run.preview.guard.availability = 'available';
  iface.ownership = (BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList).interfaces[0]!.ownership;
  show();
  expect(await screen.findByText(/recorded management path/)).toHaveTextContent(/networkmanager may change it back/);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByText('Grant one retry')).toBeNull();
  expect(screen.getByText('Retry MTU once')).toBeEnabled();
  expect(posts).toEqual([]);
});

it('distinguishes an unresolved connection from an unknown interface on a prior operator decision', async () => {
  const { path, posts, show, run } = setup();
  Object.assign(path, { state: 'unresolved', object_id: null, evidence: null });
  Object.assign(run.confirmation!, { policy: 'operator-choice/1', consumed_by_attempt_id: run.change!.mutation.attempt_id });
  Object.assign(run.preview.how, { eligibility: 'blocked', blockers: ['management_path_unproven'] });
  Object.assign(run.preview.protection, { management_path: 'unknown', evidence_id: null });
  Object.assign(run.checkpoint!, { management_path: 'unknown', evidence_id: null });
  show();
  expect(await screen.findByText(/Your management path is unknown/)).toHaveTextContent('You may lose access');
  expect(screen.getByText('Retry MTU once')).toBeEnabled();
  expect(screen.queryByText('Assess current MTU')).toBeNull();
  expect(posts).toEqual([]);
});

it.each(['armed', 'in flight', 'provider unavailable', 'changed on click', 'value changed'] as const)('does not retry: %s', async which => {
  const { assess, c, iface, posts, run, show } = setup(true);
  assess();
  if (which === 'armed') run.guard!.phase = 'armed';
  if (which === 'in flight') c.recovery.attempts[0]!.outcome = 'in_flight';
  if (which === 'provider unavailable') run.preview.how.availability = 'not_implemented';
  show();
  if (which === 'changed on click' || which === 'value changed') {
    const retry = await screen.findByText('Retry MTU once');
    if (which === 'changed on click') iface.link!.ifindex = 7;
    else c.desired_value = 1300;
    fireEvent.click(retry);
    await screen.findByText(/Nothing submitted/);
  } else {
    if (which === 'provider unavailable') await screen.findByText(/Retry unavailable/);
    else {
      await screen.findByText(/Guard settlement is not recorded|No matching, idle hold/);
      expect(screen.queryByRole('button', { name: /release/i })).toBeNull();
    }
    expect(screen.queryByText('Retry MTU once')).toBeNull();
  }
  expect(posts).toEqual([]);
});

it('allows a new assessment after a recorded no-write refusal without reusing the retry', async () => {
  const { assess, c, confirm, record, server, posts, show } = setup();
  assess();
  confirm();
  server.reply = () => {
    c.recovery.attempts.push({ ...c.recovery.attempts[0]!, kind: 'retry', sequence: 2,
      attempt_id: 'refusal', refusal_code: 'execution_blocked' });
    record('recovery_retry_finished', { attempt_id: 'refusal', outcome: 'refused', hold_released: false });
    return response({ error: { code: 'execution_blocked', message: 'Execution blocked' } }, 409);
  };
  show();
  fireEvent.click(await screen.findByText('Retry MTU once'));
  await screen.findByText('retry · refused');
  await waitFor(() => expect(screen.getByText('Refresh recorded status')).toBeEnabled());
  fireEvent.click(screen.getByText('Refresh recorded status'));
  expect(await assessment()).toBeEnabled();
  expect(screen.queryByText('Retry MTU once')).toBeNull();
  expect(posts).toHaveLength(1);
});

it('keeps a revision refusal visible across the automatic reread without replay', async () => {
  const { show, server, posts } = setup();
  server.reply = () => response({ error: { code: 'recovery_revision_mismatch', message: 'Recovery changed' } }, 409);
  show();
  fireEvent.click(await assessment());
  await screen.findByText(/Request refused at revision 2: recovery_revision_mismatch/);
  expect(await assessment()).toBeEnabled();
  expect(posts).toHaveLength(1);
});

it.each(['record', 'target'])('prioritizes click-time denial over a concurrent %s read failure', async group => {
  const { show, server, posts } = setup();
  show();
  const retry = await screen.findByText('Retry MTU once');
  server.mixedDenial = group;
  fireEvent.click(retry);
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByRole('region', { name: 'Change audit' })).toBeNull();
  expect(posts).toEqual([]);
});

it('allows a new reviewed reading on the management path but not a change after review', async () => {
  const { c, run, path, iface, show, assess, posts } = setup(true);
  run.checkpoint!.execution_correlation.observation_id = 'equivalent-at-dispatch';
  assess();
  path.object_id = c.object_id;
  iface.observation!.observation_id = 'newer';
  show();
  const retry = await screen.findByText('Retry MTU once');
  expect(screen.queryByText('Assess current MTU')).toBeNull();
  expect(screen.getByText(/recorded management path/)).toHaveTextContent('Retry has no automatic rollback or Keep');
  iface.observation!.observation_id = 'changed-after-review';
  fireEvent.click(retry);
  expect(await screen.findByRole('alert')).toHaveTextContent('Target or observation changed');
  expect(posts).toEqual([]);
  fireEvent.click(screen.getByText('Refresh recorded status'));
  const refreshed = await screen.findByText('Retry MTU once');
  await waitFor(() => expect(refreshed).toBeEnabled());
  expect(posts).toEqual([]);
  fireEvent.click(refreshed);
  await screen.findByText('retry · verified');
  expect(posts).toHaveLength(1);
});

it('does not trust contradictory MTUs for a single observation', async () => {
  const { iface, show, assess, posts } = setup();
  assess();
  iface.link!.mtu = 1300;
  show();
  await screen.findByText(/MTU evidence conflicts/);
  expect(screen.queryByText('Retry MTU once')).toBeNull();
  expect(posts).toEqual([]);
});

it('does not spend a grant against superseded assessment evidence', async () => {
  const { iface, show, assess, confirm, posts } = setup();
  assess();
  confirm();
  show();
  const retry = await screen.findByText('Retry MTU once');
  iface.observation!.observation_id = 'new';
  fireEvent.click(retry);
  expect(await screen.findByRole('alert')).toHaveTextContent('Target or observation changed');
  expect(posts).toEqual([]);
});

it('rereads the same Change after a lost retry reply, retaining the intent across refresh', async () => {
  const { show, assess, confirm, server, posts } = setup();
  assess();
  confirm();
  server.reply = () => { throw new Error('reply lost'); };
  show();
  fireEvent.click(await screen.findByText('Retry MTU once'));
  await screen.findByText(/reply lost/);
  await waitFor(() => expect(server.reads).toBeGreaterThan(2));
  fireEvent.click(screen.getByText('Refresh recorded status'));
  await screen.findByText(/Delivery is uncertain/);
  expect(screen.queryByText('Retry MTU once')).toBeNull();
  expect(posts).toHaveLength(1);
});

it('withholds the console after action denial and does not replay on the return read', async () => {
  const { show, server, posts } = setup();
  server.reply = () => response({ error: { code: 'forbidden', message: 'Access denied', detail: {} } }, 403);
  show();
  fireEvent.click(await assessment());
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByText('MTU recovery')).toBeNull();
  await waitFor(() => expect(screen.getByText('Refresh recorded status')).toBeEnabled());
  fireEvent.click(screen.getByText('Refresh recorded status'));
  await screen.findByText(/Delivery is uncertain/);
  expect(posts).toHaveLength(1);
});
