import { Link, useSearchParams } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { NetworkInterface, NetworkInterfaceList, Observation, Sweep } from '@/api/types';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { RecordRail } from '@/components/object/RecordRail';
import { networkSource, sameObservation, scopedHistory, traceable, useRecordRead } from '@/components/object/recordEvidence';
import { PageHeader } from './PageHeader';
import styles from './Settings.module.css';

const recentLimit = 20;

function ReadState<T>({ read, label, conflict = false }: {
  read: ReturnType<typeof useRecordRead<T>>; label: string; conflict?: boolean;
}): JSX.Element | null {
  const { resource, refresh } = read;
  if (resource.status === 'failed' || conflict) return (
    <p className={styles.notice} role="status">
      {resource.status === 'failed' && resource.error.code === 'host_unknown' ? 'No host identity has been recorded.'
        : conflict ? `Cannot match ${label} to this record.` : `Could not read ${label}.`}
      {read.earlier ? ` Showing earlier ${label}.` : null}
      {' '}<button className={styles.reRead} type="button" onClick={refresh}>Retry {label}</button>
    </p>
  );
  if (resource.status !== 'success') return <p role="status">Reading {label}…</p>;
  return resource.refreshing ? <p role="status">Refreshing {label} · earlier evidence shown.</p> : null;
}

export function HostRecord(): JSX.Element {
  const [params] = useSearchParams();
  const host = useRecordRead('host', signal => endpoints.host({ signal }));
  const data = host.data;
  const changed = !!data && (!data.host_id || (params.has('host') && params.get('host') !== data.host_id));

  return <>
    <PageHeader title="Host record" back={{ to: '/settings', label: 'Settings' }}
      annotation="Stored evidence only. Collection coverage is not an event log or a check of the host now." />
    <ReadState read={host} label="host identity" conflict={changed} />
    {changed ? <Link to="?trail=host">Start again with the recorded host</Link> : null}
    {data && !changed ? <>
      <Plate className={styles.installation}>
        <PlateHead title="Host identity" meta={data.freshness} />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Host ID"><code>{data.host_id}</code> · {data.hostname ?? 'name unknown'}</KeyValue>
            <KeyValue label="Basis">{data.identity_basis} · {data.identity_confidence} confidence</KeyValue>
            <KeyValue label="Last seen">{data.last_seen_at} · {data.identity_gaps.length} identity gaps</KeyValue>
          </KeyValueList>
        </PlateBody>
      </Plate>
      <Coverage key={data.host_id} hostId={data.host_id} />
    </> : null}
  </>;
}

function SweepRow({ sweep }: { sweep: Sweep }): JSX.Element {
  return <div className={styles.trailRow}>
    <span><code>{sweep.provider}</code> v{sweep.provider_version} · {sweep.capability} · {sweep.scope} · {sweep.status} · {sweep.freshness ?? 'freshness unknown'}</span>
    <span>{sweep.object_count} objects · {sweep.missing.length} reported missing · {sweep.issues.length} issues</span>
    <span className={styles.evidenceStamp}><code>{sweep.sweep_id}</code> · completed {sweep.completed_at}</span>
  </div>;
}

