import type { Sweep, SystemdUnit } from '@/api/types';

// Membership alone does not date the facts: a targeted read can replace the observation.
function observationGap(unit: SystemdUnit, sweep: Sweep | null) {
  if (unit.observed_in_latest_sweep === false) return 'Retained · not seen';
  if (unit.observed_in_latest_sweep !== true || !sweep) return 'Membership unknown';
  if (!unit.observation) return 'Observation unknown';
  if (!sweep.sweep_id || unit.observation.sweep_id !== sweep.sweep_id) return 'Different observation';
  if (sweep.freshness === 'stale') return 'Stale inventory';
  if (sweep.freshness !== 'current') return 'Inventory freshness unknown';
  if (sweep.status !== 'ok' && sweep.status !== 'partial') return 'Inventory unavailable';
  return null;
}

export function observationLabel(unit: SystemdUnit, sweep: Sweep | null, type: 'timer' | 'socket') {
  const observation = unit.observation;
  const labels = [observationGap(unit, sweep) ?? 'Latest inventory'];
  if (observation?.freshness === 'stale') labels.push('stale facts');
  else if (observation?.freshness !== 'current') labels.push('freshness unknown');
  if (!unit[type]) labels.push(`${type} facts unavailable`);
  else if (observation && (observation.fidelity !== 'complete' || observation.gaps.length)) {
    labels.push('partial facts');
  }
  return labels.join(' · ');
}

export function sameSnapshot(unit: SystemdUnit, sweep: Sweep | null) {
  return !observationGap(unit, sweep) && unit.observation?.freshness === 'current';
}
