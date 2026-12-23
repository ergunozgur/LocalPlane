import { Link } from 'react-router-dom';
import { ApiError } from '@/api/client';
import type { Change, ChangeVerification, Run } from '@/api/types';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Tag } from '@/components/primitives/Chip';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Disclosure, RawEvidence } from '@/components/semantic/Evidence';
import { changeUrl, findingUrl, runUrl } from '@/domain/recordLink';
import type { useRecovery } from '@/hooks/useRecovery';
import type { useRun } from '@/hooks/useRun';
import { recordIdError } from './recordEvidence';
import { ChangeRecoveryActions } from './ChangeRecoveryActions';
import styles from '@/components/composer/RecoveryPanel.module.css';

function bytes(value: unknown): string {
  return typeof value === 'number' && Number.isSafeInteger(value) ? `${value} bytes` : 'unknown';
}

function Reading({ check }: { check: ChangeVerification | null | undefined }): JSX.Element {
  if (!check) return <>Not recorded</>;
  return <>
    <strong>{check.outcome ?? 'unknown'}</strong> {check.reason}
    {check.outcome !== 'not_attempted' && <>
      {' · '}read {bytes(check.observed_value)} · expected {bytes(check.expected_value)}
      {' · '}observation {check.observation_id ?? 'unavailable'}
    </>}
  </>;
}

function Guard({ guard }: Pick<Run, 'guard'>): JSX.Element {
  if (!guard) return <p className={styles.note}>No guard record on this Run. Preview availability is not proof of arming.</p>;
  return <>
    <KeyValueList>
      <KeyValue label="Guard phase"><strong>{guard.phase ?? 'unknown'}</strong> · {guard.guard_id}</KeyValue>
      <KeyValue label="Expiry">{guard.expires_at ?? 'unknown'}
        {guard.window_lapsed === true && ' · deadline passed at last read'}
        {guard.window_lapsed === false && ' · not yet lapsed at last read'}
      </KeyValue>
      <KeyValue label="Restore target">{bytes(guard.restores_value)}</KeyValue>
      <KeyValue label="Keep evidence">{guard.kept_at ?? 'no recorded time'} · {guard.kept_evidence_id ?? 'no path proof recorded'}</KeyValue>
      <KeyValue label="Guard reversal">{guard.reversal_outcome ?? 'no outcome recorded'} {guard.reversal_reason}</KeyValue>
      <KeyValue label="Settlement">{guard.settled_at ?? 'not recorded'} {guard.settled_reason}</KeyValue>
    </KeyValueList>
    <p className={styles.note}>Expiry alone proves neither reversal nor restoration. Reading this Run does not settle the guard.</p>
    <Disclosure summary="Guard timing and holder">
      <KeyValueList>
        <KeyValue label="Holder">{guard.holder_id ?? 'unknown'}</KeyValue>
        <KeyValue label="Armed">{guard.armed_at ?? 'not recorded'} · window {guard.window_s} s</KeyValue>
        <KeyValue label="Fired">{guard.fired_at ?? 'not recorded'}</KeyValue>
        <KeyValue label="Reversal ID">{guard.reversal_attempt_id} · reserved before dispatch</KeyValue>
      </KeyValueList>
    </Disclosure>
  </>;
}

function lock(change: Change): string {
  const held = change.recovery?.object_write_locked;
  return held === true ? 'Held' : held === false ? 'Not held by this Run' : 'Unknown';
}

export function ReadFailure({ error }: { error: Error }): JSX.Element {
  return <p role="alert" className={styles.note}>
    {error instanceof ApiError && <>{error.status && `HTTP ${error.status} · `}{error.code ?? error.kind} · </>}
    {error.message}
  </p>;
}