function Coverage({ hostId }: { hostId: string }): JSX.Element {
  const [params] = useSearchParams();
  const recent = useRecordRead('sweeps', signal => endpoints.sweeps(recentLimit, { signal }));
  const network = useRecordRead('interfaces', signal => endpoints.interfaces({ signal }));
  const sweeps = recent.data;
  const inventory = network.data;
  const rows = inventory?.host_id === hostId ? inventory.interfaces : [];
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.object_id)) duplicates.add(row.object_id);
    ids.add(row.object_id);
  }
  const selected = rows.find(row => row.object_id === params.get('object'));
  const last = inventory?.host_id === hostId ? inventory.last_sweep : null;
  const known = !!last && networkSource(last) && last.scope === 'inventory';
  const hostUrl = `?${new URLSearchParams({ trail: 'host', host: hostId })}`;

  return <>
    <Plate className={styles.installation} style={{ marginTop: 14 }}>
      <PlateHead title="Provider coverage" meta="this host only" />
      <PlateBody>
        <ReadState read={recent} label="recent sweeps" conflict={!!sweeps && sweeps.host_id !== hostId} />
        {sweeps?.host_id === hostId ? <details className={styles.schemaDetails}>
          <summary>{sweeps.sweeps.length} recent sweeps loaded · limit {recentLimit}, not a total</summary>
          <p className={styles.notice}>Only Linux network observations support this trail. Other providers show coverage only.</p>
          {sweeps.sweeps.map(s => {
            const matches = networkSource(s) && !params.has('object') ? rows.filter(row =>
              traceable(row) && !duplicates.has(row.object_id) && row.observation.sweep_id === s.sweep_id
              && row.observation.provider_version === s.provider_version) : [];
            return <div key={s.sweep_id}>
              <SweepRow sweep={s} />
              {matches.length ? <details className={styles.schemaDetails}>
                <summary>{matches.length} retained interface readings from this sweep</summary>
                <InterfacePicker hostId={hostId} rows={matches} duplicates={duplicates} inventoryKnown={known} />
              </details> : null}
            </div>;
          })}
        </details> : null}
        <h3 className={styles.section}>Network interfaces · latest inventory</h3>
        <ReadState read={network} label="network inventory" conflict={!!inventory && inventory.host_id !== hostId} />
        {inventory?.host_id === hostId ? <>
          {last ? <SweepRow sweep={last} /> : <p>No network inventory sweep recorded.</p>}
          <p className={styles.notice}>{rows.length} retained interfaces on this host. A targeted reading can be newer than inventory.
            {!known ? ' Inventory membership unknown.' : null}</p>
          {duplicates.size ? <p role="status">Duplicate object IDs. Links unavailable for those interfaces.</p> : null}
          {params.has('object') ? <Link to={hostUrl}>Back to retained interfaces</Link> :
            <InterfacePicker hostId={hostId} rows={rows} duplicates={duplicates} inventoryKnown={known} />}
        </> : null}
      </PlateBody>
    </Plate>
    {params.has('object') && inventory?.host_id === hostId ? (
      selected && !duplicates.has(selected.object_id) && traceable(selected) && params.get('host') === hostId
      && selected.observation.observation_id === params.get('observation')
      && selected.observation.sweep_id === params.get('sweep')
        ? <InterfaceRecord key={JSON.stringify([selected.object_id, selected.observation.observation_id])}
            hostId={hostId} row={selected} inventoryKnown={known} />
        : <p role="status">The selected interface or observation is missing, changed or ambiguous. Select the stored record again.</p>
    ) : null}
  </>;
}

function membership(row: NetworkInterface, known: boolean): string {
  if (!known || typeof row.observed_in_latest_sweep !== 'boolean') return 'inventory membership unknown';
  return row.observed_in_latest_sweep ? 'seen in latest inventory' : 'not seen in latest inventory';
}

function InterfacePicker({ hostId, rows, duplicates, inventoryKnown }: {
  hostId: string; rows: NetworkInterfaceList['interfaces']; duplicates: Set<string>; inventoryKnown: boolean;
}): JSX.Element {
  return <>{rows.map((row, index) => (
    <div key={index} className={styles.trailRow}>
      <span><code>{row.name}</code> · <code>{row.object_id}</code> · {membership(row, inventoryKnown)}</span>
      {!duplicates.has(row.object_id) && traceable(row) ? <>
        <span className={styles.evidenceStamp}>{row.observation.provider} · {row.observation.freshness} · sweep <code>{row.observation.sweep_id}</code></span>
        <Link to={`?${new URLSearchParams({
          trail: 'host', host: hostId, object: row.object_id,
          observation: row.observation.observation_id, sweep: row.observation.sweep_id,
        })}`}>Trace interface {row.object_id}</Link>
      </> : <span>Missing or unsupported identity or observation.</span>}
    </div>
  ))}</>;
}

