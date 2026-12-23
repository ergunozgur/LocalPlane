import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import type { ProfileDecision, ProfileStatus, Run } from '@/api/types';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { changeUrl, runUrl } from '@/domain/recordLink';
import { formatTimestamp } from '@/domain/format';
import { PageHeader } from '../PageHeader';
import styles from '../network/NetworkProfileEditor.module.css';

const terminal = ['succeeded', 'failed', 'cancelled', 'recovery_required', 'rolled_back'];

// A navigation hint only. The new origin must authenticate and fetch this
// very Run; never send a cookie, token or decision in a link.
function reconnect(status: ProfileStatus) {
  const host = status.requested.address?.split('/')[0];
  if (!host || host === window.location.hostname || !/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  const url = new URL(runUrl(status.run_id), window.location.origin);
  url.protocol = 'https:';
  url.hostname = host;
  return url.hostname === host ? url : null;
}

function attempted(key: string) {
  try { return sessionStorage.getItem(key) === 'sent'; } catch { return false; }
}

export function ProfileRun({ run }: { run: Run }) {
  const id = run.run_id;
  const [record, setRecord] = useState<ProfileStatus>();
  const [current, setCurrent] = useState(false);
  const [pending, setPending] = useState('');
  const [submitted, setSubmitted] = useState('');
  const reconnectLink = useRef<HTMLAnchorElement>(null);
  const refusalMessage = useRef<HTMLParagraphElement>(null);
  const [error, setError] = useState('');
  const [refusal, setRefusal] = useState('');
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [left, setLeft] = useState<number | null>(null);
  const generation = useRef(0);
  const sending = useRef(false);
  const seen = useRef(run.change_id);
  const deadline = useRef(0);
  // Keep matching Apply evidence even if the subsequent read is lost.
  // Only a fresh status read can enable a decision or start the countdown.
  const remember = useCallback((next: ProfileStatus) => {
    if (next.run_id !== id || next.object_id !== run.object_id || next.preview_id !== run.preview.preview_id ||
        next.preview_digest !== run.preview.preview_digest || (seen.current && next.change_id !== seen.current) ||
        (run.change_id && next.change_id !== run.change_id) ||
        (next.state === 'succeeded' && (!next.change_id || next.locked || next.result !== 'succeeded')) ||
        (next.state === 'guarded' && (!next.change_id || !next.locked || next.result !== 'in_flight')) ||
        (next.state === 'preview' && (next.change_id || next.locked))) {
      setRecord(undefined);
      throw new Error('Run or Change mismatch.');
    }
    seen.current = next.change_id;
    setRecord(next);
  }, [id, run.change_id, run.object_id, run.preview.preview_id, run.preview.preview_digest]);

  const read = useCallback(async () => {
    if (document.hidden || sending.current) return;
    const request = ++generation.current;
    const started = performance.now();
    setCurrent(false);
    setError('');
    try {
      const next = await endpoints.profileStatus(id);
      if (request !== generation.current) return;
      remember(next);
      deadline.current = started + (next.seconds_left ?? 0) * 1000;
      setLeft(next.seconds_left === null ? null : Math.max(0, Math.ceil((deadline.current - performance.now()) / 1000)));
      setUnconfirmed(false);
      setCurrent(true);
    } catch (reason) {
      if (request !== generation.current) return;
      if (reason instanceof ApiError && [401, 403, 404, 409].includes(reason.status ?? 0)) setRecord(undefined);
      setError(reason instanceof Error ? reason.message : 'Cannot read this Run.');
    }
  }, [id, remember]);

  useEffect(() => {
    const requests = generation;
    function reenter() {
      requests.current++;
      setCurrent(false);
      if (!document.hidden) void read();
    }
    reenter();
    document.addEventListener('visibilitychange', reenter);
    window.addEventListener('pageshow', reenter);
    return () => {
      requests.current++;
      document.removeEventListener('visibilitychange', reenter);
      window.removeEventListener('pageshow', reenter);
    };
  }, [read]);

  useEffect(() => {
    if (!current || !record || terminal.includes(record.state)) return;
    const timer = window.setInterval(() => {
      if (record.state === 'guarded') {
        const remaining = Math.max(0, Math.floor((deadline.current - performance.now()) / 1000));
        setLeft(remaining);
        if (remaining === 0) void read();
      } else if (record.state !== 'preview' || (!record.blocker && Date.now() >= Date.parse(record.plan_expires_at))) {
        void read();
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [current, record, read]);

  const apply = record?.state === 'preview';
  const keep = record?.state === 'guarded';
  const key = `localplane.profile:${id}:${keep ? 'keep' : 'apply'}`;
  const sent = (apply || keep) && (submitted === key || attempted(key));
  const url = record && reconnect(record);
  const target = record?.requested;
  const closed = keep && (left ?? record.seconds_left ?? 0) <= 2;
  const awaitingApply = apply && sent && !record.blocker && !refusal;
  const reconnecting = url && (awaitingApply || (keep && !closed && !sent && !record.review_token) ||
    record?.state === 'arming' || record?.state === 'applying' || record?.state === 'verifying');

  // The Apply button disappears. Move focus once, not on subsequent status reads.
  useEffect(() => {
    if (document.hidden) return;
    if (refusal) refusalMessage.current?.focus();
    else if (submitted) reconnectLink.current?.focus();
  }, [submitted, refusal]);

  const send = async () => {
    if (sending.current || document.hidden || !current || !record?.review_token || sent || (!apply && !keep)) return;
    const decision: ProfileDecision = {
      preview_id: record.preview_id, expected_preview_digest: record.preview_digest,
      accept_outcomes: true, review_token: record.review_token,
    };
    generation.current++;
    sending.current = true;
    setCurrent(false);
    setRefusal('');
    setUnconfirmed(false);
    setSubmitted(key);
    setPending(keep ? 'Requesting Keep…' : 'Apply requested. No reply yet.');
    try {
      try { sessionStorage.setItem(key, 'sent'); } catch { /* The server enforces one attempt. */ }
      if (keep && record.change_id) await endpoints.keepProfile(id, { ...decision, change_id: record.change_id });
      else if (apply) remember(await endpoints.applyProfile(id, decision));
    } catch (reason) {
      if (reason instanceof ApiError && reason.kind === 'backend' && reason.status !== null &&
          reason.status >= 400 && reason.status < 500) {
        setRefusal(reason.message);
        if (reason.status === 409) {
          setSubmitted('');
          try { sessionStorage.removeItem(key); } catch { /* No automatic retry. */ }
        }
      } else {
        setUnconfirmed(true);
      }
    } finally {
      sending.current = false;
      setPending('');
      await read();
    }
  };
  const title = reconnecting ? 'Reconnect to this Run' : apply ? 'Review static IPv4'
    : keep && current && !closed && record.review_token && !sent ? 'Keep this Change?' : 'IPv4 status';
  return <>
    <PageHeader title={`IPv4 · ${run.object_name}`} back={{ to: '/operations', label: 'Operations' }} />
    <Plate className={styles.profile} lead aria-label="Ethernet IPv4 decision">
      <PlateHead title={title} meta="NetworkManager" />
      <PlateBody>
        <p className="mono">Run {id}</p>
        {pending && <p role="status">{pending}</p>}
        {refusal && <p role="alert" tabIndex={-1} ref={refusalMessage}>Request refused · {refusal}</p>}
        {unconfirmed && <p role="status">Reply not confirmed. The request will not be replayed.</p>}
        {awaitingApply && !pending && current && <p role="status">Apply requested. No Change confirmed yet.</p>}
        {error && <p role="alert">{error}</p>}
        {!current && !pending && !error && <p role="status">Reading this Run and Change…</p>}
        {reconnecting && url && <>
          <a className={`${styles.primary} ${styles.reconnect}`} href={url.href} rel="noreferrer" ref={reconnectLink}>
            Reconnect to {url.hostname}
          </a>
          <p>Sign in if needed. If offered, choose <strong>Keep this Change</strong> before the original 60 s window closes. Do not repeat Apply.</p>
          <p className="mono">{url.href}</p>
          <p className={styles.note}>If the new address isn't ready, go back and try the link again. After timeout, try the host name or DHCP address, or use independent access. Restoration is not guaranteed.</p>
        </>}
        {record?.change_id && <Link className={styles.link} to={changeUrl(record.change_id)}>Change {record.change_id} · details and recovery</Link>}
        {record && target && !awaitingApply && <>
          <p className={styles.state}>{!current && 'Earlier record · '}{record.state.replaceAll('_', ' ')}
            {keep && current && !closed && ` · ${left} s left at most`}
            {record.locked && ' · write lock held'}</p>
          {record.state === 'succeeded' && <p>Kept. The checkpoint was removed and saved and applied IPv4 matched. DNS answers and uninterrupted access were not tested.</p>}
          {record.state === 'recovery_required' && <p className={styles.warning}>
            {record.reason?.replaceAll('_', ' ')} · {record.locked
              ? 'Open the Change to inspect both settings layers and the checkpoint before releasing the hold.'
              : 'No open lock. The original outcome is unchanged.'}</p>}
          {record.state === 'failed' && <p className={styles.warning}>{record.locked
            ? 'Apply failed. The write lock remains because checkpoint settlement is unknown. Check NetworkManager through independent access. There is no console unlock for this case.'
            : 'Apply failed. Check the device before planning again.'}</p>}
          <KeyValueList>
            <KeyValue label="Device">{record.interface} · <span className="mono">{record.profile_uuid}</span></KeyValue>
            <KeyValue label="Before Apply">Saved v{record.prior_saved_version} · applied v{record.prior_applied_version}</KeyValue>
            <KeyValue label="Requested"><span className="mono">DHCP → {target.address}</span></KeyValue>
            <KeyValue label="Default route"><span className="mono">{target.gateway} · metric {target.metric}</span></KeyValue>
            <KeyValue label="DNS only"><span className="mono">{target.dns.join(', ')}</span></KeyValue>
            <KeyValue label={record.checkpoint_expires_at ? 'Keep deadline' : 'Plan expires'}>
              {formatTimestamp(record.checkpoint_expires_at ?? record.plan_expires_at)}
            </KeyValue>
          </KeyValueList>
          {!terminal.includes(record.state) && <>
            <p className={styles.warning}>This replaces the DHCP lease and changes the default route and profile DNS. Access can drop. Another manager may overwrite the profile.
              {record.ownership_gaps.length > 0 && ` Ownership not checked: ${record.ownership_gaps.join(', ')}.`}</p>
            <p>{apply ? 'Use a reserved, unused address. The 60 s checkpoint starts before the address changes.'
              : 'Keep stops automatic restoration. It requires a new connection through this device at the new address.'}
              {' '}Without Keep, NetworkManager attempts restoration. Expiry does not prove the saved profile or access recovered.</p>
            {apply && url && !record.blocker && !sent && <p>Save this Run link before Apply and have sign-in ready.{' '}
              <a className={`${styles.link} mono`} rel="noreferrer" href={url.href}>{url.href}</a></p>}
            {!reconnecting && <p className={styles.note}>If unreachable, try the host name or DHCP address after timeout. Keep independent access available.</p>}
            {(closed || (current && record.blocker)) && <p role="status">{record.blocker ?? 'Keep window closing. Read the Change to verify recovery.'}</p>}
            {sent && !pending && !refusal && <p role="status">Already requested in this tab. Read status; do not resend.</p>}
          </>}
        </>}
        <div className={styles.toolbar}>
          <button type="button" className={styles.button} disabled={!!pending} onClick={() => void read()}>Refresh Run</button>
          {current && record?.review_token && !record.blocker && !closed && !sent && (apply || keep) &&
            <button type="button" className={styles.primary} onClick={() => void send()}>{apply ? 'Apply static IPv4' : 'Keep this Change'}</button>}
        </div>
      </PlateBody>
    </Plate>
  </>;
}
