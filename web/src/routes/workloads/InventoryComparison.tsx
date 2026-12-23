import { useState } from 'react';
import type { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import type { Sweep } from '@/api/types';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { formatTimestamp } from '@/domain/format';
import { useResource } from '@/hooks/useResource';
import { compareInventories, maximum, savedInventories } from './savedInventories';
import styles from './InventoryComparison.module.css';

function description(sweep: Sweep) {
  const gaps = sweep.issues.length || sweep.missing.length ? ' · gaps' : '';
  return `${formatTimestamp(sweep.completed_at) ?? 'Time unknown'} · ${sweep.status}${gaps} · Docker ${sweep.provider_version.trim() || 'version unknown'} · ${sweep.object_count} recorded`;
}

export function InventoryComparison() {
  const { resource, refresh } = useResource('saved-docker-inventories', savedInventories, { kind: 'live' });
  const [left, setLeft] = useState('');
  const [right, setRight] = useState('');
  const [limit, setLimit] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const list = resource.status === 'success' ? resource.data : null;
  const inventories = list?.inventories ?? [];
  const first = inventories.find(s => s.sweep_id === left);
  const second = inventories.find(s => s.sweep_id === right);
  const ready = first && second && left !== right;
  const loading = resource.status === 'loading' || (resource.status === 'success' && resource.refreshing);

  function picker(side: string, value: string, other: string, select: (id: string) => void) {
    const selected = inventories.find(s => s.sweep_id === value);
    return (
      <div className={styles.stack}>
        <label className={styles.stack}>
          <strong>{side} inventory</strong>
          <select value={value} disabled={loading || !inventories.length}
            onChange={event => { select(event.target.value); setLimit(null); }}>
            <option value="">Select an inventory</option>
            {value && !selected && <option value={value}>{list ? 'Outside this list' : 'Selection retained'} · {value}</option>}
            {inventories.map((s, index) => (
              <option key={s.sweep_id} value={s.sweep_id} disabled={s.sweep_id === other}>
                {index + 1}. {description(s)} · {s.sweep_id}
              </option>
            ))}
          </select>
        </label>
        {value && <code>{value}</code>}
        {selected && <span>{description(selected)}</span>}
      </div>
    );
  }

  return (
    <Plate quiet className={styles.panel} aria-label="Saved Docker inventories">
      <PlateHead title="Saved Docker inventories" meta="Host-wide · ignores group filters">
        <button type="button" disabled={loading}
          onClick={() => { setLimit(null); refresh(); }}>Reload saved list</button>
      </PlateHead>
      <PlateBody>
        <div className={styles.stack}>
          {loading && <span role="status">Reading saved inventories…</span>}
          {resource.status === 'failed' && <span role="alert">
            {resource.error.status === 401 ? 'Sign in again to read saved inventories.' :
              'Could not read the saved inventory list. Reload the list to try again.'}
          </span>}
          {list && <span>
            {inventories.length} Docker {inventories.length === 1 ? 'inventory' : 'inventories'} among {list.count} recent sweeps across all providers (up to {maximum}) on <code>{list.host}</code>.
            {inventories.length < 2 ? ' Two distinct saved inventories are needed.' :
              ' Choose two successful, gap-free inventories with the same known provider version.'}
          </span>}
          {(inventories.length > 0 || left || right) && <>
            <div className={styles.columns}>
              {picker('Left', left, right, setLeft)}
              {picker('Right', right, left, setRight)}
            </div>
            <div className={styles.actions}>
              <button type="button" disabled={!ready || loading}
                onClick={() => { setLeft(right); setRight(left); }}>Swap sides</button>
              <button type="button" disabled={!ready || loading}
                onClick={() => { setLimit(50); setAttempt(n => n + 1); }}>Compare IDs</button>
            </div>
          </>}
          {/* Remount for every submitted pair, expansion or retry. A previous read,
              including an open inspector, must never carry over to a new request. */}
          {ready && limit !== null && (
            <Membership key={`${left}:${right}:${limit}:${attempt}`} left={first} right={second} limit={limit}
              showAll={() => setLimit(maximum)} />
          )}
        </div>
      </PlateBody>
    </Plate>
  );
}

function failure(error: ApiError) {
  if (error.status === 401) return 'Sign in again to compare saved inventories.';
  if (error.notFound) return 'One or both inventories could not be found on this host. Reload the list or choose another pair.';
  if (error.code === 'incompatible_inventory') return 'Incompatible inventories. Choose successful, gap-free inventories with the same known provider version and at most 200 IDs each.';
  if (error.code === 'invalid_inventory_membership') return 'Saved membership is incomplete or inconsistent. Choose another pair.';
  if (error.status === 422) return 'Invalid comparison request. Reload the list and choose two distinct inventories.';
  if (error.kind === 'malformed') return 'The comparison response is incomplete or does not match the selected inventories.';
  return 'Could not read the comparison. Membership differences are unknown.';
}

function Membership({ left, right, limit, showAll }: {
  left: Sweep; right: Sweep; limit: number; showAll: () => void;
}) {
  const { resource } = useResource(`membership:${left.sweep_id}:${right.sweep_id}:${limit}`,
    signal => compareInventories(left, right, limit, signal), { kind: 'live' });
  const [inspecting, setInspecting] = useState<string | null>(null);
  if (resource.status === 'failed') return <span role="alert">{failure(resource.error)}</span>;
  if (resource.status !== 'success') return <span role="status">Comparing recorded IDs…</span>;
  const result = resource.data;

  function differences(side: string, ids: string[], count: number) {
    return (
      <section aria-label={`${side} only`}>
        <strong>{side} only: {count}</strong>
        {count > ids.length && <span> · Truncated: showing {ids.length} of {count}</span>}
        {ids.map(id => (
          <div className={styles.entry} key={id}>
            <div className={styles.actions}>
              <code>{id}</code>
              <button type="button" aria-expanded={inspecting === id}
                aria-label={inspecting === id ? 'Back to comparison' : `Inspect ${id}`}
                onClick={() => setInspecting(inspecting === id ? null : id)}>
                {inspecting === id ? 'Back to comparison' : 'Inspect'}
              </button>
            </div>
            {inspecting === id && <StoredIdentity id={id} />}
          </div>
        ))}
      </section>
    );
  }

  return <>
    <div role="status" className={styles.actions}>
      <strong>Shared: {result.shared_count}</strong>
      <span>Left total: {left.object_count} · Right total: {right.object_count}</span>
      {!result.left_only_count && !result.right_only_count && <span>No recorded ID differences.</span>}
      {result.truncated && <button type="button" onClick={showAll}>Show all differences</button>}
    </div>
    <span>Recorded LocalPlane object IDs only. Neither side implies time order, creation, deletion or current state.
      Zero recorded IDs do not prove an empty daemon. Shared IDs are counted only.</span>
    <div className={styles.columns}>
      {differences('Left', result.left_only, result.left_only_count)}
      {differences('Right', result.right_only, result.right_only_count)}
    </div>
  </>;
}

function StoredIdentity({ id }: { id: string }) {
  const { resource } = useResource(`container:${id}`, signal => endpoints.container(id, { signal }), { kind: 'live' });
  if (resource.status === 'failed') return <div role="alert">
    {resource.error.notFound ? 'No stored container record found for this ID. Its saved membership still stands.' :
      'Could not read the stored container record.'}{' '}
    <button type="button" onClick={resource.retry}>Retry record</button>
  </div>;
  if (resource.status !== 'success') return <span role="status">Reading stored record…</span>;
  const record = resource.data;
  if (record?.object_id !== id || record.kind !== 'docker.container') {
    return <span role="alert">Stored record does not match this container ID.</span>;
  }
  const field = (value: unknown) => typeof value === 'string' && value ? value : 'unknown';
  const readAt = resource.fetchedAt.toISOString();
  return <div className={styles.stack}>
    <strong>Stored record read at <time dateTime={readAt}>{formatTimestamp(readAt)}</time></strong>
    <span>One-time read, not a snapshot of the container’s identity in either inventory.</span>
    <span>Name: <code>{field(record.name)}</code> · Names can be reused.</span>
    <span>Docker ID: <code>{field(record.container_id)}</code></span>
    <span>Engine image ID: <code>{field(record.image?.image_id)}</code></span>
  </div>;
}
