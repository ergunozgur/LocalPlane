import { useEffect, useRef, useState } from 'react';
import { endpoints } from '@/api/endpoints';
import type { BindCapacity, StorageCounters, StorageMount, StorageObservation } from '@/api/types';
import { useResource, type Resource } from '@/hooks/useResource';
import { ResourceView } from '@/components/states/ResourceView';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { PageHeader } from '../PageHeader';
import styles from './Storage.module.css';
import { availability, byPressure, displayPath, size } from '@/domain/storage';
import { useStorageTransfer } from './StorageTransfer';
import { DockerConsumers } from './DockerConsumers';
import { SnapshotInspector } from './SnapshotInspector';

function CounterDetail({ title, counters, bytes }: { title: string; counters: StorageCounters | null; bytes?: boolean }): JSX.Element {
  return <section><h3>{title}</h3>{counters ? <dl className={styles.facts}>
    {(['total', 'used', 'free', 'available', 'reserved'] as const).map((name) => <div key={name}>
      <dt>{name}</dt><dd title={counters[name]}>{bytes ? size(counters[name]) : BigInt(counters[name]).toLocaleString()}
        <span className={styles.sub}>{counters[name]} {bytes ? 'bytes' : 'inodes'}</span></dd>
    </div>)}
  </dl> : <p className="dim">Unknown — no supported counters.</p>}</section>;
}

export function MountDetail({ mount }: { mount: StorageMount | BindCapacity }): JSX.Element {
  const sampled = 'sample_mountpoint' in mount;
  return <Plate aria-label="Selected mount evidence"><PlateHead title={<span className={styles.path}>{displayPath(sampled ? mount.sample_mountpoint : mount.mountpoint)}</span>} meta={mount.filesystem} />
    <PlateBody>
      {!sampled && <p>{mount.reason}</p>}
      <dl className={styles.facts}>
        {sampled ? <div><dt>Agent mount ID</dt><dd>{mount.sample_mount_id}</dd></div> : <>
        <div><dt>Mount / parent ID</dt><dd>{mount.mount_id} / {mount.parent_id}</dd></div>
        <div><dt>Filesystem root</dt><dd className={styles.path}>{displayPath(mount.root)}</dd></div>
        <div><dt>Access</dt><dd>{mount.read_only ? 'Read-only mount' : 'Read-write mount'} · no write authority implied</dd></div>
        </>}
        <div><dt>Kernel device</dt><dd>{mount.device} (major:minor)</dd></div>
        {!sampled && <div><dt>Immediate backing</dt><dd>{mount.backing_name ?? 'Unknown'}<span className={styles.sub}>{mount.backing_reason}</span></dd></div>}
      </dl>
      <CounterDetail title="Bytes" counters={mount.bytes} bytes />
      <p className="note">Used = total − free. Available excludes reserved space. Reserved = free − available. These counters describe the filesystem, not a directory.</p>
      <CounterDetail title="Inodes" counters={mount.inodes} />
      {!sampled && <p className="note">{mount.inode_reason}</p>}
    </PlateBody>
  </Plate>;
}

const SYSTEM_FILESYSTEMS = new Set([
  'autofs', 'binfmt_misc', 'bpf', 'cgroup', 'cgroup2', 'configfs', 'debugfs', 'devpts', 'devtmpfs',
  'efivarfs', 'fusectl', 'hugetlbfs', 'mqueue', 'nsfs', 'proc', 'pstore', 'rpc_pipefs', 'securityfs',
  'sysfs', 'tmpfs', 'tracefs',
]);

/** Presentation grouping only; it does not make a mount healthy or identify a device. */
function isSystemVirtual(mount: StorageMount): boolean {
  return SYSTEM_FILESYSTEMS.has(mount.filesystem.toLowerCase());
}

function matchesQuery(mount: StorageMount, query: string): boolean {
  const evidence = [
    displayPath(mount.mountpoint), mount.filesystem, mount.device, mount.status, mount.reason,
    mount.backing_name ?? '', mount.backing_reason,
  ].join(' ').toLowerCase();
  return evidence.includes(query.toLowerCase());
}

