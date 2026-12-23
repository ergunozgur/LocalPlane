import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import type { Change, Intent, NetworkInterface, NetworkInterfaceList, Run, RunSummary } from '@/api/types';
import { BACKEND, urlOf } from '@/test/backend';
import { InterfaceDetail } from './InterfaceDetail';
import { confirmed, executionBlock, matchesSelection, outcome, pendingGuard } from './mtuPolicy';

const target = '/api/v1/network/interfaces/obj_if';
const op = 'network.interface.reconcile_mtu';
const fixture = BACKEND[target] as NetworkInterface;
const base: NetworkInterface = {
  ...fixture, identity: { ...fixture.identity, basis: 'permanent_mac' },
  observation: { ...fixture.observation!, provider: 'linux.network' },
};
const observed = base.observation!;
const now = observed.observed_at;
const intent: Intent = {
  intent_id: 'int_2', host_id: 'host_1', object_id: base.object_id, version: 2, schema_version: 1,
  active: true, origin: 'revise', supersedes: 'int_1', created_at: now, captured_from: observed,
  controlled_fields: [{ field: 'mtu', value_type: 'integer', value: 1400 }, { field: 'admin_up', value_type: 'boolean', value: true }],
};
const iface: NetworkInterface = {
  ...base, management: { state: 'managed', reason: 'adopted' }, reconciliation: 'drifted',
  intent: { intent_id: intent.intent_id, version: intent.version, controlled_fields: ['admin_up', 'mtu'], created_at: now },
  ownership: { state: 'attributed', reason: 'host_kernel_only', adoption: { eligible: false, reason: 'already_managed' } },
};

let sequence = 0;
function plan(guarded = false): Run {
  const { object_id, name: object_name } = iface;
  const run_id = `run_mtu_${++sequence}`;
  return {
    run_id, host_id: 'host_1', object_id, object_name, operation: op, state: 'preview', created_at: now,
    cancelled_at: null, finished_at: null, host_mutated: false, host_effect: 'none', change_created: false, change_id: null,
    confirmation: null, checkpoint: null, guard: null, change: null, events: [], note: '',
    preview: {
      preview_id: `pv_${run_id}`, preview_digest: `sha256:${'a'.repeat(64)}`, digest_version: 6, published_at: now,
      operation: { type: op, summary: 'Reconcile MTU', target_kind: 'network.interface' },
      what: { object_id, object_name, kind: 'field', field: 'mtu', value_type: 'integer', current: 1500, desired: 1400, expected_after: 1400 },
      why: { reason: 'controlled_field_differs', intent_id: 'int_2', intent_version: 2, drift_finding_id: null },
      how: { availability: 'available', eligibility: guarded ? 'guarded' : 'eligible', blockers: guarded ? ['target_is_management_path'] : [],
        required_capability: 'network.interface.set_mtu', capability_declared_by_agent: true, provider: 'linux.link', note: '' },
      evidence: { observation: observed, intent: { intent_id: 'int_2', version: 2, capability: observed.capability, provider: observed.provider },
        ownership: { state: 'attributed', reason: 'host_kernel_only', claims: [], evidence_gaps: [], provider_readings: {} } },
      risk: { tier: 'medium', factors: [] },
      protection: { status: guarded ? 'protected' : 'clear', reasons: guarded ? ['management_path'] : [], reason: 'assessed',
        unresolved: [], missing_evidence: [], management_path: guarded ? 'on_management_path' : 'not_on_management_path', evidence_id: 'path1' },
      confirmation: { required: true, method: guarded ? 'typed' : 'acknowledge', source: 'policy', reasons: [], policy: 'Review first',
        token_issued: false, satisfied: false, satisfiable: true, unsatisfiable_reason: null },
      verification: { executed: false, capability: observed.capability, provider: observed.provider, field: 'mtu', expect: 1400, condition: 'Read back MTU' },
      guard: { availability: guarded ? 'available' : 'unavailable', reason: guarded ? 'guarded_execution_available' : 'guard_not_required',
        window_s: 120, prerequisites: [], unmet: [], armed: false, guarantee: '' },
      recovery: { mode: 'auto', rollback_possible: true, restores_field: 'mtu', restores_value: 1500, armed: false, guarantee: 'none', reason: '' },
      validity: { state: 'current', reasons: [], as_of: now },
    },
  };
}

