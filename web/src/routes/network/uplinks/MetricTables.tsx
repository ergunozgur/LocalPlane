import { useState } from 'react';
import type { ConnectivityRoute, NetworkInterfaceList } from '@/api/types';
import type { Column } from '@/components/primitives/DataTable';
import { Value } from '@/components/semantic/UnknownValue';
import { ResourceView } from '@/components/states/ResourceView';
import styles from '../ConnectivityPanel.module.css';
import { metricRows, type MetricRow } from './metrics';
import type { useStoredRoutes } from './useStoredRoutes';
import { UplinkTable } from './UplinkTable';
import local from './Uplinks.module.css';

function order(position: MetricRow['before']) {
  return position ? `#${position.rank}${position.tied ? ' tied' : ''}` : 'Paused';
}

type Draft = { routes: ConnectivityRoute[]; list: NetworkInterfaceList; edits: Map<number, string> };

export function MetricTables({ stored, list, blocked }: {
  stored: ReturnType<typeof useStoredRoutes>; list: NetworkInterfaceList; blocked: boolean;
}) {
  const { snapshot, recorded, resource, other, consistent, complete } = stored;
  const [draft, setDraft] = useState<Draft | null>(null);
  const routes = snapshot?.rows;
  const e = snapshot?.routes.evidence;
  const refreshing = resource.status === 'success' && resource.refreshing;
  const unavailable = refreshing ? 'Waiting for the stored report.'
    : blocked ? 'Resolve the inventory or access issue first.'
    : e?.status !== 'observed' || !e.host_id || !e.agent_instance_id || !e.vantage || !e.observed_at
      ? 'Route observation or source context missing.'
    : recorded.every(r => r.excluded) ? 'No default has both a known table and a supported metric.' : null;
  // Indices identify rows only inside this one response and inventory.
  if (draft && (draft.routes !== routes || draft.list !== list || unavailable)) setDraft(null);
  const rows = draft ? metricRows(draft.routes, draft.edits) : recorded;
  const columns: Column<MetricRow>[] = [
    { key: 'path', header: 'Recorded path', render: ({ route }) => !route.nexthops?.length
      ? 'No next hop reported' : <ul className={styles.hops}>{route.nexthops.map((hop, i) => <li key={i}>
        <Value value={hop.interface} mono /> → <Value value={hop.gateway} mono />
      </li>)}</ul> },
    { key: 'family', header: 'Family', render: r => r.route.family === 'ipv4' ? 'IPv4' : 'IPv6' },
    { key: 'table', header: 'Table', render: r => <Value value={r.route.table} mono /> },
    { key: 'type', header: 'Route type', render: r => <Value value={r.route.route_type} mono /> },
    { key: 'metric', header: 'Metric', align: 'right', render: r => <Value value={r.route.metric} mono /> },
  ];
  if (draft) columns.push({
    key: 'draft', header: 'Draft metric', align: 'right', render: r => r.excluded ?? <div className={local.edit}>
      {r.invalid ? <span className={styles.warning}>Invalid metric</span> : r.changed ? <strong>Changed</strong> : null}
      <label className={styles.field}>
        <span className="visually-hidden">{r.route.family === 'ipv4' ? 'IPv4' : 'IPv6'} table {r.route.table}, row {r.index + 1} draft metric</span>
        <input inputMode="numeric" autoComplete="off" spellCheck={false} aria-invalid={r.invalid}
          aria-describedby="metric-format" value={r.text}
          onChange={event => setDraft({ ...draft, edits: new Map(draft.edits).set(r.index, event.target.value) })} />
      </label>
    </div>,
  });
  columns.push({ key: 'order', header: draft ? 'Order · before → after' : 'Metric order', align: 'right',
    render: r => r.excluded ? (draft ? 'Not compared' : r.excluded)
      : <span className={local.order}>{order(r.before)}{draft ? ` → ${order(r.after)}` : ''}</span> });

  return <ResourceView resource={resource} what="stored routes" loadingLabel="Reading stored routes and rules…">
    {() => !snapshot || !routes || !e ? <div className={local.line}>
      Host or access changed. Re-read stored routes to compare metrics.
    </div> : <>
      <div className={draft ? local.propose : local.line}>
        <strong>{draft ? 'Temporary draft' : 'Default paths'}</strong>
        <span className="mono">{routes.length} shown · {e.status} · {e.completeness} · {e.freshness} at read · {e.observed_at ?? 'time unknown'}</span>
        {refreshing ? <span role="status">Re-reading stored evidence… Earlier snapshot shown.</span> : null}
        {routes.length > 0 && !unavailable ? <button className={local.button} type="button"
          onClick={() => setDraft(draft ? null : { routes, list, edits: new Map() })}>
          {draft ? 'Discard preview' : 'Preview metrics'}
        </button> : null}
        {draft ? <span role="status">{rows.filter(r => r.changed).length} changed · {rows.filter(r => r.excluded).length} not compared
          {rows.some(r => r.invalid) ? ' · Fix invalid metrics to resume the affected table.' : null}</span> : null}
      </div>
      {other ? <div className={local.caution}>Defaults, rules, coverage or context differ from the snapshot read under {other}. Compare observation times; these snapshots are not merged.</div> : null}
      {snapshot.routes.value && !consistent ? <div className={local.caution}>Agent or namespace not matched. Do not compare this snapshot with current inventory.</div> : null}
      {routes.length ? <>
        <UplinkTable caption="Default path order" rows={rows} rowKey={r => String(r.index)} columns={columns} />
        {draft ? <div className={local.help}>
          <p className={styles.note} id="metric-format">Enter 0–4294967295 without leading zeros. Order uses literal installed metrics.
            NetworkManager: −1 is automatic; IPv4 0 stays 0; IPv6 0 can become 1024.</p>
          <p className={styles.note}>Re-reading or leaving clears the draft. Profile priority and metered costs unknown. No protected uplink change or recovery is available.</p>
        </div> : unavailable ? <div className={local.caution}>Metric preview unavailable. {unavailable}</div> : null}
        <div className={local.help}>#1 is the lowest known metric per family and table, not a selected path. Device labels do not identify current interfaces.
          Blackhole, prohibit and unreachable routes do not forward traffic.</div>
      </> : null}
      {!complete || !rows.length ? <div className={local.help}>Try another stored observation or use Observe connectivity for fresh evidence.</div> : null}
    </>}
  </ResourceView>;
}