export function MtuRunTrace({ run, controller }: { run: Run; controller: ReturnType<typeof useRun> }): JSX.Element {
  const { preview, change, change_id } = run;
  const finding = preview.why?.drift_finding_id;
  const current = controller.readCurrent && !controller.reading && !controller.readError && !controller.pending;
  const unavailable = controller.intents.includes('retention-unavailable');
  const attempts = [
    !change && controller.applyAttempted && 'Apply',
    controller.confirmationAttempted && !preview.confirmation.satisfied && 'confirmation',
    controller.intents.some(intent => intent.startsWith('Keeping')) && !run.guard?.settled_at && 'Keep',
    controller.intents.includes('Cancelling') && run.state !== 'cancelled' && 'cancellation',
  ].filter(Boolean);
  return <Plate aria-label="Change Composer" className={styles.panel}
    tone={run.state === 'guarded' || change?.recovery?.state === 'unresolved' ? 'attention' : undefined}>
    <PlateHead title="MTU guard" meta="recorded Run · read-only">
      <button type="button" disabled={controller.reading} onClick={controller.refresh}>Refresh Run</button>
    </PlateHead>
    <PlateBody>
      <div className={styles.identity}>
        <strong>{run.object_name}</strong><span>{run.host_id} · {run.object_id}</span>
        <span>Run {run.run_id} · {run.created_at}</span>
      </div>
      {controller.pending ? <p role="status" className={styles.note}>{controller.pending}… Showing earlier Run evidence.</p>
        : !current && <p role="status" className={styles.note}>Earlier Run data may be stale.
        {controller.reading ? ' Reading the same Run…' : ' No matching current read.'}</p>}
      {unavailable ? <p className={styles.note}>This tab’s request history is unavailable. Do not repeat an uncertain request.</p>
        : !controller.pending && attempts.length > 0 && <p role="status" className={styles.note}>
          Earlier request in this tab: {attempts.join(', ')}. This record alone does not establish delivery.
          Refresh the same Run; do not repeat an uncertain request.
        </p>}
      {controller.watchStopped && <p className={styles.note}>Automatic reads stopped. Refresh this Run for another stored read.</p>}
      {controller.readError && <ReadFailure error={controller.readError} />}
      {controller.actionError && <ReadFailure error={controller.actionError} />}
      <p className={styles.note}>
        Planned MTU {bytes(preview.what.current)} → {bytes(preview.what.desired)} · Intent {preview.why?.intent_id ?? 'unknown'}
        {' · '}{finding && !recordIdError('finding', finding)
          ? <Link to={findingUrl(finding)}>Finding addressed by preview: {finding}</Link>
          : 'No finding linked in preview'}
      </p>
      <Guard guard={run.guard} />
      {run.state === 'guarded' && <p role="status" className={styles.note}><strong>Guard pending. Final outcome unknown.</strong></p>}
      {change_id && !recordIdError('change', change_id) ?
        <p className={styles.note}><Link to={changeUrl(change_id)}>Change {change_id} · recovery attempts and evidence</Link></p> :
        <p className={styles.note}>No usable Change link recorded.</p>}
      {change ? <KeyValueList>
        <KeyValue label="Original result">{change.result} · mutation {change.mutation?.outcome ?? 'unsettled'}</KeyValue>
        <KeyValue label="Apply verification"><Reading check={change.verification} /></KeyValue>
        <KeyValue label="Rollback write">{change.rollback?.outcome ?? 'no outcome recorded'} {change.rollback?.reason}</KeyValue>
        <KeyValue label="Restoration check"><Reading check={change.rollback?.verification} /></KeyValue>
        <KeyValue label="Recovery hold">{change.recovery?.state ?? 'unknown'} · object lock: {lock(change)} · {change.recovery?.reason}</KeyValue>
      </KeyValueList> : change_id && <p className={styles.note}>Linked Change evidence unavailable on this Run.</p>}
    </PlateBody>
  </Plate>;
}