function confirm(run: Run, operator = false) {
  const p = run.preview;
  const method = operator ? 'acknowledge' : p.confirmation.method;
  p.confirmation.satisfied = true;
  run.confirmation = {
    confirmation_id: 'cnf', preview_id: p.preview_id, preview_digest: p.preview_digest, method,
    required_method: method, typed_statement: method === 'typed' ? run.object_name : null,
    policy: operator ? 'operator-choice/1' : p.confirmation.policy, source: 'authenticated_request', satisfied_at: now, consumed: false, consumed_at: null, consumed_by_attempt_id: null,
  };
}

function write(run: Run) {
  const guarded = run.preview.guard.availability === 'available';
  const change = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  run.state = guarded ? 'guarded' : 'succeeded';
  run.host_effect = 'written';
  run.host_mutated = run.change_created = true;
  run.finished_at = guarded ? null : now;
  run.preview.validity.state = 'stale';
  run.confirmation = { ...run.confirmation!, consumed: true, consumed_at: now, consumed_by_attempt_id: change.mutation.attempt_id };
  run.checkpoint = { checkpoint_id: 'ckpt_1', field: 'mtu', restores_value: 1500, desired_value: 1400, observation_id: observed.observation_id,
    observed_at: now, intent_id: intent.intent_id, intent_version: 2, management_path: run.preview.protection.management_path,
    evidence_id: 'path1', execution_correlation: {}, armed_at: now };
  run.change_id = change.change_id;
  run.change = { ...change, run_id: run.run_id, preview_id: run.preview.preview_id, host_effect: 'written', host_mutated: true,
    result: guarded ? 'in_flight' : 'succeeded', finished_at: run.finished_at, events: [],
    mutation: { ...change.mutation, outcome: 'written', reason: null, settled_at: now },
    verification: { ...change.verification, outcome: 'verified', observation_id: 'after', observed_value: 1400, reason: null },
    recovery: { ...change.recovery, required: false, state: 'not_required', reason: null, object_write_locked: guarded } };
  if (guarded) run.guard = {
    guard_id: 'guard', phase: 'armed', holder_id: 'holder', window_s: 120, armed_at: now, expires_at: new Date(Date.now() + 120000).toISOString(),
    window_lapsed: false, restores_value: 1500, reversal_attempt_id: 'reverse', kept_at: null, kept_evidence_id: null,
    settled_at: null, settled_reason: null, fired_at: null, reversal_outcome: null, reversal_reason: null,
  };
}

function summary(run: Run): RunSummary {
  const p = run.preview;
  return { ...run, preview: {
    preview_id: p.preview_id, preview_digest: p.preview_digest, published_at: now, kind: 'field', field: 'mtu', current: 1500, desired: 1400,
    risk_tier: 'medium', confirmation_required: true, execution_availability: p.how.availability,
    execution_eligibility: p.how.eligibility, blockers: p.how.blockers, validity: p.validity,
  } };
}

const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function server(run = plan()) {
  const posts: [string, unknown][] = [];
  const fake = {
    posts, run, iface, intent, pathConfirmed: true, denied: false,
    versions: [] as Intent[],
    inventory: BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList,
    preflight: null as null | Promise<Response>,
    reply: (url: string): Response | Promise<Response> => {
      if (url.endsWith('/operator-apply')) {
        if (!run.confirmation) confirm(run, true);
        write(run);
      }
      if (url.endsWith('/cancel')) run.state = 'cancelled';
      if (url.endsWith('/keep')) {
        run.guard = { ...run.guard!, phase: 'disarmed', kept_at: now, kept_evidence_id: 'path2', settled_at: now, window_lapsed: null };
        run.state = run.change!.result = 'succeeded';
        run.finished_at = run.change!.finished_at = now;
      }
      return response(run);
    },
  };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = urlOf(input);
    if (init?.method === 'POST') {
      if (init.body !== undefined && typeof init.body !== 'string') throw new Error('Expected JSON or no body');
      posts.push([url, init.body ? JSON.parse(init.body) : undefined]);
      return fake.reply(url);
    }
    if (url === target) return fake.preflight ?? response(fake.iface);
    if (url === '/api/v1/network/interfaces') return response(fake.inventory);
    if (url === `${target}/intent`) return response(fake.intent);
    if (url === `${target}/intent/history`) return response({
      object_id: base.object_id, active_intent_id: fake.iface.intent?.intent_id ?? null,
      count: fake.versions.length, intents: fake.versions, transitions: [],
    });
    if (url === '/api/v1/network/interfaces/other') return response({ ...base, name: 'other', object_id: 'other' });
    if (url === '/api/v1/management-path' && fake.pathConfirmed) return response({ ...BACKEND[url] as object,
      host_id: run.host_id, state: 'confirmed', reason: 'management_path_confirmed', missing_evidence: [],
      transport: { usable: true, peer_address: '192.0.2.10', local_endpoint_address: '192.0.2.11' },
      evidence: { host_id: run.host_id, observation_id: 'path1', observed_at: now },
      object_id: run.preview.guard.availability === 'available' ? run.object_id : 'other' });
    if (url === '/api/v1/runs') return response({ host_id: run.host_id, count: 1, state: 'all', runs: [summary(run)] });
    if (url === `/api/v1/runs/${run.run_id}`) return fake.denied
      ? response({ error: { code: 'forbidden', message: 'Access denied', detail: {} } }, 403) : response(fake.run);
    return url in BACKEND ? response(BACKEND[url]) : response({ error: { code: 'not_found', message: 'missing' } }, 404);
  }));
  return fake;
}

