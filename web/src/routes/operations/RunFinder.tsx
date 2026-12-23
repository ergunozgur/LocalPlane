import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { DataTable } from '@/components/primitives/DataTable';
import { FilterChips } from '@/components/primitives/FilterChips';
import { Plate } from '@/components/primitives/Plate';
import { StatusPill } from '@/components/semantic/StatusPill';
import { Value } from '@/components/semantic/UnknownValue';
import { Empty, Failed, Loading } from '@/components/states/SurfaceState';
import { formatTimestamp } from '@/domain/format';
import { changeUrl, runUrl } from '@/domain/recordLink';
import { useResource } from '@/hooks/useResource';
import { recordedEffect, recordedState, recordIdError } from './recordEvidence';
import styles from './Operations.module.css';

const LIMIT = 20;
const groups = [
  { value: 'execution', label: 'In progress', states: ['arming', 'applying', 'verifying', 'rolling_back', 'rollback_verifying'] },
  { value: 'guard', label: 'Guarded', states: ['guarded'] },
  { value: 'confirmation', label: 'Awaiting confirmation', states: ['awaiting_confirmation'] },
  { value: 'plans', label: 'Previews', states: ['preview'] },
  { value: 'recovery', label: 'Ended · recovery required', states: ['recovery_required'] },
];