export function Capacity({ counters, bytes }: { counters: StorageCounters | null; bytes?: boolean }): JSX.Element {
  if (!counters) return <span className="dim">Unknown</span>;
  return <span title={`${counters.available} ${bytes ? 'bytes' : 'inodes'} available`}>
    {bytes ? size(counters.available) : BigInt(counters.available).toLocaleString()} available
    <span className={styles.sub}>{availability(counters)}</span>
    {counters.total !== '0' && counters.available === '0' && <strong className={styles.exhausted}>No usable {bytes ? 'bytes' : 'inodes'}</strong>}
  </span>;
}

export function ObservationCoverage({ data, refreshing }: { data: StorageObservation; refreshing: boolean }) {
  const sampled = data.mounts.filter((m) => m.status === 'observed').length;
  const hasRows = data.mounts.length > 0;
  const coverage = hasRows ? `${sampled} / ${data.mounts.length} listed mounts sampled`
    : data.status === 'complete' ? 'No mounts listed in the agent namespace' : 'Mount count unknown';
  return <div className={styles.coverage} role="status">
    <strong>{refreshing ? 'Refreshing — previous observation, not current' : `${data.status} observation`}</strong>
    <span>{coverage} · {data.reason}</span>
    {!refreshing && !hasRows && data.status !== 'complete' &&
      <span>Wait, then choose <strong>Refresh filesystems</strong> to try again.</span>}
    <span>Observation time {data.observed_at} · namespace {data.namespace ?? 'unknown'}</span>
  </div>;
}

/** Keep one earlier response for context, never as a selectable or transferable result. */
export function EarlierObservation({ resource, initial }: {
  resource: Resource<StorageObservation>;
  initial?: StorageObservation | undefined;
}) {
  const [earlier, setEarlier] = useState(initial);
  const latest = resource.status === 'success' && !resource.refreshing ? resource.data : null;
  const refused = resource.status === 'failed' && (resource.error.status === 401 || resource.error.status === 403);
  const unavailable = latest?.status === 'busy' || latest?.status === 'unavailable';
  useEffect(() => {
    if (refused) setEarlier(undefined);
    else if (latest && !unavailable) setEarlier(latest);
  }, [latest, refused, unavailable]);

  if (!earlier || refused || (!unavailable && resource.status !== 'failed')) return null;
  return <EarlierMounts earlier={earlier} />;
}

function EarlierMounts({ earlier }: { earlier: StorageObservation }) {
  const [open, setOpen] = useState(false);
  return <details className={styles.bounds} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Earlier observation · {earlier.observed_at} · not current</summary>
    <p>{earlier.status} · {earlier.reason} · namespace {earlier.namespace ?? 'unknown'} · {earlier.observation_id}</p>
    {open && <dl className={styles.facts}>
      {earlier.mounts.map(row => <div key={row.mount_id}>
        <dt className={styles.path}>#{row.mount_id} · {displayPath(row.mountpoint)}</dt>
        <dd>{row.filesystem} · {row.device} · root <bdi className="mono">{displayPath(row.root)}</bdi>
          {row.status === 'observed' ? <>
            <div>Bytes: <Capacity counters={row.bytes} bytes /></div>
            <div>Inodes: <Capacity counters={row.inodes} />{!row.inodes && ` · ${row.inode_reason}`}</div>
          </> : <div>{row.status} · {row.reason}</div>}
        </dd>
      </div>)}
    </dl>}
  </details>;
}

