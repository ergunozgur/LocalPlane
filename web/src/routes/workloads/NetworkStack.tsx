import { useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { DockerContainer, DockerContainerList } from '@/api/types';
import { DataTable } from '@/components/primitives/DataTable';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Disclosure } from '@/components/semantic/Evidence';
import { Value } from '@/components/semantic/UnknownValue';
import { ResourceView } from '@/components/states/ResourceView';
import { Degraded, Loading } from '@/components/states/SurfaceState';
import { readableStackInventory, traceNetworkStack, type StackTrace } from '@/domain/container-networking-stack';
import { formatTimestamp } from '@/domain/format';
import { combine, useResource } from '@/hooks/useResource';
import styles from './NetworkStack.module.css';

export function NetworkStack({ subject, refreshing }: { subject: DockerContainer; refreshing: boolean }) {
  const { resource: host } = useResource('host', signal => endpoints.host({ signal }));
  const { resource: inventory } = useResource('containers', signal => endpoints.containers({ signal }));
  return (
    <Plate aria-label="Network stack" className={styles.stack}>
      <PlateHead title="Network stack" level={3} meta="saved declarations · not verified sharing" />
      <ResourceView resource={combine(host, inventory)} what="stored host or Docker inventory"
        loadingLabel="Reading stored host and Docker inventory…">
        {([host, list], meta) => {
          if (refreshing || meta.refreshing) return <Loading label="Rechecking stored records…" />;
          if (typeof host?.host_id !== 'string' || !readableStackInventory(list)) {
            return <Degraded title="Unreadable host or inventory records">Network dependencies unknown.</Degraded>;
          }
          return <Trace subject={subject} list={list} hostId={host.host_id} />;
        }}
      </ResourceView>
    </Plate>
  );
}

function Trace({ subject, list, hostId }: { subject: DockerContainer; list: DockerContainerList; hostId: string }) {
  const sweep = list.last_sweep;
  const trace = traceNetworkStack(subject, list, hostId);
  const matched = 'blocked' in trace || trace.warning ? 0 : trace.consumers.filter(r => !r.problem).length;
  return <>
    <PlateBody>
      <KeyValueList>
        <KeyValue label="Inventory host"><Value value={list.host_id} mono /></KeyValue>
        {sweep && <KeyValue label="Latest sweep">
          <Value value={sweep.status} /> · <Value value={sweep.freshness} /> · <Value value={formatTimestamp(sweep.completed_at)} />
        </KeyValue>}
      </KeyValueList>
      <Disclosure summary="Source and inventory IDs">
        <KeyValueList>
          <KeyValue label="Selected host"><Value value={hostId} mono /></KeyValue>
          <KeyValue label="Latest sweep"><Value value={sweep?.sweep_id} mono /></KeyValue>
          <KeyValue label="Completed"><Value value={sweep?.completed_at} mono /></KeyValue>
          <KeyValue label="Stored rows">{list.containers.length}</KeyValue>
        </KeyValueList>
        <RecordFacts container={subject} />
      </Disclosure>
      {'blocked' in trace
        ? <Degraded title={trace.blocked}>Target and consumers unresolved. Check the inventory in <Link to="/workloads">Workloads</Link> and reopen this object.</Degraded>
        : <>
          {trace.warning && <Degraded title={trace.warning}>Check the latest inventory in <Link to="/workloads">Workloads</Link>.</Degraded>}
          {trace.stop && <Degraded title={trace.stop} tone="unknown" />}
          <KeyValueList>
            <KeyValue label="Target records">{trace.targets.length || (trace.stop || subject.network_mode?.startsWith('container:') ? 'Unresolved' : 'No container target declared')}</KeyValue>
            <KeyValue label="Direct consumers">
              Full-ID references: {matched} matched · {trace.consumers.length - matched} unresolved
              {trace.unclassified > 0 && <> · {trace.unclassified} other records uncertain or not attributable</>}
            </KeyValue>
          </KeyValueList>
          {trace.consumers.length > 0 && <JoinContext container={subject} />}
        </>}
    </PlateBody>
    {!('blocked' in trace) && <StackRows trace={trace} />}
  </>;
}

function RecordFacts({ container: c }: { container: DockerContainer }) {
  return <KeyValueList>
    <KeyValue label="Docker ID"><Value value={c.container_id} mono /></KeyValue>
    <KeyValue label="Object"><Value value={c.object_id} mono /></KeyValue>
    <KeyValue label="Mode"><Value value={c.network_mode} mono /></KeyValue>
    <KeyValue label="Observation"><Value value={c.observation?.observation_id} mono /></KeyValue>
    <KeyValue label="Sweep"><Value value={c.observation?.sweep_id} mono /></KeyValue>
    <KeyValue label="Observed at"><Value value={c.observation?.observed_at} mono /></KeyValue>
  </KeyValueList>;
}

function JoinContext({ container: { runtime } }: { container: DockerContainer }) {
  const restarting = runtime.restarting === true || runtime.state === 'restarting';
  const stopped = runtime.running === false || ['exited', 'dead', 'created', 'stopped'].includes(runtime.state ?? '');
  if (!restarting && !stopped) return null;
  return <div className={styles.caution}>
    {restarting ? 'Restarting' : 'Not running'} at observation. Docker rejects a new join in that state.
  </div>;
}

function StackRows({ trace }: { trace: StackTrace }) {
  const [limit, setLimit] = useState(40);
  const total = trace.targets.length + trace.consumers.length;
  if (!total) return null;
  const rows = [...trace.targets, ...trace.consumers].slice(0, limit).map((row, index) => ({
    ...row, index, target: index < trace.targets.length,
  }));
  return <>
    <DataTable
      caption="Network stack references by full Docker ID"
      rows={rows}
      rowKey={row => `${row.container.object_id}:${row.index}`}
      columns={[
        { key: 'relation', header: 'Reference', render: ({ index, target, container: c, problem }) => {
          const label = <>{c.name} <span className="mono">{c.container_id.slice(0, 12)}</span></>;
          return <>
            <div className={styles.meta}>{target ? `Target ${index + 1}` : 'Consumer'}</div>
            {problem || trace.warning ? label :
              <Link to={`/workloads/${encodeURIComponent(c.object_id)}?tab=networking`}>{label}</Link>}
            <Disclosure summary="Mode and IDs"><RecordFacts container={c} /></Disclosure>
          </>;
        } },
        { key: 'state', header: 'Recorded state', render: ({ container: c, problem, target }) => <>
          <Value value={c.runtime.state} mono /> · <Value value={c.observation?.freshness} />
          <div className={styles.meta}><Value value={formatTimestamp(c.observation?.observed_at)} reason="Observation time unknown" /></div>
          {problem && <div className={styles.caution}>{problem} · unresolved</div>}
          {target && <JoinContext container={c} />}
        </> },
      ]}
    />
    {total > limit && <PlateBody>
      Showing {limit} of {total} records.{' '}
      <button type="button" className="btn" onClick={() => setLimit(limit + 40)}>Show more references</button>
    </PlateBody>}
  </>;
}
