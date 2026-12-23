import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { DockerContainerList } from '@/api/types';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Failed, Loading } from '@/components/states/SurfaceState';
import { IssueList } from '@/dashboard/widgets/shared';
import { reportedMountAccess } from '@/domain/container-mounts';
import { inventoryMembership, membershipCounts } from '@/domain/inventory';
import { displayPath } from '@/domain/storage';
import type { ResourceHandle } from '@/hooks/useResource';
import styles from './Storage.module.css';
import local from './DockerConsumers.module.css';

const pageSize = 25;

export function DockerConsumers({ resource, refresh }: ResourceHandle<DockerContainerList>) {
  if (resource.status === 'idle') return null;
  const pending = resource.status === 'loading' || (resource.status === 'success' && resource.refreshing);
  return <Plate aria-label="Possible Docker consumers" className={local.panel}>
    <PlateHead title="Possible Docker consumers" meta="stored records only">
      <button className="btn sm" disabled={pending} onClick={refresh}>Reload stored records</button>
    </PlateHead>
    {resource.status === 'failed' ? <Failed error={resource.error} what="Docker inventory" />
      : resource.status === 'success' && !resource.refreshing
        ? <MountRecords data={resource.data} fetchedAt={resource.fetchedAt} />
        : <Loading label="Reading stored Docker records…" />}
  </Plate>;
}

