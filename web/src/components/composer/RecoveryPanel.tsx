import { Link } from 'react-router-dom';
import type { Change } from '@/api/types';
import type { useRecovery } from '@/hooks/useRecovery';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Disclosure, Gaps, RawEvidence } from '@/components/semantic/Evidence';
import { formatTimestamp } from '@/domain/format';
import { buildOffersControl } from '@/domain/execution';
import { ChangeRecoveryActions } from '@/routes/operations/ChangeRecoveryActions';
import { runUrl } from '@/domain/recordLink';
import { RequestFailure } from './RunComposer';
import styles from './RecoveryPanel.module.css';

type Controller = ReturnType<typeof useRecovery>;
export function RecoveryPanel({ change, controller, retryGrant, outstandingConflict }: {
  change: Change; controller: Controller;
  retryGrant: (attempt: Change['recovery']['attempts'][number]) => string | null;
  outstandingConflict: boolean;
}): JSX.Element {
  const recovery = change.recovery;
  const revision = recovery.revision;
  const metadata = Number.isSafeInteger(revision) && revision >= 0;
  const supported = buildOffersControl(change.operation) && change.change_kind === 'action';
  const held = recovery.object_write_locked && recovery.state === 'unresolved';
  const latest = recovery.attempts.at(-1);
  return <Plate tone={held ? 'attention' : undefined} className={styles.panel} aria-label="Recovery console">
    <PlateHead title="Recovery" meta={held ? 'object-only hold' : recovery.state} />
    <PlateBody>
      <div className={styles.identity}><strong>{change.object_name}</strong><span>{change.host_id} · {change.object_id}</span><span>{change.operation}</span><Link to={runUrl(change.run_id)}>Original Run · {change.run_id}</Link></div>
      <div className={styles.summary}>
        <div><span>Original outcome</span><strong>{change.result}</strong><small>Mutation: {change.mutation.outcome ?? 'unsettled'} · Verification: {change.verification.outcome}</small></div>
        <div><span>Latest recovery attempt</span><strong>{latest ? `${latest.kind} · ${latest.outcome}` : 'None recorded'}</strong><small>{latest ? formatTimestamp(latest.started_at) : 'No assessment or recovery recorded'}</small></div>
        <div><span>Object write lock at last read</span><strong>{recovery.object_write_locked ? 'Held' : 'Released / not held'}</strong><small>This object only, not the whole host.</small></div>
      </div>
      <p className={styles.note}>Original history is immutable. Proving an end state later does not establish who caused the original uncertain write. Manual release is neither verification nor repair.</p>
      <p className={styles.note}>Current recovery reason: <code>{recovery.reason ?? 'unknown'}</code> · Recorded revision: {metadata ? revision : 'unavailable'}</p>
      <Gaps items={recovery.unknown} label="What remains unknown" limit={recovery.unknown.length} />
      <div className={styles.actions}>
        <button type="button" disabled={controller.reading || !!controller.pending} onClick={controller.refresh}>Refresh recorded status</button>
      </div>
      <div role="status" aria-live="polite" className={styles.note}>{controller.pending ? `${controller.pending}… Requests are not replayed.` : controller.reading ? 'Reading the same Change, original Run and authoritative holds…' : 'Showing recorded recovery evidence.'}{controller.watchStopped ? ' Automatic read budget reached. Refresh manually to continue.' : ''}</div>
      {controller.data?.holds?.host_id === change.host_id ? <p className={styles.note}>Authoritative unresolved holds on this host: {controller.data.holds.total_count}.</p> : <p className={styles.note}>Authoritative host hold count is unavailable or awaiting reread.</p>}
      {controller.readError ? <><p className={styles.note}>Retained data may be stale. Write controls are disabled.</p><RequestFailure error={controller.readError} /></> : null}
      {controller.actionError ? <RequestFailure error={controller.actionError} /> : null}
      {controller.data?.relatedError ? <RequestFailure error={controller.data.relatedError} /> : null}
      {outstandingConflict && <p role="alert">Retry grant conflicts with recorded history. Refresh recorded status before retrying.</p>}
      {supported && held && <ChangeRecoveryActions change={change} controller={controller} />}
      <Disclosure summary="Current recovery evidence and release provenance">
        <KeyValueList><KeyValue label="Released at / by">{formatTimestamp(recovery.released_at)} · {recovery.released_by ?? 'not recorded'}</KeyValue><KeyValue label="Release attempt">{recovery.released_by_attempt_id ?? 'none'}</KeyValue></KeyValueList>
        <h4>Known evidence</h4><RawEvidence value={recovery.known} />
        <h4>Last observed evidence (recorded, not live)</h4><RawEvidence value={recovery.last_observed} />
      </Disclosure>
      <h4>Recovery history · chronological</h4>
      {recovery.attempts.length ? <ol className={styles.history}>{[...recovery.attempts].sort((a, b) => a.sequence - b.sequence).map((attempt) => <li key={attempt.attempt_id}>
        <div className={styles.identity}><strong>{attempt.kind} · {attempt.outcome}</strong><span>{formatTimestamp(attempt.started_at)}</span></div>
        <p className={styles.note}>Host effect: {attempt.host_effect} · Hold released: {attempt.releases_hold ? 'yes' : 'no'} · Refusal: {attempt.refusal_code ?? 'none recorded'}</p>
        <Disclosure summary={`Attempt ${attempt.sequence} · evidence, dispatch and verification`}>
          <KeyValueList><KeyValue label="Attempt">{attempt.attempt_id}</KeyValue><KeyValue label="Finished">{formatTimestamp(attempt.finished_at)}</KeyValue>
            <KeyValue label="Grant">{retryGrant(attempt) ?? (attempt.confirmation_id ? 'Unconfirmed · see Change audit' : 'none recorded')}</KeyValue>
            <KeyValue label="Management path">{attempt.management_path}</KeyValue><KeyValue label="Protection evidence">{attempt.protection_evidence_id ?? 'none recorded'}</KeyValue><KeyValue label="Typed release statement">{attempt.operator_statement ?? 'none'}</KeyValue><KeyValue label="Recorded note">{attempt.note ?? 'none'}</KeyValue></KeyValueList>
          <h4>Pre-write evidence</h4><KeyValueList><KeyValue label="Conclusion / reason">{attempt.evidence.outcome} · {attempt.evidence.reason ?? 'not recorded'}</KeyValue><KeyValue label="Observation source">{attempt.evidence.observation_id ?? 'unavailable'}</KeyValue><KeyValue label="Observed / required state">{attempt.evidence.observed_state ?? 'unknown'} / {attempt.evidence.expected_state ?? 'unknown'}</KeyValue></KeyValueList>
          <h4>Mutation / dispatch</h4>{attempt.mutation ? <KeyValueList><KeyValue label="Outcome / reason">{attempt.mutation.outcome ?? 'unsettled'} · {attempt.mutation.reason ?? 'not recorded'}</KeyValue><KeyValue label="Provider / method">{attempt.mutation.provider} · {attempt.mutation.method}</KeyValue><KeyValue label="Dispatch / settled">{formatTimestamp(attempt.mutation.dispatch_began_at)} / {formatTimestamp(attempt.mutation.settled_at)}</KeyValue></KeyValueList> : <p className={styles.note}>No new mutation recorded.</p>}
          <h4>Post-write verification</h4>{attempt.verification ? <KeyValueList><KeyValue label="Conclusion / reason">{attempt.verification.outcome} · {attempt.verification.reason ?? 'not recorded'}</KeyValue><KeyValue label="Observation source">{attempt.verification.observation_id ?? 'unavailable'}</KeyValue><KeyValue label="Observed / required state">{attempt.verification.observed_state ?? 'unknown'} / {attempt.verification.expected_state ?? 'unknown'}</KeyValue></KeyValueList> : <p className={styles.note}>No post-write verification recorded.</p>}
          <Disclosure summary="Technical evidence"><RawEvidence value={{ before: attempt.evidence, mutation: attempt.mutation, after: attempt.verification }} /></Disclosure>
        </Disclosure>
      </li>)}</ol> : <p className={styles.note}>No recovery attempts recorded.</p>}
    </PlateBody>
  </Plate>;
}
