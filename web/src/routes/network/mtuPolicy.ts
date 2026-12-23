import { reconcileMtu } from '@/api/interfaceManagement';
import type { Intent, ManagementPath, NetworkInterface, Run, RunSummary } from '@/api/types';
import { confirmed, executionGate } from '@/domain/execution';
import { operatorPlanBlock } from '@/domain/operatorPlan';
import { preWriteReadings } from '@/hooks/useRun';

export { confirmed };

// The intent store accepts positive integers; the MTU setter requires both ends
// (including the rollback value) inside this narrower range.
export function supportedMtu(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 68 && value <= 65536;
}

export function currentIntent(iface: NetworkInterface, intent?: Intent): Intent | undefined {
  const summary = iface.intent;
  if (iface.management.state !== 'managed' || !summary || !intent?.active ||
    !intent.intent_id || !intent.host_id || intent.object_id !== iface.object_id ||
    intent.intent_id !== summary.intent_id || intent.version !== summary.version ||
    !Number.isSafeInteger(intent.version) || intent.version < 1 || intent.schema_version !== 1) return;
  const fields = intent.controlled_fields;
  if (!fields?.length || fields.length !== summary.controlled_fields.length ||
    new Set(fields.map(f => f.field)).size !== fields.length ||
    !fields.every(f => summary.controlled_fields.includes(f.field) && (
      (f.field === 'mtu' && f.value_type === 'integer' && typeof f.value === 'number' && Number.isSafeInteger(f.value) && f.value > 0) ||
      (f.field === 'admin_up' && f.value_type === 'boolean' && typeof f.value === 'boolean')
    ))) return;
  return intent;
}

export function observationBlock(iface: NetworkInterface): string | null {
  if (iface.observation?.freshness !== 'current' || !iface.observation.observation_id) return 'No current stored observation.';
  if (iface.observed_in_latest_sweep !== true) return 'Presence in the latest inventory is not established.';
  return null;
}

export function planBlock(iface: NetworkInterface, intent?: Intent): string | null {
  const desired = intent?.controlled_fields.find(f => f.field === 'mtu');
  if (!intent || !desired) return 'An active, matching intent controlling MTU is required.';
  const block = observationBlock(iface);
  if (block) return block;
  if (intent.captured_from.capability !== iface.observation?.capability ||
    intent.captured_from.provider !== iface.observation.provider) return 'Observation source changed.';
  if (!supportedMtu(iface.link?.mtu) || !supportedMtu(desired.value)) return 'Both MTUs must be known and within 68–65536 bytes.';
  return iface.link.mtu === desired.value ? 'The observed MTU already matches intent.' : null;
}

// Select from an explicit scoped list row or the planning reply, not "the latest Run".
export type Selection = RunSummary | Run;

// A selected list row or direct lookup can be newer than the Run observer's
// previous read. Never reopen an earlier action phase from that older snapshot.
const phases = ['preview', 'awaiting_confirmation', 'arming', 'applying', 'verifying', 'guarded', 'rolling_back', 'rollback_verifying'];

export function matchesSelection(run: Run, selected: Selection, iface: NetworkInterface): boolean {
  const from = phases.indexOf(selected.state);
  const to = phases.indexOf(run.state);
  if (from < 0 ? run.state !== selected.state : to >= 0 && to < from) return false;
  if ('events' in selected && (selected.events.at(-1)?.sequence ?? 0) > (run.events.at(-1)?.sequence ?? 0)) return false;
  const p = run.preview;
  if (!p?.preview_id || !p.preview_digest || !p.what || !p.operation || !p.risk || !p.guard ||
    !p.confirmation || !p.protection || !p.verification || !p.recovery || !Array.isArray(p.how?.blockers) ||
    !Array.isArray(p.validity?.reasons)) return false;
  const source = 'what' in selected.preview ? selected.preview.what : selected.preview;
  const intent = p.evidence?.intent;
  const change = run.change;
  return !!run.run_id && run.run_id === selected.run_id && !!run.host_id && run.host_id === selected.host_id &&
    run.object_id === iface.object_id && selected.object_id === iface.object_id &&
    (run.change_id !== null || run.object_name === iface.name) && run.operation === reconcileMtu && selected.operation === reconcileMtu &&
    p.operation.type === reconcileMtu && p.operation.target_kind === 'network.interface' &&
    p.preview_id === selected.preview.preview_id && p.preview_digest === selected.preview.preview_digest &&
    p.what.object_id === iface.object_id && p.what.object_name === run.object_name &&
    p.what.kind === 'field' && p.what.field === 'mtu' && p.what.value_type === 'integer' &&
    p.what.current === source.current && p.what.desired === source.desired && p.what.expected_after === p.what.desired &&
    !!intent?.intent_id && intent.intent_id === p.why?.intent_id && intent.version === p.why.intent_version &&
    (!selected.change_id || selected.change_id === run.change_id) && run.change_created === !!run.change_id &&
    (run.change_id ? !!change && change.change_id === run.change_id && change.run_id === run.run_id &&
      change.host_id === run.host_id && change.object_id === iface.object_id && change.object_name === run.object_name && change.operation === reconcileMtu &&
      change.preview_id === p.preview_id && change.change_kind === 'field' && change.field === 'mtu' &&
      change.before_value === p.what.current && change.desired_value === p.what.desired &&
      !!change.mutation && !!change.verification && !!change.rollback?.verification && !!change.recovery &&
      !!change.checkpoint_id && change.checkpoint_id === run.checkpoint?.checkpoint_id &&
      run.checkpoint.intent_id === intent.intent_id && run.checkpoint.intent_version === intent.version &&
      run.checkpoint.field === 'mtu' && run.checkpoint.restores_value === p.what.current &&
      run.checkpoint.desired_value === p.what.desired : change === null);
}

