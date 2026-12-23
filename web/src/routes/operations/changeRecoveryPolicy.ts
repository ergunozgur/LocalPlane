import { reconcileMtu } from '@/api/interfaceManagement';
import { profileOperation } from '@/api/operatorRecovery';
import type { Change, ManagementPath, NetworkInterfaceList, RecoveryHolds, Run, SystemdUnit } from '@/api/types';
import { buildOffersControl } from '@/domain/execution';
import { isAdvisory } from '@/domain/operatorPlan';
import { parseTimestamp } from '@/domain/format';
import { sameTarget } from '@/hooks/useRecovery';
import { pathObject, supportedMtu } from '../network/mtuPolicy';
import { applyApproval, changeConfirmations } from './changeConfirmations';
import { recordIdError } from './recordEvidence';

function open(c: Change): boolean {
  const r = c.recovery;
  return c.result === 'recovery_required' && !!parseTimestamp(c.finished_at) &&
    r.required === true && r.state === 'unresolved' && r.object_write_locked === true &&
    !!r.reason && !r.released_at && !r.released_by && !r.released_by_attempt_id &&
    Array.isArray(r.attempts) && r.attempts.every((a, i) => a.sequence === i + 1 &&
      a.outcome !== 'in_flight' && !!parseTimestamp(a.finished_at) && a.releases_hold === false) &&
    Array.isArray(r.available_actions);
}

export function recordBlock(c: Change, run: Run, holds: RecoveryHolds): string | null {
  const { recovery: r } = c;
  const { preview: p, change: nested, guard } = run;
  const audit = changeConfirmations(c, run);
  if (!audit.linked || !nested || !sameTarget(c, nested) || !c.change_id || recordIdError('change', c.change_id) ||
    recordIdError('run', c.run_id) || recordIdError('object', c.object_id) || !c.object_name?.trim() ||
    run.object_name !== c.object_name || !p.preview_digest || p.what.object_name !== c.object_name ||
    run.state !== 'recovery_required' || !parseTimestamp(run.finished_at) || !open(c) || !open(nested)) {
    return 'No matching, idle hold on the original Run. Refresh recorded status and inspect the lock.';
  }
  const latest = (events: Change['events']) => events?.filter(e => e.event.startsWith('recovery_')).at(-1);
  if (!Number.isSafeInteger(r.revision) || r.revision <= 0 || nested.recovery.revision !== r.revision ||
    [latest(c.events), latest(run.events), latest(nested.events)].some(e => e?.sequence !== r.revision || e.change_id !== c.change_id) ||
    r.authority?.confirmation_id !== nested.recovery.authority?.confirmation_id ||
    r.attempts.length !== nested.recovery.attempts.length || r.attempts.some((a, i) => {
      const other = nested.recovery.attempts[i];
      return audit.conflict(a) || !other || a.attempt_id !== other.attempt_id || a.kind !== other.kind ||
        a.outcome !== other.outcome || a.refusal_code !== other.refusal_code || a.host_effect !== other.host_effect ||
        a.confirmation_id !== other.confirmation_id || a.mutation?.attempt_id !== other.mutation?.attempt_id ||
        a.evidence?.outcome !== other.evidence?.outcome || a.evidence?.observation_id !== other.evidence?.observation_id ||
        a.evidence?.observed_value !== other.evidence?.observed_value || a.evidence?.expected_value !== other.evidence?.expected_value;
    })) {
    return 'Recovery revision or history disagrees. Refresh this Change before acting.';
  }
  // The host page is bounded. An omitted older row cannot grant or disprove a lock.
  const rows = holds.changes?.filter(row => row.change_id === c.change_id);
  const row = rows?.[0];
  if (holds.host_id !== c.host_id || !Number.isSafeInteger(holds.total_count) || holds.total_count < 1 ||
    !rows || rows.length > 1 || holds.count !== holds.changes.length || holds.total_count < holds.count ||
    holds.truncated !== (holds.total_count > holds.count) ||
    (!row && !holds.truncated) || (row && (row.run_id !== c.run_id || row.object_id !== c.object_id ||
      row.object_name !== c.object_name || row.operation !== c.operation || row.recovery_state !== 'unresolved' ||
      row.change_kind !== c.change_kind || row.action !== c.action || row.expected_state !== c.expected_state ||
      row.field !== c.field || row.result !== c.result || !row.recovery_required ||
      row.recovery_reason !== r.reason || row.desired_value !== c.desired_value || row.before_value !== c.before_value))) {
    return 'The host hold list conflicts with this Change. Refresh recorded status.';
  }
  const target = p.what;
  if (c.operation === profileOperation) {
    // The private operation need not be registered on the reading backend.
    // The immutable preview and nested Change must agree, not a live executor.
    return c.change_kind === 'profile' && target.kind === 'profile' && !guard && !r.authority &&
      !r.attempts.length && nested.mutation.outcome === c.mutation.outcome &&
      ((r.reason === 'apply_write_unknown' && c.mutation.outcome === 'write_unknown') ||
        (['apply_interrupted_after_write', 'guard_unreachable', 'profile_unproven'].includes(r.reason ?? '') &&
          c.mutation.outcome === 'written'))
      ? null : 'This is not a matching interrupted IPv4 hold.';
  }
  if (buildOffersControl(c.operation)) {
    const expected = c.action === 'restart' ? 'active_with_new_invocation_id' : c.action === 'stop' ? 'inactive' : 'active';
    return c.change_kind === 'action' && c.operation === `systemd.service.${c.action}` &&
      p.operation.target_kind === 'systemd.unit' && target.kind === 'action' && target.action === c.action &&
      c.expected_state === expected && target.expected_state === expected && !guard
      ? null : 'Cannot match this hold to the original service action.';
  }
  if (c.operation !== reconcileMtu || c.change_kind !== 'field' || c.field !== 'mtu' ||
    p.operation.target_kind !== 'network.interface' || target.kind !== 'field' || target.field !== 'mtu') {
    return 'This recovery route is not supported.';
  }
  if (guard && (!parseTimestamp(guard.settled_at) || !['fired', 'disarmed', 'lost', 'unreachable'].includes(guard.phase))) {
    return 'Guard settlement is not recorded. Use Network → Observe network, then refresh this Change. Expiry is not proof.';
  }
  return null;
}

