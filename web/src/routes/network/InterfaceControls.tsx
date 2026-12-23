import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { interfaceManagement as api, reconcileMtu, type Revision } from '@/api/interfaceManagement';
import type { Intent, IntentHistory, ManagementPath, NetworkInterface } from '@/api/types';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { formatTimestamp } from '@/domain/format';
import { refreshAll, useResource, type Resource } from '@/hooks/useResource';
import { runRequestError } from '@/hooks/useRun';
import { MtuRun } from './MtuRun';
import { managerRisk } from './managerRisk';
import { currentIntent, matchesIntent, matchesSelection, observationBlock, planBlock, preWrite, supportedMtu, type Selection } from './mtuPolicy';
import styles from '@/components/composer/Composer.module.css';

type Props = {
  iface: NetworkInterface;
  refreshing: boolean;
  inventoryCurrent: boolean;
  intent: Resource<Intent>;
  history: Resource<IntentHistory>;
  managementPath: Resource<ManagementPath>;
};
type Decision = 'Adopt' | 'Release' | 'Revise' | 'Adopt runtime' | 'Plan MTU' | 'Observe management path';
type Submit = (decision: Decision, fields?: Revision) => void;

function evidenceKey(iface: NetworkInterface, intent?: Intent): string {
  return JSON.stringify([iface.object_id, iface.name, iface.kind, iface.interface_kind, iface.identity, iface.link?.ifindex,
    iface.link?.device_path, iface.link?.mac_address, iface.link?.mac_is_permanent,
    iface.management.state, iface.intent, iface.ownership, iface.observation?.provider, iface.observation?.capability,
    iface.observation?.observation_id, iface.observation?.freshness, iface.observed_in_latest_sweep,
    iface.link?.mtu, iface.link?.admin_up, intent]);
}

function recordedValues(next: Intent, iface: NetworkInterface, active?: Intent, fields?: Revision) {
  const expected = active?.controlled_fields.map(f => f.field) ?? ['mtu', 'admin_up'];
  return next.controlled_fields.length === expected.length && expected.every(name => {
    const saved = next.controlled_fields.find(f => f.field === name);
    const value = fields ? fields[name as keyof Revision] ?? active?.controlled_fields.find(f => f.field === name)?.value
      : name === 'mtu' ? iface.link?.mtu : iface.link?.admin_up;
    return value != null && saved?.value === value;
  });
}

function retained(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return 'Storage unavailable'; }
}

// A remount in this document can still have an outstanding POST. A reload
// loses that knowledge, but not the tab's unresolved-delivery marker.
const sending = new Map<string, string>();
let attempt = 0;

function clearAttempt(key: string, token: string) {
  if (retained(key) === token) sessionStorage.removeItem(key);
}

