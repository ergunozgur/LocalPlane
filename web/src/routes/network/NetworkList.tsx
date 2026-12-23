import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { Link, NavigationType, useLocation, useNavigate, useNavigationType, useSearchParams } from 'react-router-dom';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { ManagementChip } from '@/components/semantic/SemanticGlyph';
import { ObservationOutcome } from '@/components/semantic/ObservationOutcome';
import { ResourceView } from '@/components/states/ResourceView';
import { Degraded } from '@/components/states/SurfaceState';
import { PageHeader } from '../PageHeader';
import { ScopeBar } from '@/components/layout/ScopeBar';
import { useHostName } from '@/hooks/useEstateCounts';
import { AddressingSummary } from './AddressingSummary';
import { InterfaceTable } from './InterfaceTable';
import { InterfaceLinkState } from './InterfaceLinkState';
import { InterfaceTraffic } from './InterfaceTraffic';
import { historyFor, trafficSeries, useTrafficHistory } from './trafficHistory';
import { readProblem } from './trafficPair';
import { LinkDesigner } from './links/LinkDesigner';
import { Uplinks } from './uplinks/Uplinks';
import { RouteWorkspace } from './routes/RouteWorkspace';
import { DnsView } from './dns/DnsView';
import { Neighbours } from './neighbours/Neighbours';
import { exactSource } from './interfaceRecords';
import { accessLost } from './useConnectivity';
import styles from './InterfacePanels.module.css';
import { SweepCaveat, SweepFoot } from '@/dashboard/widgets/shared';
import { membershipCounts } from '@/domain/inventory';
import { formatTimestamp } from '@/domain/format';
import { useNetworkObservation } from './useNetworkObservation';

type ReturnLink = { host: string; href: string; origin?: string };

// Keep only the exact destination and its origin in the list history entry.
// Neither a display name nor a row index survives duplicate names and reordering.
function useInterfaceReturn(host: string | undefined) {
  const location = useLocation();
  const navigate = useNavigate();
  const action = useNavigationType();
  const results = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (!results.current || restored.current) return;
    restored.current = true;
    const saved = (location.state as { returnLink?: ReturnLink } | null)?.returnLink;
    if (action !== NavigationType.Pop || !saved || saved.host !== host || document.activeElement !== document.body) return;
    const links = Array.from(results.current.querySelectorAll<HTMLAnchorElement>('a[href]'));
    const sameTarget = links.filter(link => link.getAttribute('href') === saved.href);
    const match = sameTarget.find(link => link.dataset.origin === saved.origin);
    (match ?? sameTarget[0] ?? results.current.querySelector<HTMLElement>('a[aria-current="page"]'))?.focus();
  }, [action, host, location.state]);

  function remember(href: string, origin?: string) {
    const returnLink = { host, href, origin };
    navigate(location, { replace: true, state: { ...location.state as object, returnLink } });
  }
  function capture(event: MouseEvent) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="/network/"]');
    if (link) remember(link.getAttribute('href')!, link.dataset.origin);
  }
  return { results, capture, remember };
}

