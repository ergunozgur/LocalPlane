/**
 * One change — the record of crossing the write boundary.
 *
 * The five outcomes stay five. `not_written`, `written` and `write_unknown` are three
 * different answers to "did this reach the host", and `verified` and its four failure modes
 * are a different question again: whether a fresh observation proved the end state. This page
 * lays them out as a ladder because that is what they are, and because collapsing them into a
 * success badge is the single most tempting mistake a UI could make here.
 *
 * `write_unknown` gets particular care. It is not a maybe-true and it is not resolved by
 * reading the value back — that answers what the host holds now, which is a different
 * question from whether this write occurred.
 */
import { Link, useParams } from 'react-router-dom';
import { ApiError } from '@/api/client';
import { reconcileMtu } from '@/api/interfaceManagement';
import { profileOperation } from '@/api/operatorRecovery';
import { ProfileRecovery } from './ProfileRecovery';
import { runUrl } from '@/domain/recordLink';
import { ChangeAudit } from './ChangeAudit';
import { changeConfirmations } from './changeConfirmations';
import { recordedEffect, recordedResult } from './recordEvidence';
import { MtuRecovery, ReadFailure } from './MtuTrace';
import { useRecovery } from '@/hooks/useRecovery';
import { RecoveryPanel } from '@/components/composer/RecoveryPanel';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { DataTable } from '@/components/primitives/DataTable';
import { Tag } from '@/components/primitives/Chip';
import { StatusPill } from '@/components/semantic/StatusPill';
import { Value } from '@/components/semantic/UnknownValue';
import { Conclusion } from '@/components/semantic/Evidence';
import { Empty } from '@/components/states/SurfaceState';
import { PageHeader } from '../PageHeader';
import {
  mutationOutcome,
  verificationOutcome,
} from '@/domain/vocabulary';
import { formatTimestamp, formatTypedValue } from '@/domain/format';
import styles from './ChangeDetail.module.css';