export function matchesIntent(run: Run, iface: NetworkInterface, intent?: Intent): boolean {
  const p = run.preview;
  return !!intent && !planBlock(iface, intent) && intent.host_id === run.host_id &&
    intent.intent_id === p.why.intent_id && intent.version === p.why.intent_version &&
    intent.captured_from.provider === p.evidence.intent?.provider &&
    intent.captured_from.capability === p.evidence.intent.capability &&
    p.what.current === iface.link?.mtu && p.what.desired === intent.controlled_fields.find(f => f.field === 'mtu')?.value;
}

export function preWrite(run: Run): boolean {
  return ['preview', 'awaiting_confirmation'].includes(run.state) && run.host_effect === 'none' &&
    !run.host_mutated && !run.change_created && !run.change_id && !run.checkpoint && !run.guard && !run.finished_at;
}

function publishedRoute(run: Run): 'ordinary' | 'guarded' | null {
  const { how, confirmation, protection, guard, recovery, evidence, verification, what } = run.preview;
  // A consumed console decision can coexist with a blocked ordinary route.
  // Keep still needs the actual guard, checkpoint and verified Change below.
  if (run.confirmation?.policy === 'operator-choice/1') {
    if (!confirmed(run, true) || mtuEvidenceBlock(run) || !how.capability_declared_by_agent ||
      how.availability !== 'available' || how.required_capability !== 'network.interface.set_mtu') return null;
    return guard.availability === 'available' ? 'guarded' : 'ordinary';
  }
  if (!Array.isArray(how?.blockers) || !confirmation?.required || !executionGate(how, confirmation).mayOfferControl ||
    !how.capability_declared_by_agent || how.required_capability !== 'network.interface.set_mtu' ||
    !evidence.observation?.observation_id || evidence.ownership?.evidence_gaps?.length !== 0 ||
    !protection?.evidence_id || protection.unresolved?.length !== 0 || protection.missing_evidence?.length !== 0 ||
    !recovery?.rollback_possible || recovery.mode !== 'auto' || recovery.restores_field !== 'mtu' ||
    recovery.restores_value !== what.current || verification?.field !== 'mtu' || verification.expect !== what.desired ||
    !supportedMtu(what.current) || !supportedMtu(what.desired) || what.current === what.desired) return null;
  if (how.eligibility === 'eligible' && how.blockers.length === 0 && protection.status === 'clear' &&
    protection.management_path === 'not_on_management_path' && protection.reasons?.length === 0 &&
    confirmation.method === 'acknowledge') return 'ordinary';
  if (how.eligibility === 'guarded' && how.blockers.length === 1 && how.blockers[0] === 'target_is_management_path' &&
    protection.status === 'protected' && protection.management_path === 'on_management_path' &&
    protection.reasons?.length === 1 && protection.reasons[0] === 'management_path' && confirmation.method === 'typed' &&
    guard?.availability === 'available' && guard.armed === false && guard.unmet?.length === 0 && guard.window_s > 0) return 'guarded';
  return null;
}

export function pathObject(path: ManagementPath | undefined, hostId: string): string | null {
  return path?.state === 'confirmed' && path.host_id === hostId && path.transport?.usable === true &&
    path.evidence?.host_id === hostId && path.evidence.observation_id && path.missing_evidence?.length === 0
    ? path.object_id : null;
}

