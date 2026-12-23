import type { SystemdUnit, SystemdUnitList } from '@/api/types';
import { sameSnapshot } from './unitObservation';

export function usableTime(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function targetPath(timer: SystemdUnit, target: SystemdUnit, journal = false) {
  const query = new URLSearchParams({ fromTimer: timer.object_id });
  if (journal) query.set('tab', 'journal');
  return `/system/${encodeURIComponent(target.object_id)}?${query}`;
}

function triggers(unit: SystemdUnit) {
  return unit.relationships.filter(edge => edge.kind === 'Triggers');
}

export function reportedTarget(timer: SystemdUnit) {
  const edges = triggers(timer);
  return timer.timer?.unit || (edges.length === 1 && edges[0]?.group === 'activation' ? edges[0].target_unit : null);
}

export type TimerMatch = { target: SystemdUnit; gap?: never } | { target?: never; gap: string };

// Index the full host inventory once, before any display filters. Neither an old
// object ID nor a name (including a previously owned alias) is enough on its own.
export function timerTargets(list: SystemdUnitList) {
  const byId = new Map<string, SystemdUnit | null>();
  const byName = new Map<string, SystemdUnit | null>();
  for (const unit of list.units) {
    byId.set(unit.object_id, byId.has(unit.object_id) ? null : unit);
    // A name can move to another unit. A proven nonmember no longer
    // participates in the inventory's alias map; unknown ownership still blocks.
    if (unit.observed_in_latest_sweep === false) continue;
    for (const name of new Set([unit.canonical_id, ...(unit.names ?? [])])) {
      byName.set(name, byName.has(name) ? null : unit);
    }
  }
  const sweep = list.last_sweep;
  return (timer: SystemdUnit): TimerMatch => {
    const row = byId.get(timer.object_id);
    const context = timer.incoming_references;
    if (!list.host_id || list.count !== list.units.length || sweep?.scope !== 'inventory' ||
        (context && (context.host_id !== list.host_id || context.inventory_freshness !== 'current' ||
          context.last_inventory_sweep?.scope !== 'inventory' ||
          context.last_inventory_sweep.sweep_id !== sweep.sweep_id ||
          !sameSnapshot(timer, context.last_inventory_sweep)))) {
      return { gap: 'No matching current host inventory' };
    }
    if (!row || !timer.object_id || !timer.canonical_id || byName.get(timer.canonical_id) !== row ||
        row.canonical_id !== timer.canonical_id || row.unit_type !== 'timer' ||
        !timer.observation?.observation_id || row.observation?.observation_id !== timer.observation.observation_id) {
      return { gap: 'Timer identity or observation differs from inventory' };
    }
    if (!sameSnapshot(timer, sweep) || !sameSnapshot(row, sweep)) {
      return { gap: 'Timer not current in this inventory' };
    }
    const edges = triggers(timer);
    const edge = edges[0];
    const name = timer.timer?.unit;
    if (edges.length > 1) return { gap: 'Conflicting activation edges' };
    if (!name || !edge || edge.group !== 'activation' || edge.source !== 'systemd.dbus' ||
        edge.target_unit !== name) return { gap: 'Match unverified · missing or inconsistent activation' };
    if (edge.estate_state === 'not_observed') return { gap: 'Not observed in this inventory' };
    if (edge.resolution !== 'resolved' || edge.estate_state !== 'current' || !edge.target_object_id) {
      return { gap: 'Activation target unresolved' };
    }
    const canonical = edge.canonical_target ?? name;
    const target = byId.get(edge.target_object_id);
    if (!target || target === row || !canonical || target.canonical_id !== canonical) {
      return { gap: 'Target missing or identity ambiguous' };
    }
    if (target.observed_in_latest_sweep === false) return { gap: 'Retained target · not seen' };
    if (byName.get(canonical) !== target || byName.get(name) !== target) {
      return { gap: 'Target identity ambiguous' };
    }
    if (timer !== row) {
      const stored = triggers(row);
      const link = stored[0];
      if (row.timer?.unit !== name || stored.length !== 1 || !link ||
          link.group !== edge.group || link.source !== edge.source || link.target_unit !== name ||
          link.canonical_target !== edge.canonical_target || link.target_object_id !== target.object_id ||
          link.resolution !== edge.resolution || link.estate_state !== edge.estate_state) {
        return { gap: 'Timer activation differs from inventory' };
      }
    }
    if (target.observation?.freshness === 'stale') return { gap: 'Stale target observation' };
    if (!target.observation?.observation_id || !sameSnapshot(target, sweep)) {
      return { gap: 'No current target observation in this inventory' };
    }
    return { target };
  };
}
