import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from '@/api/client';
import { inspectProfile, profileOperation, releaseProfile } from '@/api/operatorRecovery';
import type { Change, ProfileInspection } from '@/api/types';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { formatTimestamp, parseTimestamp } from '@/domain/format';
import { sameTarget, type useRecovery } from '@/hooks/useRecovery';
import { recordBlock } from './changeRecoveryPolicy';
import styles from '@/components/composer/RecoveryPanel.module.css';
import layout from './ChangeDetail.module.css';

type Props = { change: Change; controller: ReturnType<typeof useRecovery> };
type Settings = ProfileInspection['prior'];
const results = {
  restored: 'Prior IPv4 configuration restored on both layers',
  requested: 'Requested IPv4 configuration still saved and applied',
  diverged: 'Settings diverged · compare both layers',
  unverified: 'Current configuration unverified',
};

function settingsValid(s: Settings) {
  return s && (s.method === 'manual' || s.method === 'auto') &&
    (s.address === null || typeof s.address === 'string') && (s.gateway === null || typeof s.gateway === 'string') &&
    Number.isInteger(s.metric) && typeof s.manual_dns === 'boolean' &&
    Array.isArray(s.dns) && s.dns.every(value => typeof value === 'string');
}

function matches(c: Change, p: ProfileInspection) {
  return p && p.change_id === c.change_id && p.run_id === c.run_id && p.preview_id === c.preview_id &&
    p.host_id === c.host_id && p.object_id === c.object_id && p.reason === c.recovery.reason &&
    typeof p.interface === 'string' && typeof p.profile_uuid === 'string' &&
    settingsValid(p.prior) && settingsValid(p.requested) && !!parseTimestamp(p.prior_at) &&
    Array.isArray(p.blockers) && p.blockers.every(b => typeof b === 'string') &&
    (p.classification === 'unverified' ? !p.review_token && p.blockers.length > 0 && !p.saved && !p.applied :
      Object.hasOwn(results, p.classification) && p.saved && settingsValid(p.saved) && p.applied && settingsValid(p.applied)
      && !!parseTimestamp(p.observed_at) && p.saved_version && p.applied_version && p.active);
}

function Layer({ title, value, version }: { title: string; value: Settings | null; version?: string | null }) {
  return <section>
    <h4>{title}{version && <span className={styles.note}> · v{version}</span>}</h4>
    {!value ? 'Not observed' : <dl>
      <dt>Address</dt><dd>{value.method === 'auto' ? 'DHCP' : value.address ?? 'Unknown'}</dd>
      <dt>Gateway</dt><dd>{value.gateway ?? (value.method === 'auto' ? 'Automatic' : 'Not set')}</dd>
      <dt>Metric</dt><dd>{value.metric === -1 ? 'Default' : value.metric}</dd>
      <dt>Automatic DNS</dt><dd>{value.manual_dns ? 'Ignored' : 'Allowed'}</dd>
      <dt>Configured DNS</dt><dd>{value.dns.length ? value.dns.map((ip, i) => <div key={i}>{ip}</div>) : 'None'}</dd>
    </dl>}
  </section>;
}

function Comparison({ report: p, history = false }: { report: ProfileInspection; history?: boolean }) {
  return <>
    <p role="status"><strong>{history ? 'At release · ' : ''}{results[p.classification]}</strong>
      {p.observed_at && <> · Last checked <time dateTime={p.observed_at}>{formatTimestamp(p.observed_at)}</time></>}</p>
    <div className={styles.identity}><span>{p.interface} · {p.profile_uuid}</span>
      <span>Checkpoint: {p.checkpoint} · original deadline {formatTimestamp(p.checkpoint_expires_at)}</span></div>
    <div className={layout.comparison}>
      <Layer title="Prior" value={p.prior} />
      <Layer title="Requested" value={p.requested} />
      <Layer title="Saved" value={p.saved} version={p.saved_version} />
      <Layer title="Applied" value={p.applied} version={p.applied_version} />
    </div>
    <p className={styles.note}>Prior reading {formatTimestamp(p.prior_at)} · saved v{p.prior_saved_version} · applied v{p.prior_applied_version}.
      {' '}Active connection: <code>{p.prior_active}</code> → <code>{p.active ?? 'unknown'}</code>.</p>
    {!history && p.writer_stopped && <p className={styles.note}>The original writer can no longer dispatch. NetworkManager acknowledged every recorded profile call.</p>}
    <p className={styles.note}>Configuration only, not proof of rollback or uninterrupted traffic. Live route: unmeasured · DNS answer: unmeasured · Access: unmeasured.</p>
    {p.blockers.map(b => <p role="status" key={b}>{b}</p>)}
  </>;
}

