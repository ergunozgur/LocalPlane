import { Link } from 'react-router-dom';
import type { NetworkInterface } from '@/api/types';
import { Plate, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { Empty } from '@/components/states/SurfaceState';
import { formatCount } from '@/domain/format';
import { ContextTable, InterfaceEvidence, InterfaceName } from './InterfaceRecord';
import { duplicateNames } from './interfaceRecords';
import { exact } from './trafficPair';
import { sampleTime, type HistoryRead, type Series } from './trafficHistory';
import styles from './InterfacePanels.module.css';

function transitions(row: NetworkInterface, points: Series) {
  return points.flatMap(({ interval, reading }, index) => {
    const before = points[index - 1]?.reading;
    if (!interval || !reading || !before) return [];
    const changes = [];
    if (interval.carrierChanged) changes.push(`Carrier ${reading.carrier ? 'off → on' : 'on → off'}`);
    if (before.operstate && reading.operstate && before.operstate !== reading.operstate
        && before.operstate !== 'unknown' && reading.operstate !== 'unknown') {
      changes.push(`Link ${before.operstate} → ${reading.operstate}`);
    }
    return changes.length ? [{ row, index, start: interval.start, end: reading.observed_at, changes }] : [];
  });
}

function stamp(value: string) {
  return <time dateTime={value}>{sampleTime(value)}</time>;
}

export function InterfaceLinkState({ interfaces, series, history, uplinks }: {
  interfaces: readonly NetworkInterface[]; series: Map<string, Series>; history: HistoryRead; uplinks: string;
}) {
  const duplicates = duplicateNames(interfaces);
  const events = interfaces.flatMap(row => transitions(row, series.get(row.object_id) ?? []))
    .sort((a, b) => b.index - a.index);
  const { resource } = history;
  const reading = resource.status === 'loading' || (resource.status === 'success' && resource.refreshing);
  return (
    <Plate className={styles.context}>
      <PlateHead title="Link state" meta="stored observations">
        {interfaces.length > 0 && <button type="button" className="btn sm" onClick={history.refresh} disabled={reading}>Re-read history</button>}
      </PlateHead>
      {events.length > 0 && <ol className={styles.events} tabIndex={0} aria-label="Sampled link transitions · UTC">
        {events.map(({ row, start, end, changes, index }) => <li key={`${row.object_id}:${index}`}>
          <InterfaceName row={row} showId={duplicates.has(row.name)} origin="link-state" /> · {changes.join(' · ')}
          <div>{stamp(start)} → {stamp(end)} UTC</div>
        </li>)}
      </ol>}
      <ContextTable
        caption="Link state"
        rows={interfaces}
        rowKey={row => row.object_id}
        emptyState={<Empty title="No stored link records" />}
        columns={[
          {
            key: 'interface', header: 'Interface',
            render: row => (
              <>
                <InterfaceName row={row} showId={duplicates.has(row.name)} origin="link-state" />
                {row.observation && (
                  <span className={styles.secondary}>{row.observation.capability} · {row.observation.provider}</span>
                )}
              </>
            ),
          },
          {
            key: 'admin', header: 'Admin',
            render: ({ link }) => (
              <Value value={link?.admin_up === true ? 'up' : link?.admin_up === false ? 'down' : null} reason="Administrative state unknown" />
            ),
          },
          {
            key: 'carrier', header: 'Carrier',
            render: ({ link }) => (
              <Value value={link?.carrier === true ? 'yes' : link?.carrier === false ? 'no' : null} reason="Carrier unknown" />
            ),
          },
          {
            key: 'changes', header: 'Changes', align: 'right',
            render: ({ link }) => {
              const changes = link?.carrier_changes;
              if (changes !== null && changes !== undefined && !exact(changes)) return 'Not exact';
              return <Value value={formatCount(changes)} mono reason="Carrier change count unknown" />;
            },
          },
          { key: 'observed', header: 'Observed', render: row => <InterfaceEvidence row={row} dated /> },
        ]}
      />
      <PlateFoot>
        <Link to={uplinks}>Uplinks · failover replay</Link>
        <span className={styles.note}>{reading ? 'Reading stored history…' : resource.status === 'failed'
          ? [401, 403].includes(resource.error.status ?? 0) ? 'History access denied.' : 'History unavailable.'
          : events.length ? 'Differences between samples, not exact event times.' : 'No comparable transitions in stored samples.'}
          {' '}Carrier changes are cumulative and may reset.</span>
      </PlateFoot>
    </Plate>
  );
}