function show() {
  return render(<MemoryRouter initialEntries={['/network/obj_if?tab=intent']}>
    <Link to="/network/other?tab=intent">Switch</Link>
    <Routes><Route path="/network/:objectId" element={<InterfaceDetail />} /></Routes>
  </MemoryRouter>);
}
async function click(name: string | RegExp) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}
async function reopen(run: Run) {
  const picker = await screen.findByLabelText('MTU Runs');
  await waitFor(() => expect(picker).toBeEnabled());
  fireEvent.change(picker, { target: { value: run.run_id } });
}
afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear(); });

it('matches the published API body boundaries', () => {
  const spec = JSON.parse(readFileSync('openapi.json', 'utf8'));
  const body = (path: string): unknown => spec.paths[`/api/v1/${path}`].post.requestBody?.content['application/json'].schema.$ref;
  const prefix = 'network/interfaces/{object_id}/';
  for (const path of [`${prefix}adopt`, `${prefix}release`, 'runs/{run_id}/apply', 'runs/{run_id}/cancel', 'management-path/observations/refresh']) {
    expect(body(path)).toBeUndefined();
  }
  for (const [path, name] of Object.entries({
    [`${prefix}intent/revise`]: 'ExplicitIntentRevisionRequest', [`${prefix}intent/adopt-runtime`]: 'IntentRevisionRequest',
    runs: 'CreateRunRequest', 'runs/{run_id}/confirm': 'ConfirmRunRequest', 'runs/{run_id}/guard/keep': 'KeepGuardedRunRequest',
  })) expect(body(path)).toBe(`#/components/schemas/${name}`);
  expect(Object.keys(spec.components.schemas.KeepGuardedRunRequest.properties)).toEqual(['acknowledge']);
});

it('submits only changed typed fields with both preconditions, showing a refusal without applying', async () => {
  const fake = server();
  fake.reply = () => response({ error: { code: 'intent_mismatch', message: 'Version changed' } }, 409);
  show();
  const input = await screen.findByLabelText(/Intended MTU/);
  fireEvent.change(input, { target: { value: '1.2' } });
  expect(screen.getByText('Save revised intent')).toBeDisabled();
  fireEvent.change(input, { target: { value: '1450' } });
  fireEvent.change(screen.getByLabelText(/Intended admin state/), { target: { value: 'down' } });
  await click('Save revised intent');
  expect(await screen.findByText(/Version changed/)).toBeInTheDocument();
  expect(fake.posts).toEqual([[`${target}/operator-intent`, { kind: 'revise', accept_outcomes: true,
    observation_id: observed.observation_id, expected_intent_id: 'int_2', expected_version: 2, fields: { mtu: 1450, admin_up: false } }]]);
});

it.each(['Adopt', 'Release', 'Adopt runtime'])('records %s separately from host changes', async decision => {
  const fake = server();
  fake.iface = decision === 'Adopt' ? base : { ...iface, ownership: base.ownership };
  const runtime = decision === 'Adopt runtime';
  const captured = { ...intent, controlled_fields: intent.controlled_fields.map(f =>
    f.field === 'mtu' ? { ...f, value: 1500 } : f) };
  fake.reply = () => response({ host_id: 'host_1', object_id: 'obj_if', host_mutated: false, host_effect: 'none',
    ...(runtime ? { kind: 'adopt_runtime', previous_intent: intent, intent: { ...captured, intent_id: 'int_3', version: 3, supersedes: 'int_2' } } :
      { transition: decision.toLowerCase(), intent: decision === 'Adopt' ? { ...captured, version: 1 } : { ...intent, active: false } }) });
  show();
  expect(await screen.findByText(/NetworkManager may restore/)).toBeVisible();
  expect(screen.queryByRole('checkbox', { name: /Stop tracking/ })).toBeNull();
  await click(runtime ? 'Adopt runtime as intent' : new RegExp(`${decision} interface`));
  expect(await screen.findByText(/No host write/)).toBeInTheDocument();
  expect(fake.posts).toEqual([[`${target}/operator-intent`, {
    accept_outcomes: true, kind: runtime ? 'adopt_runtime' : decision.toLowerCase(),
    ...(decision !== 'Release' && { observation_id: observed.observation_id }),
    ...(decision === 'Adopt' ? { expected_next_version: 1 } : { expected_intent_id: 'int_2', expected_version: 2 }),
  }]]);
});

