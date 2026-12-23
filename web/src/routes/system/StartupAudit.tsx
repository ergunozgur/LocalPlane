import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Degraded, Empty, Loading } from '@/components/states/SurfaceState';
import { formatDuration } from '@/domain/format';
import { useResource } from '@/hooks/useResource';
import { PageHeader } from '../PageHeader';
import { accessDenial } from './useSystemObservation';
import {
  filters, inventoryKey, pageKey, readStartup, startupPage, successfulInactiveOneshot,
  type Audit, type Page, type Service,
} from './startupPage';
import styles from './SystemList.module.css';
import overview from './UnitOverview.module.css';

const comparisons: Record<Service['comparison'], string> = {
  enabled_failed: 'Enabled · failed',
  enabled_inactive: 'Enabled · inactive',
  enabled_exited: 'Enabled · active but exited',
  active_disabled: 'Disabled · active',
  active_masked: 'Masked · active',
  runtime_only: 'Runtime only',
  unknown: 'Comparison unknown',
  unsupported: 'Not comparable',
};

function age(seconds: number | null) {
  if (seconds === null) return 'age unknown';
  return seconds < 0 ? 'clock skew' : formatDuration(seconds);
}

function Restart({ reason, limit }: { reason: string; limit: number }) {
  return (
    <div role="alert">
      <Degraded title={reason}>
        Saved pages are not pinned.{' '}
        <Link replace to={`/system?view=startup&limit=${limit}&offset=0`}>Restart from the first page</Link>
      </Degraded>
    </div>
  );
}

type Navigation = (host: string) => ReactNode;

// Each history entry mounts a separate read, including Back from a unit. A torn
// read ends the entry: even a shell-wide refresh must not resume its offset.
export function StartupAudit({ navigation }: { navigation: Navigation }) {
  const [params] = useSearchParams();
  const page = startupPage(params);
  const conflict = (useLocation().state as { startupConflict?: boolean } | null)?.startupConflict;
  if (conflict) return <>
    <PageHeader title="System" annotation="Startup audit" />
    {navigation('host')}
    <Restart reason="Inventory changed during the read" limit={page.limit} />
  </>;
  return <AuditRead navigation={navigation} page={page} />;
}

function AuditRead({ navigation, page }: { navigation: Navigation; page: Page }) {
  const { resource, refresh } = useResource(
    `startup:${page.limit}:${page.offset}`, signal => readStartup(page, signal),
  );
  const error = resource.status === 'failed' ? resource.error : null;
  const denial = error && accessDenial(error);
  const busy = resource.status === 'loading' || (resource.status === 'success' && resource.refreshing);
  const [last, setLast] = useState<{ data: Audit; fetchedAt: Date }>();
  useEffect(() => {
    if (resource.status === 'success' && !resource.refreshing) setLast(resource);
    if (resource.status === 'failed' && (denial || !resource.error.retryable)) setLast(undefined);
  }, [resource, denial]);
  if (error?.status === 409) {
    return <Navigate replace to={`?view=startup&limit=${page.limit}&offset=0`} state={{ startupConflict: true }} />;
  }
  const result = resource.status === 'success' && !resource.refreshing ? resource
    : busy || (!denial && error?.retryable) ? last : undefined;
  return <>
    <PageHeader
      title="System"
      annotation="Startup compares saved settings and runtime for loaded services, not all installed files. It cannot predict the next boot."
    >
      <button type="button" className="btn" disabled={busy} onClick={refresh}>
        {busy ? 'Reading saved audit…' : 'Re-read saved audit'}
      </button>
    </PageHeader>
    {navigation(result?.data.host_id ?? 'host')}
    {error?.status === 401 ? <div role="alert">Sign in again to read the saved startup audit.</div>
      : denial ? <div role="alert">{denial}</div>
      : error?.notFound ? <Empty title="No host recorded" explanation="A host record is needed before startup settings can be compared." />
      : error && !result ? <div role="alert">
          {error.status ? 'The backend refused the startup audit request.' : 'Could not reach the saved startup audit.'}
          {' '}Check the connection and re-read the saved audit.
        </div>
      : result ? (
        <Plate quiet>
          <PlateHead title="Startup audit" meta="Saved evidence · ages at read" asOf={result.fetchedAt.toLocaleTimeString()} />
          {busy && <div role="status">Re-reading saved audit. Earlier results shown.</div>}
          {error && <div role="alert">
            <Degraded title="Could not re-read the audit · earlier results shown">
              Check the connection and re-read the saved audit.
            </Degraded>
          </div>}
          <Comparisons audit={result.data} page={page} />
        </Plate>
      ) : <Loading label="Reading saved startup comparisons…" />}
  </>;
}

type Selection = { service: string; target: string };
type Bookmark = {
  inventory: string;
  adjacent?: string[];
  page?: string;
  selection?: Selection;
  filter: number;
  query: string;
};

