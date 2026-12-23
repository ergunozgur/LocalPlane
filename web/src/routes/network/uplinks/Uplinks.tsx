import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { NetworkInterfaceList, RouteResult } from '@/api/types';
import { Counter, Tag } from '@/components/primitives/Chip';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { ResourceView } from '@/components/states/ResourceView';
import { inventoryMembership } from '@/domain/inventory';
import { useResource } from '@/hooks/useResource';
import styles from '../ConnectivityPanel.module.css';
import { accessLost } from '../useConnectivity';
import { exactSource } from '../interfaceRecords';
import { connectivityLink, currentRecord, inventoryDeadline } from './evidence';
import { InstalledDefaults } from './InstalledDefaults';
import { MetricTables } from './MetricTables';
import { Destination } from './Destination';
import { useStoredRoutes } from './useStoredRoutes';
import { UplinkTable } from './UplinkTable';
import { FailoverReplay } from './FailoverReplay';
import local from './Uplinks.module.css';

function PathLine({ result }: { result: RouteResult | null }) {
  return <div className={local.path}>
    <span className="label">Host lookup</span> →
    {!result ? 'No verified result · check a destination below' : <>
      <b>{result.destination}</b> →
      {result.status === 'selected' ? <>
        <b>{result.egress_interface ?? `ifindex ${result.egress_ifindex}`}</b>
        {!result.egress_object_id ? '(identity unknown)' : null}
        · gateway <Value value={result.gateway} /> · metric <Value value={result.metric} />
      </> : result.status === 'no_route' ? 'No route' : 'Prohibited'}
      · {result.observed_at}
    </>}
    <span>Internet not tested</span>
  </div>;
}

