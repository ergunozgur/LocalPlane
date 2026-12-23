import { reconcileMtu } from '@/api/interfaceManagement';
import type { Run, RunPreview } from '@/api/types';
import { buildOffersControl, hasUnusedApproval } from './execution';
import { parseTimestamp } from './format';
import { humanise } from './vocabulary';

// Only known policy findings are advisory. A new refusal must not silently
// become actionable just because the agent declared a write capability.
const ownership = ['externally_created', 'externally_configured', 'conflicting_ownership_claims', 'ownership_evidence_incomplete'];
const path = ['target_is_management_path', 'management_path_unproven'];
const serviceProtection = [
  'protected:management_path', 'protected:localplane_agent',
  'protection_unresolved:management_path', 'protection_unresolved:localplane_agent',
];

export function isAdvisory(preview: RunPreview, code: string): boolean {
  return preview.operation.type === reconcileMtu
    ? ownership.includes(code) || path.includes(code)
    : buildOffersControl(preview.operation.type) && serviceProtection.includes(code);
}

export function operatorPlanBlock(run: Run): string | null {
  const { preview: p, operation } = run;
  const { how, what, validity, confirmation, verification } = p;
  const mtu = operation === reconcileMtu;
  if (!mtu && !buildOffersControl(operation)) return 'No operator action for this operation.';
  if (!run.run_id || !run.host_id || !run.object_id || !run.object_name || !p.preview_id || !p.preview_digest ||
    p.operation.type !== operation || what.object_id !== run.object_id || what.object_name !== run.object_name ||
    !p.evidence?.observation?.observation_id) return 'Cannot match the target and observation to this preview.';
  if (validity.state !== 'current' || validity.reasons.length || !parseTimestamp(validity.as_of)) {
    return 'Preview is no longer current. Review evidence and make a new plan.';
  }
  const capability = mtu ? 'network.interface.set_mtu' : 'systemd.service.lifecycle';
  if (how.availability !== 'available' || how.provider !== (mtu ? 'linux.link' : 'systemd')) {
    return `No supported executor for this preview (${humanise(how.availability)}).`;
  }
  if (how.capability_declared_by_agent !== true || how.required_capability !== capability) {
    return `Agent did not declare ${capability} for this operation.`;
  }
  const technical = how.blockers.filter(code => !isAdvisory(p, code));
  if (technical.length) return `Execution requirements: ${technical.map(humanise).join(' · ')}.`;
  if (how.eligibility !== 'eligible' && how.eligibility !== (mtu ? 'guarded' : 'self_impact_override_required') &&
    !(how.eligibility === 'blocked' && how.blockers.length)) return 'No recognized execution path in the preview.';
  if (!confirmation.required || !confirmation.satisfiable || confirmation.unsatisfiable_reason ||
    !['typed', 'acknowledge'].includes(confirmation.method) || confirmation.token_issued !== false) {
    return 'Unsupported decision contract for this preview.';
  }
  if ((run.confirmation !== null || confirmation.satisfied !== false) && !hasUnusedApproval(run)) {
    return 'No matching unused confirmation. Refresh this Run.';
  }
  if (mtu) return null; // Field, intent, rollback and guard checks live with the interface.

  const context = p.systemd_lifecycle_context;
  const action = operation.split('.').at(-1);
  if (what.kind !== 'action' || p.operation.target_kind !== 'systemd.unit' || what.action !== action ||
    !context || context.target_unit !== run.object_name || context.action !== action ||
    p.authorization?.canonical_target !== run.object_name || p.authorization.verb !== action) {
    return 'Service target or action does not match the published systemd plan.';
  }
  if (p.authorization.state !== 'not_preflighted' || p.authorization.authority !== 'systemd' ||
    p.authorization.decision_point !== 'dispatch') return 'Systemd authorization is unavailable or not understood.';
  const expected = action === 'restart' ? 'active_with_new_invocation_id' : action === 'stop' ? 'inactive' : 'active';
  if (action === 'start' ? !['inactive', 'failed'].includes(what.observed_state ?? '') : what.observed_state !== 'active') {
    return 'The observed service state does not support this action.';
  }
  if (verification.provider !== 'systemd' || verification.capability !== 'systemd.units.observe' ||
    verification.expect !== expected || what.expected_state !== expected || what.expected_after !== expected ||
    (action === 'restart' && !context.restart_baseline_invocation_id)) return 'Cannot verify the requested service outcome.';
  return null;
}