function Comparisons({ audit, page }: { audit: Audit; page: Page }) {
  const location = useLocation();
  const navigate = useNavigate();
  const saved = (location.state as { startup?: Bookmark } | null)?.startup;
  const [filter, setFilter] = useState(saved?.filter ?? 0);
  const [query, setQuery] = useState(saved?.query ?? '');
  const key = inventoryKey(audit);
  const rowsKey = pageKey(audit);
  const [initial] = useState(() => ({ inventory: key, page: rowsKey }));
  const { inventory, services, comparison_count: total, next_offset: next } = audit;
  const { limit, offset } = page;
  const needle = query.trim().toLowerCase();
  const named = services.filter(row => [row, ...row.inventory_triggers].some(
    unit => unit.canonical_id.toLowerCase().includes(needle),
  ));
  const rows = named.filter((filters[filter] ?? filters[0]!).matches);
  const selected = saved?.selection;
  const focus = useRef<HTMLAnchorElement>(null);
  useEffect(() => { focus.current?.focus(); }, []);

  if ((saved && saved.inventory !== key) || (offset > 0 && initial.inventory !== key)) {
    return <Restart reason="Host, inventory or comparison counts changed" limit={limit} />;
  }
  if ((saved?.page && saved.page !== rowsKey) || (offset > 0 && initial.page !== rowsKey)) {
    return <Restart reason="The saved comparisons on this page changed" limit={limit} />;
  }
  if (saved?.adjacent && services.some(row => saved.adjacent?.includes(row.object_id))) {
    return <Restart reason="A service moved between pages" limit={limit} />;
  }
  if (!inventory) {
    return <Empty title="No saved unit inventory" explanation="Open Units and choose Observe units to collect an inventory." />;
  }
  if (offset > 0 && !services.length) {
    return <Restart reason="This page is outside the saved comparisons" limit={limit} />;
  }

  // Keep the exact return link, not a row number or a copy of the results.
  // Link then pushes the destination, leaving this entry for browser Back.
  const bookmark: Bookmark = { inventory: key, filter, query };
  function remember(event?: MouseEvent, selection?: Selection) {
    if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
    navigate(location, { replace: true, state: { startup: { ...bookmark, page: rowsKey, selection } } });
  }
  function unitLink(service: Service, unit: Pick<Service, 'object_id' | 'canonical_id'>) {
    const target = unit.object_id;
    const returning = selected?.service === service.object_id && selected.target === target;
    return (
      <Link to={`/system/${encodeURIComponent(target)}`} className="mono" ref={returning ? focus : null}
        onClick={event => remember(event, { service: service.object_id, target })}>
        {unit.canonical_id}
      </Link>
    );
  }
  const pageLink = (start: number, label: string) => (
    <Link className="btn sm" to={`/system?view=startup&limit=${limit}&offset=${start}`}
      state={{ startup: {
        ...bookmark,
        adjacent: Math.abs(start - offset) >= limit ? services.map(row => row.object_id) : [],
      } }} onClick={event => remember(event)}>{label}</Link>
  );
  const incomplete = inventory.status !== 'ok' || inventory.freshness !== 'current'
    || inventory.issue_count > 0 || inventory.missing_count > 0;
  const selectionLost = selected && !services.some(row => row.object_id === selected.service &&
    [row, ...row.inventory_triggers].some(unit => unit.object_id === selected.target));
  return <>
    <PlateBody>
      <div className={styles.inventory}>
        <strong>{total} comparisons · {audit.service_count} recorded services</strong>
        <span>Inventory: {inventory.status} · {inventory.freshness} · {age(inventory.age_seconds)}</span>
        <span>{inventory.missing_count} missing · {inventory.issue_count} {inventory.issue_count === 1 ? 'issue' : 'issues'}</span>
        <details>
          <summary>Source</summary>
          Host <code>{audit.host_id}</code> · sweep <code>{inventory.sweep_id}</code>
        </details>
      </div>
      {incomplete && (
        <Degraded title="Limited inventory evidence">
          Missing services cannot be ruled out. For a new observation, open Units and choose Observe units.
        </Degraded>
      )}
      {selectionLost && <div role="alert">The previously opened unit is no longer linked here.</div>}
      {services.length > 0 && (
        <div className={styles.paging}>
          <span>Comparisons {offset + 1}–{offset + services.length} of {total}</span>
          {offset > 0 && pageLink(Math.max(0, offset - limit), 'Previous')}
          {next !== null && pageLink(next, 'Next')}
          <label>Per page{' '}
            <select className={styles.select} value={limit}
              onChange={event => {
                remember();
                navigate(`/system?view=startup&limit=${event.target.value}&offset=0`, { state: { startup: bookmark } });
              }}>
              {[...new Set([20, 50, 100, 200, limit])].sort((a, b) => a - b).map(size =>
                <option key={size}>{size}</option>)}
            </select>
          </label>
          <span>Pages aren’t pinned. Changes can skip or repeat services.</span>
        </div>
      )}
      {services.length > 0 && (
        <div className={styles.filters}>
          <label className={styles.search}>
            <span className="visually-hidden">Search this page by service or trigger</span>
            <input type="search" className={styles.input} placeholder="Service or trigger on this page…"
              value={query} onChange={event => setQuery(event.target.value)} />
          </label>
          <label>On this page · recorded matches{' '}
            <select className={styles.select} value={filter} onChange={event => setFilter(Number(event.target.value))}>
              {filters.map(({ label, matches }, index) =>
                <option value={index} key={label}>{label} ({named.filter(matches).length})</option>)}
            </select>
          </label>
          <span className={styles.resultCount} role="status">{rows.length} of {services.length} shown</span>
        </div>
      )}
    </PlateBody>
    {!services.length ? (
      <Empty title="No saved comparisons"
        explanation="Only selected setting and runtime combinations are returned. This is not a health check." />
    ) : !rows.length ? (
      <Empty title="No matches on this page" explanation="Try another page or clear the filters.">
        <button type="button" className="btn sm" onClick={() => { setQuery(''); setFilter(0); }}>Clear filters</button>
      </Empty>
    ) : (
      <StartupRows rows={rows} inventoryId={inventory.sweep_id} unitLink={unitLink} />
    )}
  </>;
}

