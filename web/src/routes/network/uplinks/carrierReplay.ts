import type { NetworkInterface, NetworkInterfaceList, TrafficHistory } from '@/api/types';
import { trafficSeries, type Series } from '../trafficHistory';
import { instant } from '../trafficPair';
import { currentRecord } from './evidence';

export type Policy = { failures: number; spacing: number; hold: number };

export function recordedCarrier(list: NetworkInterfaceList, row: NetworkInterface, history: TrafficHistory) {
  const sweep = list.last_sweep;
  const obs = row.observation;
  if (!sweep || !obs || !currentRecord(list, row) || obs.fidelity !== 'complete'
    || obs.provider !== sweep.provider || obs.provider_version !== sweep.provider_version
    || list.count !== list.interfaces.length || list.interfaces.filter(i => i.object_id === row.object_id).length !== 1
    || ![sweep.age_seconds, obs.age_seconds].every(age => typeof age === 'number' && Number.isFinite(age) && age >= 0)) {
    return 'Need a current, complete inventory at read with an unambiguous interface.';
  }
  const points = trafficSeries(history, list.host_id, row);
  const tail = history.sweeps.at(-1);
  if (!tail?.complete_inventory || tail.sweep_id !== sweep.sweep_id || !points.length
    || points.at(-1)?.reading?.carrier !== row.link?.carrier) {
    return 'History and inventory do not end at the same complete reading. Refresh inventory and reopen.';
  }
  const ids = points.flatMap(p => p.reading ? [p.reading.observation_id] : []);
  if (new Set(ids).size !== ids.length) return 'Repeated observation identity. Cannot compare samples.';
  return points;
}

// Keep append order. Only an eligible edge vouches for both endpoints. After a
// break its right endpoint can start a new run, but only with the next edge.
export function replay(points: Series, policy: Policy) {
  let absent = 0;
  let awaitingHold = false;
  let holdStart: number | undefined;
  let span = 0;
  return points.map(({ reading, interval, reversed, decreased }, index) => {
    const previous = points[index - 1]?.reading;
    const seconds = previous && reading
      ? (instant(reading.observed_at) - instant(previous.observed_at)) / 1_000_000 : null;
    const carrier = reading?.carrier;
    const gap = !reading ? 'Missing sample' : typeof carrier !== 'boolean' ? 'Unknown carrier'
      : index === 0 ? null : reversed ? 'Time not increasing' : decreased ? 'Counter reset possible'
        : !interval || typeof previous?.carrier !== 'boolean' ? 'Not comparable'
          : interval.seconds > policy.spacing ? 'Too far apart' : null;
    const sample = { index, at: reading?.observed_at, carrier, seconds, gap };
    if (gap || !previous || !reading) {
      absent = span = 0;
      awaitingHold = false;
      holdStart = undefined;
      return { ...sample, span, decision: gap ? `Gap · ${gap}` : 'First sample', event: null };
    }

    span = span ? span + 1 : 2;
    if (!carrier) {
      const interrupted = holdStart !== undefined;
      holdStart = undefined;
      // Include the left endpoint of the first admissible interval.
      absent = previous.carrier ? 1 : (absent || 1) + 1;
      const met = !awaitingHold && absent >= policy.failures;
      awaitingHold ||= met;
      const decision = met ? `Threshold met · ${absent} off`
        : interrupted ? 'Hold reset' : awaitingHold ? 'Awaiting carrier' : `${absent}/${policy.failures} off`;
      return { ...sample, span, decision, event: met ? 'threshold' : null };
    }

    absent = 0;
    if (!awaitingHold) return { ...sample, span, decision: 'Below threshold', event: null };
    const now = instant(reading.observed_at);
    holdStart ??= now;
    const elapsed = (now - holdStart) / 1_000_000;
    if (elapsed < policy.hold) {
      return { ...sample, span, decision: `Hold · ${elapsed}/${policy.hold} s`, event: null };
    }
    awaitingHold = false;
    holdStart = undefined;
    return { ...sample, span, decision: `Hold met · ${elapsed} s`, event: 'hold' };
  });
}