export function mtuEvidenceBlock(run: Run): string | null {
  const { evidence, guard, how, protection, recovery, verification, what } = run.preview;
  if (!supportedMtu(what.current) || !supportedMtu(what.desired) || what.current === what.desired ||
    !evidence.observation?.observation_id || verification.field !== 'mtu' || verification.expect !== what.desired ||
    verification.capability !== evidence.intent?.capability || verification.provider !== evidence.intent?.provider) {
    return 'MTU values or the planned readback do not match.';
  }
  // This setter writes a checkpoint before mutation, even without a connection guard.
  if (!recovery.rollback_possible || recovery.mode !== 'auto' || recovery.restores_field !== 'mtu' ||
    recovery.restores_value !== what.current) return 'The MTU checkpoint cannot be matched to the previous value.';
  if (guard.armed !== false || (guard.availability === 'available'
    ? protection.management_path !== 'on_management_path' || !protection.evidence_id ||
      guard.unmet?.length !== 0 || !(guard.window_s > 0)
    : guard.availability !== 'unavailable' || how.eligibility === 'guarded')) {
    return 'The published guard and management path evidence conflict.';
  }
  return null;
}

export function executionBlock(run: Run, iface: NetworkInterface, intent?: Intent): string | null {
  if (!matchesIntent(run, iface, intent)) return 'Current interface evidence or intent no longer matches this preview.';
  return operatorPlanBlock(run) ?? mtuEvidenceBlock(run);
}

function verified(run: Run, rollback = false): boolean {
  const change = run.change;
  const v = rollback ? change?.rollback?.verification : change?.verification;
  const value = rollback ? change?.before_value : change?.desired_value;
  return v?.outcome === 'verified' && !!v.observation_id && !preWriteReadings(run).has(v.observation_id) &&
    v.observed_value === value && v.expected_value === value;
}

// After the write, validity against today's MTU is not the guard authority.
export function pendingGuard(run: Run): boolean {
  const { guard, checkpoint, preview: p, change } = run;
  return run.state === 'guarded' && publishedRoute(run) === 'guarded' && confirmed(run, true) &&
    run.host_effect === 'written' && run.host_mutated && change?.result === 'in_flight' &&
    change.host_effect === 'written' && change.host_mutated && change.mutation?.outcome === 'written' &&
    !!change.mutation.attempt_id && verified(run) && !change.rollback.required && !change.recovery.required &&
    checkpoint?.management_path === 'on_management_path' && checkpoint.evidence_id === p.protection.evidence_id &&
    checkpoint.observation_id === p.evidence.observation.observation_id &&
    guard?.phase === 'armed' && !!guard.guard_id && !!guard.holder_id && !!guard.armed_at &&
    !!guard.expires_at && Number.isFinite(Date.parse(guard.expires_at)) && typeof guard.window_lapsed === 'boolean' &&
    guard.window_s === p.guard.window_s && guard.restores_value === p.what.current &&
    !guard.kept_at && !guard.settled_at && !guard.fired_at && !guard.reversal_outcome;
}

export function outcome(run: Run): string {
  const { change, guard } = run;
  if (run.state === 'cancelled' && !run.change_id && run.host_effect === 'none') return 'Cancelled before writing.';
  if (run.state === 'recovery_required') return `Recovery required at close: ${change?.recovery.reason ?? 'unknown'}. Open the Change for current hold status and available recovery actions.`;
  if (run.state === 'guarded') return 'Guard pending. The final outcome is unknown.';
  if (change && change.result === run.state && change.finished_at && run.finished_at && confirmed(run, true)) {
    if (run.state === 'rolled_back' && change.rollback.required && verified(run, true)) return `Rollback verified: MTU ${change.before_value}.`;
    if (run.state === 'succeeded' && change.mutation.outcome === 'written' && run.host_effect === 'written' &&
      change.host_effect === 'written' && change.host_mutated && run.host_mutated && verified(run) &&
      !change.recovery.required && !change.rollback.required &&
      (publishedRoute(run) === 'guarded' ? guard?.phase === 'disarmed' && guard.kept_at && guard.kept_evidence_id :
        publishedRoute(run) === 'ordinary' && !guard)) return `Verified MTU ${change.desired_value}${guard ? ' · kept' : ''}.`;
  }
  return run.state === 'failed' ? 'Run failed. Check host effect and the Run transcript.' : 'Final outcome unknown. Refresh this Run.';
}
