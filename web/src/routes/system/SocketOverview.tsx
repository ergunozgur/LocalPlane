import { Link } from 'react-router-dom';
import type { SystemdUnit, SystemdUnitList } from '@/api/types';
import { StatusPill } from '@/components/semantic/StatusPill';
import { parseTimestamp } from '@/domain/format';
import { unitActiveState } from '@/domain/vocabulary';
import { observationLabel, sameSnapshot } from './unitObservation';
import styles from './UnitOverview.module.css';

function listeners(unit: SystemdUnit) {
  const entries = unit.socket?.listen;
  if (!entries) return 'Unknown';
  if (!entries.length) return 'No entries recorded';
  return entries.map(({ kind, address }, index) => (
    <div key={index} className={styles.listener}>
      {kind.trim() ? kind : 'Unknown kind'}{' '}
      <span className="mono">{address.trim() ? address : 'Address unknown'}</span>
    </div>
  ));
}

function activationTargets(list: SystemdUnitList) {
  // A referenced unit can still carry a historical ID. Check both identifiers
  // against the whole inventory, not just the visible rows.
  const byName = new Map<string, SystemdUnit | null>();
  const byId = new Map<string, SystemdUnit | null>();
  for (const unit of list.units) {
    for (const name of new Set([unit.canonical_id, ...(unit.names ?? [])])) {
      byName.set(name, byName.has(name) ? null : unit);
    }
    byId.set(unit.object_id, byId.has(unit.object_id) ? null : unit);
  }
  return (socket: SystemdUnit) => {
    const edges = socket.relationships.filter((edge) => edge.kind === 'Triggers');
    const edge = edges[0];
    if (!edge || edges.some((e) => e.group !== 'activation' || !e.target_unit.trim())) return 'Unknown';
    if (edges.length > 1) {
      return (
        <>
          {edges.map((e, index) => <div key={index} className="mono">{e.target_unit}</div>)}
          <span className={styles.note}>Multiple targets recorded</span>
        </>
      );
    }

    // An alias must belong to this exact canonical unit, not just resemble it.
    const name = edge.canonical_target ?? edge.target_unit;
    const target = byName.get(name);
    if (edge.resolution === 'resolved' && edge.estate_state === 'current' &&
        target && target.canonical_id === name && byName.get(edge.target_unit) === target &&
        edge.target_object_id && byId.get(edge.target_object_id) === target &&
        target !== socket && byId.get(socket.object_id) === socket &&
        byName.get(socket.canonical_id) === socket &&
        sameSnapshot(socket, list.last_sweep) && sameSnapshot(target, list.last_sweep)) {
      return (
        <>
          <Link to={`/system/${encodeURIComponent(target.object_id)}`} className="mono">{name}</Link>
          {edge.target_unit !== name && <span className={styles.note}>Via {edge.target_unit}</span>}
        </>
      );
    }
    return (
      <>
        <span className="mono">{edge.target_unit}</span>
        <span className={styles.note}>
          {edge.estate_state === 'not_observed' ? 'Not observed' : 'Match unverified'}
        </span>
      </>
    );
  };
}

export function SocketOverview({ list, sockets }: { list: SystemdUnitList; sockets: SystemdUnit[] }) {
  const targets = activationTargets(list);
  return (
    <div className={`${styles.overview} ${styles.sockets}`}>
      <p className={styles.summary}>
        Stored systemd listeners and triggers. These records do not confirm an open port,
        reachability or successful activation.
      </p>
      <div className={styles.head} aria-hidden="true">
        <span>Socket</span><span>Listeners</span><span>Triggers</span><span>Observation (UTC)</span>
      </div>
      <ul className={styles.list} aria-label="System sockets">
        {sockets.map((unit) => {
          const observed = parseTimestamp(unit.observation?.observed_at)?.toISOString();
          return (
            <li key={unit.object_id}>
              <dl className={styles.row}>
                <div>
                  <dt>Socket</dt>
                  <dd>
                    <Link to={`/system/${encodeURIComponent(unit.object_id)}`} className="mono">{unit.canonical_id}</Link>{' '}
                    <StatusPill semantic={unitActiveState(unit.active_state)} size="sm" />
                    {unit.description && <span className={styles.note}>{unit.description}</span>}
                  </dd>
                </div>
                <div><dt>Listeners</dt><dd>{listeners(unit)}</dd></div>
                <div><dt>Triggers</dt><dd>{targets(unit)}</dd></div>
                <div>
                  <dt>Observation (UTC)</dt>
                  <dd>
                    {observed
                      ? <time className="mono" dateTime={observed}>{observed.slice(0, 10)} {observed.slice(11, 19)}</time>
                      : 'Time unknown'}
                    <span className={styles.note}>{observationLabel(unit, list.last_sweep, 'socket')}</span>
                  </dd>
                </div>
              </dl>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
