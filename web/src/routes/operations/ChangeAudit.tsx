import type { Change, ChangeRecovery, Run } from '@/api/types';
import { DataTable } from '@/components/primitives/DataTable';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Disclosure } from '@/components/semantic/Evidence';
import { parseTimestamp } from '@/domain/format';
import { applyApproval, type changeConfirmations } from './changeConfirmations';
import styles from './ChangeDetail.module.css';

type Attempt = ChangeRecovery['attempts'][number];

function time(value: string | null) {
  return value && parseTimestamp(value) ? <time dateTime={value}>{value}</time> : 'time unavailable';
}

function applyConfirmation(change: Change, run: Run | null, conflict: boolean) {
  if (!run) return 'Linked Run unavailable. This Change alone cannot identify the Apply confirmation.';
  const { confirmation: grant } = run;
  if (!grant?.confirmation_id) return 'No Apply confirmation ID on the linked Run.';
  const approval = applyApproval(run);
  if (grant.preview_id !== change.preview_id || !approval) {
    return 'Conflict: confirmation does not match the published preview or its requirement.';
  }
  if (conflict) return 'Conflict: Apply confirmation or execution disagrees with recorded history.';
  if (!grant.consumed || !grant.consumed_by_attempt_id || !parseTimestamp(grant.consumed_at)) {
    return 'Apply consumption not established. Check the linked Run.';
  }
  return <>
    {approval === 'operator' && <>Operator acknowledgement · {grant.policy}<br /></>}
    <code>{grant.confirmation_id}</code> for preview <code>{grant.preview_id}</code> · confirmed {time(grant.satisfied_at)}
    <br />Consumed by execution <code>{grant.consumed_by_attempt_id}</code> · {time(grant.consumed_at)}
    {grant.consumed_by_attempt_id !== change.mutation.attempt_id &&
      <span className={styles.qualifier}> Execution and dispatch have separate IDs.</span>}
  </>;
}

function holdSummary(recovery: ChangeRecovery, attempts: Attempt[]) {
  const releases = attempts.filter(a => a.releases_hold);
  const { state, released_by, released_by_attempt_id: id, released_at, object_write_locked: locked } = recovery;
  if (state !== 'resolved') {
    if (releases.length || released_by || released_at || id) return 'Conflict: release evidence disagrees with the hold state.';
    if (state === 'unresolved') return locked ? 'Unresolved · object still held' : 'Unresolved · object lock not confirmed';
    return state === 'not_required' ? 'No recovery hold required' : 'Hold state unavailable';
  }
  const [release] = releases;
  if (locked !== false || !id || releases.length !== 1 || !release || release.attempt_id !== id ||
      attempts.filter(a => a.attempt_id === id).length !== 1 || release.kind !== released_by ||
      !parseTimestamp(released_at) || release.finished_at !== released_at) {
    return 'Reported released · release attempt, time or lock could not be reconciled.';
  }
  const noWrite = !release.mutation && !release.confirmation_id && release.host_effect === 'none';
  const manual = release.kind === 'resolve' && release.outcome === 'resolved' && noWrite;
  const read = ['assess', 'retry'].includes(release.kind) && release.outcome === 'proven' &&
    noWrite && release.evidence?.outcome === 'verified';
  const retry = release.kind === 'retry' && release.outcome === 'verified' &&
    release.host_effect === 'written' && release.mutation?.outcome === 'written' && release.verification?.outcome === 'verified';
  if (!manual && !read && !retry) return 'Reported released · conflicting or incomplete release outcome.';
  return <>
    Released by <code>{id}</code> · {time(released_at)} · {manual ? 'manual release, not repair'
      : read ? 'later proof without a write' : 'later retry verified'}.
    {' '}Original result unchanged.
  </>;
}