function InterfaceRecord({ hostId, row, inventoryKnown }: {
  hostId: string; row: NetworkInterface & { observation: Observation }; inventoryKnown: boolean;
}): JSX.Element {
  const { object_id: id, observation: obs } = row;
  const [params, setParams] = useSearchParams();
  const kind = params.get('kind') ?? '';
  const filter = ['runs', 'findings', 'changes'].includes(kind) ? kind : '';
  const intentId = filter === 'findings' ? params.get('intent') : null;
  function selectFilter(value: string, intent?: string) {
    const next = new URLSearchParams(params);
    next.set('kind', value);
    next.delete('trace');
    next.delete('preview');
    next.delete('change');
    if (intent) next.set('intent', intent);
    else next.delete('intent');
    setParams(next, { replace: true });
  }
  const provenance = useRecordRead(`trail:provenance:${id}`, signal => endpoints.interfaceProvenance(id, { signal }));
  const revisions = useRecordRead(`trail:history:${id}`, signal => endpoints.interfaceIntentHistory(id, { signal }));
  const assessment = provenance.data;
  const matched = assessment?.object_id === id && !!assessment.observation && sameObservation(assessment.observation, obs);
  const data = revisions.data;
  const history = data && scopedHistory(data, hostId, id) ? data : undefined;

  return <div className={styles.trailGrid}>
    <Plate className={styles.installation}>
      <PlateHead title="Interface record" />
      <PlateBody>
        <KeyValueList>
          <KeyValue label="Interface"><Link to={`/network/${encodeURIComponent(id)}`}>{row.name} · {id}</Link></KeyValue>
          <KeyValue label="Inventory">{membership(row, inventoryKnown)}</KeyValue>
          <KeyValue label="Observation"><code>{obs.observation_id}</code> · {obs.observed_at} · {obs.freshness}</KeyValue>
          <KeyValue label="Source">{obs.provider} v{obs.provider_version} · {obs.method} · sweep <code>{obs.sweep_id}</code></KeyValue>
          <KeyValue label="Coverage">{obs.fidelity} · {obs.gaps.length} gaps</KeyValue>
          <KeyValue label="Management">{row.management.state}</KeyValue>
        </KeyValueList>
        <h3 className={styles.section}>Ownership provenance</h3>
        <ReadState read={provenance} label="provenance" conflict={!!assessment && !matched} />
        {matched ? <>
          <p>{assessment.state} · {assessment.reason} · assessed {assessment.as_of}</p>
          {assessment.claims.map((claim, i) => <p key={i}>{claim.relation} · {claim.owner.provider} · {claim.confidence}</p>)}
          {assessment.sources.map((s, i) => <div className={styles.trailRow} key={i}>
            {s.provider} · {s.source} · {s.status}{s.gap ? ' · evidence gap' : ''} · {s.freshness ?? 'freshness unknown'} · {s.observed_at ?? 'time unknown'}
          </div>)}
          {!assessment.sources.length ? <p>No provider sources reported.</p> : null}
        </> : null}
        <h3 className={styles.section}>Intent history</h3>
        <ReadState read={revisions} label="intent history" conflict={!!data && !history} />
        {history ? <>
          <p>{history.count} retained versions · {history.active_intent_id ? 'active at read' : 'no active intent'}</p>
          {history.intents.map(intent => <div className={styles.trailRow} key={intent.intent_id}>
            <strong>v{intent.version} · <code>{intent.intent_id}</code> · {intent.origin}{intent.active ? ' · active' : ''}</strong>
            <span>{intent.created_at} · {intent.controlled_fields.map(f => `${f.field}: ${f.value}`).join(' · ')}</span>
            {intent.revision ? <span>Revision <code>{intent.revision.revision_id}</code> · host effect {intent.revision.host_effect}</span> : null}
            {intent.supersedes ? <span>Supersedes <code>{intent.supersedes}</code>
              {history.intents.some(i => i.intent_id === intent.supersedes) ? '' : ' · predecessor not loaded'}</span> : null}
            <span>Captured from <code>{intent.captured_from.observation_id}</code> · sweep <code>{intent.captured_from.sweep_id}</code>
              {sameObservation(intent.captured_from, obs) ? ' · selected observation' : ''}</span>
            <button type="button" className={styles.reRead} aria-pressed={intentId === intent.intent_id}
              onClick={() => selectFilter('findings', intentId === intent.intent_id ? undefined : intent.intent_id)}>
              Findings citing v{intent.version}
            </button>
          </div>)}
        </> : null}
      </PlateBody>
    </Plate>
    <RecordRail objectId={id} objectName={row.name} scope={{ hostId, objectId: id, history, filter, intentId, selectFilter }} />
  </div>;
}
