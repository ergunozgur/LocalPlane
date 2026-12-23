import { useState } from 'react';
import { endpoints } from '@/api/endpoints';
import { ApiError } from '@/api/client';
import type { Change, RecoveryHolds, Run } from '@/api/types';
import { durableOperation } from './durableOperation';
import { refreshAll } from './useResource';
import { recoveryConfirmationIntent } from '@/domain/recovery';

function sameChange(a: Change, b: Change): boolean {
  return a.change_id === b.change_id && a.run_id === b.run_id && a.host_id === b.host_id &&
    a.object_id === b.object_id && a.object_name === b.object_name && a.preview_id === b.preview_id &&
    a.operation === b.operation && a.change_kind === b.change_kind && a.field === b.field &&
    a.action === b.action && a.expected_state === b.expected_state &&
    a.checkpoint_id === b.checkpoint_id && a.mutation.attempt_id === b.mutation?.attempt_id &&
    a.before_value === b.before_value && a.desired_value === b.desired_value;
}

// A hold's original result and reason are immutable. Before the Change
// finishes they can still be established by the first terminal read.
export function sameTarget(a: Change, b: Change): boolean {
  return sameChange(a, b) && a.result === b.result && a.recovery.reason === b.recovery?.reason;
}

// A newer revision alone (e.g. another assessment) doesn't settle a lost Retry.
export function operatorRetryIntent(recovery: Change['recovery']) {
  // A pre-dispatch refusal can advance history while leaving the very same
  // legacy grant outstanding. Retain the original no-replay key in that case.
  if (recovery.authority) return `retry:${recovery.authority.confirmation_id}`;
  const last = recovery.attempts.filter(a => a.kind === 'retry' && a.finished_at && a.outcome !== 'in_flight').at(-1);
  return `operator-retry:${last?.attempt_id ?? 'initial'}`;
}

interface RecoveryRecord { change: Change; holds: RecoveryHolds | null; run: Run | null; relatedError: Error | null; }
// A denied preflight invalidates this exact cached snapshot, including on
// remount. Only an accepted GET supplies a new snapshot, not a failed refresh.
const deniedReads = new WeakMap<RecoveryRecord, ApiError>();
const useRecord = durableOperation<RecoveryRecord>({
  key: (id) => `localplane.recovery-intents:${id}`,
  // Other mounted hold summaries also reread server truth, never an optimistic count.
  onActionSettled: refreshAll,
  keepOrderOnNotFound: true,
  matches: (record, id, held) => record.change.change_id === id &&
    (!held || (held.change.finished_at ? sameTarget(held.change, record.change) : sameChange(held.change, record.change))),
  recordNotFound: (cause, id) => cause instanceof ApiError && cause.kind === 'backend' && cause.status === 404 && cause.code === 'change_not_found' && cause.path === `/changes/${encodeURIComponent(id)}`,
  // changes.py checks revision before confirmation insertion/attempt admission/release
  // commit, and exact grant mismatch before consumption. No generic conflict qualifies.
  preDispatchRefusal: (cause, id) => cause instanceof ApiError && cause.kind === 'backend' && cause.status === 409 && (
    (cause.path === `/changes/${encodeURIComponent(id)}/recovery/profile-release` &&
      ['profile_review_stale', 'profile_hold_mismatch', 'recovery_revision_mismatch'].includes(cause.code ?? '')) ||
    (cause.code === 'recovery_revision_mismatch' && ['assess', 'confirm', 'retry', 'resolve', 'operator-retry', 'operator-release'].some((action) => cause.path === `/changes/${encodeURIComponent(id)}/recovery/${action}`)) ||
    (cause.code === 'recovery_confirmation_mismatch' && cause.path === `/changes/${encodeURIComponent(id)}/recovery/retry`)
  ),
  load: async (id) => {
    const change = await endpoints.change(id);
    const [holds, run] = await Promise.allSettled([endpoints.recoveryHolds(), endpoints.run(change.run_id)]);
    for (const result of [holds, run]) {
      if (result.status === 'rejected' && result.reason instanceof ApiError &&
        (result.reason.status === 401 || result.reason.status === 403)) throw result.reason;
    }
    return { change, holds: holds.status === 'fulfilled' ? holds.value : null, run: run.status === 'fulfilled' ? run.value : null,
      relatedError: holds.status === 'rejected' ? holds.reason as Error : run.status === 'rejected' ? run.reason as Error : null };
  },
  compare: (next, held) => Number.isSafeInteger(next.change.recovery.revision) && Number.isSafeInteger(held.change.recovery.revision) ? next.change.recovery.revision - held.change.recovery.revision : 0,
  watch: (view) => {
    const recovery = view.data?.change.recovery;
    if (recovery && !recovery.object_write_locked) return false;
    const uncertainGrant = !!recovery && view.intents.includes(recoveryConfirmationIntent(recovery)) && !recovery.authority;
    const uncertainAssessment = view.intents.includes(`assess:${recovery?.revision}`);
    const uncertainRelease = view.intents.includes(`resolve:${recovery?.revision}`);
    const uncertainRetry = !!recovery && view.intents.includes(operatorRetryIntent(recovery));
    return !!view.pending || recovery?.attempts.some((attempt) => attempt.outcome === 'in_flight') === true || (!!view.actionError && view.intents.length > 0) || uncertainGrant || uncertainAssessment || uncertainRelease || uncertainRetry;
  },
});

export function useRecovery(id: string) {
  const state = useRecord(id);
  const [targetRefresh, setTargetRefresh] = useState(0);
  const [, setDenial] = useState<ApiError>();
  const denied = state.data && deniedReads.get(state.data);
  return { ...state, change: state.data?.change ?? null,
    // A newer inventory reading need not advance the held Change's revision.
    targetRefresh,
    refresh: () => {
      setTargetRefresh(n => n + 1);
      return state.refresh();
    },
    readDenied: state.readDenied || !!denied,
    readError: state.readError ?? denied ?? null,
    denyRead(error: ApiError) {
      if (state.data) deniedReads.set(state.data, error);
      setDenial(error);
    },
    act: (name: string, request: () => Promise<Change>, intent: string) => state.act(name, async () => ({ change: await request(), holds: null, run: null, relatedError: null }), intent),
  };
}