// An exact open hold can be released without a usable device or write capability.
// The remaining checks are for provider-facing actions, not manual disposition.
function checkpointBlock(c: Change, run: Run): string | null {
  const { preview: p, checkpoint: cp, guard } = run;
  const target = p.what;
  const correlation = cp?.execution_correlation;
  if (target.value_type !== 'integer' ||
    !supportedMtu(c.before_value) || !supportedMtu(c.desired_value) || c.before_value === c.desired_value ||
    target.current !== c.before_value || target.desired !== c.desired_value || target.expected_after !== c.desired_value ||
    p.verification?.field !== 'mtu' || p.verification.expect !== c.desired_value ||
    !p.verification.provider || !p.verification.capability ||
    !cp?.checkpoint_id || cp.checkpoint_id !== c.checkpoint_id || cp.field !== 'mtu' ||
    cp.restores_value !== c.before_value || cp.desired_value !== c.desired_value ||
    !cp.observation_id || cp.observation_id !== p.evidence?.observation?.observation_id ||
    // The preview and dispatch can use different equivalent observations.
    typeof correlation?.observation_id !== 'string' || !correlation.observation_id || correlation.interface_name !== c.object_name ||
    typeof correlation.ifindex !== 'number' || !Number.isSafeInteger(correlation.ifindex) || correlation.ifindex < 1) {
    return 'Cannot bind the MTU values and interface to the original checkpoint. Inspect the Run.';
  }
  const advisory = p.how?.eligibility === 'blocked' && applyApproval(run) === 'operator' &&
    p.how.blockers?.length && p.how.blockers.every(b => isAdvisory(p, b));
  const guarded = p.how?.eligibility === 'guarded' || (advisory && p.guard?.availability === 'available');
  // A receipt collected after the Change closed belongs to the guard only.
  // It cannot retrospectively create a rollback on the immutable Change.
  const late = c.recovery.reason === 'guard_unreachable' && !c.rollback.required && !c.rollback.attempt_id;
  if (cp.management_path !== p.protection?.management_path ||
    (!cp.evidence_id && !(advisory && cp.management_path === 'unknown')) || cp.evidence_id !== p.protection.evidence_id ||
    (guarded ? !guard?.guard_id || !guard.holder_id || !parseTimestamp(guard.expires_at) ||
      !['fired', 'disarmed'].includes(guard.phase) ||
      guard.restores_value !== c.before_value || cp.management_path !== 'on_management_path' ||
      (guard.phase === 'fired' && (!guard.reversal_outcome || !guard.reversal_attempt_id ||
        (!late && (guard.reversal_attempt_id !== c.rollback?.attempt_id || guard.reversal_outcome !== c.rollback.outcome))))
    : !!guard || (!advisory && (p.how?.eligibility !== 'eligible' || cp.management_path !== 'not_on_management_path')))) {
    return 'Guard settlement or path evidence is missing or inconsistent. Inspect the original Run; expiry is not proof.';
  }
  return null;
}