function Observation({ data, refreshing, initial = null }: {
  data: StorageObservation;
  refreshing: boolean;
  initial?: StorageMount | null;
}): JSX.Element {
  const [selected, setSelected] = useState(initial);
  const [sort, setSort] = useState<'bytes' | 'inodes'>('bytes');
  const [query, setQuery] = useState('');
  const mounts = data.mounts.filter((mount) => matchesQuery(mount, query));
  const capacityMounts = mounts.filter((mount) => mount.status === 'observed' && (mount.bytes || mount.inodes)).sort(byPressure(sort));
  const systemMounts = mounts.filter((mount) => mount.status !== 'observed' && isSystemVirtual(mount)).sort(byPressure(sort));
  const unresolvedMounts = mounts.filter((mount) => mount.status !== 'observed' && !isSystemVirtual(mount)).sort(byPressure(sort));
  const mount = !refreshing && selected && data.mounts.includes(selected) ? selected : null;
  function mountCell(row: StorageMount) {
    return <td className={styles.mountCell}>
      <button className="btn sm" disabled={refreshing} aria-pressed={row === mount}
        onClick={() => setSelected(row)}>{displayPath(row.mountpoint)}</button>
      <span className={styles.sub}>#{row.mount_id} · {row.filesystem} · {row.device}{row.read_only ? ' · read-only' : ''}</span>
    </td>;
  }
  return <>
    <ObservationCoverage data={data} refreshing={refreshing} />
    {data.mounts.length > 0 && <div className={styles.grid}>
      <Plate aria-label="Mounted filesystems"><PlateHead title="Filesystems" meta="capacity and inode pressure first" />
        <PlateBody><div className={styles.controls}>
          <label>Filter mounts <input className="inp" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
          <label>Order by <select className="inp" value={sort} onChange={(e) => setSort(e.target.value as 'bytes' | 'inodes')}>
            <option value="bytes">Available byte percentage</option><option value="inodes">Available inode percentage</option>
          </select></label>
        </div></PlateBody>
        {capacityMounts.length > 0 && <div className={styles.tableWrap}><table className={`${styles.table} ${styles.mountTable}`}>
          <thead><tr><th>Mount / type</th><th>Total</th><th>Used</th><th>Available</th><th>Inode pressure</th><th>Immediate backing</th></tr></thead>
          <tbody>{capacityMounts.map((row) => <tr key={row.mount_id}>
            {mountCell(row)}
            <td>{size(row.bytes?.total)}</td>
            <td>{size(row.bytes?.used)}</td>
            <td><Capacity counters={row.bytes} bytes /></td>
            <td><Capacity counters={row.inodes} /></td>
            <td>{row.backing_name ?? 'Unknown'}<span className={styles.sub}>{row.device} (major:minor)</span></td>
          </tr>)}</tbody>
        </table></div>}
        {systemMounts.length > 0 && <details className={styles.mountGroup} open={query.length > 0 || (mount !== null && systemMounts.includes(mount))}>
          <summary>System and virtual mounts <span>{systemMounts.length} rows · presentation grouping only</span></summary>
          <div className={styles.tableWrap}><table className={`${styles.table} ${styles.mountTable}`}>
            <thead><tr><th>Mount / type</th><th>Status</th><th>Reason</th><th>Immediate backing</th></tr></thead>
            <tbody>{systemMounts.map((row) => <tr key={row.mount_id}>{mountCell(row)}<td>{row.status}</td><td>{row.reason}</td><td>{row.backing_name ?? 'Unknown'}<span className={styles.sub}>{row.backing_reason}</span></td></tr>)}</tbody>
          </table></div>
        </details>}
        {unresolvedMounts.length > 0 && <section className={styles.mountGroup} aria-label="Other unsupported or unresolved mounts">
          <h3>Other unsupported or unresolved mounts <span>{unresolvedMounts.length} rows</span></h3>
          <p>These rows are separate from system and virtual mounts. Their classification does not state health.</p>
          <div className={styles.tableWrap}><table className={`${styles.table} ${styles.mountTable}`}>
            <thead><tr><th>Mount / type</th><th>Status</th><th>Reason</th><th>Immediate backing</th></tr></thead>
            <tbody>{unresolvedMounts.map((row) => <tr key={row.mount_id}>{mountCell(row)}<td>{row.status}</td><td>{row.reason}</td><td>{row.backing_name ?? 'Unknown'}<span className={styles.sub}>{row.backing_reason}</span></td></tr>)}</tbody>
          </table></div>
        </section>}
        {!mounts.length && <PlateBody>No mounts match this filter.</PlateBody>}
        <PlateBody><p className="note">Capacity rows show only observed mounts with counters. Immediate backing is supplied per observed mount; it is not a whole-disk inventory or topology. Bind mounts can share counters: there is no summed host total.</p></PlateBody>
      </Plate>
      {mount ? <MountDetail mount={mount} /> : <Plate><PlateHead title="Mount evidence" /><PlateBody>
        <p>{refreshing ? 'Selection is unavailable during refresh.' : 'Select a mount to inspect its bytes, inodes and backing device.'}</p>
        <p className="note">Selection is scoped to this observation and resets on every new response. Mount IDs and paths are not durable filesystem identities.</p>
      </PlateBody></Plate>}
    </div>}
    <details className={styles.bounds}><summary>Provenance and collection limits</summary>
      <p>Linux mountinfo → pinned descriptor / fdinfo mount ID and device → fstatvfs. Immediate block backing uses the sysfs major:minor join. Observation {data.observation_id}.</p>
      <p>Paths escape backslashes and control characters for readable, distinct evidence.</p>
      <p>At most {data.mount_limit} mount rows; {data.metadata_limit_bytes} metadata bytes per mount table; {data.response_limit_bytes} response bytes; {data.work_limit_ms} ms per mount work; {data.collection_limit_ms} ms total collection wait.</p>
      <p>Mount paths are limited to 4096 characters and 64 components. Descriptor metadata is limited to 4096 bytes; the sysfs device-number read to 64 bytes.</p>
      <p>The work limit restarts at each signal that a sample is starting. The overall limit never restarts. A timeout does not identify a slow mount or its cause. A new read cannot start until the previous collector exits and is reaped.</p>
      <p>Only ext4/xfs and supported ancestors are sampled. Remote, FUSE, autofs and other filesystems remain unsupported. Namespace changes can invalidate evidence; this is not a namespace freeze or guaranteed kernel-I/O cancellation.</p>
      <p>No contents, directory scans, cleanup, SMART, backups, health, causes or growth are measured. These counters are a point-in-time observation in the agent namespace, not necessarily the host namespace.</p>
    </details>
  </>;
}