function StartupRows({ rows, inventoryId, unitLink }: {
  rows: Service[];
  inventoryId: string;
  unitLink: (service: Service, unit: Pick<Service, 'object_id' | 'canonical_id'>) => ReactNode;
}) {
  return (
      <div className={overview.overview}>
        <p className={overview.summary}>
          A preset is a default. Disabled or static services can still be activated.
          {' '}Links show up to four recorded waiting timers or active sockets, not every activation path or proof of a run.
        </p>
        <div className={overview.head} aria-hidden="true">
          <span>Service</span><span>Unit file</span><span>Runtime</span><span>Triggers</span><span>Evidence</span>
        </div>
        <ol className={overview.list} aria-label="Startup comparisons">
          {rows.map(row => (
            <li key={row.object_id}>
              <dl className={overview.row}>
                <div>
                  <dt>Service</dt>
                  <dd>
                    {unitLink(row, row)}
                    <span className={row.comparison === 'enabled_failed' ? styles.failed : overview.note}>
                      {comparisons[row.comparison]}
                    </span>
                    {successfulInactiveOneshot(row) && <span className={overview.note}>
                      A oneshot can finish normally and be inactive. This result alone does not prove it ran.
                    </span>}
                  </dd>
                </div>
                <div>
                  <dt>Unit file</dt>
                  <dd>
                    {row.unit_file_state ?? 'unknown'}
                    <span className={overview.note}>Preset: {row.unit_file_preset ?? 'unknown'}</span>
                    <span className={overview.note}>Transient: {row.transient === null ? 'unknown' : row.transient ? 'yes' : 'no'}</span>
                  </dd>
                </div>
                <div>
                  <dt>Runtime</dt>
                  <dd>
                    <span className={row.active_state === 'failed' ? styles.failed : undefined}>
                      {row.active_state ?? 'unknown'} · {row.sub_state ?? 'unknown'}
                    </span>
                    <span className={overview.note}>Load: {row.load_state ?? 'unknown'}</span>
                    <span className={overview.note}>Type: {row.service_type ?? 'unknown'}</span>
                    <span>Result: {row.result ?? 'unknown'}</span>
                  </dd>
                </div>
                <div>
                  <dt>Triggers</dt>
                  <dd>
                    {row.inventory_triggers.map(trigger => (
                      <div key={trigger.object_id}>
                        {unitLink(row, trigger)}
                        <span className={overview.note}>{trigger.freshness} · {age(trigger.age_seconds)}</span>
                      </div>
                    ))}
                    {!row.trigger_count && <span className={overview.note}>
                      {row.observation_sweep_id === inventoryId ? 'None reported' : 'Withheld · newer service observation'}
                    </span>}
                    {row.trigger_count > row.inventory_triggers.length &&
                      <span>{row.inventory_triggers.length} of {row.trigger_count} links shown</span>}
                  </dd>
                </div>
                <div>
                  <dt>Evidence</dt>
                  <dd>
                    {row.freshness} · {age(row.age_seconds)}
                    <span className={overview.note}>{row.fidelity} · {row.gap_count} gaps</span>
                    {row.observation_sweep_id !== inventoryId && (
                      <details><summary>Newer observation</summary>
                        <code>{row.observation_sweep_id}</code>
                      </details>
                    )}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ol>
      </div>
  );
}
