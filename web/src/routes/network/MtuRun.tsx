import { useId } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { interfaceManagement } from '@/api/interfaceManagement';
import { operatorApply } from '@/api/operatorApply';
import { OutcomeWarnings } from '@/components/composer/OutcomeWarnings';
import { formatTimestamp } from '@/domain/format';
import type { Intent, ManagementPath, NetworkInterface, Run } from '@/api/types';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { changeUrl, runUrl } from '@/domain/recordLink';
import { runRequestError, useRun } from '@/hooks/useRun';
import { executionBlock, matchesSelection, outcome, pathObject, pendingGuard, preWrite, type Selection } from './mtuPolicy';
import styles from '@/components/composer/Composer.module.css';

type Props = {
  selection: Selection;
  iface: NetworkInterface;
  intent: Intent | undefined;
  path: ManagementPath | undefined;
  busy: boolean;
  close: () => void;
};

// Never clear the durable attempt. Only an exact, structured refusal can
// distinguish a new decision from replaying a possibly delivered request.
function refusalKey(run: Run, action: string) {
  return `localplane.mtu-refusal:${run.run_id}:${run.preview.preview_id}:${action}`;
}

function refused(run: Run, action: string): boolean {
  try { return sessionStorage.getItem(refusalKey(run, action)) === run.preview.preview_digest; }
  catch { return false; }
}

async function trackRefusal(run: Run, action: string, send: () => Promise<Run>) {
  try { return await send(); }
  catch (error) {
    if (error instanceof ApiError && error.kind === 'backend' && error.status === 409 &&
      error.detail.run_id === run.run_id && (action === 'Applying'
        ? error.code === 'preview_stale' && (!error.detail.preview_id || error.detail.preview_id === run.preview.preview_id)
        : error.code === 'guard_connection_not_proved' && error.detail.object_id === run.object_id)) {
      try { sessionStorage.setItem(refusalKey(run, action), run.preview.preview_digest); }
      catch { /* Without proof, the attempt remains blocking. */ }
    }
    throw error;
  }
}

export function MtuRun(props: Props): JSX.Element {
  const { selection, iface } = props;
  const controller = useRun(selection.run_id);
  const { run, pending, reading, readCurrent, readError, actionError, intents } = controller;
  const matched = run && !controller.readDenied && matchesSelection(run, selection, iface);
  const current = matched && !reading && !pending && readCurrent && !readError;
  const unavailable = intents.includes('retention-unavailable');
  return <Plate aria-label="MTU Run">
    <PlateHead title="MTU Run" level={3} meta={matched ? run.preview.risk.tier + ' risk' : undefined} />
    <PlateBody>
      <div className={styles.identity}>
        <Link to={runUrl(selection.run_id)}>Run {selection.run_id} · full preview and transcript</Link>
        {matched && run.change_id && <Link to={changeUrl(run.change_id)}>Change {run.change_id}
          {run.state === 'recovery_required' && ' · MTU recovery'}</Link>}
      </div>
      <div className={styles.note} role="status">
        {pending ? `${pending}…` : reading ? 'Reading the same Run…' :
          !current ? 'No matching current Run read. Outcome unknown.' : `${run.state} · host effect: ${run.host_effect}`}
      </div>
      {readError && <p role="alert">{runRequestError(readError)}</p>}
      {actionError && <p className={styles.connectionHelp} role="alert">
        {current && !preWrite(run) && actionError instanceof ApiError && actionError.kind !== 'backend'
          ? 'The response was lost. The status shown comes from a later read of this Run.'
          : runRequestError(actionError)}
      </p>}
      {unavailable && <p role="alert">Cannot retain attempts in this tab. Run actions are disabled.</p>}
      {matched && <RunBody {...props} key={`${run.preview.preview_id}:${run.preview.preview_digest}:${run.state}`}
        run={run} controller={controller} current={!!current} busy={props.busy || !current || unavailable} />}
      <div className={styles.actions}>
        <button className={styles.button} disabled={reading || !!pending} onClick={controller.refresh}>Refresh Run</button>
        <button className={styles.button} onClick={props.close}>Detach Run</button>
      </div>
      <p className={styles.note}>The full Run page is read-only for MTU. Detaching does not cancel or reverse a write. Reopen this ID under MTU Runs.</p>
    </PlateBody>
  </Plate>;
}