export function Storage(): JSX.Element {
  const transfer = useStorageTransfer();
  const [fromHome, setFromHome] = useState(transfer?.pending ?? null);
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => { notice.current?.focus(); }, []);
  const { resource, refresh } = useResource('storage-filesystems', (signal) => endpoints.filesystems({ signal }), { kind: 'consent' });
  const [showConsumers, setShowConsumers] = useState(false);
  const [inspect, setInspect] = useState(false);
  const containers = useResource('storage-containers', (signal) => endpoints.containers({ signal }), { kind: 'consent' });
  // Keep the two refusal signals independent, including a lost response body.
  const refusals = [resource, containers.resource].map(read => read.status === 'failed' &&
    (read.error.status === 401 || read.error.status === 403) ? read.error.status : null);
  return <>
    <PageHeader title="Storage" annotation="Find possible consumers in stored mount records. Filesystem pressure needs a separate sample.">
      <button className="btn" aria-expanded={showConsumers} onClick={() => {
        if (containers.resource.status === 'idle') containers.refresh();
        setShowConsumers(!showConsumers);
      }}>{showConsumers ? 'Hide Docker consumers' : 'Find Docker consumers'}</button>
      <button className="btn" onClick={() => { setFromHome(null); refresh(); }} disabled={resource.status === 'loading' || (resource.status === 'success' && resource.refreshing)}>
        {resource.status === 'idle' && !fromHome ? 'Observe filesystems' : 'Refresh filesystems'}
      </button>
      <button className="btn" aria-expanded={inspect} onClick={() => setInspect(!inspect)}>
        {inspect ? 'Close and clear snapshots' : 'Inspect backup snapshots'}
      </button>
    </PageHeader>
    {inspect && (refusals.includes(401)
      ? <p role="alert">Snapshot inspection cleared. Storage reported a session refusal. Sign in again.</p>
      : <SnapshotInspector key={refusals.join(':')} />)}
    <div hidden={!showConsumers}><DockerConsumers {...containers} /></div>
    <ResourceView
      resource={resource}
      what="filesystem observation"
      loadingLabel="Reading mounted filesystem evidence…"
      idle={fromHome ? <>
        <p tabIndex={-1} ref={notice}>Observation from Home · no new read</p>
        <Observation data={fromHome.data} initial={fromHome.selected} refreshing={false} />
      </> :
        <p className="note">
          Storage evidence is not collected automatically. Choose <strong>Observe filesystems</strong> to read capacity and backing evidence once.
        </p>
      }
    >
      {(data, meta) => <Observation key={data.observation_id} data={data} refreshing={meta.refreshing} />}
    </ResourceView>
    <EarlierObservation resource={resource} initial={fromHome?.data} />
  </>;
}