export function MtuRecovery({ change, controller }: { change: Change; controller: ReturnType<typeof useRecovery> }): JSX.Element {
  const { recovery, rollback } = change;
  const { run, relatedError, holds } = controller.data ?? {};
  const current = controller.readCurrent && !controller.reading && !controller.readError && !controller.pending;
  // Related GETs are separate snapshots. Never use a later Run to fill gaps in
  // this Change, or the limited host-wide holds list to infer its lock.
  const mismatch = run && (run.run_id !== change.run_id || run.change_id !== change.change_id ||
    run.host_id !== change.host_id || run.object_id !== change.object_id ||
    run.operation !== change.operation || run.preview?.preview_id !== change.preview_id);
  return <Plate aria-label="Recovery console" className={styles.panel}
    tone={recovery?.state === 'unresolved' ? 'attention' : undefined}>
    <PlateHead title="MTU recovery" meta="original Change" chips={<Tag>rev {recovery?.revision ?? 'unknown'}</Tag>}>
      <button type="button" disabled={controller.reading || !!controller.pending} onClick={controller.refresh}>Refresh recorded status</button>
    </PlateHead>
    <PlateBody>
      <div className={styles.identity}>
        <strong>{change.object_name}</strong><span>{change.host_id} · {change.object_id}</span>
        <span>Change {change.change_id}</span><span>{change.operation}</span>
        <Link to={runUrl(change.run_id)}>Original Run · {change.run_id} · inspect guard</Link>
      </div>
      {!current && <p className={styles.note} role="status">
        Retained Change data may be stale. {controller.reading ? 'Reading recorded status…' : 'No matching current read.'}
      </p>}
      {controller.watchStopped && <p className={styles.note}>Automatic reads stopped. Refresh for another stored read.</p>}
      {controller.readError && <ReadFailure error={controller.readError} />}
      {controller.actionError && <ReadFailure error={controller.actionError} />}
      {relatedError && <ReadFailure error={relatedError} />}
      {mismatch && <p className={styles.note}>The related Run did not match this Change. Guard evidence unavailable.</p>}
      <div className={styles.summary}>
        <div><span>Original outcome</span><strong>{change.result}</strong><small>{change.finished_at ?? 'No finish time recorded'}</small></div>
        <div><span>Recovery hold</span><strong>{recovery?.state ?? 'unknown'}</strong><small>{recovery?.reason}</small></div>
        <div><span>{current ? 'Current object write lock' : 'Object write lock at last read'}</span><strong>{lock(change)}</strong><small>This object only, not the whole host.</small></div>
      </div>
      <KeyValueList>
        <KeyValue label="Original MTU"><code>{bytes(change.before_value)} → {bytes(change.desired_value)}</code></KeyValue>
        {!mismatch && run?.guard && <KeyValue label="Guard">
          {run.guard.phase} · expiry {run.guard.expires_at ?? 'unknown'} · settled {run.guard.settled_at ?? 'not recorded'}
        </KeyValue>}
        <KeyValue label="Apply verification"><Reading check={change.verification} /></KeyValue>
        <KeyValue label="Rollback write">{rollback?.outcome ?? 'no outcome recorded'} {rollback?.reason}</KeyValue>
        <KeyValue label="Restoration check"><Reading check={rollback?.verification} /></KeyValue>
      </KeyValueList>
      {recovery?.state === 'unresolved' && <ChangeRecoveryActions key={change.change_id} change={change} controller={controller} />}
      <p className={styles.note}>Only a recorded restoration check can verify rollback. A released hold does not prove repair or change the original outcome. MTU readback does not verify traffic delivery.</p>
      {recovery?.unknown?.length ? <p className={styles.note}>Still unknown: {recovery.unknown.join(' · ')}</p> : null}
      {recovery?.state === 'resolved' && <p className={styles.note}>
        Released {recovery.released_at ?? 'at unknown time'} · {recovery.released_by ?? 'source unknown'} · attempt {recovery.released_by_attempt_id ?? 'unknown'}
      </p>}
      <Disclosure summary="Hold and observation evidence">
        <p className={styles.note}>Revision {recovery?.revision ?? 'unknown'} · unresolved holds on this host: {holds?.host_id === change.host_id ? holds.total_count : 'unavailable'}</p>
        <RawEvidence value={{ known: recovery?.known, last_observed: recovery?.last_observed }} />
      </Disclosure>
      <h4>Recovery attempts · chronological</h4>
      {!Array.isArray(recovery?.attempts) ? <p className={styles.note}>Attempt history unavailable.</p>
        : !recovery.attempts.length ? <p className={styles.note}>No recovery attempts recorded.</p>
        : <ol className={styles.history}>{[...recovery.attempts].sort((a, b) => a.sequence - b.sequence).map(attempt =>
          <li key={attempt.attempt_id}>
            <div className={styles.identity}><strong>{attempt.kind} · {attempt.outcome}</strong><span>{attempt.started_at}</span></div>
            <p className={styles.note}>Host effect: {attempt.host_effect} · hold released: {attempt.releases_hold ? 'yes' : 'no'}
              {attempt.refusal_code && ` · refusal: ${attempt.refusal_code}`}</p>
            <KeyValueList>
              <KeyValue label="Pre-write check"><Reading check={attempt.evidence} /></KeyValue>
              <KeyValue label="Mutation">{attempt.mutation ? attempt.mutation.outcome ?? 'unsettled' : 'not recorded'} {attempt.mutation?.reason}</KeyValue>
              <KeyValue label="Post-write check"><Reading check={attempt.verification} /></KeyValue>
            </KeyValueList>
            <Disclosure summary={`Attempt ${attempt.sequence} · timing and evidence`}><RawEvidence value={attempt} /></Disclosure>
          </li>)}</ol>}
    </PlateBody>
  </Plate>;
}