function retryConfirmation(attempt: Attempt, conflict: boolean, grant: string | null) {
  const { mutation, confirmation_id: id, kind, outcome } = attempt;
  if (conflict) return 'Conflict: confirmation or attempt IDs disagree.';
  if (!mutation && !id) {
    if (outcome === 'refused') return 'Refused before dispatch';
    if (outcome === 'proven') return 'Proof by read · no write recorded';
    return 'No confirmation ID on this attempt';
  }
  if (kind !== 'retry' || ['refused', 'proven', 'resolved'].includes(outcome)) {
    return 'Conflict: not a writing retry.';
  }
  if (!grant) return 'Incomplete confirmation or dispatch record';
  return <>Recorded with dispatch marker, not proof of delivery<br /><code>{grant}</code></>;
}

export function ChangeAudit({ change, confirmations, current }: {
  change: Change; confirmations: ReturnType<typeof changeConfirmations>; current: boolean;
}): JSX.Element {
  const { mutation, recovery } = change;
  const attempts = recovery?.attempts;
  const outstanding = recovery?.authority;
  const rows = attempts?.map((a, index) => ({ a, index, conflict: confirmations.conflict(a) }));
  return <Plate aria-label="Change audit" className={styles.audit}>
    <PlateHead title="Change audit" meta="recorded attempts" />
    <PlateBody>
      {!current && <p role="status">Earlier snapshot · refresh recorded status before relying on the hold or grant.</p>}
      <KeyValueList>
        <KeyValue label="Write boundary">
          Apply <code>{mutation.attempt_id || 'ID unavailable'}</code> · {time(change.created_at)}
          <br />{mutation.dispatch_began_at ? <>Dispatch marked {time(mutation.dispatch_began_at)}</> : 'No dispatch marker recorded'}
          {' · '}{mutation.outcome ?? 'write unsettled'} · verification: {change.verification.outcome}
          <br />Original result: {change.result} · {change.finished_at ? time(change.finished_at) : 'no finish recorded'}
        </KeyValue>
        <KeyValue label="Apply confirmation">{confirmations.mismatch
          ? 'Conflict: Run, target, preview or Change identity is missing or does not match.'
          : applyConfirmation(change, confirmations.linked, confirmations.applyConflict)}</KeyValue>
        <KeyValue label="Recovery hold">{attempts ? holdSummary(recovery, attempts) : 'Attempt history unavailable'}</KeyValue>
        {outstanding && <KeyValue label="Retry grant">
          {confirmations.outstandingConflict ? 'Conflict: outstanding grant also appears in history.'
            : <>Outstanding <code>{outstanding.confirmation_id || 'ID unavailable'}</code> · {time(outstanding.satisfied_at)} · not evidence of a retry</>}
        </KeyValue>}
      </KeyValueList>
      {rows?.length ? <Disclosure summary={rows.some(row => row.conflict)
        ? 'Recovery attempts · ID conflict' : 'Recovery attempts and confirmations'} count={rows.length}>
        <p className={styles.qualifier}>Retry IDs come from each attempt, even if a consumption event is missing.
          Transcript events can flag conflicts, not supply missing IDs.</p>
        <DataTable caption="Recovery attempts and confirmations" rows={rows} rowKey={({ index }) => String(index)}
          columns={[
            { key: 'attempt', header: 'Attempt', render: ({ a }) => <>
              <strong>#{a.sequence} {a.kind} · {a.outcome}</strong><br /><code>{a.attempt_id || 'ID unavailable'}</code>
              <br />Started {time(a.started_at)}<br />{a.finished_at ? <>Finished {time(a.finished_at)}</> : 'No finish recorded'}
            </> },
            { key: 'dispatch', header: 'Mutation', render: ({ a }) => a.mutation ? <>
              <code>{a.mutation.attempt_id || 'ID unavailable'}</code><br />Dispatch marker: {time(a.mutation.dispatch_began_at)}
              <br />{a.mutation.outcome ?? 'unsettled'}
            </> : 'No mutation recorded' },
            { key: 'grant', header: 'Retry confirmation', render: ({ a, conflict }) => retryConfirmation(a, conflict, confirmations.retryGrant(a)) },
            { key: 'evidence', header: 'Evidence', render: ({ a }) => <>
              Before: {a.evidence?.outcome ?? 'unknown'}<br />After: {a.verification?.outcome ?? 'not recorded'}
            </> },
          ]} />
      </Disclosure> : null}
    </PlateBody>
  </Plate>;
}
