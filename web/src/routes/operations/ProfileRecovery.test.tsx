import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { profileOperation } from '@/api/operatorRecovery';
import type { Change, ProfileInspection, RecoveryHolds, Run } from '@/api/types';
import { BACKEND, urlOf } from '@/test/backend';
import runFixture from '@/test/fixtures/systemd-run.json';
import { ChangeDetail } from './ChangeDetail';

let count = 0;
const time = '2026-09-11T12:23:00Z';
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

function fixture(known = false) {
  const c = structuredClone(BACKEND['/api/v1/changes/chg_1']) as Change;
  const reason = known ? 'apply_interrupted_after_write' : 'apply_write_unknown';
  Object.assign(c, { change_id: `profile+${++count}`, operation: profileOperation, change_kind: 'profile',
    before_value: null, desired_value: null, checkpoint_id: null, field: null, object_name: 'eth0',
    host_effect: known ? 'written' : 'write_unknown', host_mutated: known });
  c.mutation.outcome = c.host_effect;
  c.events = [{ event: 'recovery_required', sequence: 11, change_id: c.change_id, occurred_at: time,
    detail: { reason }, state_from: null, state_to: null }];
  Object.assign(c.recovery, { reason, revision: 11, available_actions: [] });
  const { host_id, object_id, object_name, change_id, run_id, operation, preview_id } = c;
  const run = structuredClone(runFixture) as Run;
  Object.assign(run, { host_id, object_id, object_name, change_id, run_id, operation, change: c,
    state: 'recovery_required', finished_at: time, change_created: true, events: c.events });
  Object.assign(run.preview, { preview_id, operation: { type: operation, target_kind: 'unknown' },
    what: { object_name, object_id, kind: 'profile' } });
  const holds = structuredClone(BACKEND['/api/v1/changes/recovery-holds']) as RecoveryHolds;
  Object.assign(holds.changes[0]!, c, { recovery_reason: reason });
  const prior = { method: 'auto', address: null, gateway: null, metric: -1, manual_dns: false, dns: [] } as const;
  const report: ProfileInspection = {
    host_id, object_id, change_id, run_id, preview_id, interface: 'eth0', profile_uuid: 'profile-1',
    revision: 11, reason, classification: 'restored', writer_stopped: true, checkpoint: 'absent',
    checkpoint_expires_at: time, prior_at: time, prior_active: '/ActiveConnection/2', active: '/ActiveConnection/3',
    prior_saved_version: '2', prior_applied_version: '2', saved_version: '4', applied_version: known ? '4' : '3',
    prior: { ...prior, dns: [] }, saved: { ...prior, dns: [] }, applied: { ...prior, dns: [] },
    requested: { method: 'manual', address: '192.0.2.9/24', gateway: '192.0.2.1', manual_dns: true,
      metric: 100, dns: ['192.0.2.53'] },
    blockers: [], observed_at: time, live_route: 'unmeasured', dns_answer: 'unmeasured', access: 'unmeasured',
    review_token: 'review', review_expires_at: new Date(Date.now() + 120000).toISOString(),
  };
  return { c, run, holds, report };
}

function mount(data: ReturnType<typeof fixture>, release?: () => Response, check?: () => Promise<Response>) {
  const { c, run, holds, report } = data;
  const posts: { path: string; revision: string | null; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const path = urlOf(input);
    if (init?.method === 'POST') {
      if (typeof init.body !== 'string') throw new Error('Expected JSON');
      posts.push({ path, revision: new Headers(init.headers).get('If-Recovery-Revision'), body: JSON.parse(init.body) });
      if (path.endsWith('/profile-inspect')) return check ? check() : response(report);
      if (path.endsWith('/profile-release') && release) return release();
      throw new Error('unexpected request');
    }
    if (path.endsWith('/recovery-holds')) return response(holds);
    if (path.endsWith(`/runs/${c.run_id}`)) return response(run);
    if (path.endsWith(`/changes/${encodeURIComponent(c.change_id)}`)) return response(c);
    return response({}, 404);
  }));
  const view = render(<MemoryRouter initialEntries={[`/operations/changes/${c.change_id}`]}>
    <Link to="/operations/changes/other">Other Change</Link>
    <Routes><Route path="/operations/changes/:changeId" element={<ChangeDetail />} /></Routes>
  </MemoryRouter>);
  return { posts, view };
}

