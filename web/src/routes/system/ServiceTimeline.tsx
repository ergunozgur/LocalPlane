import { Link, useSearchParams } from 'react-router-dom';
import type { SystemdRelationship, SystemdUnit, SystemdUnitList } from '@/api/types';
import { DataTable } from '@/components/primitives/DataTable';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { automaticRestartCount, executionOutcome, formatSystemdDuration } from '@/domain/systemd';
import type { Resource } from '@/hooks/useResource';
import { serviceTiming, timestampText } from './serviceTiming';
import { sameSnapshot } from './unitObservation';
import styles from './ServiceTimeline.module.css';

type Props = {
  unit: SystemdUnit;
  list: Resource<SystemdUnitList>;
  refreshing: boolean;
};

export function ServiceTimeline({ unit, list, refreshing }: Props) {
  const [params] = useSearchParams();
  function tab(id: string) {
    const next = new URLSearchParams(params);
    next.set('tab', id);
    return `?${next}`;
  }
  const { service, observation } = unit;
  const inventory = list.status === 'success' && !list.refreshing ? list.data : null;
  const listed = inventory?.units.find(row => row.object_id === unit.object_id);
  const differs = listed && (listed.canonical_id !== unit.canonical_id ||
    listed.observation?.observation_id !== observation?.observation_id || listed.invocation_id !== unit.invocation_id);
  const result = service?.result;
  const { clock, ordered, unplaced, missing, clocksDisagree, laterTransition } = serviceTiming(unit);
  const references = unit.relationships.filter(edge =>
    ['OnFailure', 'OnFailureOf', 'TriggeredBy'].includes(edge.kind));
  return <>
    <Plate className={styles.timeline}>
      <PlateHead title="Execution timeline" level={3} meta="one stored observation · not a run history" />
      <PlateBody>
        {(refreshing || (list.status === 'success' && list.refreshing)) &&
          <p role="status">Refreshing stored records · showing earlier evidence.</p>}
        {differs && <p>Inventory and detail differ. Only the selected unit detail is shown here.</p>}
        <KeyValueList>
          <KeyValue label="Observed at">
            <Value value={observation?.freshness === 'never_observed' ? null : observation?.observed_at} mono />
            {' · '}{observation?.freshness === 'never_observed' ? 'time unknown' : observation?.freshness ?? 'freshness unknown'}
            {observation && (observation.fidelity !== 'complete' || observation.gaps.length > 0) && ' · partial evidence'}
            {unit.observed_in_latest_sweep === false && ' · not seen in latest inventory'}
          </KeyValue>
          <KeyValue label="Unit state"><Value value={unit.active_state} mono /> / <Value value={unit.sub_state} mono />
            {' · load '}<Value value={unit.load_state} mono />
          </KeyValue>
          <KeyValue label="Service result"><Value value={result} mono /> · <Value value={service?.type} mono /> service</KeyValue>
          <KeyValue label="Main execution"><Value value={service && executionOutcome(service)} />
            {service && <div className={styles.secondary}>
              ExecMainCode <Value value={service.exec_main_code} mono /> · ExecMainStatus <Value value={service.exec_main_status} mono />
            </div>}
          </KeyValue>
          <KeyValue label="Invocation ID"><Value value={unit.invocation_id} mono /></KeyValue>
          <KeyValue label="Restart policy">
            <Value value={service?.restart} mono /> · delay <Value value={formatSystemdDuration(service?.restart_usec)} />
          </KeyValue>
          <KeyValue label="Counter"><Value value={automaticRestartCount(service?.n_restarts)} /></KeyValue>
        </KeyValueList>
        {!service && <p>Service facts unavailable. Unit timestamps alone cannot establish an execution outcome.</p>}
        {unit.load_state === 'loaded' && service?.type === 'oneshot' && unit.active_state === 'inactive' && result === 'success' &&
          <p>A successful oneshot can normally return to inactive.</p>}
        {((unit.active_state === 'active' && result && result !== 'success') ||
          (unit.active_state === 'failed' && result === 'success')) &&
          <p>State and result differ. Neither establishes when the other was recorded or whether the service recovered.</p>}
        {service && <p>
          The current or last main process may not match this invocation. Its status is not the service result.
          Restarts are not a failure count or a timed history.
        </p>}
        {ordered.length > 0 ? <>
          <p>{clock === 'mono' ? 'Ordered by boot-relative time. Boot ID unavailable; compare only within this record.'
            : 'Ordered by wall time only. Clock adjustments can change the apparent order.'}
            {' '}Markers may span activations. Ties do not establish order.
          </p>
          <DataTable caption="Recorded service markers" rows={ordered} rowKey={row => row.label}
            columns={[
              { key: 'marker', header: 'Marker', render: row => row.label },
              { key: 'wall', header: 'UTC', render: row => <Value value={timestampText(row.wall, false)} mono /> },
              { key: 'mono', header: 'Monotonic', align: 'right', render: row => <Value value={timestampText(row.mono, true)} mono /> },
            ]} />
          {unplaced.length > 0 && <p>Wall time only · not placed in boot order:
            {unplaced.map(row => <span key={row.label} className={styles.reading}>
              {row.label} · <span className="mono">{timestampText(row.wall, false)}</span>
            </span>)}
          </p>}
          {missing.length > 0 && <p>Time unknown: {missing.map(row => row.label).join(', ')}.</p>}
          {clocksDisagree && <p role="note">Wall and monotonic readings disagree on order. The reason is unknown.</p>}
          {laterTransition && <p role="note">A transition is dated after the last state change. The sequence is uncertain.</p>}
        </> : <p>No usable timestamps recorded. This does not mean the service never ran.</p>}
        <p>No main exit timestamp is supplied. A state change does not date or explain a failure.</p>
        {service ? <p><Link to={tab('journal')}>Open service journal</Link> · separate read, current boot and last 15 minutes only.
          Messages may cover a different invocation or miss this event.</p> : <p>Journal unavailable without service facts.</p>}
      </PlateBody>
    </Plate>
    <Plate className={styles.timeline}>
      <PlateHead title="Failure and activation references" level={3} />
      <PlateBody>
        {references.length ? <KeyValueList>
          {references.slice(0, 5).map(edge => {
            const path = !refreshing && !differs && inventory && relatedPath(unit, edge, inventory);
            return <KeyValue key={`${edge.kind}:${edge.target_unit}`} label={edge.kind}>
              {path ? <Link className="mono" to={path}>{edge.target_unit}</Link> : <span className="mono">{edge.target_unit}</span>}
              {edge.canonical_target && <> → <span className="mono">{edge.canonical_target}</span></>}
              {!path && ' · target unverified'}
            </KeyValue>;
          })}
        </KeyValueList> : <p>No OnFailure, OnFailureOf or TriggeredBy references recorded. Coverage may be incomplete.</p>}
        {references.length > 5 && <p>Showing 5 of {references.length} references.</p>}
        {list.status === 'failed' && <p>Inventory unavailable.
          {(list.error.status === 401 || list.error.status === 403) && ' Access denied.'}
          {' '}Target identities could not be checked.</p>}
        {inventory?.last_sweep?.status === 'partial' && <p>Partial inventory · other references may be missing.</p>}
        <p>Declarations do not show what triggered the service or whether a handler ran. <Link to={tab('relationships')}>Inspect all relationships</Link></p>
      </PlateBody>
    </Plate>
  </>;
}

