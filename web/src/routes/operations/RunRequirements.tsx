import { reconcileMtu } from '@/api/interfaceManagement';
import type { Run } from '@/api/types';
import { Plate, PlateBody } from '@/components/primitives/Plate';
import { buildOffersControl, hasUnusedApproval } from '@/domain/execution';
import { operatorPlanBlock } from '@/domain/operatorPlan';
import { formatTimestamp } from '@/domain/format';
import { humanise } from '@/domain/vocabulary';
import type { useRun } from '@/hooks/useRun';
import { mtuEvidenceBlock, pendingGuard, preWrite } from '../network/mtuPolicy';
import styles from './RunDetail.module.css';

type Props = { run: Run; controller: ReturnType<typeof useRun> };
type Explanation = { title: string; why: string; next: string };

const refresh = 'Refresh this Run before taking further action.';
const inspectMtu = 'Check this Run ID under MTU Runs on the interface. This view is read-only.';

// MtuRun records this marker only for a matched pre-write stale refusal
// or a Keep refused for lack of path proof. Never clear or infer an attempt.
function mtuRefused(run: Run, action: string): boolean {
  try {
    const key = `localplane.mtu-refusal:${run.run_id}:${run.preview.preview_id}:${action}`;
    return sessionStorage.getItem(key) === run.preview.preview_digest;
  } catch { return false; }
}

// Check the links available within the record. Only the interface view
// can also compare it with a selected device, current intent and route.
function mtuIntentMatches({ preview }: Run): boolean {
  const intent = preview.evidence?.intent;
  return preview.operation.target_kind === 'network.interface' && preview.what.kind === 'field' &&
    preview.what.field === 'mtu' && preview.what.value_type === 'integer' && preview.what.expected_after === preview.what.desired &&
    !!intent?.intent_id && intent.intent_id === preview.why?.intent_id && intent.version === preview.why.intent_version;
}

function guardEvidenceMatches(run: Run): boolean {
  const { change, checkpoint, preview } = run;
  return mtuIntentMatches(run) && !!checkpoint && !!change?.checkpoint_id && change.checkpoint_id === checkpoint.checkpoint_id &&
    checkpoint.intent_id === preview.why.intent_id && checkpoint.intent_version === preview.why.intent_version &&
    checkpoint.field === 'mtu' && checkpoint.restores_value === preview.what.current && checkpoint.desired_value === preview.what.desired &&
    change.change_kind === 'field' && change.field === 'mtu' && change.before_value === preview.what.current &&
    change.desired_value === preview.what.desired && !!change.rollback?.verification && !!change.recovery && pendingGuard(run);
}

function guardStatus(run: Run, controller: Props['controller']): Explanation {
  const { guard } = run;
  const phase = guard ? `Recorded guard: ${guard.phase}.` : 'No guard record verifies arming.';
  if (!guard || !guardEvidenceMatches(run)) {
    return { title: 'Guard outcome unknown', why: `${phase} Guard or verified write evidence is incomplete or conflicting.`,
      next: 'Refresh this Run and check the recorded Change.' };
  }
  // The original preview can be stale precisely because the MTU changed. It
  // cannot settle the guard, and the browser clock cannot prove restoration.
  const keeps = controller.intents.filter(intent => intent.startsWith('Keeping'));
  const deadline = `Recorded armed · deadline ${formatTimestamp(guard.expires_at)}.`;
  if (controller.intents.includes('retention-unavailable') || keeps.some(intent => !mtuRefused(run, intent))) {
    return { title: 'Keep outcome unknown', why: `${deadline} ${guard.window_lapsed ? 'Expiry does not prove restoration.' : 'Connection proof is not settled.'}`,
      next: 'Refresh this Run. Do not repeat an uncertain request.' };
  }
  if (guard.window_lapsed) {
    return { title: 'Guard deadline passed', why: `${deadline} Reversal and restoration are not proved by expiry.`,
      next: 'Check for reversal and readback evidence under MTU Runs. A late Keep may only collect the result.' };
  }
  return { title: 'Connection proof outstanding',
    why: `${deadline} Keep requires proof over the changed interface before expiry; otherwise the agent attempts reversal.`,
    next: keeps.length ? 'Keep was refused. Check the management path over this interface in MTU Runs.' : inspectMtu };
}

