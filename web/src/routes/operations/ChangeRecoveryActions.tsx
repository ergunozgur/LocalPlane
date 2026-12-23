import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { reconcileMtu } from '@/api/interfaceManagement';
import { operatorRecovery } from '@/api/operatorRecovery';
import type { Change, Run } from '@/api/types';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { recoveryConfirmationIntent } from '@/domain/recovery';
import { operatorRetryIntent, sameTarget, type useRecovery } from '@/hooks/useRecovery';
import { useResource } from '@/hooks/useResource';
import { mtuTargetBlock, recordBlock, retryBlock, serviceTargetBlock } from './changeRecoveryPolicy';
import styles from '@/components/composer/RecoveryPanel.module.css';
import layout from './MtuActions.module.css';

type Props = { change: Change; controller: ReturnType<typeof useRecovery> };
type Action = 'assess' | 'retry' | 'resolve';

// A fast transport failure must not mask a slower access denial. These are
// already-started promises; reading their settled values issues no new GET.
async function checkedReads<T extends Promise<unknown>[]>(...reads: T) {
  for (const result of await Promise.allSettled(reads)) {
    if (result.status === 'rejected' && result.reason instanceof ApiError &&
        (result.reason.status === 401 || result.reason.status === 403)) throw result.reason;
  }
  return Promise.all(reads);
}

// Stored observations only. The server independently observes, checks current
// capability and re-plans against the original expectation before dispatch.
async function targetReview(c: Change, run: Run, signal: AbortSignal) {
  if (c.operation === reconcileMtu) {
    const [list, path] = await checkedReads(endpoints.interfaces({ signal }), endpoints.managementPath({ signal }));
    const target = list.interfaces.find(i => i.object_id === c.object_id);
    return {
      assess: mtuTargetBlock(c, run, list, path, false), retry: mtuTargetBlock(c, run, list, path, true),
      identity: [target?.identity.value, target?.observation?.observation_id, target?.link?.mtu, path.object_id],
      observation: `${target?.link?.mtu ?? 'unknown'} bytes · ${target?.observation?.observed_at ?? 'time unavailable'}`,
      manager: target?.ownership?.configured_by?.owner.provider,
      pathWarning: path.state === 'unresolved' ? 'Your management path is unknown. ' :
        path.object_id === c.object_id ? 'This is your recorded management path. ' : '',
    };
  }
  const unit = await endpoints.systemdUnit(c.object_id, { signal });
  return {
    assess: serviceTargetBlock(c, unit, false), retry: serviceTargetBlock(c, unit, true),
    identity: [unit.canonical_id, unit.observation?.observation_id, unit.invocation_id, unit.active_state],
    observation: `${unit.active_state ?? 'unknown'} · ${unit.observation?.observed_at ?? 'time unavailable'}`,
    manager: null, pathWarning: '',
  };
}

export function ChangeRecoveryActions({ change, controller }: Props) {
  const [refusal, setRefusal] = useState('');
  const [note, setNote] = useState('');
  const { run, holds, relatedError } = controller.data ?? {};
  const { recovery: r } = change;
  const { intents } = controller;
  if (controller.pending) return <p role="status">{controller.pending}… No request will be replayed.</p>;
  if ((!controller.readCurrent && !controller.reading) || controller.readError || controller.actionError ||
    !run || !holds || relatedError) {
    return <p className={styles.note}>Refresh recorded status to review this Change, Run and hold together. Do not repeat an uncertain request.</p>;
  }
  const block = intents.includes('retention-unavailable')
    ? 'This tab cannot verify prior requests. Check the Change history; do not repeat an uncertain request.'
    : recordBlock(change, run, holds);
  if (block) return <p role="status" className={styles.note}>{block}</p>;
  if (intents.includes(`assess:${r.revision}`) || intents.includes(`resolve:${r.revision}`)) {
    return <p role="status" className={styles.note}>Earlier recovery request in this tab. Delivery is uncertain. Refresh recorded status and inspect the attempts; nothing will be replayed.</p>;
  }
  return <>
    {refusal && <p role="alert" className={styles.note}>{refusal} Review the latest revision before acting.</p>}
    <Review key={r.revision} change={change} run={run} controller={controller} onRefusal={setRefusal}
      note={note} setNote={setNote} />
  </>;
}