function MountRecords({ data, fetchedAt }: { data: DockerContainerList; fetchedAt: Date }) {
  const [query, setQuery] = useState('');
  const [exact, setExact] = useState(false);
  const [type, setType] = useState('');
  const [start, setStart] = useState(0);
  const { last_sweep: sweep, containers } = data;
  const counts = membershipCounts(containers);
  const withoutMounts = containers.filter(container => !container.mounts.length);
  const incomplete = containers.filter(({ observation }) => !observation || observation.fidelity !== 'complete' || observation.gaps.length);
  // Keep duplicate reports, even with identical source and destination. Indices
  // and filters belong only to this response; reloading unmounts the table.
  const rows = containers.flatMap(container => container.mounts.map((mount, index) => ({ container, mount, index })));
  const matches = rows.filter(({ container, mount }) => {
    const category = ['bind', 'volume', 'tmpfs'].includes(mount.type ?? '') ? mount.type : 'other';
    if (type && type !== category) return false;
    if (!query) return true;
    if (exact) return !!mount.source && displayPath(mount.source) === query;
    return [container.name, container.object_id, container.container_id, mount.name, mount.source,
      mount.destination, mount.driver, mount.type].some(value => value && displayPath(value).includes(query));
  });
  const end = Math.min(start + pageSize, matches.length);
  return <>
    <PlateBody className={local.context ?? ''}>
      <div><strong>Host <bdi className="mono">{data.host_id}</bdi></strong> · Stored containers: {containers.length} · {counts.latestSighted} seen in latest inventory · {counts.retainedNotSeen} retained, not seen · {counts.membershipUnknown} membership unknown</div>
      {sweep ? <>
        <div>Latest inventory: <strong>{sweep.status} · {sweep.freshness}</strong> · completed {sweep.completed_at} · {sweep.object_count} recorded</div>
        <IssueList issues={sweep.issues} label="Inventory issues" />
      </> : <strong>No Docker inventory sweep recorded.</strong>}
      {(withoutMounts.length > 0 || incomplete.length > 0) && <div>
        Containers without mount records: {withoutMounts.length} · Incomplete or missing observations: {incomplete.length}
      </div>}
      <div className="dim">Records read at {fetchedAt.toISOString()}. Freshness is as of that read, not live. Not seen does not mean removed. Workload links open the latest stored record, which may have changed.</div>
      <div>Bind sources refer to the Docker daemon host. Bind and volume backing may be local or remote; tmpfs is memory-backed.
        Matching text does not prove a filesystem link or current use. Aliases may share storage. No bytes attributed.</div>
      {!rows.length ? <strong>No stored mount records returned. This does not rule out storage use.</strong> : <>
        <div className={styles.controls}>
          <label>Match
            <select className="inp" value={exact ? 'source' : 'text'} onChange={event => { setExact(event.target.value === 'source'); setStart(0); }}>
              <option value="text">Contains text</option><option value="source">Exact source</option>
            </select>
          </label>
          <label>{exact ? 'Exact daemon source' : 'Container, path, volume or driver'}
            <input className="inp" value={query} placeholder="All records" onChange={event => { setQuery(event.target.value); setStart(0); }} />
          </label>
          <label>Mount type
            <select className="inp" value={type} onChange={event => { setType(event.target.value); setStart(0); }}>
              <option value="">All types</option><option>bind</option><option>volume</option><option>tmpfs</option>
              <option value="other">Other / unknown</option>
            </select>
          </label>
          <button className="btn sm" onClick={() => { setQuery(''); setExact(false); setType(''); setStart(0); }}>Clear filters</button>
        </div>
        <div className="dim">Case-sensitive, as displayed. Backslashes and control characters are escaped.</div>
        <div className={local.pages}>
          <span role="status">{matches.length ? `Matching mounts: ${start + 1}–${end} of ${matches.length}` : 'No matches'} · Reported mounts: {rows.length}</span>
          {matches.length > pageSize && <>
            <button className="btn sm" disabled={!start} onClick={() => setStart(start - pageSize)}>Previous</button>
            <button className="btn sm" disabled={end === matches.length} onClick={() => setStart(end)}>Next</button>
          </>}
        </div>
      </>}
    </PlateBody>
    {matches.length > 0 && <div className={styles.tableWrap} role="region" aria-label="Reported mounts" tabIndex={0}>
      <table className={`${styles.table} ${local.table}`} aria-label="Docker mount records">
        <thead><tr><th>Container / Mounts</th><th>Type / access</th><th>Daemon source / volume</th><th>Destination</th><th>Stored evidence</th></tr></thead>
        <tbody>{matches.slice(start, end).map(({ container, mount, index }) => {
          const obs = container.observation;
          return <tr key={`${container.object_id}:${index}`}>
            <td>
              <Link to={`/workloads/${encodeURIComponent(container.object_id)}?tab=mounts`}>
                <bdi>{displayPath(container.name)}</bdi> · {container.short_id}
              </Link>
              <span className={styles.sub}>Reported state: {container.runtime.state ?? 'unknown'}</span>
              <details><summary>Identity</summary>
                <div className="mono">{container.object_id}</div>
                <div className="mono">{container.container_id}</div>
                <div>Observation: {obs?.observation_id ?? 'unknown'}</div>
              </details>
            </td>
            <td>{mount.type ? displayPath(mount.type) : 'Unknown type'}
              <div>{reportedMountAccess(mount) ?? 'Access unknown'}</div>
              {mount.driver && <span className={styles.sub}>Driver: {displayPath(mount.driver)}</span>}
            </td>
            <td><bdi className={styles.path}>{mount.source ? displayPath(mount.source) : 'Not reported'}</bdi>
              {mount.name && <span className={styles.sub}>Name: <bdi>{displayPath(mount.name)}</bdi></span>}
            </td>
            <td><bdi className={styles.path}>{mount.destination ? displayPath(mount.destination) : 'Not reported'}</bdi>
              <span className={styles.sub}>Mount #{index + 1} in record</span>
            </td>
            <td>{container.observed_in_latest_sweep === false && 'Retained · '}{inventoryMembership(container.observed_in_latest_sweep).label}
              {obs ? <>
                <div>{obs.freshness} · {obs.fidelity}</div>
                <span className={styles.sub}>{obs.observed_at}</span>
                {obs.gaps.length > 0 && <details><summary>Gaps ({obs.gaps.length})</summary>{obs.gaps.join(', ')}</details>}
              </> : <div>Observation unknown</div>}
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </>;
}
