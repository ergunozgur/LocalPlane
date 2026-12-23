import type { ConnectivityEvidence, ConnectivityRoute, ConnectivityRule } from '@/api/types';
import { Plate, PlateBody, PlateFoot, PlateHead, PlateSection } from '@/components/primitives/Plate';
import { Disclosure } from '@/components/semantic/Evidence';
import { Value } from '@/components/semantic/UnknownValue';
import styles from '../ConnectivityPanel.module.css';
import type { MetricRow } from './metrics';
import type { useStoredRoutes } from './useStoredRoutes';
import { UplinkTable } from './UplinkTable';

function Quality({ title, evidence: e }: { title: string; evidence: ConnectivityEvidence }) {
  return <p className={styles.note}>
    <strong>{title}</strong> · {e.source ?? 'source unknown'} · {e.status} · {e.completeness}
    {' · '}{e.freshness} at read · observed {e.observed_at ?? 'time unknown'}
    {e.gaps?.map((gap, i) => <span key={i}> · {gap}</span>)}
  </p>;
}

function Family({ family, rows, complete }: {
  family: ConnectivityRoute['family']; rows: MetricRow[]; complete: boolean;
}) {
  const label = family === 'ipv4' ? 'IPv4' : 'IPv6';
  return <PlateSection title={`${label} defaults`}>
    <UplinkTable caption={`${label} installed defaults`} rows={rows.filter(r => r.route.family === family)}
      rowKey={r => String(r.index)} columns={[
        { key: 'table', header: 'Table', render: r => <Value value={r.route.table} mono /> },
        { key: 'hops', header: 'Device → gateway', render: ({ route: r }) => !r.nexthops?.length
          ? 'No next hop reported' : <ul className={styles.hops}>{r.nexthops.map((hop, i) => <li key={i}>
            <Value value={hop.interface} mono /> → <Value value={hop.gateway} mono />
            {hop.ifindex != null ? ` · ifindex ${hop.ifindex}` : null}
            {r.nexthops!.length > 1 || hop.weight != null ? <> · weight <Value value={hop.weight} mono /></> : null}
          </li>)}</ul> },
        { key: 'metric', header: 'Metric', align: 'right', render: r => <>
          <Value value={r.route.metric} mono />{r.before?.tied ? ' · tied' : null}
        </> },
        { key: 'type', header: 'Type', render: r => <Value value={r.route.route_type} mono /> },
        { key: 'scope', header: 'Scope', render: r => <Value value={r.route.scope} mono /> },
        { key: 'protocol', header: 'Protocol', render: r => <Value value={r.route.protocol} mono /> },
      ]}
      emptyState={<PlateBody tight>{complete ? `No ${label} default reported in this snapshot.`
        : `${label} default unknown. No entries shown for this family.`}</PlateBody>} />
  </PlateSection>;
}

function Rules({ rules }: { rules: ConnectivityRule[] }) {
  return <Disclosure summary={`Policy rules · ${rules.length} reported`}>
    <UplinkTable caption="Recorded policy rules" rows={rules.map((rule, index) => ({ ...rule, index }))}
      rowKey={r => String(r.index)} columns={[
        { key: 'family', header: 'Family', render: r => r.family },
        { key: 'priority', header: 'Priority', align: 'right', render: r => <Value value={r.priority} mono /> },
        { key: 'table', header: 'Table', render: r => <Value value={r.table} mono /> },
        { key: 'action', header: 'Action', render: r => <Value value={r.action} mono /> },
        { key: 'selectors', header: 'Selectors', render: r => <span className="mono">
          from <Value value={r.source} /> to <Value value={r.destination} />
          {' · '}mark <Value value={r.fwmark} />/<Value value={r.fwmask} />
          {' · '}iif <Value value={r.incoming_interface} /> oif <Value value={r.outgoing_interface} />
          {' · '}uid <Value value={r.uid_range} /> · suppress prefix <Value value={r.suppress_prefix_length} />
        </span> },
      ]} />
  </Disclosure>;
}

export function InstalledDefaults({ stored }: { stored: ReturnType<typeof useStoredRoutes> }) {
  const { snapshot, recorded, complete, resource } = stored;
  if (!snapshot) return null;
  const { routes, rules } = snapshot;
  return <Plate quiet>
    <PlateHead title="Installed defaults" meta={resource.status === 'success' && resource.refreshing
      ? 'Earlier snapshot · re-reading' : 'Recorded routes · unchanged by the draft'}
      asOf={resource.status === 'success' ? resource.fetchedAt.toLocaleTimeString() : null} />
    <Family family="ipv4" rows={recorded} complete={complete} />
    <Family family="ipv6" rows={recorded} complete={complete} />
    <PlateBody tight>
      <Quality title="Routes" evidence={routes.evidence} />
      <Quality title="Rules" evidence={rules.evidence} />
      {rules.value?.length ? <Rules rules={rules.value} /> : <p className={styles.note}>
        {rules.value ? 'No rules reported.' : 'Routing rules unknown.'}
      </p>}
    </PlateBody>
    <PlateFoot label="vantage" source={routes.evidence.vantage ?? 'Unknown'}>
      <span className={styles.note}>— unknown. Rules can select another table. More specific routes, ties and multipath can change selection.</span>
    </PlateFoot>
  </Plate>;
}