export function Uplinks({ list, fetchedAt, blocked }: { list: NetworkInterfaceList; fetchedAt: Date; blocked: boolean }) {
  const [params, setParams] = useSearchParams();
  const source = exactSource(list, params);
  const choose = (value: string) => setParams({ view: 'uplinks', source: value }, { replace: true });
  const current = source && !blocked && currentRecord(list, source);
  const sweep = list.last_sweep;
  const { resource: management, refresh } = useResource('management-path', signal => endpoints.managementPath({ signal }));
  const path = management.status === 'success' && management.data.host_id === list.host_id ? management.data : null;
  const ttl = path?.evidence_ttl_seconds ?? 0;
  const deadline = (objectId: string) => inventoryDeadline(list, objectId, fetchedAt, ttl);
  const [accessRevision, setAccessRevision] = useState(0);
  const [result, setResult] = useState<RouteResult | null>(null);
  const refused = management.status === 'failed' && accessLost(management.error);
  const stored = useStoredRoutes(source?.object_id, list, accessRevision);
  const reading = stored.resource.status === 'loading' || (stored.resource.status === 'success' && stored.resource.refreshing);
  const egress = result?.status === 'selected' ? result.egress_object_id : null;
  const managementId = path?.state === 'confirmed' ? path.object_id : null;
  const names = new Map<string, number>();
  for (const { name } of list.interfaces) names.set(name, (names.get(name) ?? 0) + 1);

  return <div className={local.grid}>
    <Plate lead>
      <PlateHead title="Uplinks" meta="Stored interfaces · roles at assessment or lookup"
        chips={<Counter count={list.interfaces.length} word="records" />} asOf={fetchedAt.toLocaleTimeString()} />
      <PathLine result={result} />
      <UplinkTable caption="Uplink interfaces" rows={list.interfaces} rowKey={item => item.object_id}
        emptyState={<PlateBody>No stored interface records. Use Observe network to check inventory.</PlateBody>}
        columns={[
          { key: 'name', header: 'Interface', render: item =>
            <Link aria-label={`Overview of ${item.name} · ${item.object_id}`} className="mono"
              to={`/network/${encodeURIComponent(item.object_id)}`}>{item.name}
              {names.get(item.name)! > 1 ? <span className={local.identity}>{item.object_id}</span> : null}
            </Link> },
          { key: 'kind', header: 'Type', render: item => <Value value={item.interface_kind} mono /> },
          { key: 'state', header: 'Link state', render: item => <Tag>{item.link?.operstate ?? 'unknown'}</Tag> },
          { key: 'inventory', header: 'Inventory at read', render: item => <>
            {inventoryMembership(item.observed_in_latest_sweep).label} · {item.observation?.freshness ?? 'unknown'}
            <span className={local.time}>{item.observation && item.observation.freshness !== 'never_observed'
              ? item.observation.observed_at : 'Time unknown'}</span>
          </> },
          { key: 'role', header: 'Path role', render: item => {
            const roles = [managementId === item.object_id && 'Management', egress === item.object_id && 'Lookup egress'];
            return roles.filter(Boolean).join(' · ') || 'Unknown';
          } },
          { key: 'metric', header: 'Lookup metric', align: 'right', render: item =>
            <Value value={egress === item.object_id ? result?.metric : null} mono /> },
          { key: 'actions', header: 'Actions', render: item => <div className={local.actions}>
            <button type="button" className={local.button} aria-current={item === source}
              disabled={item === source && reading}
              aria-label={`${item === source ? 'Re-read' : 'Read'} routes from ${item.name} · ${item.object_id}`}
              onClick={() => item === source ? stored.refresh() : choose(item.object_id)}>{item === source ? 'Re-read' : 'Read routes'}</button>
            <Link to={connectivityLink(item.object_id)} aria-label={`Open ${item.name} · Connectivity · ${item.object_id}`}>Connectivity</Link>
          </div> },
        ]} />
      {list.interfaces.length ? <div className={local.source}>
        <label className={styles.field}>Read stored routes from
          <select value={source?.object_id ?? ''} onChange={event => choose(event.target.value)}>
            <option value="" disabled>Choose an interface observation</option>
            {list.interfaces.map(item => <option key={item.object_id} value={item.object_id}>
              {item.name} · {item.interface_kind} · {item.object_id} · {inventoryMembership(item.observed_in_latest_sweep).label}
            </option>)}
          </select>
        </label>
        {source ? <button type="button" className={local.button} onClick={stored.refresh} disabled={reading}>Re-read stored routes</button> : null}
      </div> : null}
      {!source && params.has('source') ? <div className={local.caution}>The selected record is ambiguous or no longer listed. Choose another observation.</div> : null}
      {source ? <MetricTables stored={stored} list={list} blocked={blocked || refused} /> : null}
      <PlateFoot label="inventory" source={sweep ? `${sweep.status} · ${sweep.freshness} at read · ${sweep.completed_at}` : 'not observed'}>
        <span className={local.foot}>— unknown. Routes and rules are a separate namespace snapshot. Capture it in Connectivity → Observe connectivity.</span>
      </PlateFoot>
    </Plate>
    <FailoverReplay key={accessRevision} list={list} initialId={source?.object_id}
      blocked={blocked || refused || (stored.resource.status === 'failed' && accessLost(stored.resource.error))} />
    <Plate className={local.backup}>
      <PlateHead title="Backup and management" meta="Operator connection" />
      <PlateBody tight>
        <ResourceView resource={management} what="management path">
          {(assessment, meta) => assessment.host_id !== list.host_id ? 'Management path unknown · host mismatch' : <>
            {meta.refreshing ? <p role="status">Re-reading assessment… Earlier result shown.</p> : null}
            <KeyValueList>
              <KeyValue label="Path at read"><Tag>{assessment.state}</Tag>{' '}
                {managementId ? <Link to={connectivityLink(managementId)}>{assessment.object_name ?? managementId}</Link> : null}
              </KeyValue>
              <KeyValue label="Reason"><code>{assessment.reason}</code></KeyValue>
              {assessment.missing_evidence.length ? <KeyValue label="Missing"><code>{assessment.missing_evidence.join(' · ')}</code></KeyValue> : null}
              <KeyValue label="Assessed"><code>{assessment.as_of}</code></KeyValue>
            </KeyValueList>
          </>}
        </ResourceView>
      </PlateBody>
      <PlateFoot><span className={local.foot}><strong>Backup usability unknown</strong> · Additional defaults do not prove failover or reachability.</span></PlateFoot>
    </Plate>
    <div className={local.destination}>
      {source && current && ttl > 0
        ? <Destination key={`${list.host_id}:${source.object_id}:${sweep?.sweep_id}`} id={source.object_id} list={list}
          deadline={deadline} onResult={setResult} onAccessLost={() => setAccessRevision(n => n + 1)} />
        : <Plate><PlateHead title="Destination check" meta="Host route · no packets sent" /><PlateBody>
          {!source ? 'Choose a current interface record for a passive host lookup. This does not bind the route to that interface.'
            : !current ? 'Inventory is changing, incomplete or stale, or the name or ifindex is not unique. Use Observe network before looking up a route.'
            : management.status === 'loading' ? 'Reading the observation lifetime…'
              : <>Observation lifetime unavailable. <button className={local.button} type="button" onClick={refresh}>Re-read assessment</button></>}
        </PlateBody></Plate>}
    </div>
    <InstalledDefaults stored={stored} />
  </div>;
}