function RunBody({ run, controller, current, iface, path, intent, busy }: Props & {
  run: Run; controller: ReturnType<typeof useRun>; current: boolean;
}): JSX.Element {
  const outcomes = useId();
  const { preview: p, run_id: id, guard, change } = run;
  const { intents, act, applyAttempted, confirmationAttempted } = controller;
  const guarded = p.guard.availability === 'available';
  const before = preWrite(run);
  const blocked = before && executionBlock(run, iface, intent);
  const cancelled = intents.includes('Cancelling');
  const confirmKey = `Confirming:${p.preview_id}:${p.preview_digest}`;
  const consistent = intents.every(i => !i.startsWith('Confirming:') || i === confirmKey);
  const attempted = applyAttempted || cancelled || !consistent || (confirmationAttempted && !p.confirmation.satisfied);
  const open = before && !blocked && !attempted;
  const canKeep = pendingGuard(run);
  const keeps = intents.filter(i => i.startsWith('Keeping'));
  const keepKey = `Keeping:${keeps.length}`;
  const keepAttempted = keeps.some(key => !refused(run, key));
  const staleRefusal = applyAttempted && refused(run, 'Applying');
  const carrier = pathObject(path, run.host_id);
  const samePath = carrier === run.object_id;

  return <div className={styles.note}>
    <strong id={`${outcomes}-mtu`}>{run.object_name} · planned MTU {p.what.current} → {p.what.desired} bytes</strong>
    <div className={styles.identity}>{run.host_id} · {run.object_id} · {run.operation}</div>
    <p>Intent {p.why.intent_id} v{p.why.intent_version} · Preview {p.preview_id} · {p.validity.state} {p.validity.reasons.map(r => r.code).join(', ')}<br />
      <code>{p.preview_digest}</code></p>
    {!before && <>
      {current && <strong role="status">{outcome(run)}</strong>}
      {change && <p>{!current && 'Earlier record · '}Mutation: {change.mutation.outcome ?? 'unknown'} · verification: {change.verification.outcome ?? 'unknown'} {change.verification.reason}
        <br />MTU readback: {change.verification.observed_value ?? 'unknown'} · intended: {change.desired_value} · reading {change.verification.observation_id ?? 'unavailable'}.
        {change.rollback.required && <><br />Rollback: {change.rollback.outcome ?? 'unknown'} · restoration check: {change.rollback.verification.outcome ?? 'unknown'} · MTU readback: {change.rollback.verification.observed_value ?? 'unknown'}.</>}</p>}
      {guard && <p>Guard: {guard.phase} · expiry {guard.expires_at ?? 'unknown'} · restores MTU {guard.restores_value ?? 'unknown'} {guard.settled_reason}</p>}
      {guard && !guard.settled_at && ['failed', 'rolled_back', 'recovery_required'].includes(run.state) &&
        <p>Guard outcome unknown. The interface may still be locked. Use Network → Observe network, then refresh this Run. Expiry alone is not proof.</p>}
      {run.state === 'guarded' && <div className={styles.connectionHelp}>
        {guard?.window_lapsed ? 'Deadline passed at last read. Expiry is not proof of rollback. ' : 'Without proof in time, the agent attempts reversal. '}
        Reconnect over this interface and explicitly request Keep to stop reversal. A late request may instead collect the result. Refreshing alone does not settle the guard.
        {!canKeep ? <p>Guard or verified Change evidence is incomplete. Inspect the Run.</p> :
          keepAttempted ? <p>Keep already attempted. Refresh the same Run; outcome not settled.</p> :
          !samePath && !guard?.window_lapsed ? <p>Observe the management path from this interface before requesting Keep, or refresh Run after expiry.</p> :
          <div className={styles.actions}>
            <button className={styles.button} disabled={busy} onClick={() =>
              void act('Keeping', () => trackRefusal(run, keepKey, () => interfaceManagement.keep(id)), keepKey)}>
              {guard?.window_lapsed ? 'Request Keep or collect reversal' : `Keep MTU ${p.what.desired}`}
            </button>
          </div>}
      </div>}
    </>}
    {before && <>
      <div id={outcomes}>
        <p>{p.how.provider ?? 'Unknown provider'} · validity checked {formatTimestamp(p.validity.as_of) ?? 'time unavailable'}.
          {' '}Verify: {p.verification.condition}</p>
        <OutcomeWarnings preview={p} />
        <p className={styles.connectionHelp}>Changes runtime MTU, not the boot profile. Traffic may stall or this console may disconnect.
          {' '}{!carrier ? 'The current management path is unproven.' : samePath ? 'This interface carried the observed connection.' : 'The observed connection used another interface.'}
          {' '}{guarded ? `A guard must arm before writing. Request Keep over this interface within ${p.guard.window_s}s of arming or the agent attempts reversal.` :
            `No connection guard or Keep (${p.guard.reason}). Disconnecting will not trigger rollback.`}</p>
        <p>{p.recovery.rollback_possible && p.recovery.mode === 'auto' && p.recovery.restores_value === p.what.current
          ? `If verification fails, automatic rollback can attempt MTU ${p.what.current}. Check the restoration readback.`
          : 'No matching automatic rollback is established.'} Nothing is armed at preview.</p>
      </div>
      {blocked && <p>Apply unavailable: {blocked}</p>}
      {attempted && <p>{staleRefusal ? 'Apply refused before writing. Cancel this Run or plan again.' :
        'An earlier request is not reconciled with this preview. Refresh this Run; do not repeat it.'}</p>}
      <div className={styles.actions}>
        {open && <button type="button" aria-describedby={`${outcomes}-mtu ${outcomes}`} className={`${styles.button} ${styles.primary}`} disabled={busy}
          onClick={() => void act('Applying', () => trackRefusal(run, 'Applying', () => operatorApply(run)))}>Apply MTU {p.what.desired} to {run.object_name}</button>}
        {(!applyAttempted || staleRefusal) && !cancelled && <button type="button" className={styles.button} disabled={busy}
          onClick={() => void act('Cancelling', () => endpoints.cancelRun(id))}>Cancel Run</button>}
      </div>
    </>}
  </div>;
}