// Stored edges can carry historical IDs even for targets no longer observed.
function relatedPath(unit: SystemdUnit, edge: SystemdRelationship, list: SystemdUnitList) {
  const sweep = list.last_sweep;
  const context = unit.incoming_references;
  if (!list.host_id || list.count !== list.units.length || sweep?.scope !== 'inventory' ||
      !sameSnapshot(unit, sweep) || !unit.observation?.observation_id ||
      (context && (context.host_id !== list.host_id || context.inventory_freshness !== 'current' ||
        context.last_inventory_sweep?.scope !== 'inventory' || !sameSnapshot(unit, context.last_inventory_sweep))) ||
      edge.source !== 'systemd.dbus' || edge.resolution !== 'resolved' || edge.estate_state !== 'current' ||
      edge.group !== (edge.kind === 'TriggeredBy' ? 'activation' : 'outcome') ||
      !edge.target_unit || !edge.target_object_id || edge.target_object_id === unit.object_id) return null;

  function match(id: string, canonical: string, name: string) {
    const candidates = list.units.filter(row => row.object_id === id ||
      (row.observed_in_latest_sweep !== false && [canonical, name].some(value =>
        row.canonical_id === value || row.names?.includes(value))));
    const row = candidates[0];
    return candidates.length === 1 && row && row.object_id === id && row.canonical_id === canonical &&
      (canonical === name || row.names?.includes(name)) && row.observation?.observation_id &&
      sameSnapshot(row, sweep) ? row : null;
  }
  const source = match(unit.object_id, unit.canonical_id, unit.canonical_id);
  if (source?.unit_type !== 'service' || source.observation?.observation_id !== unit.observation.observation_id) return null;
  const declarations = source.relationships.filter(row => row.kind === edge.kind && row.target_unit === edge.target_unit);
  const stored = declarations[0];
  if (declarations.length !== 1 || !stored || stored.target_object_id !== edge.target_object_id ||
      stored.canonical_target !== edge.canonical_target || stored.source !== edge.source ||
      stored.group !== edge.group || stored.resolution !== edge.resolution || stored.estate_state !== edge.estate_state) return null;
  const target = match(edge.target_object_id, edge.canonical_target ?? edge.target_unit, edge.target_unit);
  return target && target.canonical_id.endsWith(`.${target.unit_type}`)
    ? `/system/${encodeURIComponent(target.object_id)}` : null;
}
