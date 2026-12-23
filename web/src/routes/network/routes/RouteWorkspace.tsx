import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { ConnectivityEvidence, ConnectivityRoute, NetworkInterfaceList } from '@/api/types';
import { Counter } from '@/components/primitives/Chip';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { ContextTable } from '../InterfaceRecord';
import { SourcePicker } from '../SourcePicker';
import { useStoredSource } from '../useStoredSource';
import { accessLost } from '../useConnectivity';
import { connectivityLink } from '../uplinks/evidence';
import fields from '../NetworkList.module.css';
import actions from '../uplinks/Uplinks.module.css';
import { DefaultPath, PolicyRules } from './RoutingContext';
import { initial, validateRouting, selectRoutes, type Filters } from './records';
import styles from './Routes.module.css';

const pageSize = 50;

function RouteTable({ rows }: { rows: ConnectivityRoute[] }) {
  return <ContextTable caption="Recorded routes" rows={rows.map((route, index) => ({ ...route, index }))}
    rowKey={row => String(row.index)} columns={[
      { key: 'destination', header: 'Destination', render: row => <>
        <strong>{row.destination}</strong><span className={styles.sub}>{row.family === 'ipv4' ? 'IPv4' : 'IPv6'}</span>
      </> },
      { key: 'via', header: 'Via', render: row => row.nexthops?.length
        ? row.nexthops.map((hop, i) => <div key={i}><Value value={hop.gateway} reason="No gateway reported" /></div>)
        : <Value reason="No next hop reported" /> },
      { key: 'device', header: 'Device', render: row => row.nexthops?.length
        ? row.nexthops.map((hop, i) => <div key={i}>
          <Value value={hop.interface} />{hop.ifindex != null && ` #${hop.ifindex}`}
          {hop.weight != null && ` · weight ${hop.weight}`}
        </div>) : <Value reason="Device unknown" /> },
      { key: 'proto', header: 'Proto', render: row => <Value value={row.protocol} /> },
      { key: 'metric', header: 'Metric', align: 'right', render: row => <Value value={row.metric} /> },
      { key: 'table', header: 'Table', render: row => <Value value={row.table} /> },
      { key: 'type', header: 'Type / scope', render: row => <>
        <Value value={row.route_type} /><span className={styles.sub}><Value value={row.scope} /></span>
      </> },
    ]} />;
}

