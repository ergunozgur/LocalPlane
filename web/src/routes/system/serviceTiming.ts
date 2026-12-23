import type { SystemdUnit } from '@/api/types';
import { usableTime } from './timerTarget';

export function timestampText(value: number | null | undefined, monotonic: boolean) {
  if (!usableTime(value)) return null;
  if (monotonic) return `${value} µs`;
  // Keep the last three digits: adjacent state changes can share a millisecond.
  const iso = new Date(Math.floor(value / 1000)).toISOString();
  return `${iso.slice(0, -1)}${String(value % 1000).padStart(3, '0')}Z`;
}

function reading(value: number | null | undefined) {
  return usableTime(value) ? value : null;
}

export function serviceTiming(unit: SystemdUnit) {
  const marker = (key: string, label: string) => ({
    label,
    wall: reading(unit.timestamps[`${key}_timestamp`]),
    mono: reading(unit.timestamps[`${key}_timestamp_monotonic`]),
  });
  const lastChange = marker('state_change', 'Last state change');
  const rows = [
    marker('inactive_exit', 'Inactive exit'),
    marker('active_enter', 'Active enter'),
    marker('active_exit', 'Active exit'),
    marker('inactive_enter', 'Inactive enter'),
    lastChange,
  ];
  const laterTransition = rows.some(row =>
    (lastChange.mono !== null && row.mono !== null && row.mono > lastChange.mono) ||
    (lastChange.wall !== null && row.wall !== null && row.wall > lastChange.wall));
  rows.push({
    label: 'Main start',
    mono: reading(unit.service?.exec_main_start_timestamp_monotonic),
    wall: null,
  });
  const clock = rows.some(row => row.mono !== null) ? 'mono' : 'wall';
  const ordered = rows.filter(row => row[clock] !== null)
    .sort((a, b) => a[clock]! - b[clock]!);
  const wallOnly = rows.filter(row => row.mono === null && row.wall !== null);
  const missing = rows.filter(row => row.mono === null && row.wall === null);
  const clocksDisagree = ordered.some(a => ordered.some(b =>
    a.mono !== null && b.mono !== null && a.mono < b.mono &&
    a.wall !== null && b.wall !== null && a.wall > b.wall));
  return {
    clock, ordered, missing, clocksDisagree, laterTransition,
    unplaced: clock === 'mono' ? wallOnly : [],
  };
}