const checkButton = () => screen.findByRole('button', { name: 'Check IPv4 settings' });
const releaseButton = () => screen.findByRole('button', { name: 'Release hold' });

it.each([true, false])('opens the actual Change, checks both layers and reconciles a lost release reply · known=%s', async known => {
  const user = userEvent.setup();
  const data = fixture(known);
  const { c, report } = data;
  const { posts, view } = mount(data, () => {
    Object.assign(c.recovery, { revision: 13, state: 'resolved', object_write_locked: false, released_at: time,
      released_by: 'resolve', released_by_attempt_id: 'rcv_1' });
    c.recovery.attempts.push({ attempt_id: 'rcv_1', started_at: time, finished_at: time, kind: 'resolve',
      sequence: 1, outcome: 'resolved', releases_hold: true, refusal_code: null, management_path: 'unknown',
      protection_evidence_id: null, host_effect: 'none', evidence: c.verification, mutation: null,
      confirmation_id: null, verification: null, operator_statement: null, note: null });
    c.events.push({ ...c.events[0]!, event: 'recovery_resolved', sequence: 12,
      detail: { attempt_id: 'rcv_1', profile: { ...report, review_token: null } } });
    throw new Error('lost');
  });
  const check = await checkButton();
  expect(posts).toEqual([]);
  expect(screen.queryByRole('button', { name: /apply|retry|rollback|release/i })).toBeNull();
  const region = within(screen.getByRole('region', { name: 'IPv4 recovery' }));
  expect(region.getByText(known ? /profile was saved/ : /Save was not confirmed/)).toBeVisible();
  check.focus();
  await user.keyboard('{Enter}');
  const button = await releaseButton();
  expect(region.getByText(/Prior IPv4 configuration restored/)).toBeVisible();
  expect(region.getAllByText('DHCP')).toHaveLength(3);
  expect(region.getByText('192.0.2.9/24')).toBeVisible();
  expect(region.getByText('192.0.2.53')).toBeVisible();
  expect(region.getByText(/DNS answer: unmeasured/)).toBeVisible();
  expect(region.getByText(/NetworkManager acknowledged/)).toBeVisible();
  expect(button).toHaveAccessibleDescription(/does not change networking/);
  expect(screen.queryByRole('textbox')).toBeNull();
  await user.click(button);
  expect(await screen.findByText(/Hold released · no network write/)).toBeVisible();
  const path = `/api/v1/changes/${encodeURIComponent(c.change_id)}/recovery/profile-`;
  const body = { expected_recovery_reason: report.reason };
  expect(posts).toEqual([{ path: path + 'inspect', revision: '11', body },
    { path: path + 'release', revision: '11', body: { ...body, accept_outcomes: true, review_token: 'review' } }]);
  view.unmount();
  const reopened = mount(data);
  expect(await screen.findByText(/At release · Prior/)).toBeVisible();
  expect(screen.queryByText(/NetworkManager acknowledged/)).toBeNull();
  expect(reopened.posts).toEqual([]);
  expect(screen.queryByRole('button', { name: 'Release hold' })).toBeNull();
});

it.each(['active', 'unknown', 'wrong', 'expired', 'denied'])('does not offer release on %s evidence', async fault => {
  const data = fixture();
  if (fault === 'active') Object.assign(data.report, { checkpoint: 'present', blockers: ['Still armed'], review_token: null });
  if (fault === 'unknown') Object.assign(data.report, { classification: 'unverified', saved: null, applied: null,
    observed_at: null, blockers: ['Inspector unavailable'], review_token: null, checkpoint: 'unknown' });
  if (fault === 'wrong') data.report.change_id = 'other';
  if (fault === 'expired') data.report.review_expires_at = '2020-01-01T00:00:00Z';
  const { posts } = mount(data, undefined, fault === 'denied' ? async () => response({}, 403) : undefined);
  fireEvent.click(await checkButton());
  if (fault === 'denied') await waitFor(() => expect(screen.queryByRole('region', { name: 'IPv4 recovery' })).toBeNull());
  else expect(await screen.findByText(/Still armed|Inspector unavailable|Could not confirm|Review expired/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Release hold' })).toBeNull();
  expect(posts).toHaveLength(1);
});

it('drops an inspection that arrives after switching Changes', async () => {
  const data = fixture();
  let finish!: (value: Response) => void;
  mount(data, undefined, () => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(await checkButton());
  fireEvent.click(screen.getByText('Other Change'));
  finish(response(data.report));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'IPv4 recovery' })).toBeNull());
  expect(screen.queryByRole('button', { name: 'Release hold' })).toBeNull();
});

