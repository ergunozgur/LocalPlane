import { useId } from 'react';
import { Link } from 'react-router-dom';
import type { Run } from '@/api/types';
import { endpoints } from '@/api/endpoints';
import { operatorApply } from '@/api/operatorApply';
import { changeUrl } from '@/domain/recordLink';
import { buildOffersControl, confirmed, hasUnusedApproval } from '@/domain/execution';
import { operatorPlanBlock } from '@/domain/operatorPlan';
import { humanise } from '@/domain/vocabulary';
import { OutcomeWarnings } from './OutcomeWarnings';
import { preWriteReadings, useRun, runRequestError } from '@/hooks/useRun';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { RawEvidence } from '@/components/semantic/Evidence';
import { ApiError } from '@/api/client';
import styles from './Composer.module.css';

type Controller = ReturnType<typeof useRun>;

export function RunComposer({ run, controller }: { run: Run; controller: Controller }): JSX.Element {
  const outcomes = useId();
  const preview = run.preview;
  const preWrite = buildOffersControl(run.operation) && ['preview', 'awaiting_confirmation'].includes(run.state) &&
    run.host_effect === 'none' && !run.host_mutated && !run.change_created && !run.change_id && !run.change &&
    !run.checkpoint && !run.guard && !run.finished_at;
  // An unchanged GET after a lost Cancel reply does not exclude an in-flight cancellation.
  const idle = !controller.pending && !controller.reading && controller.readCurrent && !controller.readError &&
    !controller.actionError && !controller.intents.includes('Cancelling');
  const staleRead = !controller.reading && !controller.readCurrent && (!controller.pending || controller.readError);
  const block = preWrite ? operatorPlanBlock(run) : null;
  const confirmationBound = controller.intents.every(intent => !intent.startsWith('Confirming:') ||
    intent === `Confirming:${preview.preview_id}:${preview.preview_digest}`);
  const legacyPending = controller.confirmationAttempted && !(confirmationBound && hasUnusedApproval(run));
  const canApply = preWrite && idle && !block && !controller.applyAttempted && !legacyPending;
  const change = run.change;
  const beforeObservation = preview.evidence?.observation?.observation_id;
  const verifiedObservation = change?.verification?.observation_id;
  // Recorded success only retires the notices. A consumed confirmation is historical
  // evidence, not permission to apply again; the retained intents still block replay.
  const recordedSuccess = controller.readCurrent && !controller.reading && !controller.pending &&
    (!controller.actionError || controller.actionError === controller.applyResponseLoss) &&
    run.state === 'succeeded' && run.host_effect === 'written' &&
    run.host_mutated === true && run.change_created === true && !!run.finished_at &&
    !!run.change_id && change?.change_id === run.change_id && change.run_id === run.run_id &&
    !!preview.preview_id && change.preview_id === preview.preview_id &&
    change.host_id === run.host_id && change.object_id === run.object_id && change.operation === run.operation &&
    change.result === 'succeeded' && change.host_effect === 'written' && change.host_mutated === true &&
    !!change.finished_at && change.mutation?.outcome === 'written' &&
    change.verification?.outcome === 'verified' && !!verifiedObservation && !!beforeObservation &&
    !preWriteReadings(run).has(verifiedObservation) &&
    change.recovery?.state === 'not_required' && change.recovery.required === false && change.recovery.object_write_locked === false &&
    change.rollback?.required === false && change.rollback.outcome === null;
  // Only legacy Apply can use separate consumption and mutation IDs.
  const recordedConfirmation = recordedSuccess && confirmed(run, true) && !!change.mutation.attempt_id && confirmationBound;
  return <Plate className={styles.composer} aria-label="Change Composer">
    <PlateHead title="Change Composer" meta={`${preview.risk.tier} risk`} />
    <PlateBody>
      <div className={styles.identity}><span>{run.object_name}</span><span>{run.host_id} · {run.object_id}</span><span>{run.run_id}</span></div>
      <p className={styles.note}>Closing this view leaves the Run intact; it does not cancel execution or roll anything back.</p>
      {controller.intents.includes('retention-unavailable') ? <p role="alert" className={styles.note}>Cannot check previous attempts in this tab. Run actions are disabled.</p> :
        controller.applyAttempted && !recordedSuccess ? <p className={styles.note}>An apply request was attempted from this tab. It will not be repeated here. Refresh this Run and inspect its Change for the recorded outcome.</p> : null}
      {legacyPending && !recordedConfirmation ? <p className={styles.note}>A confirmation request was attempted. Read this same Run to reconcile its delivery; an absent confirmation does not authorize replay.</p> : null}
      {controller.watchStopped && !recordedSuccess ? <p className={styles.note}>Automatic read budget reached. Refresh this same Run manually to continue.</p> : null}
      <div role="status" aria-live="polite">
        {controller.pending ? `${controller.pending}… The backend owns this Run.` : controller.reading ? 'Reading the Run…' : `Recorded state: ${run.state}; host effect: ${run.host_effect}.`}
      </div>
      {run.change ? <div className={styles.note} aria-label="Recorded outcome">
        <p>Change result: {run.change.result} · Mutation: {run.change.mutation.outcome ?? 'unsettled'} · Verification: {run.change.verification.outcome}</p>
        <p>{run.change.mutation.reason} {run.change.recovery.reason}</p>
      </div> : null}
      {recordedSuccess && controller.applyResponseLoss
        ? <p className={styles.note}>The apply response was unavailable ({controller.applyResponseLoss.message}). The current Run and Change record a verified outcome.</p>
        : controller.actionError ? <RequestFailure error={controller.actionError} /> : null}
      {staleRead ? <p className={styles.note}>Retained Run data may be stale; the latest read did not establish current status.</p> : null}
      {controller.readError ? <RequestFailure error={controller.readError} /> : null}
      {preWrite && <div id={outcomes}><ServiceOutcomes preview={preview} /></div>}
      {block && <p className={styles.note}>Apply unavailable: {block}</p>}
      <div className={styles.actions}>
        {preWrite && <button type="button" aria-describedby={outcomes} className={`${styles.button} ${styles.primary}`} disabled={!canApply}
          onClick={() => { if (canApply) void controller.act('Applying', () => operatorApply(run)); }}>
          Apply {run.operation.split('.').at(-1)} to {run.object_name}
        </button>}
        {preWrite && !controller.applyAttempted ? <button type="button" className={styles.button} disabled={!idle} onClick={() => { if (idle) void controller.act('Cancelling', () => endpoints.cancelRun(run.run_id)); }}>Cancel before write</button> : null}
        <button type="button" className={styles.button} disabled={controller.reading} onClick={controller.refresh}>Refresh Run</button>
        <Link to="/operations?tab=runs">Close Composer</Link>
        {run.change_id ? <Link to={changeUrl(run.change_id)}>Inspect Change outcome and verification</Link> : null}
      </div>
    </PlateBody>
  </Plate>;
}