export function InterfaceControls({ iface, refreshing, inventoryCurrent, intent, history, managementPath }: Props): JSX.Element {
  const id = iface.object_id;
  const active = currentIntent(iface, intent.status === 'success' && !intent.refreshing ? intent.data : undefined);
  const prior = history.status === 'success' && !history.refreshing ? history.data : undefined;
  const nextVersion = prior?.object_id === id && prior.active_intent_id === null && prior.count === prior.intents.length
    ? (prior.intents[0]?.version ?? 0) + 1 : undefined;
  const path = managementPath.status === 'success' && !managementPath.refreshing ? managementPath.data : undefined;
  const key = evidenceKey(iface, active);
  const marker = `localplane.interface-request:${id}`;
  const [pending, setPending] = useState<string>();
  const [notice, setNotice] = useState('');
  const outstanding = sending.get(marker);
  const uncertain = outstanding ? null : retained(marker);
  const [selection, select] = useState<Selection>();
  const [lookup, setLookup] = useState('');
  const { resource: list } = useResource(`mtu-runs:${id}`, signal => endpoints.runs({ object_id: id, limit: 200 }, { signal }));
  const rows = list.status === 'success' ? list.data.runs.filter(r => r.object_id === id && r.host_id === list.data.host_id &&
    r.operation === reconcileMtu && r.preview?.kind === 'field' && r.preview.field === 'mtu') : [];
  const checking = useRef<AbortController | null>(null);
  // Abandon an outstanding preflight, never a submitted POST, on detach or changed evidence.
  useLayoutEffect(() => () => checking.current?.abort(), [key, refreshing, nextVersion]);
  const busy = refreshing || !!pending || !!outstanding;
  const block = planBlock(iface, active);
  const owner = iface.ownership.configured_by?.owner;

  // A bounded history is not a guarantee that a known Run is still in the picker.
  async function openById() {
    if (busy || checking.current || !/^run_[a-f0-9]{32}$/.test(lookup)) return;
    const check = new AbortController();
    checking.current = check;
    setPending('Reading Run');
    setNotice('');
    try {
      const run = await endpoints.run(lookup, { signal: check.signal });
      if (check.signal.aborted) return;
      const host = list.status === 'success' ? list.data.host_id : active?.host_id ?? path?.host_id;
      if (!host || run.run_id !== lookup || run.host_id !== host || !matchesSelection(run, run, iface)) {
        setNotice('Cannot match this MTU Run to the interface and host. Refresh stored records.');
        return;
      }
      select(run);
      setLookup('');
    } catch (error) {
      if (!check.signal.aborted) setNotice(`Run unavailable: ${error instanceof Error ? error.message : 'unreadable response'}`);
    } finally {
      checking.current = null;
      setPending(undefined);
    }
  }

  async function submit(decision: Decision, fields?: Revision) {
    if (busy || checking.current || retained(marker)) return;
    const check = new AbortController();
    checking.current = check;
    setPending(decision);
    setNotice('');
    const token = `${decision}:${++attempt}`;
    let sent = false;
    try {
      if (decision !== 'Observe management path') {
        const [latest, version] = await Promise.all([
          endpoints.interfaceDetail(id, { signal: check.signal }),
          active ? endpoints.interfaceIntent(id, { signal: check.signal }) : undefined,
        ]);
        if (check.signal.aborted || evidenceKey(latest, currentIntent(latest, version)) !== key) {
          setNotice('Stored evidence changed. Nothing submitted; review the new records.');
          return;
        }
      }
      if (sending.has(marker) || retained(marker)) return;
      sessionStorage.setItem(marker, token);
      if (retained(marker) !== token) throw new Error('Cannot retain the request in this tab.');
      sending.set(marker, token);
      sent = true;
      if (decision === 'Plan MTU') {
        const run = await api.plan(id);
        if (!run?.run_id || !matchesSelection(run, run, iface) || !matchesIntent(run, iface, active) || !preWrite(run)) {
          throw new Error('Plan did not match the selected interface and intent.');
        }
        if (!check.signal.aborted) select(run);
        setNotice(`Published Run ${run.run_id}. Nothing applied.`);
      } else if (decision === 'Observe management path') {
        const result = await api.observePath();
        if (result.host_mutated !== false || result.host_effect !== 'none' || result.host_id !== result.management_path.host_id) {
          throw new Error('Unexpected management path response.');
        }
        setNotice(`Management path ${result.recorded ? 'recorded' : 'not recorded'}: ${result.management_path.reason}.`);
      } else {
        const observed = iface.observation?.observation_id;
        const result = decision === 'Adopt' ? await api.adopt(id, observed!, nextVersion!) :
          decision === 'Release' ? await api.release(active!) :
          fields ? await api.revise(active!, observed!, fields) : await api.adoptRuntime(active!, observed!);
        const next = result.intent;
        const matches = 'transition' in result ?
          (decision === 'Adopt' && result.transition === 'adopt' && next.active && next.version === nextVersion) ||
          (decision === 'Release' && result.transition === 'release' && next.active === false &&
            next.intent_id === active?.intent_id && next.version === active?.version) :
          !!active && ((decision === 'Revise' && result.kind === 'revise') ||
            (decision === 'Adopt runtime' && result.kind === 'adopt_runtime')) && result.previous_intent.intent_id === active.intent_id &&
            result.previous_intent.version === active.version && next.active && next.supersedes === active.intent_id &&
            next.version === active.version + 1;
        if (!matches || (decision !== 'Release' && (next.captured_from.observation_id !== observed ||
          !recordedValues(next, iface, active, fields))) ||
          result.object_id !== id || next.object_id !== id || result.host_id !== next.host_id ||
          (active && result.host_id !== active.host_id) || result.host_mutated !== false || result.host_effect !== 'none') {
          throw new Error('Unexpected management response.');
        }
        setNotice(`${decision} recorded · ${next.intent_id} v${next.version}. No host write.`);
      }
      clearAttempt(marker, token);
    } catch (error) {
      const refusal = error instanceof ApiError && error.kind === 'backend' && error.status !== null && error.status >= 400 && error.status < 500;
      if (sent && refusal && error.code && !error.code.startsWith('http_')) clearAttempt(marker, token);
      setNotice(`${decision}${sent ? '' : ' not sent'}: ${error instanceof Error ? runRequestError(error) : 'No readable response.'}`);
    } finally {
      checking.current = null;
      if (sending.get(marker) === token) sending.delete(marker);
      setPending(undefined);
      refreshAll();
    }
  }

  return <>
    <Plate>
      <PlateHead title="Interface management" level={3} meta="LocalPlane records only" />
      <PlateBody>
        <div className={styles.identity}>{iface.name} · {id} · {iface.management.state}</div>
        <p className={styles.note}>Configured by: {owner ? `${owner.provider} · ${owner.label ?? owner.instance ?? 'unnamed'}` : 'not established'} · {iface.ownership.reason}.
          {!!iface.ownership.evidence_gaps?.length && ` Ownership gaps: ${iface.ownership.evidence_gaps.join(', ')}.`}</p>
        <p className={styles.note}>Stored observation: {iface.observation?.freshness ?? 'unknown'} at last read · {formatTimestamp(iface.observation?.observed_at) ?? 'time unknown'}.
          MTU {iface.link?.mtu ?? 'unknown'} · admin up {String(iface.link?.admin_up ?? 'unknown')}.</p>
        {observationBlock(iface) && <p className={styles.note}>{observationBlock(iface)} Use <Link to="/network">Network → Observe network</Link>, then reopen this interface.</p>}
        <div className={styles.note} role="status">{pending ? `${pending}…` : outstanding ? 'Request still in progress…' :
          refreshing ? 'Refreshing stored records…' : notice}</div>
        {uncertain && <div className={styles.connectionHelp} role="alert">
          {uncertain.split(':')[0]}: delivery unknown or tab storage unavailable. Check intent history and MTU Runs before any new request.
          {uncertain !== 'Storage unavailable' && <button className={styles.button} disabled={busy} onClick={() => {
            if (!sending.has(marker)) clearAttempt(marker, uncertain);
            setNotice('');
            refreshAll();
          }}>I checked the records · dismiss warning</button>}
        </div>}
        {!selection && <RecordChoices key={key} iface={iface} active={active} inventoryCurrent={inventoryCurrent}
          nextVersion={nextVersion} disabled={busy || !!uncertain}
          submit={(decision, fields) => void submit(decision, fields)} />}
        <div className={styles.actions}>
          <button className={styles.button} disabled={busy} onClick={refreshAll}>Refresh stored records</button>
        </div>
      </PlateBody>
    </Plate>
    <Plate>
      <PlateHead title="Reconcile MTU" level={3} meta="runtime change" />
      <PlateBody>
        <p className={styles.note}>Management path: {path?.state === 'confirmed' && path.object_id ?
          `${path.object_id === id ? 'this interface' : path.object_name ?? 'another interface'} · ${path.object_id}` :
          path?.reason ?? 'unavailable'}. Observe to check this connection against the kernel route. Loopback cannot prove a path.</p>
        {!selection && <p className={styles.note}>{block ?? `Plan ${iface.link?.mtu} → ${active?.controlled_fields.find(f => f.field === 'mtu')?.value} bytes. Only Apply writes to the interface.`}</p>}
        <div className={styles.actions}>
          <button className={styles.button} disabled={busy || !!uncertain} onClick={() => void submit('Observe management path')}>Observe management path</button>
          {!selection && !block && <button className={styles.button} disabled={busy || !!uncertain} onClick={() => void submit('Plan MTU')}>Plan MTU</button>}
        </div>
        <div className={styles.actions}>
          <label className={styles.confirm} style={{ maxWidth: '100%' }}>MTU Runs
            <select className={styles.input} disabled={busy || list.status !== 'success' || list.refreshing}
              value={selection?.run_id ?? ''} onChange={event => select(rows.find(row => row.run_id === event.target.value))}>
              <option value="">Open a Run by ID…</option>
              {selection && !rows.some(row => row.run_id === selection.run_id) && <option value={selection.run_id}>{selection.run_id}</option>}
              {rows.map(row => <option key={row.run_id} value={row.run_id}>{row.state} · {row.preview.current} → {row.preview.desired} · {row.run_id}</option>)}
            </select>
          </label>
          <span className={styles.note}>{list.status === 'failed' ? 'Run history unavailable.' : list.status === 'success' ?
            `${rows.length} MTU Runs in the latest 200 interface Runs.` : 'Reading Runs…'}</span>
        </div>
        {!selection && (list.status === 'failed' || (list.status === 'success' && list.data.count >= 200)) &&
          <div className={styles.actions}>
            <label className={styles.confirm}>Known MTU Run ID
              <input className={styles.input} value={lookup} disabled={busy} onChange={event => setLookup(event.target.value)} />
            </label>
            <button className={styles.button} disabled={busy || !/^run_[a-f0-9]{32}$/.test(lookup)}
              onClick={() => void openById()}>Open by ID</button>
          </div>}
      </PlateBody>
    </Plate>
    {selection && <MtuRun key={selection.run_id} selection={selection} iface={iface} path={path} intent={active}
      busy={busy} close={() => select(undefined)} />}
  </>;
}