it.each(['Adopt runtime as intent', 'Release interface'])('keeps a mismatched receipt for %s uncertain without replay', async action => {
  const fake = server();
  fake.reply = () => response({ host_id: 'host_1', object_id: 'obj_if', host_mutated: false, host_effect: 'none',
    kind: 'adopt_runtime', previous_intent: intent, intent: { ...intent, intent_id: 'int_3', version: 3, supersedes: 'int_2' } });
  show();
  await click(action);
  await screen.findByText(/delivery unknown/);
  expect(screen.queryByText(/No host write/)).toBeNull();
  await waitFor(() => expect(screen.getByText('Release interface')).toBeDisabled());
  expect(fake.posts).toHaveLength(1);
});

it('keeps the released version visible and requires current inventory for a new adoption', async () => {
  const fake = server();
  fake.iface = base;
  fake.versions = [{ ...intent, active: false }];
  fake.inventory = { ...fake.inventory, last_sweep: { ...fake.inventory.last_sweep!, freshness: 'stale' } };
  show();
  await screen.findByText(/No matching current inventory/);
  expect(screen.queryByText('Adopt interface')).toBeNull();
  fireEvent.click(await screen.findByText('Intent history'));
  expect(screen.getByText(intent.intent_id)).toBeVisible();
  fake.inventory = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
  await click('Refresh stored records');
  expect(await screen.findByText(/admin state as intent v3/)).toBeVisible();
  expect(fake.posts).toEqual([]);
});

it('reaches Plan MTU from a new external adoption and revision, without applying', async () => {
  const user = userEvent.setup();
  const fake = server();
  fake.iface = base;
  const first: Intent = { ...intent, version: 1, intent_id: 'int_1', origin: 'adopt', supersedes: null,
    controlled_fields: intent.controlled_fields.map(f => f.field === 'mtu' ? { ...f, value: 1500 } : f) };
  const common = { host_id: 'host_1', object_id: base.object_id, host_mutated: false, host_effect: 'none' };
  fake.reply = url => {
    if (url.endsWith('/runs')) return response(fake.run);
    const adopt = fake.posts.length === 1;
    fake.intent = adopt ? first : intent;
    fake.iface = { ...iface, ownership: base.ownership,
      intent: { ...iface.intent!, intent_id: fake.intent.intent_id, version: fake.intent.version } };
    return response({ ...common, intent: fake.intent, ...(adopt ? { transition: 'adopt' } :
      { kind: 'revise', previous_intent: first }) });
  };
  show();
  const adopt = await screen.findByRole('button', { name: 'Adopt interface' });
  expect(screen.getByText(/Record edits leave/)).toBeVisible();
  adopt.focus();
  await user.keyboard('{Enter}');
  const input = await screen.findByLabelText(/Intended MTU/);
  expect(screen.queryByText('Plan MTU')).toBeNull();
  await user.type(input, '1400');
  await user.click(screen.getByRole('button', { name: 'Save revised intent' }));
  await click('Plan MTU');
  expect(await screen.findByRole('button', { name: /Apply MTU/ })).toBeVisible();
  expect(fake.posts.map(([url]) => url)).toEqual([`${target}/operator-intent`, `${target}/operator-intent`, '/api/v1/runs']);
  expect(fake.posts[1]?.[1]).toMatchObject({ kind: 'revise', expected_version: 1, fields: { mtu: 1400 } });
});

it('does not offer external adoption for weak identity or a different provider', async () => {
  const fake = server();
  fake.iface = { ...base, identity: { ...base.identity, confidence: 'low' } };
  show();
  await screen.findByText(/stable interface identity/);
  expect(screen.queryByText('Adopt interface')).toBeNull();
  fake.iface = { ...base, observation: { ...observed, provider: 'other' } };
  await click('Refresh stored records');
  await screen.findByText(/Observation source does not match/);
  expect(screen.queryByText('Adopt interface')).toBeNull();
  expect(fake.posts).toEqual([]);
});