it('rereads only the exact recorded Change on return and discards the old review', async () => {
  const data = fixture();
  const { posts } = mount(data);
  let hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  const visibility = (value: boolean) => {
    hidden = value;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  };
  fireEvent.click(await checkButton());
  expect(await releaseButton()).toBeVisible();
  visibility(true);
  visibility(false);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Release hold' })).toBeNull());
  expect(await checkButton()).toBeEnabled();
  expect(posts).toHaveLength(1);
  visibility(true);
  Object.assign(data.c.recovery, { state: 'resolved', object_write_locked: false, revision: 13 });
  visibility(false);
  expect(await screen.findByText(/Hold released · no network write/)).toBeVisible();
  expect(posts).toHaveLength(1);
});

it('requires a new check after a pending provider call completes', async () => {
  const data = fixture();
  const pending = { ...data.report, writer_stopped: false, review_token: null,
    blockers: ['Update2 completion and writer shutdown are not confirmed for this Run.'] };
  const { posts } = mount(data, undefined, async () => response(posts.length === 1 ? pending : data.report));
  fireEvent.click(await checkButton());
  expect(await screen.findByText(/Update2 completion/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Release hold' })).toBeNull();
  fireEvent.click(await checkButton());
  expect(await releaseButton()).toBeEnabled();
  expect(posts.map(p => p.path.split('/').at(-1))).toEqual(['profile-inspect', 'profile-inspect']);
});

it('requires a new inspection after a stale refusal; never repeats the release', async () => {
  const data = fixture();
  Object.assign(data.report, { classification: 'diverged', saved: { ...data.report.prior, dns: ['192.0.2.88'] } });
  const { posts } = mount(data, () => response({ error: { code: 'profile_review_stale', message: 'Changed' } }, 409));
  fireEvent.click(await checkButton());
  const saved = (await screen.findByText('192.0.2.88')).closest('section')!;
  expect(saved).toHaveTextContent('Automatic DNSAllowed');
  expect(saved).toHaveTextContent('Configured DNS192.0.2.88');
  expect(await releaseButton()).toHaveAccessibleDescription(/next activation/);
  fireEvent.click(await releaseButton());
  expect(await screen.findByText(/Release refused/)).toBeVisible();
  expect(await checkButton()).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Release hold' })).toBeNull();
  expect(posts).toHaveLength(2);
});

it('distinguishes a retained checkpoint lock from a releasable hold', async () => {
  const data = fixture(true);
  data.c.result = 'failed';
  Object.assign(data.c.recovery, { required: false, state: 'not_required', reason: null, object_write_locked: true });
  const { posts } = mount(data);
  expect(await screen.findByText(/Write lock held. Checkpoint settlement is unknown/)).toBeVisible();
  expect(screen.queryByText('No recovery hold to release.')).toBeNull();
  expect(posts).toHaveLength(0);
});

it('does not inspect or release an already kept profile', async () => {
  const data = fixture(true);
  data.c.result = 'succeeded';
  Object.assign(data.c.recovery, { required: false, state: 'not_required', reason: null, object_write_locked: false });
  const { posts } = mount(data);
  expect(await screen.findByText('No recovery hold to release.')).toBeVisible();
  expect(posts).toHaveLength(0);
  expect(screen.queryByRole('button', { name: /check ipv4|release|apply|rollback|retry/i })).toBeNull();
});
