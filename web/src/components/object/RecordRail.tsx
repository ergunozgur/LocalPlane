/**
 * What LocalPlane has recorded about one object.
 *
 * Three bounded object-scoped reads — findings, changes and runs — ordered by episode
 * opening / record creation, not by a claim about when the host last changed.
 *
 * These are object-scoped queries, not a second copy of the Operations lists: each one is
 * `?object_id=…`, keyed on the object, and shared with any other consumer on the page
 * through `useResource`. Nothing here polls.
 *
 * Where a read fails, the rail says which stream is missing instead of quietly showing a
 * shorter history. A timeline with a silent hole in it is worse than no timeline: it invites
 * the reader to conclude that nothing happened.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import { Plate, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Timeline, type TickEntry } from '@/components/semantic/Timeline';
import { Empty } from '@/components/states/SurfaceState';
import { FilterChips } from '@/components/primitives/FilterChips';
import { changeUrl, findingUrl, runUrl } from '@/domain/recordLink';
import { changeResult, findingStatus, runState } from '@/domain/vocabulary';
import { formatTimestamp } from '@/domain/format';
import { recordId, type RecordScope, useRecordRead } from './recordEvidence';
import { FindingBasis, RunTrail, SelectedRun } from './RunTrail';
import styles from './RecordRail.module.css';

const RECORD_LIMIT = 12;
type RecordKind = 'findings' | 'changes' | 'runs';

interface RailProps {
  objectId: string;
  objectName: string;
  scope?: RecordScope;
}

export function RecordRail(props: RailProps): JSX.Element {
  // A new object must never render the previous object's data or filter, even before effects run.
  return <ObjectRecord key={JSON.stringify([props.scope?.hostId, props.objectId])} {...props} />;
}

function ObjectRecord({ objectId, objectName, scope }: RailProps): JSX.Element {
  const [localFilter, setFilter] = useState('');
  const filter = scope?.filter ?? localFilter;
  const findings = useRecordRead(
    `findings:object:${objectId}:all:${RECORD_LIMIT}`,
    (signal) => endpoints.findings({ object_id: objectId, status: 'all', limit: RECORD_LIMIT }, { signal }),
  );
  const changes = useRecordRead(
    `changes:object:${objectId}:${RECORD_LIMIT}`,
    (signal) => endpoints.changes({ object_id: objectId, limit: RECORD_LIMIT }, { signal }),
  );
  const runs = useRecordRead(
    `runs:object:${objectId}:all:${RECORD_LIMIT}`,
    (signal) => endpoints.runs({ object_id: objectId, state: 'all', limit: RECORD_LIMIT }, { signal }),
  );

  function collect() {
    const collected: { kind: RecordKind; sort: string; entry: TickEntry; intent?: string | undefined }[] = [];
    const gaps = new Set<RecordKind>();
    function scoped<T extends { object_id: string; host_id?: string }>(
      kind: RecordKind, host: string, rows: T[], id: (row: T) => string,
    ): T[] {
      if (!scope) return rows;
      if (host !== scope.hostId || objectId !== scope.objectId) {
        gaps.add(kind);
        return [];
      }
      return rows.filter(row => {
        const valid = row.object_id === objectId && ((kind === 'changes' && row.host_id === undefined) || row.host_id === host)
          && recordId(id(row)) && (kind !== 'changes' || id(row) !== 'recovery-holds')
          && rows.filter(other => id(row) === id(other)).length === 1;
        if (!valid) gaps.add(kind);
        return valid;
      });
    }

    if (findings.data) {
      for (const finding of scoped('findings', findings.data.host_id, findings.data.findings, f => f.finding_id)) {
        const state = findingStatus(finding.status);
        collected.push({
          kind: 'findings',
          intent: finding.evidence?.intent_id,
          sort: finding.first_seen_at,
          entry: {
            id: `finding-${finding.finding_id}`,
            kind: finding.status === 'open' ? 'drift' : 'observe',
            at: `Opened ${formatTimestamp(finding.first_seen_at) ?? '—'}`,
            what: (
              <>
                <Link to={findingUrl(finding.finding_id)}>{finding.summary}</Link>
                {scope ? <FindingBasis finding={finding} scope={scope} /> : null}
              </>
            ),
            note: `Finding · ${state.label} · ${finding.finding_type.replace(/_/g, ' ')}${finding.resolution ? ` · ${finding.resolution.replace(/_/g, ' ')}` : ''}`,
          },
        });
      }
    }

    if (changes.data) {
      for (const change of scoped('changes', changes.data.host_id, changes.data.changes, c => c.change_id)) {
        const outcome = changeResult(change.result);
        collected.push({
          kind: 'changes',
          sort: change.created_at,
          entry: {
            id: `change-${change.change_id}`,
            kind: 'change',
            at: `Created ${formatTimestamp(change.created_at) ?? '—'}`,
            what: (
              <>
                <Link to={changeUrl(change.change_id)}>{change.operation}</Link>
                {change.field ? <> · {change.field}</> : null}
                {scope ? <RunTrail runId={change.run_id} changeId={change.change_id} /> : null}
              </>
            ),
            note: `Change · ${outcome.label} · host effect ${change.host_effect.replace(/_/g, ' ')}`,
          },
        });
      }
    }

    if (runs.data) {
      for (const run of scoped('runs', runs.data.host_id, runs.data.runs, r => r.run_id)) {
        // Runs and Changes are distinct records. A Change may be unread or outside its
        // source's bound; never hide a Run merely because it crossed the write boundary.
        collected.push({
          kind: 'runs',
          sort: run.created_at,
          entry: {
            id: `run-${run.run_id}`,
            kind: 'observe',
            at: `Created ${formatTimestamp(run.created_at) ?? '—'}`,
            what: (
              <>
                <Link to={runUrl(run.run_id)}>{run.operation}</Link>
                {scope ? <RunTrail runId={run.run_id} changeId={run.change_id} previewId={run.preview.preview_id} />
                  : run.change_id ? <> · <Link to={changeUrl(run.change_id)}>Change record</Link></> : null}
              </>
            ),
            note: `Run · ${runState(run.state).label} · host effect ${run.host_effect.replace(/_/g, ' ')}`,
          },
        });
      }
    }

    return { gaps, records: collected.sort((a, b) => Date.parse(b.sort) - Date.parse(a.sort)
      || a.entry.id.localeCompare(b.entry.id)) };
  }

  const { records, gaps } = collect();
  const sources = [
    { label: 'findings', ...findings },
    { label: 'changes', ...changes },
    { label: 'runs', ...runs },
  ] as const;
  const unread = sources.filter(({ resource }) => resource.status === 'failed');
  const pending = sources.filter(({ resource }) => resource.status === 'loading');
  const refreshing = sources.filter(({ resource }) => resource.status === 'success' && resource.refreshing);
  const filtered = records.filter(record => !filter || (record.kind === filter
    && (!scope?.intentId || record.intent === scope.intentId)));
  const entries = filtered.slice(0, RECORD_LIMIT).map((record) => record.entry);

  return (
    <Plate className={styles.rail} aria-label="Machine record">
      <PlateHead title="Machine record" level={3} asOf={objectName} />
      <div className={styles.body}>
        <div className={styles.filters}>
          <FilterChips legend="Record kind" value={filter} onChange={scope?.selectFilter ?? setFilter} options={[
            { value: '', label: 'All' },
            { value: 'findings', label: 'Findings' },
            { value: 'runs', label: 'Runs' },
            { value: 'changes', label: 'Changes' },
          ]} />
        </div>
        <p className={styles.coverage}>
          This object · up to {RECORD_LIMIT} per source, {RECORD_LIMIT} combined on screen. Runs and Changes by creation, Findings (open and resolved) by episode opening. Not exhaustive history.
        </p>
        {scope?.intentId ? <div className={styles.coverage}>
          Only loaded Findings citing <code>{scope.intentId}</code>.
          <button type="button" className={styles.retry} onClick={() => scope.selectFilter('findings')}>Clear intent filter</button>
        </div> : null}
        <p className={styles.coverage} role="status">
          Showing {entries.length} of {filtered.length} loaded {filter || 'records'}.
          {filtered.length > RECORD_LIMIT ? ' Select a kind to inspect its loaded records.' : ''}
        </p>
        {scope ? <SelectedRun scope={scope} /> : null}
        {entries.length > 0 ? <Timeline entries={entries} /> : null}

        {gaps.size ? <div className={styles.unread} role="status">Unmatched or ambiguous records excluded.
          {sources.map(({ label, resource, refresh }) => gaps.has(label) && resource.status === 'success'
            ? <button type="button" className={styles.retry} key={label} onClick={refresh}>Retry {label}</button> : null)}
        </div> : null}
        {entries.length === 0 && pending.length === 0 && unread.length === 0 && !gaps.size ? (
          <Empty
            title="No loaded records"
            explanation="No records match this view in the bounded reads. This does not establish that nothing happened to the object."
          />
        ) : null}

        {pending.length > 0 ? <p className={styles.pending}>Reading {pending.map((source) => source.label).join(' and ')}…</p> : null}
        {refreshing.length > 0 ? <p className={styles.pending}>Refreshing {refreshing.map((source) => source.label).join(' and ')}; previously read records remain visible.</p> : null}

        {unread.length > 0 ? (
          <div className={styles.unread}>
            The {unread.map((source) => source.label).join(' and ')} {unread.length === 1 ? 'stream' : 'streams'} could not be
            read, so this timeline is incomplete. What is shown is real; what is missing is
            unknown.
            {unread.map(({ label, resource, earlier }) => resource.status === 'failed' ? (
              <div key={label}>
                {earlier ? `Showing earlier ${label}.` : null}
                <button className={styles.retry} type="button" onClick={resource.retry}>Retry {label}</button>
              </div>
            ) : null)}
          </div>
        ) : null}
      </div>
      <PlateFoot source="Recorded evidence, not current host state. Runs and Changes may describe the same attempt; resolved Findings do not by themselves prove repair." />
    </Plate>
  );
}
