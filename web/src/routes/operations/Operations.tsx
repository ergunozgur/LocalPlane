/**
 * Operations — runs and changes.
 *
 * A Run plans a typed operation and publishes an immutable preview of what it would involve.
 * A Change is the record that LocalPlane entered the path on which a host write may occur.
 * They are two tables because they are two things, and a page that merged them would lose the
 * distinction the product is built on: planning, confirming and arming all happen without a
 * Change, because none of them can have moved anything.
 *
 * The history projections filter before the limit and carry published risk without any
 * per-row reads. State counts are only known for a complete, unfiltered list.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import { reconcileMtu } from '@/api/interfaceManagement';
import type { ChangeHistoryQuery, RunHistoryQuery, SessionStatus } from '@/api/types';
import { useAuthentication } from '@/auth/AuthProvider';
import { useResource } from '@/hooks/useResource';
import { Plate, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { DataTable } from '@/components/primitives/DataTable';
import { StatusMark, StatusPill } from '@/components/semantic/StatusPill';
import { ReconciliationChip } from '@/components/semantic/SemanticGlyph';
import { Value } from '@/components/semantic/UnknownValue';
import { ResourceView } from '@/components/states/ResourceView';
import { Empty, Failed, Loading } from '@/components/states/SurfaceState';
import { FilterChips, type FilterOption } from '@/components/primitives/FilterChips';
import { PageHeader } from '../PageHeader';
import { ScopeBar } from '@/components/layout/ScopeBar';
import { useEstateCounts } from '@/hooks/useEstateCounts';
import {
  mutationOutcome,
  reconciliation as reconciliationOf,
  verificationOutcome,
} from '@/domain/vocabulary';
import { recordedEffect, recordedRecovery, recordedResult, recordedState, recordIdError } from './recordEvidence';
import { formatRelative, formatTimestamp } from '@/domain/format';
import { changeUrl, findingUrl, runUrl } from '@/domain/recordLink';
import { RunFinder } from './RunFinder';
import styles from './Operations.module.css';

const RUN_STATES: readonly FilterOption[] = [
  { value: '', label: 'All' },
  { value: 'preview', label: 'preview', tone: 'neutral' },
  { value: 'awaiting_confirmation', label: 'awaiting confirmation', tone: 'warn' },
  { value: 'arming', label: 'arming', tone: 'warn' },
  { value: 'applying', label: 'applying', tone: 'attention' },
  { value: 'verifying', label: 'verifying', tone: 'warn' },
  { value: 'guarded', label: 'guarded', tone: 'attention' },
  { value: 'rolling_back', label: 'rolling back', tone: 'warn' },
  { value: 'rollback_verifying', label: 'verifying rollback', tone: 'warn' },
  { value: 'succeeded', label: 'succeeded', tone: 'good' },
  { value: 'failed', label: 'failed', tone: 'bad' },
  { value: 'cancelled', label: 'cancelled', tone: 'neutral' },
  { value: 'rolled_back', label: 'rolled back', tone: 'attention' },
  { value: 'recovery_required', label: 'recovery required', tone: 'attention' },
];

const CHANGE_RESULTS = [
  { value: '', label: 'All' },
  { value: 'in_flight', label: 'in flight', tone: 'warn' },
  { value: 'succeeded', label: 'succeeded', tone: 'good' },
  { value: 'failed', label: 'failed', tone: 'bad' },
  { value: 'rolled_back', label: 'rolled back', tone: 'attention' },
  { value: 'recovery_required', label: 'recovery required', tone: 'attention' },
] as const satisfies readonly FilterOption[];

const DOMAINS = [
  { value: '', label: 'All domains' },
  { value: 'network', label: 'Network' },
  { value: 'systemd', label: 'systemd' },
  { value: 'docker', label: 'Docker' },
] as const;

const RISKS = [
  { value: '', label: 'All risks' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium', tone: 'warn' },
  { value: 'high', label: 'High', tone: 'attention' },
  { value: 'medium_or_higher', label: 'Medium and above' },
  { value: 'unknown', label: 'Unknown' },
] as const;

function choice<T extends string>(options: readonly { value: T }[], value: string) {
  return options.find((option) => option.value === value)?.value;
}

function target(row: { object_name: string; object_id: string }): JSX.Element {
  return (
    <span title={row.object_id}>
      <Value value={row.object_name} mono />
      {row.object_name !== row.object_id && <span className="visually-hidden"> · {row.object_id}</span>}
    </span>
  );
}

function publishedRisk(tier: string | null): JSX.Element {
  const known = tier === 'low' || tier === 'medium' || tier === 'high';
  return <StatusPill size="sm" semantic={{
    label: known ? tier : 'unknown',
    tone: !known ? 'unknown' : tier === 'high' ? 'attention' : tier === 'medium' ? 'warn' : 'neutral',
    description: known ? 'Risk when the preview was published.' : 'No matching published risk is available.',
  }} />;
}

function EvidenceFilter<T extends string>({ label, options, value, onChange }: {
  label: string;
  options: readonly T[];
  value: T | undefined;
  onChange: (value: T | undefined) => void;
}): JSX.Element {
  return (
    <label className={styles.evidence}>
      {label}
      <select value={value ?? ''} onChange={(e) => onChange(options.find((v) => v === e.target.value))}>
        <option value="">All</option>
        {options.map((v) => <option value={v} key={v}>{v.replaceAll('_', ' ')}</option>)}
      </select>
    </label>
  );
}

// Detail headers return to the bare Operations path. Keep only the selected tokens in
// memory, scoped to this authenticated session; never retain records across navigation.
type Filters = RunHistoryQuery & ChangeHistoryQuery;
const selections = new WeakMap<SessionStatus, Filters>();

interface Page<T> {
  rows: T[];
  total_count: number;
  host_id: string;
}

function useHistory<T>(key: string, read: (signal: AbortSignal) => Promise<Page<T>>) {
  const { resource } = useResource(key, async (signal) => {
    const page = await read(signal);
    if (!Array.isArray(page.rows) || !Number.isSafeInteger(page.total_count)
      || page.total_count < page.rows.length || page.rows.length > 100
      || (page.total_count > 0 && !page.rows.length) || !page.host_id) {
      throw new Error('Incomplete operation history response.');
    }
    return { ...page, key };
  });
  const [last, setLast] = useState<typeof resource>();
  // An incomplete read says nothing about the previous snapshot. A denial or a lost
  // host/session, on the other hand, must not leave the old list available.
  const discard = resource.status === 'failed' && resource.error.kind === 'backend' && !resource.error.retryable;
  // useResource reoffers its cached snapshot while refreshing, even after a denial.
  // Only a completed read can establish (or restore) eligibility to display a page.
  const completed = resource.status === 'success' && !resource.refreshing ? resource : null;
  useEffect(() => {
    if (completed?.data.key === key) setLast(completed);
    else if (discard || (last?.status === 'success' && last.data.key !== key)) setLast(undefined);
  }, [completed, key, last, discard]);
  // useResource resets in an effect. Never paint the previous selection under new chips.
  const result = completed ?? last;
  const page = !discard && result?.status === 'success' && result.data.key === key ? result : null;
  return { resource, page };
}

function HistoryRows<T>({ history, name, filtered, children }: {
  history: ReturnType<typeof useHistory<T>>;
  name: string;
  filtered: boolean;
  children: (rows: T[]) => ReactNode;
}): JSX.Element {
  const { resource, page } = history;
  const failed = resource.status === 'failed';
  const earlier = resource.status !== 'success' || resource.refreshing;
  return (
    <>
      {failed && <Failed error={resource.error} what={`${name} history`} onRetry={resource.retry} />}
      {failed && resource.error.kind === 'malformed' && (
        <button type="button" className={styles.clear} onClick={resource.retry}>Read {name} again</button>
      )}
      {!page && !failed && <Loading label={`Reading ${name}…`} />}
      {page && (
        <>
          <div className={styles.filterNote} role="status">
            {earlier && <strong>{failed ? 'Earlier result' : 'Refreshing · earlier result'} · </strong>}
            Host {page.data.host_id} · Read {page.fetchedAt.toLocaleString()} · Showing {page.data.rows.length} of {page.data.total_count}
            {filtered ? ' matching' : ' stored'} {name}
            {page.data.total_count > page.data.rows.length && ' · newest first; narrow the filters for older attempts'}
          </div>
          {page.data.rows.length ? children(page.data.rows) : (
            <Empty
              title={filtered ? `No matching ${name}` : `No ${name}`}
              explanation={filtered ? `No matches on host ${page.data.host_id}. Change or clear the filters.`
                : `No ${name} are stored for host ${page.data.host_id}.`}
            />
          )}
        </>
      )}
    </>
  );
}

/**
 * The operation's domain — the first segment of the backend's own typed operation name.
 *
 * `network.interface.reconcile_mtu` is in the `network` domain because the backend named it
 * that way. Nothing is inferred from the target object.
 */