it('hides the retained MTU preview on a denied Run read', async () => {
  const fake = server();
  show();
  await reopen(fake.run);
  await screen.findByRole('button', { name: /Apply MTU/ });
  fake.denied = true;
  await click('Refresh Run');
  await screen.findByText(/Access denied/);
  expect(screen.queryByRole('button', { name: /Apply MTU/ })).toBeNull();
  fake.denied = false;
  await click('Refresh Run');
  expect(await screen.findByRole('button', { name: /Apply MTU/ })).toBeEnabled();
  expect(fake.posts).toEqual([]);
});

it.each([false, true])('plans and applies the exact preview once; guarded = %s', async guarded => {
  const { run, posts } = server(plan(guarded));
  if (guarded) {
    run.preview.how.eligibility = 'blocked';
    run.preview.how.blockers.push('conflicting_ownership_claims');
    run.preview.evidence.ownership.claims.push({ provider: 'NetworkManager', label: null, relation: 'configured_by',
      instance: null, confidence: 'confirmed', external: true });
  }
  const view = show();
  await click('Plan MTU');
  expect(await screen.findByText(/planned MTU 1500 → 1400 bytes/)).toBeVisible();
  expect(screen.getByText(/console may disconnect/)).toBeVisible();
  expect(screen.queryByText('Confirm preview')).toBeNull();
  expect(screen.queryByLabelText(/I acknowledge|^Type /)).toBeNull();
  expect(await screen.findByRole('button', { name: /Apply MTU/ })).toHaveAccessibleDescription(/1500 → 1400.*may disconnect.*rollback/);
  if (guarded) {
    expect(screen.getByText(/NetworkManager may change this again/)).toBeVisible();
    expect(screen.getByText(/Request Keep over this interface within 120s/)).toBeVisible();
  }
  await click(/Apply MTU/);
  const path = `/api/v1/runs/${run.run_id}`;
  expect(posts).toEqual([
    ['/api/v1/runs', { operation: { type: op, object_id: iface.object_id } }],
    [`${path}/operator-apply`, { preview_id: run.preview.preview_id, expected_preview_digest: run.preview.preview_digest, accept_outcomes: true }],
  ]);
  if (guarded) {
    expect(await screen.findByText(/Guard pending/)).toBeInTheDocument();
    view.unmount();
    show();
    await reopen(run);
    await click('Keep MTU 1400');
    expect(posts[2]).toEqual([`${path}/guard/keep`, { acknowledge: true }]);
  }
  expect(await screen.findByText(/Verified MTU 1400/)).toBeInTheDocument();
  expect(screen.getByText('Change chg_1')).toHaveAttribute('href', '/operations/changes/chg_1');
});

it('allows a known target with an unproven path, without promising a guard or automatic Keep', async () => {
  const fake = server();
  fake.pathConfirmed = false;
  const p = fake.run.preview;
  p.how.eligibility = 'blocked';
  p.how.blockers = ['management_path_unproven', 'externally_configured'];
  p.protection.management_path = p.protection.status = 'unknown';
  p.protection.evidence_id = null;
  p.guard.reason = 'guard_target_unproven';
  show();
  await reopen(fake.run);
  expect(await screen.findByText(/No connection guard or Keep/)).toHaveTextContent('management path is unproven');
  await click(/Apply MTU/);
  expect(await screen.findByText(/Verified MTU 1400/)).toBeVisible();
  expect(fake.posts).toHaveLength(1);
});

it('withholds MTU Apply without agent capability but leaves Cancel available', async () => {
  const fake = server();
  fake.run.preview.how.capability_declared_by_agent = false;
  show();
  await reopen(fake.run);
  expect(await screen.findByText(/Agent did not declare network.interface.set_mtu/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Apply MTU/ })).toBeNull();
  await click('Cancel Run');
  await screen.findByText(/Cancelled before writing/);
  expect(fake.posts.map(([url]) => url)).toEqual([`/api/v1/runs/${fake.run.run_id}/cancel`]);
});

it.each(['typed', 'digest', 'unconsumed', 'attempt', 'other attempt', 'verification'])('does not trust conflicting %s evidence for operator Keep', kind => {
  const run = plan(true);
  confirm(run, true);
  write(run);
  expect(pendingGuard(run)).toBe(true);
  if (kind === 'typed') run.confirmation!.typed_statement = run.object_name;
  if (kind === 'digest') run.confirmation!.preview_digest = 'other';
  if (kind === 'unconsumed') run.confirmation!.consumed = false;
  if (kind === 'attempt') run.confirmation!.consumed_by_attempt_id = null;
  if (kind === 'other attempt') run.confirmation!.consumed_by_attempt_id = 'unrelated';
  if (kind === 'verification') run.change!.verification.observation_id = observed.observation_id;
  expect(pendingGuard(run)).toBe(false);
});

