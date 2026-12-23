import { Link } from 'react-router-dom';
import type { Sweep, SystemdUnit } from '@/api/types';
import { ObjectColumns } from '@/components/object/ObjectWorkspace';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { parseTimestamp } from '@/domain/format';
import { executionOutcome, formatSystemdDuration, systemdTime } from '@/domain/systemd';
import { observationLabel } from './unitObservation';
import { reportedTarget, targetPath, usableTime, type TimerMatch } from './timerTarget';
import styles from './UnitDetail.module.css';

function duration(value?: number | null) {
  return value === 0 || usableTime(value) ? formatSystemdDuration(value) : null;
}

function flag(value?: boolean | null) {
  return typeof value === 'boolean' ? (value ? 'yes' : 'no') : null;
}

function timing(wall?: number | null, monotonic?: number | null) {
  if (!usableTime(wall) && !usableTime(monotonic)) return 'Unknown';
  return <>
    {usableTime(wall) && <div className="mono">{systemdTime(wall)}</div>}
    {usableTime(monotonic) && <div>Monotonic: {monotonic} µs</div>}
  </>;
}

export function TimerDetail({ unit, sweep, match }: {
  unit: SystemdUnit;
  sweep: Sweep | null;
  match: TimerMatch;
}) {
  const timer = unit.timer;
  // With no usable observation timestamp the API substitutes the read time.
  const observedAt = unit.observation?.freshness === 'never_observed'
    ? null : parseTimestamp(unit.observation?.observed_at)?.toISOString();
  const { target, gap } = match;
  const service = target?.unit_type === 'service' ? target.service : null;
  const observation = target?.observation;
  return <ObjectColumns
    main={
      <Plate>
        <PlateHead title="Timer" level={3} meta="stored schedule · trigger times in UTC or monotonic µs" />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Observation">{observationLabel(unit, sweep, 'timer')}</KeyValue>
            <KeyValue label="Observed at"><Value value={observedAt} reason="Timer observation time unknown" mono /></KeyValue>
            <KeyValue label="Triggers"><Value value={reportedTarget(unit)} mono /></KeyValue>
            <KeyValue label="Timer result"><Value value={timer?.result} mono /></KeyValue>
            <KeyValue label="Last trigger">{timing(timer?.last_trigger_usec, timer?.last_trigger_usec_monotonic)}</KeyValue>
            <KeyValue label="Reported next">{timing(timer?.next_elapse_usec_realtime, timer?.next_elapse_usec_monotonic)}</KeyValue>
            <KeyValue label="Persistent"><Value value={flag(timer?.persistent)} /></KeyValue>
            <KeyValue label="Accuracy"><Value value={duration(timer?.accuracy_usec)} /></KeyValue>
            <KeyValue label="Random delay"><Value value={duration(timer?.randomized_delay_usec)} />{usableTime(timer?.randomized_delay_usec) && ' maximum'}</KeyValue>
            <KeyValue label="Fixed random delay"><Value value={flag(timer?.fixed_random_delay)} /></KeyValue>
          </KeyValueList>
          <p className={styles.agentNote}>
            Monotonic readings are boot-relative, not wall times. Persistence can catch up a missed calendar trigger, not confirm execution.
          </p>
        </PlateBody>
      </Plate>
    }
    side={
      <Plate>
        <PlateHead title="Target evidence" level={3} meta={target ? 'same inventory' : 'unverified'} />
        <PlateBody>
          {target ? <KeyValueList>
            <KeyValue label="Unit"><Link className="mono" to={targetPath(unit, target)}>{target.canonical_id}</Link></KeyValue>
            <KeyValue label="Load state"><Value value={target.load_state} mono /></KeyValue>
            <KeyValue label="State"><Value value={target.active_state} mono /> / <Value value={target.sub_state} mono /></KeyValue>
            {target.unit_type === 'service' && <>
              <KeyValue label="Service type"><Value value={service?.type} mono /></KeyValue>
              <KeyValue label="Service result"><Value value={service?.result} mono /></KeyValue>
              <KeyValue label="Main execution"><Value value={service && executionOutcome(service)} /></KeyValue>
              <KeyValue label="Main start">{timing(null, service?.exec_main_start_timestamp_monotonic)}</KeyValue>
            </>}
            <KeyValue label="Invocation ID"><Value value={target.invocation_id} mono /></KeyValue>
            <KeyValue label="Observed at">
              <Value value={parseTimestamp(observation?.observed_at)?.toISOString()} mono />
              {observation && (observation.fidelity !== 'complete' || observation.gaps.length > 0) && ' · partial facts'}
            </KeyValue>
            {target.unit_type === 'service' && <KeyValue label="Journal">
              {service ? <Link to={targetPath(unit, target, true)}>Open service journal</Link> : 'Unavailable without service facts'}
            </KeyValue>}
          </KeyValueList> : <p>{gap}. Target state and outcome unknown.</p>}
          <p className={styles.agentNote}>
            A trigger and a service result do not prove this timer started a new run. Other sources can start the unit.
            {target?.active_state === 'active' && ' An already active unit need not restart when the timer fires.'}
            {target?.load_state === 'loaded' && target.active_state === 'inactive' && service?.type === 'oneshot' && service.result === 'success' &&
              ' A oneshot can be inactive after a successful exit.'}
          </p>
        </PlateBody>
      </Plate>
    }
  />;
}
