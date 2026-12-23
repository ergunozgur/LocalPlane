import { endpoints } from '@/api/endpoints';
import { operatorApplyPath } from '@/api/operatorApply';
import { ApiError } from '@/api/client';
import type { Run } from '@/api/types';
import { durableOperation } from './durableOperation';
import { refreshAll } from './useResource';

const phase = (run: Run): number => ({ preview: 0, awaiting_confirmation: 1, applying: 2, verifying: 3 }[run.state] ?? 4);
const lostApplyResponse = (error: Error | null, id: string): boolean =>
  error instanceof ApiError && (error.path === `/runs/${encodeURIComponent(id)}/apply` || error.path === operatorApplyPath(id)) &&
  (error.kind === 'unreachable' || error.kind === 'timeout' || error.kind === 'malformed');

const preWrite = (run: Run): boolean => !run.change_id && !run.change_created && run.host_effect === 'none' &&
  (run.state === 'preview' || run.state === 'awaiting_confirmation');

function applyAttempted(id: string, intents: readonly string[]): boolean {
  if (intents.includes('Applying') || intents.includes('retention-unavailable')) return true;
  try { return sessionStorage.getItem(`localplane.apply-attempt:${id}`) === 'sent'; } catch { return true; }
}

// The preview digest excludes reading IDs. A later representation must not
// erase a known pre-write reading and present it as fresh verification.
export function preWriteReadings(run: Run, includeCheckpoint = true): Set<string> {
  const { evidence, protection } = run.preview;
  const checkpoint = includeCheckpoint ? run.checkpoint : null;
  return new Set([
    evidence?.observation?.observation_id,
    ...Object.values(evidence?.ownership?.provider_readings ?? {}),
    protection.evidence_id,
    ...(protection.assessed ?? []).map((assessment) => assessment.evidence_id),
    checkpoint?.observation_id,
    checkpoint?.evidence_id,
    checkpoint?.execution_correlation?.observation_id,
  ].filter((id): id is string => typeof id === 'string' && id.length > 0));
}

function matchesRun(run: Run, id: string, held: Run | undefined, readIntents: readonly string[] | null): boolean {
  if (run?.run_id !== id || !run.host_id || !run.object_id || !run.object_name || !run.operation) return false;
  const { preview, change } = run;
  // Names in one rendering must agree, but never substitute for stable IDs.
  if (!preview?.preview_id || !preview.preview_digest || preview.operation?.type !== run.operation ||
    preview.what?.object_id !== run.object_id || preview.what.object_name !== run.object_name) return false;
  if (run.change_created !== !!run.change_id) return false;
  if (change && (!run.change_id || change.change_id !== run.change_id || change.run_id !== id ||
    change.preview_id !== preview.preview_id || change.host_id !== run.host_id ||
    change.object_id !== run.object_id || change.object_name !== run.object_name || change.operation !== run.operation)) return false;

  if (!held) return true;
  if (held.host_id !== run.host_id || held.object_id !== run.object_id || held.operation !== run.operation ||
    (held.change && held.change_id !== run.change_id)) return false;
  // A bare link on first open is provisional. It neither binds a Change nor
  // supersedes an accepted snapshot or authorizes a return to pre-write.
  if ((run.change_id || held.change_id) && !change) return false;
  if (held.preview.preview_id === preview.preview_id && held.preview.preview_digest === preview.preview_digest) {
    // Arming may add a checkpoint after publication, not rewrite the preview.
    const previous = preWriteReadings(held);
    const readings = preWriteReadings(run, !!held.checkpoint);
    return previous.size === readings.size && [...previous].every((id) => readings.has(id));
  }

  // A refresh may replace a pre-write preview, not the plan of a possibly
  // delivered Apply. A Change or an action reply cannot introduce its own plan.
  return readIntents !== null && preWrite(held) && preWrite(run) && !applyAttempted(id, readIntents);
}

function compareRuns(next: Run, held: Run): number {
  // An unverified link's sequence cannot order a different, fully bound Change.
  if (held.change_id && !held.change && next.change && held.change_id !== next.change_id) return 1;
  return Math.max(0, ...next.events.map((event) => event.sequence)) -
    Math.max(0, ...held.events.map((event) => event.sequence)) || phase(next) - phase(held);
}

const useDurableRun = durableOperation<Run>({
  key: (id) => `localplane.run-intents:${id}`,
  load: (id) => endpoints.run(id),
  matches: matchesRun,
  keepActionError: (error, run, id) => run.state === 'succeeded' && lostApplyResponse(error, id),
  keepActionErrorOnDiscardedRead: true,
  rememberActionError: lostApplyResponse,
  recordNotFound: (cause, id) => cause instanceof ApiError && cause.kind === 'backend' && cause.status === 404 && cause.code === 'run_not_found' && cause.path === `/runs/${encodeURIComponent(id)}`,
  keepOrderOnNotFound: true,
  onActionSettled: refreshAll,
  compare: compareRuns,
  watch: (view) => {
    const run = view.data;
    if (run && ['succeeded', 'failed', 'cancelled', 'recovery_required', 'rolled_back'].includes(run.state)) return false;
    return !!view.pending || ['applying', 'verifying', 'arming', 'rolling_back', 'rollback_verifying'].includes(run?.state ?? '') || view.intents.includes('Applying') || (view.intents.some((intent) => intent.startsWith('Confirming:')) && !run?.preview.confirmation.satisfied);
  },
});
export function useRun(id: string) {
  const { rememberedActionError: applyResponseLoss, ...state } = useDurableRun(id);
  return { ...state, run: state.data, applyResponseLoss, applyAttempted: applyAttempted(id, state.intents),
    confirmationAttempted: state.intents.some((intent) => intent.startsWith('Confirming:')) };
}

export function runRequestError(error: Error): string {
  if (!(error instanceof ApiError)) return error.message;
  if (error.status === 401) return `Authentication required: ${error.message}`;
  if (error.status === 403) return `Authorization / Origin refusal (${error.code}): ${error.message}`;
  if (error.code && /stale|preview.*mismatch/.test(error.code)) return `Preview no longer valid (${error.code}): ${error.message}`;
  if (error.kind === 'backend') return `Backend refusal or error (${error.code}): ${error.message}`;
  return `Response unavailable (${error.kind}). Delivery and outcome are unknown: ${error.message}`;
}