it('links a recovery-required MTU Run to its exact Change without taking action', async () => {
  const { run, posts } = server();
  confirm(run);
  write(run);
  run.state = run.change!.result = 'recovery_required';
  Object.assign(run.change!.recovery, { state: 'unresolved', required: true, object_write_locked: true });
  show();
  await reopen(run);
  expect(await screen.findByText(/Open the Change for current hold status and available recovery actions/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Change chg_1 · MTU recovery' })).toHaveAttribute('href', '/operations/changes/chg_1');
  expect(posts).toEqual([]);
});

it('does not repeat a lost Apply on reattachment or allow cancelling it', async () => {
  const fake = server();
  confirm(fake.run);
  fake.reply = () => { throw new TypeError('lost'); };
  const view = show();
  await reopen(fake.run);
  await click(/Apply MTU/);
  expect(await screen.findByText(/Delivery and outcome are unknown/)).toBeInTheDocument();
  view.unmount();
  show();
  await reopen(fake.run);
  expect(await screen.findByText(/earlier request is not reconciled/)).toBeInTheDocument();
  expect(screen.queryByText(/Apply MTU|Cancel Run/)).toBeNull();
  expect(fake.posts).toHaveLength(1);
});

it('distinguishes lost Apply delivery from subsequent durable verification', async () => {
  const fake = server();
  confirm(fake.run);
  fake.reply = () => { write(fake.run); throw new TypeError('lost'); };
  show();
  await reopen(fake.run);
  await click(/Apply MTU/);
  expect(await screen.findByText(/Verified MTU 1400/)).toBeInTheDocument();
  expect(screen.getByText(/response was lost/)).toBeInTheDocument();
  expect(screen.queryByText(/Delivery and outcome are unknown/)).toBeNull();
  expect(fake.posts).toHaveLength(1);
});

it('reattaches a lost guarded Apply to the same Change and waits for explicit Keep over the target', async () => {
  const fake = server(plan(true));
  confirm(fake.run);
  const reply = fake.reply;
  fake.reply = url => {
    if (!url.endsWith('/operator-apply')) return reply(url);
    write(fake.run);
    fake.iface = { ...iface, link: { ...iface.link!, mtu: 1400 }, reconciliation: 'in_sync' };
    fake.pathConfirmed = false;
    throw new TypeError('lost');
  };
  const view = show();
  await reopen(fake.run);
  await click(/Apply MTU/);
  await screen.findByText(/Guard pending/);
  view.unmount();
  show();
  await reopen(fake.run);
  expect(await screen.findByText(/MTU readback: 1400/)).toBeInTheDocument();
  expect(screen.queryByText('Keep MTU 1400')).toBeNull();
  fake.pathConfirmed = true;
  await click('Refresh stored records');
  await screen.findByText('Keep MTU 1400');
  expect(fake.posts).toHaveLength(1);
  await click('Keep MTU 1400');
  expect(await screen.findByText(/Verified MTU 1400 · kept/)).toBeInTheDocument();
  expect(fake.posts.map(([url]) => url)).toEqual([`/api/v1/runs/${fake.run.run_id}/operator-apply`, `/api/v1/runs/${fake.run.run_id}/guard/keep`]);
});

it('allows pre-write cancel after a matched stale refusal, not another Apply', async () => {
  const fake = server();
  confirm(fake.run);
  const reply = fake.reply;
  fake.reply = url => url.endsWith('/operator-apply') ? response({ error: {
    code: 'preview_stale', message: 'Changed', detail: { run_id: fake.run.run_id },
  } }, 409) : reply(url);
  show();
  await reopen(fake.run);
  await click(/Apply MTU/);
  await screen.findByText(/Apply refused before writing/);
  expect(screen.queryByText(/Apply MTU/)).toBeNull();
  await click('Cancel Run');
  expect(await screen.findByText(/Cancelled before writing/)).toBeInTheDocument();
});

it('reopens Keep after a proven refusal; an ambiguous second attempt stays blocked', async () => {
  const fake = server(plan(true));
  confirm(fake.run);
  write(fake.run);
  fake.run.guard!.expires_at = '2020-01-01T00:00:00Z'; // client clock alone does not settle a guard
  fake.reply = () => {
    if (fake.posts.length === 2) throw new TypeError('lost');
    return response({ error: { code: 'guard_connection_not_proved', message: 'Not proved',
      detail: { run_id: fake.run.run_id, object_id: iface.object_id } } }, 409);
  };
  const view = show();
  await reopen(fake.run);
  await click('Keep MTU 1400');
  await screen.findByText(/Not proved/);
  view.unmount();
  fake.run.guard!.window_lapsed = true;
  show();
  await reopen(fake.run);
  await click('Request Keep or collect reversal');
  await screen.findByText(/Delivery and outcome are unknown/);
  await click('Refresh Run');
  expect(await screen.findByText(/Keep already attempted/)).toBeInTheDocument();
  expect(screen.queryByText('Request Keep or collect reversal')).toBeNull();
  expect(fake.posts).toHaveLength(2);
});

it('keeps a pending record request owned across detachment, then exposes response loss', async () => {
  const fake = server();
  let reject!: () => void;
  const lost = new Promise<Response>((_, fail) => { reject = () => fail(new TypeError('lost')); });
  const view = show();
  await screen.findByText(/Stop tracking v2/);
  fake.reply = () => lost;
  await click('Release interface');
  await waitFor(() => expect(fake.posts).toHaveLength(1));
  view.unmount();
  show();
  await screen.findByText(/Request still in progress/);
  expect(screen.queryByText(/dismiss warning/)).toBeNull();
  expect(screen.getByText('Plan MTU')).toBeDisabled();
  await act(async () => reject());
  expect(await screen.findByText(/dismiss warning/)).toBeInTheDocument();
  expect(fake.posts).toHaveLength(1);
});

it('rechecks version before release and rejects stale observations for planning', async () => {
  const fake = server();
  show();
  await screen.findByText(/Stop tracking v2/);
  fake.iface = { ...iface, observation: { ...observed, freshness: 'stale' } };
  fake.intent = { ...intent, version: 3 };
  await click('Release interface');
  expect(await screen.findByText(/Stored evidence changed/)).toBeInTheDocument();
  expect(screen.queryByText('Plan MTU')).toBeNull();
  expect(screen.queryByText('Release interface')).toBeNull();
  expect(fake.posts).toEqual([]);
});

it('allows cancelling a stale preview but not confirming it', async () => {
  const fake = server();
  fake.run.preview.validity.state = 'stale';
  show();
  await reopen(fake.run);
  await click('Cancel Run');
  expect(await screen.findByText(/Cancelled before writing/)).toBeInTheDocument();
  expect(fake.posts).toEqual([[`/api/v1/runs/${fake.run.run_id}/cancel`, undefined]]);
});

it('drops a release preflight when the operator switches interface', async () => {
  const fake = server();
  show();
  await screen.findByText(/Stop tracking v2/);
  let resolve!: (value: Response) => void;
  fake.preflight = new Promise(done => { resolve = done; });
  await click('Release interface');
  fireEvent.click(screen.getByText('Switch'));
  await screen.findByText(/Waiting for matching intent history/);
  await act(async () => resolve(response(iface)));
  expect(fake.posts).toEqual([]);
  expect(screen.queryByText('Release interface')).toBeNull();
});

it('observes the path only on request and presents the actual loopback refusal', async () => {
  const fake = server();
  fake.pathConfirmed = false;
  fake.reply = () => response({ host_id: 'host_1', host_mutated: false, host_effect: 'none', recorded: false,
    management_path: BACKEND['/api/v1/management-path'] });
  show();
  await screen.findByText('Plan MTU');
  expect(fake.posts).toHaveLength(0);
  await click('Observe management path');
  expect(await screen.findByText(/Management path not recorded: transport_peer_local/)).toBeInTheDocument();
  expect(fake.posts).toEqual([['/api/v1/management-path/observations/refresh', undefined]]);
});

it('does not apply an old selection after a late response from another Run', async () => {
  const first = plan();
  confirm(first);
  const second = plan();
  const fake = server(first);
  fake.reply = () => {
    confirm(second, true);
    write(second);
    return response(second);
  };
  const fetch = globalThis.fetch;
  let resolve!: (value: Response) => void;
  const delayed = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = urlOf(input);
    if (url === '/api/v1/runs') return response({ host_id: 'host_1', count: 2, state: 'all', runs: [summary(first), summary(second)] });
    if (url === `/api/v1/runs/${first.run_id}`) return delayed;
    if (url === `/api/v1/runs/${second.run_id}`) return response(second);
    return fetch(input, init);
  }));
  show();
  await reopen(first);
  await reopen(second);
  await screen.findByRole('button', { name: /Apply MTU/ });
  await act(async () => resolve(response(first)));
  expect(screen.getByText(/full preview and transcript/)).toHaveAttribute('href', `/operations/runs/${second.run_id}`);
  expect(fake.posts).toHaveLength(0);
  await click(/Apply MTU/);
  await screen.findByText(/Verified MTU 1400/);
  expect(fake.posts[0]?.[0]).toBe(`/api/v1/runs/${second.run_id}/operator-apply`);
});

