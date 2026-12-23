import { endpoints } from '@/api/endpoints';
import { useState } from 'react';
import type { NetworkInterface, TrafficHistory, TrafficReading } from '@/api/types';
import { useRefreshVersion, useResource } from '@/hooks/useResource';
import { exact, instant, type TrafficSample } from './trafficPair';

function validReading(row: TrafficReading) {
  return row && typeof row.object_id === 'string' && row.object_id
    && typeof row.observation_id === 'string' && row.observation_id
    && Number.isFinite(instant(row.observed_at))
    && typeof row.comparable_to_previous === 'boolean'
    && (row.rx_bytes === null || exact(row.rx_bytes)) && (row.tx_bytes === null || exact(row.tx_bytes))
    && (row.carrier === null || typeof row.carrier === 'boolean')
    && (row.operstate === null || typeof row.operstate === 'string');
}

// One subscription for the entire inventory. Never start a request from a table row.
export function useTrafficHistory(host: string | undefined, requested: boolean) {
  // Reuse a tail across tab switches, but retire it on a global reread
  // while hidden. Only a visible consumer should request its replacement.
  const version = useRefreshVersion();
  const [opened, setOpened] = useState<{ host: string; version: number }>();
  const current = opened?.host === host && opened?.version === version;
  const active = host && (requested || current) ? host : undefined;
  if (!current && (active || opened)) setOpened(active ? { host: active, version } : undefined);
  return useResource(`/network/traffic:${active ?? ''}`, async signal => {
    if (!active) return null;
    const history = await endpoints.traffic({ signal });
    const sweeps = history?.sweeps;
    if (history?.host_id !== active || typeof history.limited !== 'boolean'
      || !Array.isArray(sweeps) || sweeps.length > 24
      || !sweeps.every(s => s && typeof s.sweep_id === 'string' && s.sweep_id
        && typeof s.complete_inventory === 'boolean' && Array.isArray(s.readings)
        && s.readings.every(validReading)
        && new Set(s.readings.map(r => r.object_id)).size === s.readings.length)
      || sweeps.reduce((n, s) => n + s.readings.length, 0) > 1024
      || new Set(sweeps.map(s => s.sweep_id)).size !== sweeps.length) {
      throw new Error('Unmatched or invalid traffic history');
    }
    return history;
  });
}

export type HistoryRead = ReturnType<typeof useTrafficHistory>;

export function historyFor({ resource }: HistoryRead, host: string) {
  return resource.status === 'success' && resource.data?.host_id === host ? resource.data : null;
}

function change(before: number | null, after: number | null) {
  return exact(before) && exact(after) && after >= before ? after - before : null;
}

// Two visible list responses need not be consecutive stored observations.
// In particular, another session can record a reset between them.
export function comparisonGap(history: TrafficHistory | null, baseline: TrafficSample, later: TrafficSample) {
  const sweeps = history?.host_id === baseline.host ? history.sweeps : [];
  function indexOf(sample: TrafficSample) {
    return sweeps.findIndex(s => s.sweep_id === sample.sweep && s.readings.some(r =>
      r.object_id === sample.id && r.observation_id === sample.observation && instant(r.observed_at) === sample.at));
  }
  const start = indexOf(baseline);
  const end = indexOf(later);
  if (end < 0) return 'Later reading not verified in stored history. Re-read history.';
  if (start < 0 || end !== start + 1) return 'Readings are not adjacent in stored history. Set a new baseline.';
  if (!sweeps[start]?.complete_inventory || !sweeps[end]?.complete_inventory
    || !sweeps[end].readings.some(r => r.object_id === later.id && r.comparable_to_previous)) {
    return 'Possible reset or interrupted inventory. Set a new baseline.';
  }
  return '';
}

/** Insertion order; retain missing sweeps as gaps, including partial/targeted reads.
 * The two GETs can race, so never splice a different inventory reading onto the tail. */
export function trafficSeries(history: TrafficHistory, host: string, row: NetworkInterface, limit = 24) {
  if (host !== history.host_id) return [];
  const sweeps = history.sweeps.slice(-limit);
  const readings = sweeps.map(s => s.readings.find(r => r.object_id === row.object_id));
  const last = readings.map(Boolean).lastIndexOf(true);
  const anchor = row.observation;
  if (last < 0 || anchor?.capability !== 'network.observe' || anchor.freshness === 'never_observed' || sweeps[last]?.sweep_id !== anchor.sweep_id
    || readings[last]?.observation_id !== anchor.observation_id
    || instant(readings[last].observed_at) !== instant(anchor.observed_at)) return [];
  return readings.map((reading, i) => {
    const before = readings[i - 1];
    const reversed = !!(before && reading && instant(before.observed_at) >= instant(reading.observed_at));
    const decreased = !!(before && reading && (['rx_bytes', 'tx_bytes'] as const).some(k =>
      exact(before[k]) && exact(reading[k]) && reading[k] < before[k]));
    const comparable = reading && before && sweeps[i]?.complete_inventory && sweeps[i - 1]?.complete_inventory
      && reading.comparable_to_previous && reading.observation_id !== before.observation_id
      && !decreased && !reversed;
    return {
      reading, reversed, decreased,
      interval: comparable ? {
        start: before.observed_at,
        seconds: (instant(reading.observed_at) - instant(before.observed_at)) / 1_000_000,
        rx: change(before.rx_bytes, reading.rx_bytes),
        tx: change(before.tx_bytes, reading.tx_bytes),
        carrierChanged: before.carrier === null || reading.carrier === null ? null : before.carrier !== reading.carrier,
      } : null,
    };
  });
}

export type Series = ReturnType<typeof trafficSeries>;

// Keep sub-second ordering legible, including when both ends share a second.
export function sampleTime(value: string) {
  const second = new Date(value).toISOString().slice(0, 19).replace('T', ' ');
  const fraction = value.match(/\.(\d+)/)?.[1]?.replace(/0+$/, '');
  return fraction ? `${second}.${fraction}` : second;
}

export function average(interval: Series[number]['interval'], direction: 'rx' | 'tx') {
  const delta = interval?.[direction];
  return interval && exact(delta) ? delta / interval.seconds : null;
}
