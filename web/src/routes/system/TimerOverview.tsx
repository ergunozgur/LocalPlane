import { Link } from 'react-router-dom';
import type { SystemdUnit, SystemdUnitList } from '@/api/types';
import { StatusPill } from '@/components/semantic/StatusPill';
import { Value } from '@/components/semantic/UnknownValue';
import { unitActiveState, unitLoadState } from '@/domain/vocabulary';
import { parseTimestamp } from '@/domain/format';
import { systemdTime } from '@/domain/systemd';
import { observationLabel, sameSnapshot } from './unitObservation';
import { reportedTarget, targetPath, timerTargets, usableTime as usable, type TimerMatch } from './timerTarget';
import styles from './UnitOverview.module.css';

function timestamp(iso: string) {
  return <time dateTime={iso} className="mono">{iso.slice(0, 10)} {iso.slice(11, 19)}</time>;
}

// Date keeps milliseconds; the provider also reports the remaining three digits.
function snapshotMicros(iso?: string) {
  const date = parseTimestamp(iso);
  if (!date) return 0;
  const fraction = iso?.match(/\.(\d+)/)?.[1] ?? '';
  return date.getTime() * 1000 + Number(fraction.padEnd(6, '0').slice(3, 6));
}

function timerTime(realtime?: number | null, monotonic?: number | null) {
  if (usable(realtime)) return timestamp(systemdTime(realtime)!);
  return <span className={styles.note}>{usable(monotonic) ? 'Monotonic only' : 'Unknown'}</span>;
}

function targetUnit(timer: SystemdUnit, { target, gap }: TimerMatch) {
  if (!target) return <>
    <Value value={reportedTarget(timer)} mono reason="Target unit unknown" />
    <span className={styles.note}>{gap}</span>
  </>;
  return (
    <>
      <Link to={targetPath(timer, target)} className="mono">{target.canonical_id}</Link>
      {target.load_state !== 'loaded' && (
        <span className={styles.note}>Load: <StatusPill semantic={unitLoadState(target.load_state)} size="sm" /></span>
      )}
      <span className={styles.note}>
        <StatusPill semantic={unitActiveState(target.active_state)} size="sm" />
        {target.unit_type === 'service' && ` · result: ${target.service?.result || 'unknown'}`}
      </span>
    </>
  );
}

export function TimerOverview({ list, timers, readAt }: {
  list: SystemdUnitList;
  timers: SystemdUnit[];
  readAt: Date;
}) {
  const sweep = list.last_sweep;
  const match = timerTargets(list);
  // The browser clock may lag the host. A time already past in the snapshot is not next.
  const cutoff = Math.max(readAt.getTime() * 1000, snapshotMicros(sweep?.completed_at));
  const rows = timers.map((unit) => {
    const next = unit.timer?.next_elapse_usec_realtime;
    const observed = snapshotMicros(unit.observation?.observed_at);
    const past = usable(next) && next <= Math.max(cutoff, observed);
    const scheduled = usable(next) && !past && unit.active_state === 'active' && sameSnapshot(unit, sweep);
    return {
      unit,
      order: scheduled ? next : null,
      caveat: !usable(next) || scheduled ? null : past ? 'Past at read' : 'Snapshot only',
    };
  });
  rows.sort((a, b) => a.order === b.order
    ? a.unit.canonical_id.localeCompare(b.unit.canonical_id)
    : (a.order ?? Infinity) - (b.order ?? Infinity));
  const known = rows.filter((row) => row.order !== null).length;

  return (
    <div className={styles.overview}>
      <p className={styles.summary}>
        <strong>Next known at read: {known}</strong> · {timestamp(readAt.toISOString())} UTC.
        {' '}Earliest first for current, active timers. Other records follow by name.
        {' '}Stored times, not live. A reported result does not prove a run at the last trigger.
      </p>
      <div className={styles.head} aria-hidden="true">
        <span>Timer</span><span>Next (UTC)</span><span>Last trigger (UTC)</span>
        <span>Target unit</span><span>Observation</span>
      </div>
      <ol className={styles.list} aria-label="System timers, next known wall-clock times first">
        {rows.map(({ unit, caveat }) => (
          <li key={unit.object_id}>
            <dl className={styles.row}>
              <div>
                <dt>Timer</dt>
                <dd>
                  <Link to={`/system/${unit.object_id}`} className="mono">{unit.canonical_id}</Link>{' '}
                  <StatusPill semantic={unitActiveState(unit.active_state)} size="sm" />
                  {unit.description && <span className={styles.note}>{unit.description}</span>}
                </dd>
              </div>
              <div>
                <dt>Next (UTC)</dt>
                <dd>
                  {timerTime(unit.timer?.next_elapse_usec_realtime, unit.timer?.next_elapse_usec_monotonic)}
                  {caveat && <span className={styles.note}>{caveat}</span>}
                </dd>
              </div>
              <div>
                <dt>Last trigger (UTC)</dt>
                <dd>{timerTime(unit.timer?.last_trigger_usec, unit.timer?.last_trigger_usec_monotonic)}</dd>
              </div>
              <div>
                <dt>Target unit</dt>
                <dd>{targetUnit(unit, match(unit))}</dd>
              </div>
              <div>
                <dt>Observation</dt>
                <dd>{observationLabel(unit, sweep, 'timer')}</dd>
              </div>
            </dl>
          </li>
        ))}
      </ol>
    </div>
  );
}