export function retryBlock(c: Change, run: Run): string | null {
  const { recovery: r } = c;
  const { authority: grant, confirmation_requirement: requirement } = r;
  const { preview: p } = run;
  const audit = changeConfirmations(c, run);
  if (audit.outstandingConflict) return 'Retry grant also appears in history. Refresh and check the audit.';
  const nested = run.change?.recovery;
  const mtu = c.operation === reconcileMtu;
  const capability = mtu ? 'network.interface.set_mtu' : 'systemd.service.lifecycle';
  if (p.how?.availability !== 'available' || p.how.required_capability !== capability ||
    !p.how.capability_declared_by_agent || !r.available_actions.includes('retry')) {
    return `Retry unavailable. Check the provider and ${capability} capability.`;
  }
  // An old risk label is not a technical refusal. Do not generalize this
  // exception to an unknown execution route or a missing provider.
  if (!mtu && (p.how.blockers.some(b => !isAdvisory(p, b)) ||
    (p.how.eligibility !== 'eligible' && !(['blocked', 'self_impact_override_required'].includes(p.how.eligibility) &&
      p.how.blockers.length && applyApproval(run))))) {
    return 'Retry unavailable. The original service execution route is not supported.';
  }
  if (mtu && (!run.checkpoint || !p.why?.intent_id || p.why.intent_id !== run.checkpoint.intent_id ||
    p.why.intent_version !== run.checkpoint.intent_version)) return 'Original MTU intent unavailable or changed.';
  if (!nested || !nested.available_actions.includes('retry') ||
    !applyApproval(run) || !run.confirmation?.consumed || !run.confirmation.consumed_by_attempt_id ||
    audit.applyConflict || !requirement?.policy || requirement.policy !== p.confirmation.policy ||
    !parseTimestamp(run.confirmation.consumed_at) ||
    requirement.method !== p.confirmation.method || !['acknowledge', 'typed'].includes(requirement.method) ||
    requirement.object_name !== c.object_name || requirement.method !== nested.confirmation_requirement?.method ||
    requirement.policy !== nested.confirmation_requirement.policy || requirement.object_name !== nested.confirmation_requirement.object_name) {
    return 'Retry is unavailable or its confirmation policy does not match the Run. Review the original plan.';
  }
  if (grant && (!grant.confirmation_id?.trim() || !nested.authority ||
    grant.confirmation_id !== nested.authority.confirmation_id || grant.method !== nested.authority.method ||
    grant.policy !== nested.authority.policy || grant.source !== nested.authority.source ||
    grant.satisfied_at !== nested.authority.satisfied_at || grant.required_method !== nested.authority.required_method ||
    (grant.policy === 'operator-choice/1' ? grant.method !== 'acknowledge'
      : grant.method !== requirement.method || grant.policy !== requirement.policy) ||
    grant.required_method !== grant.method || r.available_actions.includes('confirm_retry') ||
    grant.source !== 'authenticated_request' || !parseTimestamp(grant.satisfied_at) ||
    !c.events.some(e => e.event === 'recovery_confirmation_satisfied' && e.change_id === c.change_id &&
      e.detail?.confirmation_id === grant.confirmation_id && e.detail.method === grant.method &&
      e.detail.recovery_reason === r.reason && e.detail.source === grant.source))) {
    return 'Retry grant cannot be verified against this Change. Refresh and check the audit.';
  }
  return null;
}