function RecordChoices({ iface, active, nextVersion, inventoryCurrent, disabled, submit }: {
  inventoryCurrent: boolean;
  iface: NetworkInterface; active: Intent | undefined; nextVersion: number | undefined; disabled: boolean; submit: Submit;
}): JSX.Element {
  const [mtu, setMtu] = useState('');
  const [admin, setAdmin] = useState('');
  const stale = observationBlock(iface);
  const { ownership, link, observation, identity } = iface;
  const risk = managerRisk(iface);
  const bound = identity.basis === 'permanent_mac' ? link?.mac_is_permanent && link.mac_address?.toLowerCase() === identity.value :
    identity.basis === 'device_path' && link?.device_path === identity.value;
  const unsupported = iface.kind !== 'network.interface' || !iface.name || !bound || identity.confidence !== 'high' ||
    !identity.value || !link?.ifindex || !Number.isSafeInteger(link.ifindex) || link.ifindex < 1 ||
    ['loopback', 'virtual_ethernet', 'tunnel'].includes(iface.interface_kind);
  const incompatible = observation?.provider !== 'linux.network' || observation.capability !== 'network.observe' ||
    (active && (active.captured_from.provider !== observation.provider || active.captured_from.capability !== observation.capability));
  const problem = stale ? null : !inventoryCurrent ? 'No matching current inventory. Use Observe network again.'
    : unsupported ? 'A stable interface identity and supported link index are required.'
    : incompatible ? 'Observation source does not match the Linux interface contract.' : null;
  const effects = <>
    {problem && <p className={styles.note}>{problem}</p>}
    {risk && <p className={styles.connectionHelp}>{risk} A later MTU change may not last.</p>}
    <p className={styles.note}>Record edits leave the host MTU, link state and saved profiles unchanged.</p>
  </>;
  if (iface.management.state !== 'managed') {
    const eligible = iface.management.state === 'observed' && iface.intent === null && (ownership.adoption.eligible ||
      ['externally_created', 'externally_configured', 'conflicting_ownership_claims'].includes(ownership.adoption.reason));
    const readable = typeof link?.admin_up === 'boolean' && typeof link.mtu === 'number' && Number.isSafeInteger(link.mtu) && link.mtu > 0;
    if (!eligible) return <p className={styles.note}>Adoption unavailable: {ownership.adoption.reason}.</p>;
    return <>
      {effects}
      {!readable && <p className={styles.note}>Both MTU and admin state must be readable.</p>}
      {!nextVersion && <p className={styles.note}>Waiting for matching intent history. Refresh if unavailable.</p>}
      {!problem && !stale && readable && nextVersion && <>
        <p className={styles.note}>Track drift from the stored MTU and admin state as intent v{nextVersion}. Revise it to choose another MTU.</p>
        <button className={styles.button} disabled={disabled} onClick={() => submit('Adopt')}>Adopt interface</button>
      </>}
    </>;
  }
  if (!active) return <p className={styles.note}>Waiting for a matching, supported active intent. Refresh if unavailable.</p>;
  const field = (name: string) => active.controlled_fields.find(f => f.field === name);
  const invalid = !!mtu && (!/^[1-9]\d*$/.test(mtu) || !supportedMtu(Number(mtu)));
  const fields: Revision = {};
  if (mtu && Number(mtu) !== field('mtu')?.value) fields.mtu = Number(mtu);
  if (admin && (admin === 'up') !== field('admin_up')?.value) fields.admin_up = admin === 'up';
  const runtime = active.controlled_fields.map(f => f.field === 'mtu' ? link?.mtu : link?.admin_up);
  const canCapture = runtime.every(value => value != null) && runtime.some((v, i) => active.controlled_fields[i]?.value !== v);
  return <>
    <p className={styles.note}>Intent {active.intent_id} v{active.version} · {active.controlled_fields.map(f => `${f.field}: ${f.value}`).join(' · ')}.
      Revisions retain unedited fields. Admin state is record-only; it cannot be applied.</p>
    {effects}
    {!problem && !stale && <>
      <div className={styles.actions}>
        {field('mtu') && <label className={styles.confirm}>Intended MTU (68–65536 bytes)
          <input className={styles.input} inputMode="numeric" placeholder="Unchanged" value={mtu} disabled={disabled} aria-invalid={invalid} onChange={e => setMtu(e.target.value)} />
        </label>}
        {field('admin_up') && <label className={styles.confirm}>Intended admin state
          <select className={styles.input} value={admin} disabled={disabled} onChange={e => setAdmin(e.target.value)}>
            <option value="">Unchanged</option><option value="up">Up</option><option value="down">Down</option>
          </select>
        </label>}
        <button className={styles.button} disabled={disabled || invalid || !Object.keys(fields).length} onClick={() => submit('Revise', fields)}>Save revised intent</button>
      </div>
      {invalid && <p className={styles.note}>Enter a whole number from 68 to 65536.</p>}
      {!invalid && mtu && Number(mtu) < 1280 && <p className={styles.connectionHelp}>Applying this MTU can interrupt IPv6 traffic.</p>}
      {!invalid && Number(mtu) > 1500 && <p className={styles.connectionHelp}>Larger frames may be dropped if the path does not support this MTU.</p>}
      {runtime.some(value => value === null || value === undefined) &&
        <p className={styles.note}>Cannot adopt runtime: not all controlled fields were observed.</p>}
      {canCapture && <div className={styles.actions}>
        <button className={styles.button} disabled={disabled || !!mtu || !!admin} onClick={() => submit('Adopt runtime')}>Adopt runtime as intent</button>
        <span className={styles.note}>Replace all controlled values with the observation shown above.</span>
      </div>}
    </>}
    <div className={styles.actions}>
      <button className={styles.button} disabled={disabled} onClick={() => submit('Release')}>Release interface</button>
      <span className={styles.note}>Stop tracking v{active.version} and close drift and ownership findings. History stays. No rollback.</span>
    </div>
  </>;
}
