/**
 * System — stored units and startup audit, plus explicitly requested snapshots.
 *
 * 304 units on the host this was built against, so search and filtering are not a nicety.
 * Both are client-side: the endpoint takes no query parameters, and pulling the whole
 * bounded loaded-unit estate once is cheaper than a round trip per keystroke. If the estate
 * ever outgrows that, the seam is this component and a `q`/`limit` parameter on the endpoint.
 */
import { useCallback, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import type { SystemdUnitList } from '@/api/types';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { DataTable } from '@/components/primitives/DataTable';
import { StatusMark, StatusPill } from '@/components/semantic/StatusPill';
import { ManagementChip } from '@/components/semantic/SemanticGlyph';
import { ObservationOutcome } from '@/components/semantic/ObservationOutcome';
import { Value } from '@/components/semantic/UnknownValue';
import { ResourceView } from '@/components/states/ResourceView';
import { Empty, Degraded } from '@/components/states/SurfaceState';
import { PageHeader } from '../PageHeader';
import { ScopeBar } from '@/components/layout/ScopeBar';
import { useHostName } from '@/hooks/useEstateCounts';
import { activeSince } from '@/domain/systemd';
import { SweepCaveat, SweepFoot } from '@/dashboard/widgets/shared';
import { inventoryMembership, membershipCounts } from '@/domain/inventory';
import {
  capabilityStatus,
  unitActiveState,
  unitFileState,
  unitLoadState,
} from '@/domain/vocabulary';
import styles from './SystemList.module.css';
import { ClockStatus } from './ClockStatus';
import { KernelStatus } from './KernelStatus';
import { PackageStatus } from './PackageStatus';
import { SocketOverview } from './SocketOverview';
import { StartupAudit } from './StartupAudit';
import { TimerOverview } from './TimerOverview';
import { useSystemdObservation } from './useSystemdObservation';

const UNIT_TYPES = ['service', 'socket', 'timer', 'target', 'mount', 'path'] as const;
const RECOGNIZED_TYPES: Set<string> = new Set(UNIT_TYPES);
const ACTIVE_STATES = ['active', 'inactive', 'failed', 'activating', 'deactivating'] as const;

function effectiveType(params: URLSearchParams): string {
  const raw = params.get('type');
  if (!raw) return '';
  return RECOGNIZED_TYPES.has(raw) ? raw : '';
}

export function SystemList(): JSX.Element {
  const [params] = useSearchParams();
  const location = useLocation();
  const view = params.get('view');
  if (view === 'startup' || view === 'clock' || view === 'kernel' || view === 'packages') {
    if (params.has('type')) {
      const clean = new URLSearchParams(params);
      clean.delete('type');
      return <Navigate replace to={`?${clean}`} state={location.state as unknown} />;
    }
    if (view === 'startup') {
      return <StartupAudit key={location.key} navigation={host => <SystemNavigation view={view} hostName={host} />} />;
    }
    return <Snapshot key={location.key} view={view} />;
  }
  return <Units />;
}

function Snapshot({ view }: { view: 'clock' | 'kernel' | 'packages' }) {
  const Status = { clock: ClockStatus, kernel: KernelStatus, packages: PackageStatus }[view];
  return <Status navigation={<SystemNavigation view={view} hostName={useHostName()} />} />;
}

function SystemNavigation({ view, hostName, list, readAt }: {
  view?: 'startup' | 'clock' | 'kernel' | 'packages';
  hostName: string;
  list?: SystemdUnitList | undefined;
  readAt?: Date | undefined;
}) {
  const [params] = useSearchParams();
  const type = effectiveType(params);
  const count = (kind: string) => list?.units.filter(unit => unit.unit_type === kind).length;
  return (
    <ScopeBar
      crumbs={[{ label: hostName, to: '/' }, { label: 'system' }]}
      tabs={[
        {
          to: '/system', label: 'Units', count: list?.count,
          current: !view && !['service', 'timer', 'socket'].includes(type),
        },
        { to: '/system?type=service', label: 'Services', count: count('service'), current: !view && type === 'service' },
        { to: '/system?type=timer', label: 'Timers', count: count('timer'), current: !view && type === 'timer' },
        { to: '/system?type=socket', label: 'Sockets', count: count('socket'), current: !view && type === 'socket' },
        { to: '/system?view=startup', label: 'Startup', current: view === 'startup' },
        { to: '/system?view=clock', label: 'Clock', current: view === 'clock' },
        { to: '/system?view=kernel', label: 'Kernel', current: view === 'kernel' },
        { to: '/system?view=packages', label: 'Packages', current: view === 'packages' },
      ]}
      observedAt={readAt}
    />
  );
}

function Units(): JSX.Element {
  const {
    resource,
    outcome,
    storedReadError,
    refreshInventory,
    retryStoredRead,
  } = useSystemdObservation();
  const hostName = useHostName();
  const [params, setParams] = useSearchParams();
  const type = effectiveType(params);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string>('');
  const refreshPending = outcome?.phase === 'observing' || outcome?.phase === 'reading';

  const setType = useCallback(
    (value: string) => {
      const next = new URLSearchParams(params);
      if (value) next.set('type', value);
      else next.delete('type');
      setParams(next, { replace: false });
    },
    [params, setParams],
  );

  const listCount = resource.status === 'success' ? resource.data.count : undefined;

  return (
    <>
      <PageHeader
        title="System"
        count={listCount}
        annotation="The system manager's bounded loaded-unit estate, read through the official D-Bus API. LocalPlane never loads a unit to look at it, so a unit systemd has not loaded does not appear here. Stored records stay visible until an explicit observation and a successful stored-record reread."
      >
        <button
          type="button"
          className="btn"
          onClick={refreshInventory}
          disabled={refreshPending}
        >
          {refreshPending ? 'Observing units…' : 'Observe units'}
        </button>
      </PageHeader>

      <ObservationOutcome
        outcome={outcome}
        subject="Systemd units"
        hasStoredRecords={resource.status === 'success'}
        resultSummary={(result) => (
          <>
            {' '}Agent returned status <code>{result.status}</code> · {result.unit_count} unit{result.unit_count === 1 ? '' : 's'} · sweep <code>{result.sweep_id}</code>.
            {result.inventory_complete === false || result.truncated ? ' The loaded-unit inventory was bounded or truncated.' : ''}
            {result.issues.length > 0 ? ` ${result.issues.length} issue${result.issues.length === 1 ? '' : 's'} reported.` : ''}
          </>
        )}
        onRefresh={refreshInventory}
        onRetryStoredRead={retryStoredRead}
      />
      {storedReadError && outcome?.phase !== 'reread_failed' ? (
        <div role="alert" style={{ marginBottom: 14 }}>
          <Degraded tone="unknown" title="Stored unit records could not be re-read">
            {resource.status === 'success' ? 'The last visible records remain on screen.' : 'No stored records are currently visible.'}{' '}
            <button type="button" className="btn sm" onClick={retryStoredRead}>Re-read stored records</button>
          </Degraded>
        </div>
      ) : null}

      <SystemNavigation
        hostName={hostName}
        list={resource.status === 'success' ? resource.data : undefined}
        readAt={resource.status === 'success' ? resource.fetchedAt : undefined}
      />
      <ResourceView resource={resource} what="unit list" loadingLabel="Reading units…">
        {(list, meta) => {
          const needle = query.trim().toLowerCase();
          const managed = list.units.filter((u) => u.management.state === 'managed').length;
          const failedUnits = list.units.filter((u) => u.active_state === 'failed');
          const failedLatest = failedUnits.filter((u) => u.observed_in_latest_sweep === true).length;
          const failedRetained = failedUnits.filter((u) => u.observed_in_latest_sweep === false).length;
          const failedUnknown = failedUnits.length - failedLatest - failedRetained;
          const membership = membershipCounts(list.units);
          const units = list.units.filter((unit) => {
            if (type && unit.unit_type !== type) return false;
            if (active && unit.active_state !== active) return false;
            if (!needle) return true;
            return (
              unit.canonical_id.toLowerCase().includes(needle) ||
              (unit.description ?? '').toLowerCase().includes(needle) ||
              (type === 'socket' && unit.socket?.listen?.some(({ kind, address }) =>
                `${kind} ${address}`.toLowerCase().includes(needle)))
            );
          });

          return (
            <>
              {/* The unit list is the one envelope carrying its capability. An unavailable
                  capability and an empty estate are indistinguishable without it. */}
              {list.capability && list.capability.status !== 'available' ? (
              <div className={styles.capabilityNotice}>
                <Degraded title="The systemd observation capability is not fully available">
                  <StatusPill
                    semantic={capabilityStatus(list.capability.status)}
                    size="sm"
                    token={list.capability.capability}
                  />{' '}
                  {list.capability.reason ?? ''} — what is listed below is what could be read.
                </Degraded>
              </div>
            ) : null}

            <Plate quiet>
              <PlateHead
                title="Units"
                meta="stored loaded-unit observations, including retained history"
                asOf={meta.fetchedAt.toLocaleTimeString()}
                chips={
                  <>
                    <span className={styles.chip}>
                      <b>{managed}</b> managed
                    </span>
                    <span className={styles.chip} title="retained stored records returned">
                      <b>{list.count}</b> stored
                    </span>
                    <span className={styles.chip}>
                      <b>{membership.latestSighted}</b>{' '}
                      latest-sighted
                    </span>
                    {membership.retainedNotSeen > 0 ? (
                      <span className={styles.chip}>
                        <b>{membership.retainedNotSeen}</b>{' '}
                        retained
                      </span>
                    ) : null}
                    {membership.membershipUnknown > 0 ? (
                      <span className={styles.chip}>
                        <b>{membership.membershipUnknown}</b>{' '}
                        membership unknown
                      </span>
                    ) : null}
                    {failedLatest > 0 ? (
                      <span className={`${styles.chip} ${styles.chipBad}`}>
                        <b>{failedLatest}</b> latest-sighted reported failed
                      </span>
                    ) : null}
                    {failedRetained > 0 ? (
                      <span className={styles.chip}>
                        <b>{failedRetained}</b> retained historical failure{failedRetained === 1 ? '' : 's'}
                      </span>
                    ) : null}
                    {failedUnknown > 0 ? (
                      <span className={styles.chip}>
                        <b>{failedUnknown}</b> reported failed, membership unknown
                      </span>
                    ) : null}
                  </>
                }
              />
              <PlateBody>
                <div className={styles.filters}>
                  <label className={styles.search}>
                    <span className="visually-hidden">
                      {type === 'socket' ? 'Search sockets by name, description or listener' : 'Search units'}
                    </span>
                    <input
                      type="search"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={type === 'socket' ? 'Name, description or listener…' : 'Search by unit name or description…'}
                      className={styles.input}
                    />
                  </label>

                  <label className={styles.filter}>
                    <span className="visually-hidden">Unit type</span>
                    <select
                      value={type}
                      onChange={(event) => setType(event.target.value)}
                      className={styles.select}
                    >
                      <option value="">All types</option>
                      {UNIT_TYPES.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                  </label>

                  <label className={styles.filter}>
                    <span className="visually-hidden">Active state</span>
                    <select
                      value={active}
                      onChange={(event) => setActive(event.target.value)}
                      className={styles.select}
                    >
                      <option value="">All states</option>
                      {ACTIVE_STATES.map((option) => (
                        <option key={option} value={option}>{option}</option>
                      ))}
                    </select>
                  </label>

                  <span className={styles.resultCount}>
                    {units.length} of {list.count}
                  </span>
                </div>

                <SweepCaveat sweep={list.last_sweep} />
              </PlateBody>

              {type === 'timer' && units.length > 0 ? (
                <TimerOverview list={list} timers={units} readAt={meta.fetchedAt} />
              ) : type === 'socket' && units.length > 0 ? (
                <SocketOverview list={list} sockets={units} />
              ) : <DataTable
                caption="systemd units"
                rows={units}
                rowKey={(row) => row.object_id}
                emptyState={
                  <Empty
                    title={needle || type || active ? 'No unit matches' : 'No units'}
                    explanation={
                      needle || type || active
                        ? 'No loaded unit matches these filters.'
                        : 'Nothing has read the systemd estate, or the manager reported no loaded units.'
                    }
                  />
                }
                columns={[
                  {
                    key: 'mark',
                    header: '',
                    width: '30px',
                    align: 'center',
                    render: (row) => <StatusMark semantic={unitActiveState(row.active_state)} />,
                  },
                  {
                    key: 'unit',
                    header: 'Unit',
                    render: (row) => (
                      <Link to={`/system/${row.object_id}`} className="mono">
                        {row.canonical_id}
                      </Link>
                    ),
                  },
                  {
                    key: 'description',
                    header: 'Description',
                    render: (row) => <Value value={row.description} />,
                  },
                  {
                    key: 'load',
                    header: 'Load',
                    render: (row) => (
                      <StatusPill semantic={unitLoadState(row.load_state)} size="sm" />
                    ),
                  },
                  {
                    key: 'active',
                    header: 'Active',
                    render: (row) => (
                      <StatusPill semantic={unitActiveState(row.active_state)} size="sm" />
                    ),
                  },
                  { key: 'sub', header: 'Sub', render: (row) => <Value value={row.sub_state} mono /> },
                  {
                    key: 'file',
                    header: 'Unit file',
                    render: (row) => (
                      <StatusPill semantic={unitFileState(row.unit_file_state)} size="sm" />
                    ),
                  },
                  {
                    key: 'management',
                    header: 'Management',
                    render: (row) => <ManagementChip state={row.management.state} />,
                  },
                  {
                    key: 'membership',
                    header: 'Latest inventory',
                    render: (row) => (
                      <StatusPill semantic={inventoryMembership(row.observed_in_latest_sweep)} size="sm" />
                    ),
                  },
                  {
                    key: 'since',
                    header: 'Since',
                    render: (row) => (
                      <Value
                        value={activeSince(row)}
                        reason="the manager reports no activation time for this unit"
                      />
                    ),
                  },
                ]}
              />}
              <SweepFoot sweep={list.last_sweep} subject="systemd units" />
          </Plate>
          </>
        );
      }}
    </ResourceView>
  </>
  );
}