function Review({ change, run, controller, onRefusal, note, setNote }: Props & {
  run: Run; onRefusal: (message: string) => void; note: string; setNote: (value: string) => void;
}) {
  const { change_id: id, recovery: r, object_name: name } = change;
  const { authority: grant, revision } = r;
  const mtu = change.operation === reconcileMtu;
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef<AbortController | null>(null);
  const { resource } = useResource(`recovery-target:${id}:${revision}:${controller.targetRefresh}`,
    signal => targetReview(change, run, signal));
  const stored = resource.status === 'success' && !resource.refreshing ? resource.data : null;
  const failed = resource.status === 'failed' ? resource.error : null;
  const denied = failed?.status === 401 || failed?.status === 403;
  const retryIntent = operatorRetryIntent(r);
  const attempted = controller.intents.includes(retryIntent) || (!grant && controller.intents.includes(recoveryConfirmationIntent(r)));
  const blocked = attempted
    ? 'Already requested in this tab. Delivery is uncertain without a matching attempt. Check history; this request will not be replayed.'
    : retryBlock(change, run) ?? stored?.retry;
  const disabled = checking || !!error || denied || (!stored && !failed) || controller.reading || !controller.readCurrent;
  const canRelease = r.available_actions.includes('resolve') && note.length <= 2000;

  // Abandon GETs on navigation or a superseding read, never a submitted action.
  useLayoutEffect(() => {
    if (controller.reading) {
      setChecking(false);
      setError('');
    }
    return () => flight.current?.abort();
  }, [change, run, controller.reading]);
  async function submit(action: Action) {
    if (flight.current || disabled || !r.available_actions.includes(action) ||
      (action === 'resolve' ? !canRelease : !stored || (action === 'assess' ? stored.assess : blocked))) return;
    const check = new AbortController();
    flight.current = check;
    setChecking(true);
    try {
      const options = { signal: check.signal };
      const [latest, original, holds] = await checkedReads(
        endpoints.change(id, options), endpoints.run(change.run_id, options), endpoints.recoveryHolds(options),
      );
      if (check.signal.aborted) return;
      const now = latest.recovery;
      if (!sameTarget(change, latest) || now.revision !== revision || recordBlock(latest, original, holds) ||
        original.preview.preview_digest !== run.preview.preview_digest ||
        now.authority?.confirmation_id !== grant?.confirmation_id || !now.available_actions.includes(action) ||
        (action === 'retry' && retryBlock(latest, original))) {
        setError('The Change or its authority changed.');
        return;
      }
      if (action !== 'resolve') {
        const target = await targetReview(latest, original, check.signal);
        if (check.signal.aborted) return;
        const problem = target[action];
        if (problem) { setError(problem); return; }
        if (!stored || target.identity.some((part, index) => part !== stored.identity[index]) ||
          target.manager !== stored.manager) {
          setError('Target or observation changed.');
          return;
        }
      }
      onRefusal('');
      const label = { assess: 'Assessing current state', retry: 'Retrying original action once', resolve: 'Releasing object hold' }[action];
      void controller.act(label, async () => {
        const request = action === 'assess' ? endpoints.assessRecovery(id, revision)
          : operatorRecovery(change, action === 'resolve' ? { action: 'release', note } : { action: 'retry' });
        const reply = await request.catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.status === 409 && cause.code === 'recovery_revision_mismatch') {
            onRefusal(`Request refused at revision ${revision}: ${cause.code}.`);
          }
          throw cause;
        });
        if (!sameTarget(change, reply) || !Number.isSafeInteger(reply.recovery.revision) || reply.recovery.revision <= revision) {
          throw new Error('Recovery reply did not match this Change and a newer revision. Check the recorded status.');
        }
        return reply;
      }, action === 'retry' ? retryIntent : `${action}:${revision}`);
    } catch (cause) {
      if (check.signal.aborted) return;
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
        controller.denyRead(cause);
      } else {
        setError(`Stored evidence unavailable: ${cause instanceof ApiError ? `${cause.status ?? cause.kind} · ${cause.code ?? cause.message}` : 'unreadable reply'}.`);
      }
    } finally {
      flight.current = null;
      if (!check.signal.aborted) setChecking(false);
    }
  }

  return <>
    {failed ? <p role="alert" className={styles.note}>Target record unavailable · {failed.status ?? failed.kind}. Check access and refresh recorded status.</p>
      : !stored && <p role="status">Checking stored target…</p>}
    {stored && <div className={layout.panels}>
      <Plate quiet aria-label="Assess end state">
        <PlateHead level={3} title="Check end state" meta="no host write" />
        <PlateBody>
          <p className={styles.note}>Assess <code>{name}</code>. If the check proves {mtu ? `${change.desired_value} bytes` : change.expected_state}, the hold is released. This does not verify rollback.</p>
          {stored.assess ? <p className={styles.note}>{stored.assess}</p>
            : r.available_actions.includes('assess')
              ? <button type="button" disabled={disabled} onClick={() => void submit('assess')}>{mtu ? 'Assess current MTU' : 'Assess current service state'}</button>
              : <p className={styles.note}>Assessment not offered. Check active attempts.</p>}
          {mtu && <p className={styles.note}><Link to={`/network/${encodeURIComponent(change.object_id)}?tab=intent`}>Inspect interface and path</Link></p>}
        </PlateBody>
      </Plate>
      <Plate quiet aria-label="Retry outcome">
        <PlateHead level={3} title={mtu ? 'Retry original MTU' : `Retry ${change.action}`} meta="once" />
        <PlateBody>
          {blocked ? <p className={styles.note}>{blocked}</p> : <>
            <p className={styles.note}>Recorded: <code>{stored.observation}</code>. Retry checks again first. If already proven, no host write is needed.</p>
            {mtu ? <p className={styles.note}>Retry may rewrite <code>{change.desired_value} bytes</code> on <code>{name}</code>, not restore {change.before_value} bytes.
              {' '}{stored.pathWarning}You may lose access. {stored.manager || 'Another network manager'} may change it back.
              {' '}{run.guard && 'The original guard does not cover Retry. '}<strong>Retry has no automatic rollback or Keep, even if a new Apply would be guarded.</strong></p>
              : <p className={styles.note}>May {change.action} <code>{name}</code>. {change.action === 'start'
                ? 'Starting can activate dependencies and expose listeners.' : change.action === 'stop'
                  ? 'Clients may lose access until the service starts again.' : 'Clients may disconnect during downtime. Restart needs proof of a new invocation.'}
                {' '}Dependencies may have changed since Apply. You could lose this management connection. The LocalPlane agent may stop responding.
                {' '}Dependencies or another manager may reverse the change. No automatic rollback or connection guard.</p>}
            <button type="button" disabled={disabled} onClick={() => void submit('retry')}>{mtu ? 'Retry MTU once' : `Retry ${change.action} once`}</button>
          </>}
        </PlateBody>
      </Plate>
    </div>}
    {canRelease && <section aria-label="Manual hold release">
      <h4>Release hold</h4>
      <p className={styles.note}>Unlocks <code>{change.object_id}</code> for other changes. {mtu ? 'The interface can be missing.' : 'The service must still be observable with no pending job.'} No host write, verification, repair or rollback. The original outcome stays unchanged.
        {run.guard?.phase === 'unreachable' && ' The guard could still act. Release does not disarm it.'}</p>
      <label className={styles.field}>Recorded note (optional, maximum 2000 characters)
        <textarea value={note} maxLength={2000} disabled={checking || denied} onChange={e => setNote(e.target.value)} />
      </label>
      <button type="button" disabled={disabled} onClick={() => void submit('resolve')}>Release hold</button>
    </section>}
    {checking && <p role="status" className={styles.note}>Checking the original Change, revision and lock…</p>}
    {error && <p role="alert" className={styles.note}>{error} Nothing submitted. Refresh recorded status.</p>}
  </>;
}
