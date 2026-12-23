import { useEffect, useRef, useState } from 'react';
import { endpoints } from '@/api/endpoints';
import type { StorageMount, StorageObservation } from '@/api/types';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { ResourceView } from '@/components/states/ResourceView';
import { byPressure, displayPath } from '@/domain/storage';
import { useResource } from '@/hooks/useResource';
import { Capacity, EarlierObservation, MountDetail, ObservationCoverage } from '@/routes/storage/Storage';
import { useStorageTransfer } from '@/routes/storage/StorageTransfer';
import styles from './StorageWidget.module.css';

function gap(mount: StorageMount): string {
  if (mount.status !== 'observed') return `Bytes and inodes unknown · ${mount.status} · ${mount.reason}`;
  return [
    mount.bytes?.total === '0' && 'Byte ratio unknown: zero total.',
    !mount.inodes && `Inodes unknown: ${mount.inode_reason}`,
  ].filter(Boolean).join(' ');
}

function Pressure({ data, refreshing }: { data: StorageObservation; refreshing: boolean }) {
  const transfer = useStorageTransfer();
  const [selection, setSelection] = useState<StorageMount | null>(null);
  const selected = !refreshing && selection && data.mounts.includes(selection) ? selection : null;
  const origin = useRef<HTMLButtonElement | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (selected) back.current?.focus(); }, [selected]);

  function row(mount: StorageMount, metric?: 'bytes' | 'inodes') {
    return <li key={mount.mount_id}>
      <button type="button" className={styles.mount} disabled={refreshing} aria-pressed={selected === mount}
        onClick={(event) => {
          origin.current = event.currentTarget;
          if (selected === mount) back.current?.focus();
          setSelection(mount);
        }}>
        <bdi>{displayPath(mount.mountpoint)}</bdi>
        <span>#{mount.mount_id} · {mount.filesystem} · {mount.device}{mount.read_only ? ' · read-only' : ''}</span>
      </button>
      {metric ? <Capacity counters={mount[metric]} bytes={metric === 'bytes'} /> : <span>{gap(mount)}</span>}
    </li>;
  }

  function ranking(metric: 'bytes' | 'inodes') {
    const ranked = data.mounts.filter(m => m[metric] && m[metric].total !== '0').sort(byPressure(metric));
    const title = metric === 'bytes' ? 'Bytes' : 'Inodes';
    return <section aria-label={`${title} by availability`}>
      <h3>{title} <span>· {ranked.length} ranked</span></h3>
      {ranked.length === 0 ? <p>Availability unknown</p> :
        <ol>{ranked.slice(0, 3).map(m => row(m, metric))}</ol>}
      {ranked.length > 3 && <details>
        <summary>{ranked.length - 3} more by {metric}</summary>
        <ol start={4}>{ranked.slice(3).map(m => row(m, metric))}</ol>
      </details>}
    </section>;
  }

  const gaps = data.mounts.filter(gap);
  return <>
    <ObservationCoverage data={data} refreshing={refreshing} />
    {data.mounts.length > 0 && <>
      <p>Lowest available percentage first (available ÷ total). Bind mounts can share counters; rows are not additive.</p>
      <div className={styles.ranks}>{ranking('bytes')}{ranking('inodes')}</div>
      {gaps.length > 0 && <details>
        <summary>Missing measurements · {gaps.length} {gaps.length === 1 ? 'mount' : 'mounts'}</summary>
        <ul>{gaps.map(m => row(m))}</ul>
      </details>}
    </>}
    <div className={styles.actions}>
      {selected && <button type="button" ref={back} onClick={() => {
        setSelection(null);
        origin.current?.focus();
      }}>Back to rankings</button>}
      {transfer && <button type="button" disabled={refreshing} onClick={() => transfer.open({ data, selected })}>
        {selected ? 'Open selected mount in Storage' : 'Open observation in Storage'}
      </button>}
    </div>
    {selected && <MountDetail mount={selected} />}
  </>;
}

export function StorageWidget() {
  const { resource, refresh } = useResource('storage-filesystems', signal => endpoints.filesystems({ signal }), { kind: 'consent' });
  const busy = resource.status === 'loading' || (resource.status === 'success' && resource.refreshing);
  return <Plate quiet aria-label="Storage pressure">
    <PlateHead title="Storage" meta="mounted filesystems">
      <button type="button" className={styles.observe} onClick={refresh} disabled={busy}>
        {resource.status === 'idle' ? 'Observe filesystems' : 'Refresh filesystems'}
      </button>
    </PlateHead>
    <PlateBody className={styles.body ?? ''}>
      <ResourceView resource={resource} what="filesystem observation" loadingLabel="Reading mounted filesystem evidence…"
        idle="Not sampled. Check byte and inode availability once in the agent mount namespace.">
        {(data, meta) => <Pressure key={data.observation_id} data={data} refreshing={meta.refreshing} />}
      </ResourceView>
      <EarlierObservation resource={resource} />
    </PlateBody>
    {resource.status === 'success' && <PlateFoot source={`Agent · ${resource.data.observation_id}`} />}
  </Plate>;
}
