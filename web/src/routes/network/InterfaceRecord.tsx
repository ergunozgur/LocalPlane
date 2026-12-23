import type { ComponentProps } from 'react';
import { Link } from 'react-router-dom';
import type { NetworkInterface } from '@/api/types';
import { DataTable } from '@/components/primitives/DataTable';
import { StatusPill } from '@/components/semantic/StatusPill';
import { formatTimestamp } from '@/domain/format';
import { inventoryMembership } from '@/domain/inventory';
import { freshness } from '@/domain/vocabulary';
import { interfacePath } from './interfaceRecords';
import styles from './InterfacePanels.module.css';

// One keyboard scrollport for the whole table, including non-interactive columns.
export function ContextTable<T>(props: ComponentProps<typeof DataTable<T>>) {
  return (
    <div role="region" aria-label={`Scroll ${props.caption}`} tabIndex={0} className={styles.scroll}>
      <DataTable {...props} />
    </div>
  );
}

export function InterfaceName({ row, showId, origin }: {
  row: NetworkInterface; showId?: boolean | undefined; origin?: string;
}) {
  return (
    <Link className={styles.name} to={interfacePath(row)} data-origin={origin}>
      {row.name}
      {showId && <span className={styles.secondary}>{row.object_id}</span>}
    </Link>
  );
}

export function InterfaceEvidence({ row, dated = false }: { row: NetworkInterface; dated?: boolean }) {
  const observation = row.observation;
  const membership = inventoryMembership(row.observed_in_latest_sweep);
  // A record with no usable observation time can carry the API's fallback read time.
  const at = observation?.freshness === 'never_observed' ? null : observation?.observed_at;
  const stamp = dated && formatTimestamp(at);
  return (
    <>
      {dated && (stamp && at ? <time dateTime={at} className="mono">{stamp}</time> : 'Observation time unknown')}
      <span className={styles.evidence}>
        <StatusPill semantic={freshness(at ? observation?.freshness : null)} size="sm" />
        <span title={membership.description}>{membership.label}</span>
        {observation && observation.age_seconds !== null && observation.age_seconds < 0 && <span>Clock skew</span>}
      </span>
    </>
  );
}