function Controls({ filters, tables, update }: {
  filters: Filters; tables: [string, string][]; update: (change: Partial<Filters>) => void;
}) {
  return <div className={`${fields.filters} ${styles.tools}`}>
    <div role="group" aria-label="Address family" className={styles.family}>
      {['', 'ipv4', 'ipv6'].map(family => <button key={family} type="button" aria-pressed={family === filters.family}
        onClick={() => update({ family })}>{family === 'ipv4' ? 'IPv4' : family === 'ipv6' ? 'IPv6' : 'Both'}</button>)}
    </div>
    <label>Table
      <select value={filters.table} onChange={event => update({ table: event.target.value })}>
        <option value="">All tables</option>
        {filters.table && !tables.some(([key]) => key === filters.table)
          ? <option value={filters.table}>No longer reported</option> : null}
        {tables.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    <label>Sort
      <select value={filters.sort} onChange={event => update({ sort: event.target.value })}>
        <option value="table">Family · table · metric</option>
        <option value="metric">Metric ↑</option>
        <option value="destination">Destination</option>
        <option value="device">First device</option>
      </select>
    </label>
  </div>;
}

function RouteFoot({ evidence: e, agent, id }: { evidence: ConnectivityEvidence; agent: string | null | undefined; id: string }) {
  return <PlateFoot source={e.source ?? 'Source unknown'}>
    <span>{e.status} · {e.completeness} · {e.freshness} at read · {e.observed_at ?? 'time unknown'}</span>
    <span>{e.vantage ?? 'Namespace unknown'}</span>
    {e.agent_instance_id && e.agent_instance_id !== agent && <span>Agent differs from or cannot be matched to inventory.</span>}
    {e.gaps?.map((gap, i) => <span className={styles.warning} key={i}>{gap}</span>)}
    {e.status === 'observed' && <span>Routes are unattributed. Device names do not identify interface records. — not reported.</span>}
    <Link to={connectivityLink(id)}>Open route diagnostics in Connectivity ›</Link>
  </PlateFoot>;
}

export function RouteWorkspace({ list, blocked }: { list: NetworkInterfaceList; blocked: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const selection = useStoredSource(list, blocked, 'routes', validateRouting);
  const { id, snapshot, failure: error, reading, readAt, refresh } = selection;
  const state = location.state as { routing?: Filters & { page?: number } } | null;
  const filters = state?.routing ?? initial;
  function update(change: Partial<Filters>, page = 0) {
    navigate(location, { replace: true, state: { ...state, routing: { ...filters, ...change, page } } });
  }

  const { rows, policy, tables } = selectRoutes(snapshot?.routes.value ?? [], snapshot?.rules.value ?? [], filters);
  const start = Math.min(state?.routing?.page ?? 0, Math.max(0, Math.ceil(rows.length / pageSize) - 1)) * pageSize;
  const routes = snapshot?.routes;
  const empty = blocked ? 'Routes paused · interface inventory is pending or could not be verified.'
    : !list.interfaces.length ? 'No stored interfaces. Use Observe network to check inventory.'
    : !list.host_id ? 'Inventory host unknown. Re-read stored records before choosing a source.'
    : !id ? 'Choose a stored interface observation to inspect its network namespace.'
    : reading ? 'Reading stored routing evidence…'
    : !routes?.value ? 'Routes unknown. Open Connectivity → Observe connectivity to collect a snapshot.'
    : routes.evidence.completeness !== 'complete' || routes.evidence.gaps?.length
      ? 'No matching recorded routes · coverage incomplete.'
    : !routes.value.length ? 'No routes reported in this snapshot.'
    : 'No routes match this family and table.';

  return <div className={styles.grid}>
    <Plate lead className={styles.main}>
      <PlateHead title="Routing table" meta="Stored namespace"
        chips={routes?.value && <Counter count={rows.length} word="matching" />}
        asOf={readAt ? `read ${readAt.toLocaleTimeString()}` : null}>
        {id && <button className={actions.button} type="button" disabled={reading} onClick={refresh}>Re-read stored</button>}
      </PlateHead>
      {!blocked && list.host_id && list.interfaces.length > 0 && <SourcePicker list={list} {...selection} />}
      {snapshot && (routes?.value || snapshot.rules.value)
        ? <Controls filters={filters} tables={tables} update={update} /> : null}
      {error ? <PlateBody><span role="alert">{accessLost(error) ? 'Access lost. Re-read after access is restored.'
        : error.kind === 'malformed' ? 'Routing evidence is invalid or does not match this record or host.'
          : 'Stored routing read failed. Re-read or choose another source.'}</span></PlateBody>
        : rows.length ? <RouteTable rows={rows.slice(start, start + pageSize)} />
          : <PlateBody><span role="status">{empty}</span></PlateBody>}
      {rows.length > pageSize && <div className={`${fields.filters} ${styles.tools}`}>
        <button type="button" className={actions.button} disabled={!start}
          onClick={() => update({}, start / pageSize - 1)}>Previous</button>
        {start + 1}–{Math.min(start + pageSize, rows.length)} of {rows.length}
        <button type="button" className={actions.button} disabled={start + pageSize >= rows.length}
          onClick={() => update({}, start / pageSize + 1)}>Next</button>
      </div>}
      {routes && id && <RouteFoot evidence={routes.evidence} agent={list.last_sweep?.agent_instance_id} id={id} />}
    </Plate>
    <div className={styles.side}>
      <DefaultPath rows={rows} evidence={routes?.evidence} />
      <PolicyRules rows={policy} evidence={snapshot?.rules.evidence} update={update} />
    </div>
  </div>;
}