function ServiceOutcomes({ preview }: Pick<Run, 'preview'>): JSX.Element {
  const { what, self_impact: impact, systemd_lifecycle_context: context } = preview;
  const effects = context?.effect_units.filter(unit => unit !== what.object_name) ?? [];
  return <div className={styles.note}>
    <p><strong>{what.observed_state ?? 'unknown'} → {humanise(what.expected_state ?? 'unknown')}</strong>
      {' · '}Verify: {preview.verification.condition}</p>
    <OutcomeWarnings preview={preview} />
    <div className={styles.connectionHelp}>
      {what.action === 'stop' ? 'Clients may lose access until the service starts again.' :
        what.action === 'restart' ? 'Expect downtime. The service may fail to return.' :
          'Starting this service may activate dependencies or interrupt conflicting services.'}
      {effects.length > 0 && ` Other units in scope: ${effects.slice(0, 3).join(', ')}.`}
      {effects.length > 3 && ` See all ${effects.length} related units in the effect graph below.`}
      {!context?.effect_complete && ' Some service effects are unknown.'}
      {Array.isArray(context?.gaps) && context.gaps.includes('management_path.loopback_transport') &&
        ' This connection cannot establish management-path protection.'}
      {' '}LocalPlane may disconnect{impact?.outage === 'indefinite_possible' ? ' indefinitely' : ''}.
      {impact && impact.status !== 'not_detected' && ` Self-interruption: ${humanise(impact.status)}.`}
      {' '}No automatic rollback, connection guard or Keep. Have another way to reach the host.
    </div>
  </div>;
}

export function RequestFailure({ error }: { error: Error }): JSX.Element {
  return <div role="alert" className={styles.error}>
    <p>{runRequestError(error)}</p>
    {error instanceof ApiError && error.code ? <code>{error.code}</code> : null}
    <p>Refresh the existing Run to recover visibility before taking another action. No request is retried automatically.</p>
    {error instanceof ApiError && Object.keys(error.detail).length ? <RawEvidence value={error.detail} /> : null}
  </div>;
}
