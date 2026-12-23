import { Link, useNavigate } from 'react-router-dom';
import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { HealthMark, ManagementChip, ReconciliationChip } from '@/components/semantic/SemanticGlyph';
import { StatusPill } from '@/components/semantic/StatusPill';
import { Value } from '@/components/semantic/UnknownValue';
import { formatBytes } from '@/domain/format';
import { health, ownershipState } from '@/domain/vocabulary';
import { InterfaceFinder } from './InterfaceFinder';
import { ContextTable, InterfaceEvidence, InterfaceName } from './InterfaceRecord';
import { interfacePath } from './interfaceRecords';
import { exact } from './trafficPair';
import { average, type Series } from './trafficHistory';
import styles from './InterfacePanels.module.css';

function Address({ addresses }: Pick<NetworkInterface, 'addresses'>) {
  if (!addresses) return <Value reason="no address source was available" />;
  const first = addresses[0];
  if (!first) return <span className="mono">none</span>;
  return (
    <span className="mono">
      {first.address}/{first.prefix_length}{addresses.length > 1 ? ` +${addresses.length - 1}` : ''}
    </span>
  );
}

function LinkReading({ link }: Pick<NetworkInterface, 'link'>) {
  if (!link) return <Value reason="Link details unavailable" />;
  return (
    <>
      <Value value={link.operstate} mono reason="Operational state unknown" />
      {typeof link.speed_mbps === 'number' && <span className="mono"> · {link.speed_mbps} Mb/s</span>}
      {link.duplex && ` · ${link.duplex}`}
      <span className={styles.secondary}>MTU <Value value={link.mtu} mono reason="MTU unknown" /></span>
    </>
  );
}

function bytes(value: number | null, direction: string) {
  if (value !== null && !exact(value)) return 'Not exact';
  return <Value value={formatBytes(value)} mono reason={`${direction} bytes unknown`} />;
}

function Spark({ values, max }: { values: (number | null)[]; max: number }) {
  if (!values.some(v => v !== null)) return null;
  const y = (v: number) => 14 - (max ? 12 * v / max : 0);
  const stride = 62 / Math.max(1, values.length - 1);
  return <svg width="66" height="16" aria-hidden="true">
    {values.map((v, i) => {
      if (v === null) return null;
      const previous = values[i - 1];
      const x = 2 + stride * i;
      return <g key={i}>
        {previous != null && <line x1={x - stride} y1={y(previous)} x2={x} y2={y(v)} />}
        <circle cx={x} cy={y(v)} r=".8" />
      </g>;
    })}
  </svg>;
}

function TrafficTotals({ row, series }: { row: NetworkInterface; series: Series }) {
  const stats = row.statistics;
  if (!stats) return <Value reason="No traffic counters reported" />;
  const rx = series.map(p => average(p.interval, 'rx'));
  const tx = series.map(p => average(p.interval, 'tx'));
  const max = Math.max(...rx.concat(tx).map(v => v ?? 0));
  return (
    <Link className={styles.totals} to={`${interfacePath(row)}?tab=traffic`}>
      <span><Spark values={rx} max={max} /> RX {bytes(stats.rx_bytes, 'RX')}</span>
      <span><Spark values={tx} max={max} /> TX {bytes(stats.tx_bytes, 'TX')}</span>
    </Link>
  );
}

export function InterfaceTable({ list, series, remember }: {
  list: NetworkInterfaceList; series: Map<string, Series>; remember: (href: string) => void;
}) {
  const navigate = useNavigate();
  return (
    <InterfaceFinder list={list}>
      {rows => (
        <ContextTable
          caption="Network interfaces"
          rows={rows}
          rowKey={row => row.object_id}
          onRowActivate={row => {
            remember(interfacePath(row));
            navigate(interfacePath(row));
          }}
          rowTone={row => row.reconciliation === 'drifted' ? 'attention' : undefined}
          columns={[
            {
              key: 'name', header: 'Interface',
              render: row => (
                <>
                  <InterfaceName row={row} showId={row.showId} />
                  {row.detail && <span className={styles.secondary}>{row.detail}</span>}
                  <InterfaceEvidence row={row} />
                </>
              ),
            },
            { key: 'kind', header: 'Kind', render: row => <Value value={row.interface_kind} /> },
            {
              key: 'health', header: 'Health',
              render: row => {
                const state = health(row.health?.state);
                return <span className={styles.health}><HealthMark semantic={state} /> {state.label}</span>;
              },
            },
            {
              key: 'management', header: 'Management',
              render: row => <ManagementChip state={row.management.state} size="sm" />,
            },
            {
              key: 'reconciliation', header: 'Reconciliation',
              render: row => <ReconciliationChip state={row.reconciliation} size="sm" />,
            },
            { key: 'address', header: 'Address', render: row => <Address addresses={row.addresses} /> },
            { key: 'link', header: 'Link', render: row => <LinkReading link={row.link} /> },
            {
              key: 'traffic', header: 'Traffic · totals', align: 'right',
              render: row => <TrafficTotals row={row} series={series.get(row.object_id) ?? []} />,
            },
            {
              key: 'ownership', header: 'Ownership',
              render: row => (
                <>
                  <StatusPill semantic={ownershipState(row.ownership.state)} size="sm" />
                  <span className={styles.secondary}>{row.ownership.configured_by?.owner.provider ?? row.ownership.reason}</span>
                </>
              ),
            },
            {
              key: 'open', header: '', align: 'right',
              render: row => <Link data-origin="open" to={interfacePath(row)} aria-label={`Open ${row.object_id}`}>open ›</Link>,
            },
          ]}
        />
      )}
    </InterfaceFinder>
  );
}