// Explain the recorded stage, never issue a decision to the execution controls.
function explain({ run, controller }: Props): Explanation {
  const { preview, state, change } = run;
  const { validity, confirmation, guard } = preview;
  const mtu = run.operation === reconcileMtu;
  const service = buildOffersControl(run.operation);
  if (controller.readDenied || controller.readError || controller.reading || controller.pending || !controller.readCurrent) {
    return { title: 'Earlier Run evidence',
      why: controller.readDenied ? 'Access denied.' : controller.pending || controller.reading
        ? 'Waiting for updated Run evidence.' : 'The latest read did not establish current status.',
      next: controller.pending || controller.reading ? 'Wait for this Run to update.' : refresh };
  }
  const uncertain = run.host_effect === 'write_unknown' || change?.mutation?.outcome === 'write_unknown';
  if (state === 'recovery_required' || uncertain) {
    return { title: 'Outcome needs review',
      why: uncertain
        ? 'The write may have reached the host. Confirmation does not prove its effect.'
        : `Recovery was required${change?.recovery?.reason ? `: ${humanise(change.recovery.reason)}` : ''}.`,
      next: run.change_id ? 'Inspect the Change for verification and hold status. Do not repeat the write.' : refresh };
  }
  if (mtu && state === 'guarded') return guardStatus(run, controller);
  if (state !== 'preview' && state !== 'awaiting_confirmation') {
    if (state === 'cancelled' || state === 'failed' || state === 'succeeded' || state === 'rolled_back') {
      return { title: 'Run closed', why: `Recorded result: ${humanise(state)}. Any confirmation is historical, not reusable.`,
        next: run.change_id ? 'Inspect the Change for the write and verification results.' : 'Check the transcript for the last recorded step.' };
    }
    return { title: 'Outcome pending', why: `Recorded stage: ${humanise(state)}. Confirmation alone proves neither a write nor verification.`,
      next: 'Follow this Run for the result. Do not submit another request.' };
  }
  if (controller.intents.includes('Cancelling')) {
    return { title: 'Cancellation not confirmed', why: 'The Run still shows a preview, but the cancellation may have reached the backend.',
      next: 'Refresh this Run. Do not apply or repeat the cancellation.' };
  }
  if (mtu && preWrite(run) && !run.change && controller.applyAttempted &&
    !controller.intents.includes('retention-unavailable') && mtuRefused(run, 'Applying')) {
    return { title: 'Apply refused', why: 'The MTU preview was stale. The request was refused before writing.',
      next: 'Review Cancel Run or make a new plan on the interface. Do not repeat Apply.' };
  }
  if (!preWrite(run) || run.change || controller.applyAttempted || controller.actionError ||
    controller.intents.some(intent => intent.startsWith('Confirming:') &&
      (!confirmation.satisfied || intent !== `Confirming:${preview.preview_id}:${preview.preview_digest}`))) {
    return { title: 'Request status unclear', why: run.confirmation?.consumed
      ? 'Confirmation was consumed. That does not prove the write.' : 'The preview cannot rule out an earlier attempt.',
      next: 'Refresh this Run. Do not repeat an uncertain request.' };
  }
  if (validity.state !== 'current' || validity.reasons.length || !formatTimestamp(validity.as_of)) {
    return { title: validity.state === 'stale' ? 'Stale preview' : 'Validity unclear',
      why: validity.reasons.map(reason => humanise(reason.code)).join(' · ') || 'Current validity is not established.',
      next: 'Check Plan identity below. A stale plan needs a new Run, not another confirmation.' };
  }
  if (!service && !mtu) {
    return { title: 'Read-only here', why: 'This view has no execution controls for this operation.',
      next: 'Review the published requirements below. Eligibility is not permission.' };
  }
  const recorded = run.confirmation;
  if (recorded?.consumed) {
    return { title: 'Confirmation consumed', why: 'A single-use confirmation cannot be used again. It does not prove a write.', next: refresh };
  }
  if (recorded || confirmation.satisfied) {
    if (!hasUnusedApproval(run)) {
      return { title: 'Confirmation mismatch', why: 'No matching unused record proves confirmation of this exact preview and method.', next: `Do not apply. ${refresh}` };
    }
  }
  const block = operatorPlanBlock(run) ?? (mtu ? (!mtuIntentMatches(run) ? 'MTU intent mismatch.' : mtuEvidenceBlock(run)) : null);
  if (block) return { title: 'Apply unavailable', why: block, next: 'Check the published plan below.' };
  const guarded = mtu && guard.availability === 'available';
  const why = guarded
    ? `This interface carried the management connection. A guard must arm before writing; no arming is recorded. Keep over this interface within ${guard.window_s} s of arming or the agent attempts reversal.`
    : service ? 'Service actions have no automatic rollback or connection guard.' : 'Changing the runtime MTU can interrupt traffic.';
  const policy = preview.how.blockers.map(humanise).join(' · ');
  return {
    title: recorded ? 'Confirmation recorded' : 'Review outcomes',
    why: `${recorded ? `Unused for this preview · ${formatTimestamp(recorded.satisfied_at)}. ` : ''}${preview.risk.tier} risk. ${why}${mtu && policy ? ` Advisory: ${policy}.` : ''}`,
    next: mtu ? inspectMtu : 'Review the effects before Apply. The backend rechecks the plan; systemd decides authorization at dispatch.',
  };
}

export function RunRequirements(props: Props): JSX.Element {
  const { title, why, next } = explain(props);
  const { object_name, preview } = props.run;
  return <Plate aria-label="Run requirements" className={styles.requirements}>
    <PlateBody>
      <div className={styles.summary}>
        <strong>{title} · <span className="mono">{object_name}</span></strong>
        <span>Validity checked · {formatTimestamp(preview.validity.as_of) ?? 'time unavailable'}</span>
      </div>
      <div>{why} <strong>Next:</strong> {next}</div>
    </PlateBody>
  </Plate>;
}