function domainOf(operation: string): string {
  return operation.split('.')[0] ?? operation;
}

/** Counts per value, from rows already fetched. Returns undefined counts when filtered. */
function tally<T>(
  options: readonly FilterOption[],
  history: ReturnType<typeof useHistory<T>>,
  of: (row: T) => string,
  filtered: boolean,
): readonly FilterOption[] {
  const { page, resource } = history;
  if (filtered || !page || resource.status !== 'success' || resource.refreshing) return options;
  const { rows, total_count } = page.data;
  if (rows.length !== total_count) return options;
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(of(row), (counts.get(of(row)) ?? 0) + 1);
  return options.map((option) => ({
    ...option,
    count: option.value === '' ? rows.length : (counts.get(option.value) ?? 0),
  }));
}

function RecordLookup(): JSX.Element {
  const navigate = useNavigate();
  const [kind, setKind] = useState('');
  const [id, setId] = useState('');
  const [pasteRejected, setPasteRejected] = useState(false);
  const error = pasteRejected ? 'Paste one ID without line breaks. The field was not changed.' : recordIdError(kind, id);
  const urlFor = kind === 'run' ? runUrl
    : kind === 'change' ? changeUrl
    : kind === 'finding' ? findingUrl : null;

  return (
    <form
      className={styles.lookup}
      aria-label="Open by exact ID"
      onSubmit={(event) => {
        event.preventDefault();
        if (urlFor && id && !error) navigate(urlFor(id));
      }}
    >
      <div>
        <strong>Open by exact ID</strong>
        <div className={styles.hint}>Request a stored record, even if it isn’t listed.</div>
      </div>
      <select aria-label="Record type" required value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value="">Record type</option>
        <option value="run">Run</option>
        <option value="change">Change</option>
        <option value="finding">Finding</option>
      </select>
      <input
        aria-label="Exact record ID"
        placeholder="Exact record ID"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        required
        value={id}
        onChange={(event) => {
          setPasteRejected(false);
          setId(event.target.value);
        }}
        onPaste={(event) => {
          // A single-line input would silently join multiple pasted IDs.
          const text = event.clipboardData.getData('text/plain');
          const multiline = /[\r\n]/.test(text);
          if (multiline) event.preventDefault();
          setPasteRejected(multiline);
        }}
        aria-invalid={!!error}
        aria-describedby={error ? 'record-id-error' : undefined}
      />
      <button type="submit" disabled={!urlFor || !id || !!error}>Open record</button>
      {error && <div id="record-id-error" role="alert" className={styles.lookupError}>{error}</div>}
    </form>
  );
}