function Review({ change, controller, refused }: Props & { refused: (message: string) => void }) {
  const [report, setReport] = useState<ProfileInspection>();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [expired, setExpired] = useState(false);
  const flight = useRef<AbortController>();
  useLayoutEffect(() => () => flight.current?.abort(), []);
  const expiry = Date.parse(report?.review_expires_at ?? '');
  useEffect(() => {
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [expiry]);

  async function check() {
    if (flight.current) return;
    const abort = flight.current = new AbortController();
    setChecking(true);
    setReport(undefined);
    setExpired(false);
    setError('');
    refused('');
    try {
      const next = await inspectProfile(change, abort.signal);
      if (abort.signal.aborted) return;
      if (!matches(change, next) || next.revision !== change.recovery.revision) throw new Error();
      setReport(next);
    } catch (cause) {
      if (abort.signal.aborted) return;
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) controller.denyRead(cause);
      else setError('Could not confirm this hold and its settings. Refresh recorded status before checking again.');
    } finally {
      flight.current = undefined;
      if (!abort.signal.aborted) setChecking(false);
    }
  }

  function release(token: string) {
    if (!(expiry > Date.now())) { setExpired(true); return; }
    const revision = change.recovery.revision;
    void controller.act('Releasing hold', async () => {
      try {
        const reply = await releaseProfile(change, token);
        if (!sameTarget(change, reply) || reply.recovery.state !== 'resolved' || reply.recovery.object_write_locked ||
          !Number.isSafeInteger(reply.recovery.revision) || reply.recovery.revision <= revision) throw new Error();
        return reply;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          refused('Release refused. The hold or its evidence may have changed. Review the refreshed record and check again.');
        }
        throw cause;
      }
    }, `resolve:${revision}`);
  }

  return <>
    <div className={styles.actions}>
      <button type="button" disabled={checking} onClick={() => void check()}>Check IPv4 settings</button>
      <span className={styles.note} role="status">{checking ? 'Checking both layers…' : 'Read only · never releases the hold'}</span>
    </div>
    {error && <p role="alert">{error}</p>}
    {report && <Comparison report={report} />}
    {report?.review_token && !report.blockers.length && report.writer_stopped === true && report.checkpoint === 'absent' &&
      report.classification !== 'unverified' && (expired || !(expiry > Date.now())
      ? <p role="status">Review expired. Check settings again.</p>
      : <>
        <p id="release-consequence" className={layout.caution}>{report.classification === 'diverged' &&
          'Saved settings may take effect on the next activation. '}
          Release lets other changes proceed on <code>{report.interface}</code>,
          even if the settings are wrong or access is lost. It does not change networking, restore access or mark this Change successful.</p>
        <div className={styles.actions}>
          <button type="button" aria-describedby="release-consequence" onClick={() => release(report.review_token!)}>Release hold</button>
          <span className={styles.note}>Rechecks the evidence · review expires {formatTimestamp(report.review_expires_at)}</span>
        </div>
      </>)}
  </>;
}

export function ProfileRecovery({ change, controller }: Props) {
  const [refusal, setRefusal] = useState('');
  const [away, setAway] = useState(document.hidden);
  useEffect(() => {
    function visibility() {
      setAway(document.hidden);
      if (!document.hidden) void controller.refresh();
    }
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [controller]);
  const { recovery: hold } = change;
  const { run, holds } = controller.data ?? {};
  const current = !away && controller.readCurrent && !controller.reading && !controller.readError && !controller.pending;
  const block = !current || !run || !holds ? 'Refresh recorded status to review this Change, Run and hold together.'
    : change.operation !== profileOperation ? 'This profile operation is not supported.' : recordBlock(change, run, holds);
  const attempted = controller.intents.includes(`resolve:${hold.revision}`);
  const history = change.events.find(e => e.event === 'recovery_resolved' && e.change_id === change.change_id &&
    e.detail?.attempt_id === hold.released_by_attempt_id)?.detail?.profile as ProfileInspection | undefined;
  return <Plate className={`${styles.panel} ${layout.profile}`} aria-label="IPv4 recovery" lead>
    <PlateHead title={change.object_name} meta="NetworkManager · IPv4" />
    <PlateBody>
      <div className={styles.identity}><span>{change.host_id} · {change.object_id}</span><span>{change.run_id}</span>
        <span>Recovery revision {hold.revision}</span></div>
      {hold.reason && <p>{hold.reason === 'apply_write_unknown' ? 'Save was not confirmed when the Change ended. Check for later evidence below.'
        : hold.reason === 'apply_interrupted_after_write' ? 'The profile was saved. The change was interrupted before the final outcome was confirmed.'
        : hold.reason === 'guard_unreachable' ? 'Keep was not confirmed. An expired checkpoint does not prove that the profile or access recovered.'
        : hold.reason === 'profile_unproven' ? 'The final settings or device checkpoint could not be verified.'
        : 'The original outcome needs review.'} <code className={styles.note}>{hold.reason}</code></p>}
      {controller.pending ? <p role="status">Releasing hold…</p>
        : !current ? <p role="status">{controller.reading ? 'Reading recorded status…' : 'Earlier record · refresh before relying on this hold.'}</p>
        : hold.state === 'resolved' && !hold.object_write_locked ? <>
          <p role="status">Hold released · no network write. The original outcome is unchanged.</p>
          {history && matches(change, history) && <Comparison report={history} history />}
        </> : hold.state === 'unresolved' ? <>
          <strong>Recovery hold · {hold.object_write_locked ? 'locked' : 'lock not confirmed'}</strong>
          {refusal && <p role="alert">{refusal}</p>}
          {block ? <p role="status">{block}</p>
            : attempted ? <p role="alert">Release outcome uncertain. Refresh recorded status. No request will be replayed.</p>
            : controller.actionError || controller.intents.includes('retention-unavailable')
              ? <p role="alert">Cannot confirm a new decision in this tab. Check access and refresh recorded status.</p>
              : <Review key={`${hold.revision}:${controller.targetRefresh}`} change={change} controller={controller} refused={setRefusal} />}
        </> : hold.object_write_locked
          ? <p role="alert">Write lock held. Checkpoint settlement is unknown. Check NetworkManager through independent access. There is no console unlock for this case.</p>
          : <p>No recovery hold to release.</p>}
      <div className={styles.actions}><button type="button" disabled={controller.reading || !!controller.pending}
        onClick={controller.refresh}>Refresh recorded status</button></div>
    </PlateBody>
  </Plate>;
}