function present(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// History filters before limiting, but supports only one state per read. Never
// report a partial group as empty or pick a winner when a Run moved between reads.
async function readGroup(states: string[], signal: AbortSignal, previousHost?: string) {
  const reads = await Promise.allSettled(states.map(async (state) => ({
    ...await endpoints.runHistory({ state, limit: LIMIT }, { signal }), state,
  })));
  // Wait for the whole group: a quick outage cannot mask another state's refusal.
  const failures = reads.flatMap((r): unknown[] => r.status === 'rejected' ? [r.reason] : []);
  const denied = failures.find((e) => e instanceof ApiError && (e.status === 401 || e.status === 403));
  if (denied instanceof ApiError) throw denied;
  const pages = reads.flatMap((r) => r.status === 'fulfilled' ? [r.value] : []);
  const seen = new Set<string>();
  for (const page of pages) {
    if (!present(page.host_id) || page.host_id !== pages[0]?.host_id ||
      (failures.length && previousHost && previousHost !== page.host_id) ||
      !Array.isArray(page.runs) || !Number.isSafeInteger(page.total_count) || page.total_count < 0 ||
      page.runs.length !== Math.min(page.total_count, LIMIT)) {
      throw new Error('Incomplete Run history or inconsistent host. Read again.');
    }
    for (const row of page.runs) {
      if (row.state !== page.state || !present(row.run_id) || recordIdError('run', row.run_id) ||
        !present(row.object_id) || !present(row.operation) || typeof row.object_name !== 'string' ||
        typeof row.created_at !== 'string' || typeof row.host_effect !== 'string' ||
        (row.change_id !== null && (!present(row.change_id) || recordIdError('change', row.change_id)))) {
        throw new Error('The stored Run did not match the requested state or lacked a usable identity.');
      }
      if (seen.has(row.run_id)) throw new Error('Run history overlapped between reads. Read again.');
      seen.add(row.run_id);
    }
  }
  if (failures.length) {
    const failure = failures.find((e) => !(e instanceof ApiError) || !e.retryable) ?? failures[0];
    if (failure instanceof Error) throw failure;
    throw new Error('Run history unavailable.');
  }
  return pages;
}

function Results({ group }: { group: typeof groups[number] }): JSX.Element {
  // Results remounts on group change or session exit. Do not revive a cached
  // snapshot during refresh, or after a denial, malformed page or host change.
  const [last, setLast] = useState<{ data: Awaited<ReturnType<typeof readGroup>>; fetchedAt: Date }>();
  const { resource, refresh } = useResource(`run-finder:${group.value}`, (signal) =>
    readGroup(group.states, signal, last?.data[0]?.host_id));
  useEffect(() => {
    if (resource.status === 'success' && !resource.refreshing) setLast(resource);
    if (resource.status === 'failed' && !resource.error.retryable) setLast(undefined);
  }, [resource]);
  const earlier = resource.status === 'failed' && resource.error.retryable ? last : undefined;
  const failure = resource.status === 'failed' && <Failed error={resource.error} what="Run history" />;
  const retry = <button type="button" className={styles.clear} onClick={refresh}>Read again</button>;
  if (resource.status === 'failed' && !earlier) return (
    <>
      {failure}
      <div className={styles.filterNote} role="status">
        {group.label} unavailable. No results shown.{' '}
        {(resource.error.retryable || resource.error.kind === 'malformed') && retry}
      </div>
    </>
  );
  const snapshot = resource.status === 'success' && !resource.refreshing ? resource : earlier;
  if (!snapshot) return <Loading label={`Reading stored runs · ${group.label}…`} />;
  const { data: pages, fetchedAt } = snapshot;
  const rows = pages.flatMap((page) => page.runs);
  return (
    <>
      {failure}
      <div className={styles.filterNote} role="status">
        {earlier && <strong>Earlier result · </strong>}
        Host {pages[0]?.host_id} · Read {fetchedAt.toLocaleString()} · Newest per state:{' '}
        {pages.map(({ state, runs, total_count }) => `${recordedState(state).label} ${runs.length} of ${total_count}`).join(' · ')}
        {pages.length > 1 && ' · Separate reads can miss a transition.'}
        {pages.some((p) => p.total_count > p.runs.length) && ' · For older runs, use exact ID or narrow the history filters below.'}
        {' '}{retry}
      </div>
      {rows.length ? (
        <div className={styles.matches}>
          <DataTable
            caption="Matching stored runs"
            rows={rows}
            rowKey={(row) => row.run_id}
            columns={[
              { key: 'run', header: 'Open Run', render: (row) => (
                <Link className="mono" to={runUrl(row.run_id)}>{row.operation}<br />{row.run_id}</Link>
              ) },
              { key: 'target', header: 'Target', render: (row) => (
                <><Value mono value={row.object_name} />{row.object_id !== row.object_name && <div className="mono">{row.object_id}</div>}</>
              ) },
              { key: 'state', header: 'Recorded state', render: (row) => <StatusPill size="sm" semantic={recordedState(row.state)} /> },
              { key: 'effect', header: 'Host effect', render: (row) => <StatusPill size="sm" semantic={recordedEffect(row.host_effect)} /> },
              { key: 'change', header: 'Change', render: (row) => row.change_id
                ? <Link className="mono" to={changeUrl(row.change_id)}>{row.change_id}</Link> : 'not linked' },
              { key: 'created', header: 'Created', render: (row) => <Value value={formatTimestamp(row.created_at)} /> },
            ]}
          />
        </div>
      ) : <Empty title="No matches in these records" explanation="A Run may have moved to another state. Open it by exact ID or check history below." />}
    </>
  );
}

export function RunFinder(): JSX.Element {
  const [params, setParams] = useSearchParams();
  const open = params.has('work');
  const group = groups.find((item) => item.value === params.get('work'));
  function select(value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set('work', value);
    else next.delete('work');
    setParams(next, { replace: true });
  }
  return (
    <Plate aria-label="Recorded work">
      <button type="button" autoFocus={open} aria-expanded={open} className={styles.finder} onClick={() => select(open ? '' : 'find')}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> Find unfinished runs
      </button>
      {open && <>
        <div className={styles.filterBar}>
          <FilterChips legend="Recorded work" options={groups} value={group?.value ?? ''}
            onChange={(value) => select(value || 'find')} />
        </div>
        <div className={styles.filterNote}>
          All domains and risks · one stored read per state (five for In progress). Drafts aren’t stored. Actor not recorded here.
        </div>
        {group && <Results key={group.value} group={group} />}
      </>}
    </Plate>
  );
}