// Only stored reads. The server independently checks this request's path, sweeps
// the original object and, for a write, re-plans against current provider truth.
export function mtuTargetBlock(c: Change, run: Run, list: NetworkInterfaceList, path: ManagementPath, writing: boolean): string | null {
  const checkpoint = checkpointBlock(c, run);
  if (checkpoint) return checkpoint;
  const carrier = pathObject(path, c.host_id);
  const unresolved = path.state === 'unresolved' && path.object_id === null && path.host_id === c.host_id;
  if ((!carrier && !(writing && unresolved)) || (!writing && carrier === c.object_id)) {
    return 'Use a different, proven management path. Check “Observe management path” on the interface.';
  }
  const { interfaces, last_sweep: sweep } = list;
  const { verification } = run.preview;
  if (list.host_id !== c.host_id || !Array.isArray(interfaces) || list.count !== interfaces.length ||
    sweep?.scope !== 'inventory' || sweep.status !== 'ok' || sweep.freshness !== 'current' ||
    !sweep.sweep_id || !sweep.agent_instance_id ||
    (path.evidence && (path.evidence.host_id !== c.host_id || sweep.agent_instance_id !== path.evidence.agent_instance_id)) ||
    sweep.missing?.length !== 0 || !parseTimestamp(sweep.received_at) ||
    typeof sweep.age_seconds !== 'number' || !Number.isFinite(sweep.age_seconds) || sweep.age_seconds < 0 ||
    sweep.provider !== verification.provider || sweep.capability !== verification.capability ||
    sweep.object_count !== interfaces.filter(i => i.observed_in_latest_sweep === true).length ||
    new Set(interfaces.map(i => i.object_id)).size !== list.count) {
    return 'A complete inventory and path from the same agent are required. Use Network → Observe network and check the path.';
  }
  const target = interfaces.find(i => i.object_id === c.object_id);
  const link = target?.link;
  const obs = target?.observation;
  const mac = target?.identity?.value;
  // Device paths follow slots; kernel names and indices can be recycled.
  if (target?.kind !== 'network.interface' || target.name !== c.object_name || target.observed_in_latest_sweep !== true ||
    !obs?.observation_id || obs.freshness !== 'current' || obs.capability !== verification.capability ||
    obs.fidelity !== 'complete' || !obs.sweep_id || !parseTimestamp(obs.observed_at) ||
    typeof obs.age_seconds !== 'number' || !Number.isFinite(obs.age_seconds) || obs.age_seconds < 0 ||
    obs.provider !== verification.provider || link?.is_physical !== true || link.mac_is_permanent !== true ||
    link.ifindex !== run.checkpoint?.execution_correlation.ifindex || target.identity?.basis !== 'permanent_mac' ||
    target.identity.confidence !== 'high' || !mac || !/^(?:[\da-f]{2}:){5}[\da-f]{2}$/.test(mac) ||
    /^(00:){5}00$|^(ff:){5}ff$/.test(mac) || link.mac_address?.toLowerCase() !== mac ||
    interfaces.some(i => {
      if (i === target || (i.name !== target.name && i.link?.ifindex !== link.ifindex &&
        i.link?.mac_address?.toLowerCase() !== mac)) return false;
      // A targeted sweep can add a replacement without advancing inventory.
      // Ignore only a demonstrably older, absent and stale historical row.
      const received = parseTimestamp(i.observation?.received_at);
      return i.observed_in_latest_sweep !== false || i.observation?.freshness !== 'stale' ||
        !received || received.getTime() >= Date.parse(sweep.received_at);
    })) {
    return 'Cannot uniquely match the original physical interface, index and permanent MAC. Inspect Network for replacement or stale evidence.';
  }
  const last = c.recovery.attempts.at(-1);
  // An assessment is historical, not a prerequisite. A newer reviewed reading
  // may supersede it, but the same observation cannot claim two different MTUs.
  if (writing && last?.kind === 'assess' && obs.observation_id === last.evidence?.observation_id &&
    (last.evidence.expected_value !== c.desired_value || link.mtu !== last.evidence.observed_value)) {
    return 'MTU evidence conflicts with this assessment. Refresh the interface before retrying.';
  }
  if (writing && (!supportedMtu(link.mtu) || !run.checkpoint ||
    target.management?.state !== 'managed' || !target.intent?.intent_id ||
    target.intent.intent_id !== run.checkpoint.intent_id || target.intent.version !== run.checkpoint.intent_version ||
    !target.intent.controlled_fields.includes('mtu'))) {
    return 'MTU evidence or intent changed. Review the interface before retrying.';
  }
  return null;
}

export function serviceTargetBlock(c: Change, unit: SystemdUnit, writing: boolean): string | null {
  if (unit.object_id !== c.object_id || unit.kind !== 'systemd.unit' || unit.unit_type !== 'service' ||
      unit.canonical_id !== c.object_name || !unit.canonical_id.endsWith('.service') ||
      unit.identity?.basis !== 'provider_id' || unit.identity.value !== unit.canonical_id ||
      unit.identity.confidence !== 'high') return 'Cannot match the original systemd service. Check the unit identity.';
  if (!writing) return null;
  const obs = unit.observation;
  if (!obs?.observation_id || obs.provider !== 'systemd' || obs.capability !== 'systemd.units.observe' || obs.freshness !== 'current' ||
      !parseTimestamp(obs.observed_at) || unit.observed_in_latest_sweep === false) {
    return 'No current service observation. Assess the service and check the inventory.';
  }
  if (unit.current_job || unit.load_state !== 'loaded' || unit.transient !== false ||
      (c.action !== 'stop' && (unit.can_start !== true || unit.refuse_manual_start !== false)) ||
      (c.action !== 'start' && (unit.can_stop !== true || unit.refuse_manual_stop !== false)) ||
      (c.action === 'restart' && !unit.invocation_id)) {
    return 'Service action unavailable. Check pending jobs, unit state and manual action support.';
  }
  return null;
}
