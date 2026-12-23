import { useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { NetworkInterfaceList } from '@/api/types';
import table from '@/components/primitives/DataTable.module.css';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { formatBytes, formatCount, formatDuration, formatTimestamp } from '@/domain/format';
import { inventoryMembership } from '@/domain/inventory';
import { InterfaceFinder, type InterfaceFilters, type InterfaceRow } from './InterfaceFinder';
import { compareSample, counters, difference, exact, trafficSamples, type Counter, type TrafficSample } from './trafficPair';
import styles from './NetworkList.module.css';
import { TrafficChart, type ChartView } from './TrafficChart';
import { comparisonGap, type HistoryRead } from './trafficHistory';

type View = { filters: InterfaceFilters; counter: Counter; ascending: boolean; chart?: ChartView };
const initial: View = { filters: { query: '', scope: '' }, counter: 'rx_dropped', ascending: false };

function compare(a: InterfaceRow, b: InterfaceRow, { counter, ascending }: View) {
  const left = a.statistics?.[counter] ?? null;
  const right = b.statistics?.[counter] ?? null;
  if (!exact(left)) return !exact(right) ? 0 : 1;
  if (!exact(right)) return -1;
  return ascending ? left - right : right - left;
}

function Sample({ observation }: Pick<InterfaceRow, 'observation'>) {
  // With no usable observation time the API may supply a fallback timestamp.
  if (!observation || observation.freshness === 'never_observed') {
    return <>Time unknown<span>Freshness unknown</span></>;
  }
  const { age_seconds: age, freshness, observed_at: at } = observation;
  const timestamp = formatTimestamp(at);
  return (
    <>
      {age === null ? null : age < 0 ? 'Clock skew · sample ahead' : `${formatDuration(age)} at read`}
      {timestamp ? <time dateTime={at}>{timestamp}</time> : age === null && 'Time unknown'}
      <span>{freshness}</span>
    </>
  );
}

function TrafficRow({ row, remember, sample, select }: {
  row: InterfaceRow;
  remember: () => void;
  sample: TrafficSample | string | undefined;
  select: (sample: TrafficSample) => void;
}) {
  const { statistics, observation, observed_in_latest_sweep: seen } = row;
  const path = `/network/${encodeURIComponent(row.object_id)}`;
  return (
    <tr>
      <th scope="row">
        <Link to={statistics ? `${path}?tab=traffic` : path} onClick={remember}>
          <span className="mono">{row.name}</span> · {statistics ? 'Traffic' : 'Overview'}
          <span className={styles.identity}>{row.object_id}</span>
        </Link>
        {row.identity.basis === 'kernel_name' && <span>Name-based ID · may be reused</span>}
        {row.detail && <span className={styles.match}>{row.detail}</span>}
        {!statistics && <span>No statistics</span>}
        <span title={inventoryMembership(seen).description}>
          {seen === true ? 'Seen in latest inventory' : seen === false ? 'Retained · not seen' : 'Membership unknown'}
        </span>
      </th>
      <td className={styles.sample}>
        <Sample observation={observation} />
        {typeof sample === 'string' ? <span>{sample}</span> : sample &&
          <button type="button" className="btn sm" aria-label={`Set baseline for ${row.name} ${row.object_id}`}
            onClick={() => select(sample)}>Set baseline</button>}
      </td>
      {counters.map(([key, label]) => {
        const value = statistics?.[key] ?? null;
        const bytes = key.endsWith('_bytes');
        return (
          <td key={key} className={table.right}>
            {value !== null && !exact(value) ? 'Not exact' : <span className={!bytes && value !== null && value > 0 ? styles.nonzero : undefined}>
              <Value mono value={bytes ? formatBytes(value) : formatCount(value)} reason={`${label} unknown`} />
            </span>}
          </td>
        );
      })}
    </tr>
  );
}

function reading(value: number | null) {
  return value !== null && !exact(value) ? 'Not exact' : <Value mono value={value} />;
}

function Comparison({ baseline, result, gap, clear }: {
  baseline: TrafficSample;
  result: TrafficSample | string;
  gap: string;
  clear: () => void;
}) {
  const later = typeof result === 'string' ? null : result;
  return (
    <PlateBody tight className={styles.comparison ?? ''}>
      <div className={styles.filters}>
        <strong>Counter comparison</strong>
        <span className="mono">{baseline.host} · {baseline.id}</span>
        <button type="button" className="btn sm" onClick={clear}>Clear baseline</button>
      </div>
      <span>Baseline · <b>{baseline.name}</b> · <time dateTime={baseline.timestamp}>{baseline.timestamp}</time></span>
      {later && <span>Later · <b>{later.name}</b> · <time dateTime={later.timestamp}>{later.timestamp}</time></span>}
      <div role="status">{typeof result === 'string' ? result : gap ||
        'Each difference assumes that counter did not reset. Device and boot continuity are unverified. These are not rates.'}</div>
      <div className={table.wrap} tabIndex={0} role="region" aria-label="Scroll counter comparison">
        <table className={table.table}>
          <caption className="visually-hidden">Recorded counter comparison</caption>
          <thead>
            <tr><th scope="col">Counter</th><th scope="col">Baseline</th>
              {later && <><th scope="col">Later</th><th scope="col">Difference if continuous</th></>}
            </tr>
          </thead>
          <tbody>
            {counters.map(([key, label]) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                <td>{reading(baseline.statistics[key])}</td>
                {later && <>
                  <td>{reading(later.statistics[key])}</td>
                  <td className="mono">{difference(baseline.statistics[key], later.statistics[key], !gap)}</td>
                </>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </PlateBody>
  );
}

export function InterfaceTraffic({ list, blocked, history, coverage, foot }: {
  list: NetworkInterfaceList; blocked: string; history: HistoryRead; coverage: ReactNode; foot: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as { traffic?: View } | null;
  const [view, setView] = useState<View>(state?.traffic ?? initial);
  const [pair, setPair] = useState<{ baseline: TrafficSample; laterId?: string; stopped?: string } | null>(null);
  const samples = trafficSamples(list);
  // Bind once to the next stored observation, not the next GET or POST. Remember
  // an interruption even when the inventory ID did not change (targeted reads).
  const result = pair && (pair.stopped ?? compareSample(pair.baseline, samples.get(pair.baseline.id), pair.laterId));
  if (pair && !pair.stopped && result) {
    if (typeof result === 'string') setPair({ ...pair, stopped: result });
    else if (!pair.laterId) setPair({ ...pair, laterId: result.observation });
  }
  const gap = pair && result && typeof result !== 'string'
    ? comparisonGap(history.resource.status === 'success' && !history.resource.refreshing
      ? history.resource.data : null, pair.baseline, result) : '';
  // Save just the controls on departure, not each keystroke or any sampled values.
  // The following Link push leaves this entry for Back without exposing a search URL.
  function remember() {
    navigate(location, { replace: true, state: { ...state, traffic: view } });
  }
  return (
    <>
    <TrafficChart list={list} historyRead={history} view={view.chart ?? {}} change={chart => setView({ ...view, chart })} />
    <Plate quiet>
    <PlateHead title="Interface totals" meta="sample details and baseline comparison" />
    {coverage}
    {pair ? <Comparison baseline={pair.baseline} gap={gap} clear={() => setPair(null)}
      result={blocked || (typeof result === 'string' ? `Comparison stopped: ${result} · Set a new baseline.`
        : result ?? 'No later observation. Use Observe network to collect another sample.')}
    /> : <PlateBody tight className={styles.filters ?? ''}>
      {blocked || 'Set one baseline, then use Observe network. Leaving Traffic clears the baseline.'}
    </PlateBody>}
    <InterfaceFinder list={list} controls={{ filters: view.filters, change: filters => setView({ ...view, filters }) }}>
      {rows => (
        <div className={`${table.wrap} ${styles.scroll}`} tabIndex={0} role="region" aria-label="Scroll traffic counters">
          <table className={`${table.table} ${styles.counters}`}>
            <caption className="visually-hidden">Interface traffic totals</caption>
            <thead>
              <tr>
                <th scope="col">Interface</th>
                <th scope="col">Sample</th>
                {counters.map(([key, label]) => {
                  const active = key === view.counter;
                  return (
                    <th key={key} scope="col" aria-sort={active ? view.ascending ? 'ascending' : 'descending' : undefined}>
                      <button type="button" onClick={() => setView({ ...view, counter: key, ascending: active && !view.ascending })}>
                        {label}<span aria-hidden="true">{!active ? '↕' : view.ascending ? '↑' : '↓'}</span>
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.sort((a, b) => compare(a, b, view)).map(row => (
                <TrafficRow key={row.object_id} row={row} remember={remember}
                  sample={blocked ? undefined : samples.get(row.object_id)} select={baseline => setPair({ baseline })} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </InterfaceFinder>
    {foot}
    </Plate>
    </>
  );
}