export function Operations(): JSX.Element {
  const { session } = useAuthentication();
  const [filters, setFilters] = useState<Filters>(() => selections.get(session) ?? {});
  function update(next: Filters) {
    selections.set(session, next);
    setFilters(next);
  }
  const { domain, risk, state, result, mutation, verification, recovery } = filters;
  const runQuery = { domain, risk, state, limit: 100 };
  const changeQuery = { domain, risk, result, mutation, verification, recovery, limit: 100 };
  const runsFiltered = !!(domain || risk || state);
  const changesFiltered = !!(domain || risk || result || mutation || verification || recovery);
  const scope = [domain ?? 'All domains', RISKS.find((item) => item.value === risk)?.label ?? 'All risks'].join(' · ');
  const counts = useEstateCounts();

  const runs = useHistory(`history:runs:${JSON.stringify(runQuery)}`, async (signal) => {
    const { runs: rows, ...meta } = await endpoints.runHistory(runQuery, { signal });
    return { rows, ...meta };
  });
  const changes = useHistory(`history:changes:${JSON.stringify(changeQuery)}`, async (signal) => {
    const { changes: rows, ...meta } = await endpoints.changeHistory(changeQuery, { signal });
    return { rows, ...meta };
  });
  const { resource: drifted } = useResource(
    'interfaces',
    useCallback((signal) => endpoints.interfaces({ signal }), []),
  );

  return (
    <>
      <ScopeBar
        crumbs={[{ label: 'operations' }]}
        tabs={[
          { to: '/operations', label: 'Runs and changes', end: true },
          {
            to: '/operations/findings',
            label: 'Findings',
            count: counts.findings,
            // The dot is the count's qualifier, not a duplicate of it: a surface with open
            // findings is a surface somebody should read, and the count alone does not say so.
            drift: (counts.findings ?? 0) > 0,
          },
        ]}
      />

      <PageHeader
        title="Operations"
        annotation="Stored LocalPlane attempts on the most recently identified host, not all host activity. Runs include plans and cancellations. A Change records entry into the write path, not proof of a write."
      />

      <div className={styles.stack}>
        <RunFinder />
        <RecordLookup />
        <ResourceView resource={drifted} what="interface list">
          {(list, meta) => {
            const managed = list.interfaces.filter((i) => i.management.state === 'managed');
            const drift = managed.filter((i) => i.reconciliation === 'drifted');
            const unknown = managed.filter((i) => i.reconciliation === 'unknown');
            return (
              <Plate tone={drift.length > 0 ? 'attention' : undefined}>
                <PlateHead
                  title="Drift"
                  level={3}
                  meta="managed objects whose runtime differs from their intent"
                  asOf={meta.fetchedAt.toLocaleTimeString()}
                  chips={
                    <>
                      <StatusPill semantic={reconciliationOf(drift.length ? 'drifted' : unknown.length || !managed.length ? 'unknown' : 'in_sync')} size="sm" />
                      <span className={styles.count}>
                        {managed.length} managed
                      </span>
                    </>
                  }
                />
                {managed.length === 0 ? (
                  <Empty
                    title="Nothing is managed"
                    explanation="Drift is a comparison against retained intent. With no managed object there is nothing to compare, which is a different statement from “no drift”."
                  />
                ) : drift.length === 0 && unknown.length === 0 ? (
                  <Empty
                    title="No drift"
                    explanation={`Every controlled field on ${managed.length} managed object${managed.length === 1 ? '' : 's'} matches its intent.`}
                  />
                ) : (
                  <DataTable
                    caption="Drifted objects"
                    rows={[...drift, ...unknown]}
                    rowKey={(row) => row.object_id}
                    columns={[
                      {
                        key: 'object',
                        header: 'Object',
                        render: (row) => (
                          <Link to={`/network/${row.object_id}`} className="mono">
                            {row.name}
                          </Link>
                        ),
                      },
                      {
                        key: 'reconciliation',
                        header: 'Reconciliation',
                        render: (row) => <ReconciliationChip state={row.reconciliation} />,
                      },
                      {
                        key: 'fields',
                        header: 'Controlled fields',
                        render: (row) => (
                          <Value value={row.intent?.controlled_fields.join(', ')} mono />
                        ),
                      },
                      {
                        key: 'observed',
                        header: 'Observed',
                        render: (row) => (
                          <Value value={formatRelative(row.last_seen_at)} />
                        ),
                      },
                    ]}
                  />
                )}
                <PlateFoot source="reconciliation is recomputed on every read">
                  <span className={styles.aside}>
                    drift is a fact about a managed object; a finding is a claim LocalPlane is
                    making
                  </span>
                </PlateFoot>
              </Plate>
            );
          }}
        </ResourceView>

        <Plate aria-label="History filters">
          <PlateHead title="Stored attempts" titleId="history-filters" meta="Domain and published risk apply to both lists">
            <a href="#history-runs">Runs</a>
            <a href="#history-changes">Changes</a>
            <button type="button" className={styles.clear} disabled={!runsFiltered && !changesFiltered}
              onClick={() => update({})}>Clear filters</button>
          </PlateHead>
          <div className={styles.filterBar}>
            <FilterChips legend="Domain" options={DOMAINS} value={domain ?? ''}
              onChange={(v) => update({ ...filters, domain: choice(DOMAINS, v) || undefined })} />
            <FilterChips legend="Published risk" options={RISKS} value={risk ?? ''}
              onChange={(v) => update({ ...filters, risk: choice(RISKS, v) || undefined })} />
          </div>
        </Plate>

        <Plate>
          <PlateHead title="Runs" titleId="history-runs" level={3} meta="planned operations">
            <a href="#history-filters">{scope}</a>
          </PlateHead>
          <div className={styles.filterBar}>
            <FilterChips
              legend="Run state"
              options={tally(RUN_STATES, runs, (row) => row.state, runsFiltered)}
              value={state ?? ''}
              onChange={(v) => update({ ...filters, state: v || undefined })}
            />
          </div>
          <HistoryRows history={runs} name="runs" filtered={runsFiltered}>
            {(rows) => (
              <DataTable
                caption="Runs"
                rows={rows}
                rowKey={(row) => row.run_id}
                columns={[
                  {
                    key: 'mark',
                    header: '',
                    width: '30px',
                    align: 'center',
                    render: (row) => <StatusMark semantic={recordedState(row.state)} />,
                  },
                  {
                    key: 'operation',
                    header: 'Operation',
                    render: (row) => (
                      <>
                        <Link to={runUrl(row.run_id)} className="mono">{row.operation}</Link>
                        {row.operation === 'network.profile.ipv4_static' && row.state === 'guarded' &&
                          <div><Link to={runUrl(row.run_id)}>Check time left · Keep IPv4</Link></div>}
                        {row.operation === reconcileMtu && <div className={styles.hint}>Guard and verification</div>}
                      </>
                    ),
                  },
                  {
                    key: 'domain',
                    header: 'Domain',
                    render: (row) => <span className={styles.domain}>{domainOf(row.operation)}</span>,
                  },
                  { key: 'object', header: 'Target', render: target },
                  { key: 'risk', header: 'Published risk', render: (row) => publishedRisk(row.risk_tier) },
                  {
                    key: 'state',
                    header: 'State',
                    render: (row) => <StatusPill semantic={recordedState(row.state)} size="sm" />,
                  },
                  {
                    key: 'effect',
                    header: 'Host effect',
                    render: (row) => (
                      <StatusPill semantic={recordedEffect(row.host_effect)} size="sm" />
                    ),
                  },
                  {
                    key: 'change',
                    header: 'Change',
                    render: (row) =>
                      row.change_id ? (
                        <Link to={changeUrl(row.change_id)} className="mono">
                          {row.change_id}
                        </Link>
                      ) : (
                        <span className={styles.noChange}>not linked</span>
                      ),
                  },
                  {
                    key: 'actor',
                    header: 'Actor',
                    render: () => (
                      <span className={styles.actor} title="Requester attribution is not present in this summary record.">
                        not recorded
                      </span>
                    ),
                  },
                  { key: 'created', header: 'Created', render: (row) => <Value value={formatTimestamp(row.created_at)} /> },
                ]}
              />
            )}
          </HistoryRows>
        </Plate>

        <Plate>
          <PlateHead
            title="Changes"
            titleId="history-changes"
            level={3}
            meta="the write-boundary record"
          >
            <a href="#history-filters">{scope}</a>
          </PlateHead>
          <div className={styles.filterBar}>
            <FilterChips
              legend="Change result"
              options={tally(CHANGE_RESULTS, changes, (row) => row.result, changesFiltered)}
              value={result ?? ''}
              onChange={(v) => update({ ...filters, result: choice(CHANGE_RESULTS, v) || undefined })}
            />
            <EvidenceFilter label="Host write" options={['written', 'not_written', 'write_unknown'] as const}
              value={mutation} onChange={(v) => update({ ...filters, mutation: v })} />
            <EvidenceFilter label="Verification" options={['verified', 'mismatch', 'not_attempted',
              'value_unreadable', 'observation_unavailable', 'source_incompatible', 'target_absent'] as const}
              value={verification} onChange={(v) => update({ ...filters, verification: v })} />
            <EvidenceFilter label="Recovery" options={['not_required', 'unresolved', 'resolved'] as const}
              value={recovery} onChange={(v) => update({ ...filters, recovery: v })} />
          </div>
          <HistoryRows history={changes} name="changes" filtered={changesFiltered}>
            {(rows) => (
              <DataTable
                caption="Changes"
                rows={rows}
                rowKey={(row) => row.change_id}
                columns={[
                  {
                    key: 'operation',
                    header: 'Operation',
                    render: (row) => (
                      <>
                        <Link to={changeUrl(row.change_id)} className="mono">{row.operation}</Link>
                        {row.operation === reconcileMtu && <div className={styles.hint}>Hold and recovery attempts</div>}
                      </>
                    ),
                  },
                  {
                    key: 'domain',
                    header: 'Domain',
                    render: (row) => <span className={styles.domain}>{domainOf(row.operation)}</span>,
                  },
                  { key: 'object', header: 'Target', render: target },
                  { key: 'risk', header: 'Published risk', render: (row) => publishedRisk(row.risk_tier) },
                  {
                    key: 'mutation',
                    header: 'Host write',
                    render: (row) => (
                      <StatusPill
                        semantic={mutationOutcome(row.mutation_outcome)}
                        size="sm"
                        token={row.mutation_outcome}
                      />
                    ),
                  },
                  {
                    key: 'verification',
                    header: 'Verification',
                    render: (row) => (
                      <StatusPill
                        semantic={verificationOutcome(row.verification_outcome)}
                        size="sm"
                      />
                    ),
                  },
                  {
                    key: 'result',
                    header: 'Result',
                    render: (row) => <StatusPill semantic={recordedResult(row.result)} size="sm" />,
                  },
                  {
                    key: 'recovery',
                    header: 'Recovery',
                    render: (row) => (
                      <StatusPill semantic={recordedRecovery(row.recovery_state)} size="sm" />
                    ),
                  },
                  {
                    key: 'run',
                    header: 'Run',
                    render: (row) => row.run_id
                      ? <Link to={runUrl(row.run_id)} className="mono">{row.run_id}</Link>
                      : <span className={styles.noChange}>not linked</span>,
                  },
                  {
                    key: 'actor',
                    header: 'Actor',
                    render: () => (
                      <span className={styles.actor} title="Requester attribution is not present in this summary record.">
                        not recorded
                      </span>
                    ),
                  },
                  { key: 'created', header: 'Created', render: (row) => <Value value={formatTimestamp(row.created_at)} /> },
                ]}
              />
            )}
          </HistoryRows>
        </Plate>
      </div>
    </>
  );
}