it('can reopen a known ID without history, but cannot select another object', async () => {
  const run = plan();
  run.run_id = `run_${'f'.repeat(32)}`;
  const fake = server(run);
  const fetch = globalThis.fetch;
  const wrong = `run_${'e'.repeat(32)}`;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    if (urlOf(input) === '/api/v1/runs') return response({}, 503);
    if (urlOf(input) === `/api/v1/runs/${wrong}`) return response({ ...run, run_id: wrong, object_id: 'other' });
    return fetch(input, init);
  }));
  show();
  const field = await screen.findByLabelText('Known MTU Run ID');
  fireEvent.change(field, { target: { value: wrong } });
  await click('Open by ID');
  expect(await screen.findByText(/Cannot match this MTU Run/)).toBeInTheDocument();
  fireEvent.change(field, { target: { value: run.run_id } });
  await click('Open by ID');
  expect(await screen.findByText(/full preview and transcript/)).toHaveAttribute('href', `/operations/runs/${run.run_id}`);
  expect(fake.posts).toHaveLength(0);
});

it('requires the current typed name before Apply, not after a same-object rename', () => {
  const run = plan(true);
  confirm(run);
  run.object_name = run.preview.what.object_name = 'renamed0';
  expect(confirmed(run, false)).toBe(false);
  write(run);
  run.change!.object_name = run.object_name;
  expect(matchesSelection(run, summary(run), iface)).toBe(true);
  expect(pendingGuard(run)).toBe(true);
  run.state = run.change!.result = 'succeeded';
  run.finished_at = run.change!.finished_at = now;
  run.guard = { ...run.guard!, phase: 'disarmed', kept_at: now, kept_evidence_id: 'path2', settled_at: now, window_lapsed: null };
  expect(outcome(run)).toMatch(/Verified MTU 1400 · kept/);
  run.confirmation!.typed_statement = null;
  expect(outcome(run)).toMatch(/unknown/);
});

