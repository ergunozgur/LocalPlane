import type { Change, ChangeRecovery, Run } from '@/api/types';
import { parseTimestamp } from '@/domain/format';

type Attempt = ChangeRecovery['attempts'][number];

// The published requirement is historical. Operator choice records a different
// method on the same immutable preview; it is not a typed legacy confirmation.
export function applyApproval(run: Run) {
  const { preview, confirmation: grant } = run;
  if (!grant?.confirmation_id || !preview.preview_digest || grant.preview_id !== preview.preview_id ||
      grant.preview_digest !== preview.preview_digest || !preview.confirmation?.required || !preview.confirmation.satisfied ||
      !grant.method || grant.method !== grant.required_method) return null;
  if (grant.policy === 'operator-choice/1') {
    return grant.method === 'acknowledge' && grant.typed_statement === null && grant.consumed &&
      !!grant.consumed_by_attempt_id && grant.consumed_by_attempt_id === run.change?.mutation.attempt_id &&
      grant.source === 'authenticated_request' && parseTimestamp(grant.satisfied_at) ? 'operator' : null;
  }
  return grant.method === preview.confirmation.method && grant.policy === preview.confirmation.policy &&
    (grant.method !== 'typed' || !!grant.typed_statement) ? 'legacy' : null;
}

function matchesRun(change: Change, run: Run) {
  const { preview, change: nested } = run;
  return !!change.run_id && !!change.host_id && !!change.object_id && !!change.operation &&
    run.run_id === change.run_id && run.change_created &&
    run.change_id === change.change_id && run.host_id === change.host_id &&
    run.object_id === change.object_id && run.operation === change.operation &&
    !!change.preview_id && preview?.preview_id === change.preview_id &&
    preview.operation?.type === change.operation && preview.what?.object_id === change.object_id &&
    !!nested && nested.change_id === change.change_id && nested.run_id === change.run_id &&
    nested.host_id === change.host_id && nested.object_id === change.object_id &&
    nested.operation === change.operation && nested.preview_id === change.preview_id &&
    !!change.mutation.attempt_id && nested.mutation?.attempt_id === change.mutation.attempt_id;
}

// Both history views must agree. Only the selected Change supplies retry IDs;
// an event or a later Run read can contradict a binding, never fill one in.
export function changeConfirmations(change: Change, run: Run | null) {
  const linked = run && matchesRun(change, run) ? run : null;
  const applyId = linked?.confirmation?.confirmation_id;
  const execution = linked?.confirmation?.consumed_by_attempt_id;
  let applyMismatch = false;
  const outstanding = change.recovery?.authority?.confirmation_id;
  const attempts = change.recovery?.attempts ?? [];
  const byId = new Map<string, Attempt>();
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  function count(key: string) {
    if (seen.has(key)) conflicts.add(key);
    seen.add(key);
  }
  if (applyId) count(`grant:${applyId}`);
  if (outstanding) count(`grant:${outstanding}`);
  if (change.mutation.attempt_id) count(`write:${change.mutation.attempt_id}`);
  for (const a of attempts) {
    byId.set(a.attempt_id, a);
    count(`attempt:${a.attempt_id}`);
    if (a.confirmation_id) count(`grant:${a.confirmation_id}`);
    if (a.mutation?.attempt_id) count(`write:${a.mutation.attempt_id}`);
  }

  function checkBinding(id: unknown, grant: unknown, write: unknown, sameChange: boolean) {
    const row = typeof id === 'string' && byId.get(id);
    if (sameChange && row && grant && write && row.confirmation_id === grant && row.mutation?.attempt_id === write) return;
    // A grant or dispatch claimed by another attempt invalidates both sides.
    if (typeof id === 'string') conflicts.add(`attempt:${id}`);
    if (typeof grant === 'string') conflicts.add(`grant:${grant}`);
    if (typeof write === 'string') conflicts.add(`write:${write}`);
  }
  for (const events of [change.events, linked?.events, linked?.change?.events]) {
    const consumed = new Set<string>();
    for (const { event, change_id, detail } of events ?? []) {
      if (event === 'confirmation_consumed') {
        // Legacy Apply can use separate consumption and mutation IDs.
        if (detail?.purpose === 'apply' && (detail.confirmation_id !== applyId || detail.attempt_id !== execution ||
          (detail.decision_policy === 'operator-choice/1' && execution !== change.mutation.attempt_id))) {
          applyMismatch = true;
        }
        if (typeof detail?.confirmation_id === 'string' && (detail.purpose !== 'apply' || detail.confirmation_id !== applyId)) {
          conflicts.add(`grant:${detail.confirmation_id}`);
        }
      }
      if (event !== 'recovery_confirmation_consumed') continue;
      const id = detail?.attempt_id;
      if (typeof id === 'string') {
        if (consumed.has(id)) conflicts.add(`attempt:${id}`);
        consumed.add(id);
      }
      checkBinding(id, detail?.confirmation_id, detail?.mutation_attempt_id, change_id === change.change_id);
    }
  }
  for (const a of linked?.change?.recovery?.attempts ?? []) {
    if (a.confirmation_id || a.mutation) checkBinding(a.attempt_id, a.confirmation_id, a.mutation?.attempt_id, true);
  }
  function conflict(a: Attempt) {
    return !a.attempt_id?.trim() || conflicts.has(`attempt:${a.attempt_id}`) ||
      (!!a.confirmation_id && conflicts.has(`grant:${a.confirmation_id}`)) ||
      (!!a.mutation && conflicts.has(`write:${a.mutation.attempt_id}`));
  }
  function retryGrant(a: Attempt) {
    if (conflict(a) || a.kind !== 'retry' || ['refused', 'proven', 'resolved'].includes(a.outcome) ||
        !a.confirmation_id?.trim() || !a.mutation?.attempt_id?.trim() || !parseTimestamp(a.mutation.dispatch_began_at)) return null;
    return a.confirmation_id;
  }
  return { linked, mismatch: !!run && !linked, conflict, retryGrant,
    applyConflict: applyMismatch || conflicts.has(`grant:${applyId}`),
    outstandingConflict: !!outstanding && conflicts.has(`grant:${outstanding}`) };
}