export function ChangeDetail(): JSX.Element {
  const { changeId = '' } = useParams();
  const controller = useRecovery(changeId);
  const change = controller.change;
  if (change && change.change_id !== changeId) return <p role="alert">The response did not match the requested Change.</p>;
  const action = controller.actionError;
  const deniedAction = action instanceof ApiError && (action.status === 401 || action.status === 403);
  if (!change || controller.readDenied || deniedAction) return <>
    <PageHeader title="Change" back={{ to: '/operations', label: 'Operations' }} />
    {controller.readError ? <ReadFailure error={controller.readError} /> : deniedAction ? <ReadFailure error={action} /> :
      <p role="status">{controller.reading ? 'Reading change…' : 'No matching Change available.'}</p>}
    <button type="button" disabled={controller.reading} onClick={controller.refresh}>Refresh recorded status</button>
  </>;

  const confirmations = changeConfirmations(change, controller.data?.run ?? null);
  const profile = change.change_kind === 'profile' || change.operation === profileOperation;
  return (
        <>
          <PageHeader
            title={profile ? 'NetworkManager IPv4 change' : <span className="mono">{change.operation}</span>}
            back={{ to: '/operations', label: 'Operations' }}
            annotation={`Change ${change.change_id} on ${change.object_name}.`}
          >
            <StatusPill semantic={recordedResult(change.result)} token={change.result} />
            <StatusPill semantic={recordedEffect(change.host_effect)} />
          </PageHeader>

          {profile && change.result === 'in_flight' && <p>
            <Link to={runUrl(change.run_id)}>Check the IPv4 timer and Keep this Change</Link>
          </p>}
          {profile && change.result !== 'in_flight' && <ProfileRecovery key={change.change_id} change={change} controller={controller} />}
          <ChangeAudit change={change} confirmations={confirmations}
            current={controller.readCurrent && !controller.reading && !controller.pending && !controller.readError} />

          {profile ? null : change.operation === reconcileMtu
            ? <MtuRecovery change={change} controller={controller} />
            : <RecoveryPanel key={change.change_id} change={change} controller={controller}
                retryGrant={confirmations.retryGrant} outstandingConflict={confirmations.outstandingConflict} />}

          {/* The ladder. Four questions, asked in order, never merged. */}
          <Plate className={styles.ladder}>
            <PlateHead title="Outcome" level={3} meta="four questions, answered separately" />
            <PlateBody>
              <div className={styles.rungs}>
                <Rung
                  step="1"
                  question="Did LocalPlane write to the host?"
                  pill={
                    <StatusPill
                      semantic={mutationOutcome(change.mutation.outcome)}
                      token={change.mutation.outcome ?? 'unsettled'}
                    />
                  }
                  detail={change.mutation.reason}
                />
                <Rung
                  step="2"
                  question="Was the host effect proven?"
                  pill={<StatusPill semantic={recordedEffect(change.host_effect)} token={change.host_effect} />}
                  detail={
                    change.host_mutated
                      ? 'host_mutated is true only for `written`; `write_unknown` is not a maybe-true here.'
                      : null
                  }
                />
                <Rung
                  step="3"
                  question="Did a fresh observation confirm the end state?"
                  pill={
                    <StatusPill
                      semantic={verificationOutcome(change.verification.outcome)}
                      token={change.verification.outcome}
                    />
                  }
                  detail={change.verification.reason}
                />
                <Rung
                  step="4"
                  question="How did the change end?"
                  pill={<StatusPill semantic={recordedResult(change.result)} token={change.result} />}
                  detail={null}
                />
              </div>

              {change.mutation.outcome === 'write_unknown' ? (
                <p className={styles.caution}>
                  This change dispatched and nothing settled it. Whether the write occurred is
                  not established, and reading the value back would not settle it — that answers
                  what the host holds now, which is a different question from whether this write
                  happened.
                </p>
              ) : null}
            </PlateBody>
          </Plate>

          <div className={styles.columns}>
            <div className={styles.column}>
              <Plate>
                <PlateHead title="What was attempted" level={3} />
                <PlateBody>
                  <KeyValueList columns="auto">
                    <KeyValue label="Change kind"><Value value={change.change_kind} mono /></KeyValue>
                    <KeyValue label="Object"><Value value={change.object_name} mono /></KeyValue>
                    {profile ? <KeyValue label="Operation"><Value value={change.operation} mono /></KeyValue>
                    : change.change_kind === 'field' ? (
                      <>
                        <KeyValue label="Field"><Value value={change.field} mono /></KeyValue>
                        <KeyValue label="Before">
                          <Value value={formatTypedValue(change.before_value)} mono />
                        </KeyValue>
                        <KeyValue label="Desired">
                          <Value value={formatTypedValue(change.desired_value)} mono />
                        </KeyValue>
                      </>
                    ) : (
                      <>
                        <KeyValue label="Action"><Value value={change.action} mono /></KeyValue>
                        <KeyValue label="Observed state"><Value value={change.observed_state} mono /></KeyValue>
                        <KeyValue label="Expected state"><Value value={change.expected_state} mono /></KeyValue>
                      </>
                    )}
                    <KeyValue label="Created"><Value value={formatTimestamp(change.created_at)} /></KeyValue>
                    <KeyValue label="Finished"><Value value={formatTimestamp(change.finished_at)} /></KeyValue>
                    <KeyValue label="Run">
                      <Link to={runUrl(change.run_id)} className="mono">
                        {change.run_id}
                      </Link>
                    </KeyValue>
                  </KeyValueList>
                </PlateBody>
              </Plate>

              <Plate>
                <PlateHead title="Mutation" level={3} />
                <PlateBody>
                  <Conclusion
                    semantic={mutationOutcome(change.mutation.outcome)}
                    token={change.mutation.outcome ?? 'unsettled'}
                    why={change.mutation.reason}
                  />
                  <KeyValueList>
                    <KeyValue label="Provider"><Value value={change.mutation.provider} mono /></KeyValue>
                    <KeyValue label="Method"><Value value={change.mutation.method} mono /></KeyValue>
                    <KeyValue label="Attempt"><Tag title={change.mutation.attempt_id}>{change.mutation.attempt_id}</Tag></KeyValue>
                    <KeyValue label="Dispatch began" hint="committed before the request was sent">
                      <Value value={formatTimestamp(change.mutation.dispatch_began_at)} />
                    </KeyValue>
                    <KeyValue label="Settled"><Value value={formatTimestamp(change.mutation.settled_at)} /></KeyValue>
                  </KeyValueList>
                </PlateBody>
              </Plate>

              <Plate>
                <PlateHead title="Verification" level={3} />
                <PlateBody>
                  <Conclusion
                    semantic={verificationOutcome(change.verification.outcome)}
                    token={change.verification.outcome}
                    why={change.verification.reason}
                  />
                  <KeyValueList>
                    <KeyValue label="Observation">
                      <Value value={change.verification.observation_id} mono reason="no observation proved this" />
                    </KeyValue>
                    <KeyValue label="Observed value">
                      <Value value={formatTypedValue(change.verification.observed_value)} mono />
                    </KeyValue>
                    <KeyValue label="Expected value">
                      <Value value={formatTypedValue(change.verification.expected_value)} mono />
                    </KeyValue>
                    <KeyValue label="Observed state"><Value value={change.verification.observed_state} mono /></KeyValue>
                    <KeyValue label="Expected state"><Value value={change.verification.expected_state} mono /></KeyValue>
                  </KeyValueList>
                </PlateBody>
              </Plate>

              <Plate>
                <PlateHead title="Transcript" level={3} meta={`${change.events.length} events`} />
                <DataTable
                  caption="Change events"
                  rows={change.events}
                  rowKey={(row) => String(row.sequence)}
                  emptyState={<Empty title="No events" explanation="Nothing was recorded." />}
                  columns={[
                    { key: 'seq', header: '#', align: 'right', render: (row) => <span className="mono">{row.sequence}</span> },
                    { key: 'event', header: 'Event', render: (row) => <span className="mono">{row.event}</span> },
                    { key: 'at', header: 'At', render: (row) => <Value value={formatTimestamp(row.occurred_at)} /> },
                  ]}
                />
              </Plate>
            </div>

            <div className={styles.column}>
              <Plate>
                <PlateHead title="Rollback" level={3} />
                <PlateBody>
                  {!change.rollback ? <p>Rollback evidence unavailable.</p> : <KeyValueList>
                    <KeyValue label="Required">{change.rollback.required ? 'yes' : 'no'}</KeyValue>
                    <KeyValue label="Outcome">
                      {change.rollback.outcome ? <StatusPill
                        semantic={mutationOutcome(change.rollback.outcome)}
                        size="sm"
                        token={change.rollback.outcome}
                      /> : 'No outcome recorded'}
                    </KeyValue>
                    {change.operation === reconcileMtu && <>
                      <KeyValue label="Attempt">{change.rollback.attempt_id ?? 'not recorded'}</KeyValue>
                      <KeyValue label="Dispatch">{change.rollback.dispatch_began_at ?? 'not recorded'}</KeyValue>
                    </>}
                    <KeyValue label="Restores value">
                      <Value
                        value={formatTypedValue(change.rollback.restores_value)}
                        mono
                        reason="no restore value recorded"
                      />
                    </KeyValue>
                    <KeyValue label="Reason"><Value value={change.rollback.reason} mono /></KeyValue>
                  </KeyValueList>}
                </PlateBody>
              </Plate>
            </div>
          </div>
        </>
  );
}

function Rung({
  step,
  question,
  pill,
  detail,
}: {
  step: string;
  question: string;
  pill: JSX.Element;
  detail?: string | null;
}): JSX.Element {
  return (
    <div className={styles.rung}>
      <span className={styles.step} aria-hidden="true">{step}</span>
      <div className={styles.rungBody}>
        <div className={styles.question}>{question}</div>
        <div className={styles.answer}>{pill}</div>
        {detail ? <div className={styles.rungDetail}>{detail}</div> : null}
      </div>
    </div>
  );
}