it('never reopens actions from a Run older than the selected record', () => {
  const run = plan(true);
  const row = summary(run);
  row.state = 'cancelled';
  expect(matchesSelection(run, row, iface)).toBe(false);
  confirm(run);
  write(run);
  expect(matchesSelection(run, { ...summary(run), state: 'rolling_back' }, iface)).toBe(false);
  const newer = structuredClone(run);
  newer.events.push({ sequence: 10, event: 'guard_keep_refused', state_from: null, state_to: null,
    occurred_at: now, change_id: run.change_id, detail: {} });
  expect(matchesSelection(run, newer, iface)).toBe(false);
});

it('allows path and ownership uncertainty, but rejects technical blockers, changed preview and wrong Change', () => {
  const run = plan(true);
  const selection = summary(run);
  expect(executionBlock(run, iface, intent)).toBeNull();
  run.preview.how.blockers.push('ownership_evidence_incomplete');
  expect(executionBlock(run, iface, intent)).toBeNull();
  run.preview.how.blockers.push('write_in_flight');
  expect(executionBlock(run, iface, intent)).toMatch(/requirements/);
  run.preview.how.blockers.pop();
  run.preview.how.blockers.pop();
  selection.preview.preview_digest = 'other';
  expect(matchesSelection(run, selection, iface)).toBe(false);
  confirm(run);
  write(run);
  run.change!.object_id = 'other';
  expect(matchesSelection(run, summary(run), iface)).toBe(false);
});

it('distinguishes a lapsed guard, a verified reversal, and recovery required', () => {
  const run = plan(true);
  confirm(run);
  write(run);
  run.guard!.window_lapsed = true;
  expect(pendingGuard(run)).toBe(true);
  expect(outcome(run)).toMatch(/unknown/);
  run.state = run.change!.result = 'rolled_back';
  run.finished_at = run.change!.finished_at = now;
  run.guard!.phase = 'fired';
  run.change!.rollback.required = true;
  expect(outcome(run)).toMatch(/unknown/);
  run.change!.rollback.verification = { ...run.change!.verification, observation_id: 'restored', expected_value: 1500, observed_value: 1500 };
  expect(outcome(run)).toMatch(/Rollback verified/);
  run.state = 'recovery_required';
  expect(outcome(run)).toMatch(/Recovery required/);
  expect(pendingGuard(run)).toBe(false);
});