export function NetworkList(): JSX.Element {
  const {
    resource,
    outcome,
    storedReadError,
    refreshInventory,
    retryStoredRead,
  } = useNetworkObservation();
  const hostName = useHostName();
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const uplinks = params.get('view') === 'uplinks';
  const routes = params.get('view') === 'routes';
  const dns = params.get('view') === 'dns';
  const neighbours = params.get('view') === 'neighbours';
  const scoped = routes || dns || neighbours;
  const traffic = params.get('view') === 'traffic';
  const interfaces = !uplinks && !scoped && !traffic;
  const inventory = resource.status === 'success' ? resource : null;
  const { results, capture, remember } = useInterfaceReturn(inventory?.data.host_id);
  const selected = scoped && inventory && exactSource(inventory.data, params);
  function peer(view: string) {
    const next = new URLSearchParams(params);
    if (view) next.set('view', view);
    else next.delete('view');
    if (!selected || !['routes', 'dns', 'neighbours'].includes(view)) next.delete('source');
    return `/network${next.size ? `?${next}` : ''}${hash}`;
  }
  const refreshPending = outcome?.phase === 'observing' || outcome?.phase === 'reading';

  // The inventory hook can retain a previous list across failed retries. A
  // later transport error must not restore a refused list on any peer.
  const denied = accessLost(storedReadError) || (outcome && 'error' in outcome && accessLost(outcome.error));
  const [refusedRead, setRefusedRead] = useState<Date>();
  if (denied && inventory && refusedRead !== inventory.fetchedAt) setRefusedRead(inventory.fetchedAt);
  const hidden = denied || (inventory && refusedRead === inventory.fetchedAt);
  const listCount = inventory?.data.count;
  const history = useTrafficHistory(!hidden && listCount ? inventory?.data.host_id : undefined, interfaces || traffic);
  if (inventory && (hidden || (scoped && storedReadError))) {
    return <div className="outcome" role="alert">
      {denied ? 'Network access lost. Reload after access is restored.' : 'Stored interface read failed. Network evidence hidden.'}
      {storedReadError && <button type="button" className="btn sm" disabled={inventory.refreshing}
        onClick={retryStoredRead}>Re-read stored records</button>}
    </div>;
  }

  return (
    <>
      <PageHeader
        title={routes ? 'Routes' : dns ? 'DNS' : neighbours ? 'Neighbours' : traffic ? 'Traffic' : 'Network'}
        count={interfaces || traffic ? listCount : undefined}
        annotation={traffic ? 'Stored totals can reset · sample times may differ.' : undefined}
      >
        <button
          type="button"
          className="btn"
          onClick={refreshInventory}
          disabled={refreshPending}
        >
          {refreshPending ? 'Observing network…' : 'Observe network'}
        </button>
      </PageHeader>

      <ObservationOutcome
        outcome={outcome}
        subject="Network"
        hasStoredRecords={resource.status === 'success'}
        resultSummary={(result) => (
          <>
            {' '}Agent returned status <code>{result.status}</code> · {result.object_count} interface{result.object_count === 1 ? '' : 's'} · {result.observation_count} observation{result.observation_count === 1 ? '' : 's'} · sweep <code>{result.sweep_id}</code>.
            {result.issues.length > 0 ? ` ${result.issues.length} issue${result.issues.length === 1 ? '' : 's'} reported.` : ''}
            {result.providers && result.providers.length > 0
              ? ` ${result.providers.length} ownership provider${result.providers.length === 1 ? '' : 's'} consulted.`
              : ''}
          </>
        )}
        onRefresh={refreshInventory}
        onRetryStoredRead={retryStoredRead}
      />
      {storedReadError && outcome?.phase !== 'reread_failed' ? (
        <div className="outcome" role="alert">
          <Degraded tone="unknown" title="Stored interface records could not be re-read">
            {resource.status === 'success' ? 'The last visible records remain on screen.' : 'No stored records are currently visible.'}{' '}
            <button type="button" className="btn sm" onClick={retryStoredRead}>Re-read stored records</button>
          </Degraded>
        </div>
      ) : null}

      <ResourceView resource={resource} what="interface list" loadingLabel="Reading interfaces…">
        {(list, meta) => {
          const membership = membershipCounts(list.interfaces);
          const sweep = list.last_sweep;
          const completed = sweep?.freshness === 'never_observed' ? null : formatTimestamp(sweep?.completed_at);
          const counts = (
            <div className={styles.coverage}>
              <span><b>{list.count}</b> stored</span>
              <span><b>{membership.latestSighted}</b> latest-sighted</span>
              {membership.retainedNotSeen > 0 && <span><b>{membership.retainedNotSeen}</b> retained</span>}
              {membership.membershipUnknown > 0 && <span><b>{membership.membershipUnknown}</b> membership unknown</span>}
              {sweep && <span>Inventory · {completed ?? 'time unknown'}{sweep.freshness === 'stale' && ' · stale'}</span>}
            </div>
          );
          const caveat = SweepCaveat({ sweep: list.last_sweep });
          const foot = !list.last_sweep && list.interfaces.length > 0 ? (
            <PlateFoot>No inventory sweep recorded. These are stored interface records.</PlateFoot>
          ) : <SweepFoot sweep={list.last_sweep} subject="interfaces" />;
          const pending = meta.refreshing || refreshPending;
          const stored = historyFor(history, list.host_id);
          const series = new Map(interfaces && stored
            ? list.interfaces.map(row => [row.object_id, trafficSeries(stored, list.host_id, row)] as const) : []);
          const problem = readProblem(list, outcome, pending, !!storedReadError);
          const failed = !pending && (!!problem || (!!outcome && outcome.phase !== 'complete'));
          return (
          <div ref={results} onClickCapture={interfaces || uplinks ? capture : undefined}>
            <ScopeBar
              stackTabs
              crumbs={[{ label: hostName, to: '/' }, { label: 'network' }]}
              tabs={[
                {
                  to: peer(''),
                  label: 'Interfaces',
                  count: list.count,
                  current: interfaces,
                  drift: list.interfaces.some((item) => item.reconciliation === 'drifted'),
                },
                { to: peer('uplinks'), label: 'Uplinks', current: uplinks },
                { to: peer('routes'), label: 'Routes', current: routes },
                { to: peer('dns'), label: 'DNS', current: dns },
                { to: peer('neighbours'), label: 'Neighbours', current: neighbours },
                { to: peer('traffic'), label: 'Traffic', current: traffic },
              ]}
              observedAt={meta.fetchedAt}
            />

            {uplinks ? (
              <Uplinks list={list} fetchedAt={meta.fetchedAt} blocked={pending || failed} />
            ) : routes ? (
              <RouteWorkspace list={list} blocked={pending || failed} />
            ) : dns ? (
              <DnsView list={list} blocked={pending || failed} />
            ) : neighbours ? (
              <Neighbours list={list} blocked={pending || failed} />
            ) : traffic ? (
              <InterfaceTraffic key={list.host_id} list={list} history={history} blocked={problem}
                coverage={<>{counts}{caveat}</>} foot={foot} />
            ) : (
              <div className={styles.grid}>
                <LinkDesigner key={list.host_id} list={list} fetchedAt={meta.fetchedAt} pending={pending} failed={failed} />
                <Plate lead className={styles.inventory}>
                  <PlateHead
                    title="Interfaces"
                    meta="all stored records"
                    chips={(['managed', 'observed', 'observe_only'] as const).map(state => (
                      <span key={state} className={styles.stateCount}>
                        <b>{list.interfaces.filter(i => i.management.state === state).length}</b>
                        <ManagementChip state={state} size="sm" />
                      </span>
                    ))}
                    asOf={`read ${meta.fetchedAt.toLocaleTimeString()}`}
                  >
                    <Link to={peer('uplinks')} className="btn sm quiet">Uplinks ›</Link>
                  </PlateHead>
                  {caveat && <PlateBody tight>{caveat}</PlateBody>}
                  <InterfaceTable list={list} series={series} remember={remember} />
                  {Array.from(series.values()).some(points => points.some(p => p.interval && (p.interval.rx !== null || p.interval.tx !== null))) &&
                    <div className={styles.coverage}>Trends · RX / TX interval averages (B/s) if continuous · per-interface scale · stored order</div>}
                  {counts}
                  {foot}
                </Plate>
                <AddressingSummary interfaces={list.interfaces} observedAt={meta.fetchedAt} />
                <InterfaceLinkState interfaces={list.interfaces} series={series} history={history} uplinks={peer('uplinks')} />
              </div>
            )}
        </div>);
      }}
    </ResourceView>
  </>
  );
}
