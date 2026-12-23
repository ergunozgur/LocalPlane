import { useState } from 'react';
import type { NetworkInterface, Statistics } from '@/api/types';
import table from '@/components/primitives/DataTable.module.css';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { formatBytes, formatCount } from '@/domain/format';
import { average, historyFor, sampleTime, trafficSeries, type HistoryRead } from './trafficHistory';
import { exact, instant } from './trafficPair';
import { duplicateNames } from './interfaceRecords';
import css from './TrafficChart.module.css';

type Direction = 'RX' | 'TX';
const directions = ['RX', 'TX'] as const;
export type ChartView = { object?: string; range?: number; hidden?: Direction | null };
type Bar = {
  label: string;
  detail: string;
  RX: number | null;
  TX: number | null;
};

function bytes(value: number | null) {
  return exact(value) ? formatBytes(value) : 'Unknown';
}

function total(row: NetworkInterface): Bar {
  const { statistics: stats, observation: obs } = row;
  const time = obs && obs.freshness !== 'never_observed' && Number.isFinite(instant(obs.observed_at))
    ? `${obs.observed_at} · ${obs.freshness}` : 'Time unknown';
  return {
    label: row.name,
    detail: `${row.name} · ${row.object_id} · ${time}`,
    RX: exact(stats?.rx_bytes) ? stats.rx_bytes : null, TX: exact(stats?.tx_bytes) ? stats.tx_bytes : null,
  };
}

function sum(stats: Statistics | null, kind: 'errors' | 'dropped') {
  const rx = stats?.[`rx_${kind}`];
  const tx = stats?.[`tx_${kind}`];
  return exact(rx) && exact(tx) && exact(rx + tx) ? formatCount(rx + tx) : '—';
}

function Summary({ rows, selected, select }: {
  rows: NetworkInterface[]; selected: string | undefined; select: (id: string) => void;
}) {
  const duplicates = duplicateNames(rows);
  return (
    <Plate className={css.summary}>
      <PlateHead title="Counters" meta="all stored · cumulative" />
      <div className={`${table.wrap} ${css.scroll}`} tabIndex={0} role="region" aria-label="Select interface for chart">
        <table className={table.table}>
          <caption className="visually-hidden">Stored interface summary</caption>
          <thead><tr>
            <th>Interface</th><th>RX</th><th>TX</th><th>Errors</th><th>Drops</th>
          </tr></thead>
          <tbody>{rows.map((row, i) => {
            const { RX, TX } = total(row);
            return (
              <tr key={row.object_id}>
                <td>
                  <button type="button" aria-pressed={selected === row.object_id}
                    aria-label={`Chart ${row.name} ${row.object_id}`} title={row.object_id}
                    onClick={() => select(row.object_id)}>
                    {rows.length > 8 && `${i + 1} · `}{row.name}{duplicates.has(row.name) && ` · ${row.object_id}`}{row.observed_in_latest_sweep !== true && ' *'}
                  </button>
                </td>
                <td>{bytes(RX)}</td><td>{bytes(TX)}</td>
                <td>{sum(row.statistics, 'errors')}</td><td>{sum(row.statistics, 'dropped')}</td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      <PlateFoot>
        Select an interface to chart. Errors and drops: RX + TX · — unknown
        {rows.some(row => row.observed_in_latest_sweep !== true) && ' · * latest sighting unconfirmed'}
      </PlateFoot>
    </Plate>
  );
}

function measure(value: number, rate: boolean) {
  if (!rate) return bytes(value);
  const scale = value >= 2 ** 30 ? 3 : value >= 2 ** 20 ? 2 : value >= 1024 ? 1 : 0;
  return `${Number((value / 1024 ** scale).toPrecision(3))} ${['B', 'KiB', 'MiB', 'GiB'][scale]}/s`;
}

function describe(bar: Bar, rate: boolean) {
  return `${bar.detail} · ${directions.map(d => `${d} ${bar[d] === null ? 'unknown' :
    rate ? measure(bar[d], true) : `${bar[d]} B`}`).join(' · ')}`;
}

function Bars({ bars, hidden, index, timeline, rate }: {
  bars: Bar[]; hidden: Direction | null; index: number; timeline: boolean; rate: boolean;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const visible = directions.filter(d => d !== hidden);
  const max = bars.reduce((m, bar) => Math.max(m, ...visible.map(d => bar[d] ?? 0)), 0);
  const active = hover ?? focus;
  const target = active !== null && bars[active] ? active : index;
  return (
    <>
      <div className={css.plot}>
        <div className={css.axis}>
          {visible.map(d => <div key={d}>
            <span>{max ? measure(max, rate) : ''}</span>
            <b>{d}</b>
            <span>{measure(0, rate)}</span>
          </div>)}
        </div>
        <div className={css.track}>
          <div className={css.columns} style={timeline ? { minWidth: bars.length * 16 } : undefined}>
          <div className={css.bars} data-compact={timeline || bars.length > 8} onMouseLeave={() => setHover(null)}>
            {bars.map((bar, i) => (
              <button type="button" className={css.bar} key={i} data-active={target === i}
                aria-label={describe(bar, rate)} onMouseEnter={() => setHover(i)}
                onFocus={() => { setHover(null); setFocus(i); }} onBlur={() => setFocus(null)}
                onClick={event => event.currentTarget.focus()}>
                {visible.map(d => {
                  const value = bar[d];
                  const height = value && max ? value / max * 80 : 0;
                  return <svg key={d} width="100%" height="92" aria-hidden="true">
                    {value === null ? <text x="50%" y={83} textAnchor="middle">?</text>
                      : value === 0 ? <line className={css[d]} x1="25%" x2="75%" y1="86" y2="86" />
                      : <rect className={css[d]} x="18%" y={86 - height} width="64%" height={height} />}
                  </svg>;
                })}
                {!timeline && <span title={bar.label}>{bars.length > 8 ? i + 1 : bar.label}</span>}
              </button>
            ))}
          </div>
          {timeline && <div className={css.ticks}>
            <span>{bars[0]?.label}</span>
            <span>{bars.at(-1)?.label}</span>
          </div>}
          </div>
        </div>
      </div>
      <div className={css.tooltip} role="tooltip">{describe(bars[target]!, rate)}</div>
    </>
  );
}

export function TrafficChart({ list, historyRead, view, change, detail = false }: {
  list: { host_id: string; interfaces: NetworkInterface[] }; view: ChartView; change: (view: ChartView) => void;
  historyRead: HistoryRead; detail?: boolean;
}) {
  const { resource, refresh } = historyRead;
  const history = historyFor(historyRead, list.host_id);
  const rows = list.interfaces;
  const preferred = history?.sweeps.at(-1)?.readings.find(r => r.comparable_to_previous)?.object_id;
  const row = rows.find(r => r.object_id === (view.object ?? preferred))
    ?? rows.find(r => r.observed_in_latest_sweep && r.statistics) ?? rows[0];
  const lostSelection = view.object && view.object !== row?.object_id;
  const available = history && row ? trafficSeries(history, list.host_id, row) : [];
  const count = available.length;
  const enough = (points: typeof available) =>
    points.filter(p => p.reading && (exact(p.reading.rx_bytes) || exact(p.reading.tx_bytes))).length >= 2;
  const shortRange = count > 6 && enough(available.slice(-6));
  const range = view.range === 6 && !shortRange ? 24 : view.range ?? 24;
  const series = available.slice(-range);
  const timeline = !!range && enough(series);
  const intervals = timeline && series.slice(1).some(p => p.interval && (exact(p.interval.rx) || exact(p.interval.tx)));
  const bars = !timeline ? rows.map(total) : series.map(({ reading, interval }, i): Bar => {
    if (!reading) return { label: 'Gap', detail: 'No reading for this sweep', RX: null, TX: null };
    const time = reading.observed_at;
    const link = `carrier ${reading.carrier === null ? 'unknown' : reading.carrier ? 'on' : 'off'}`;
    const delta = intervals && i > 0 ? interval : null;
    const detail = delta ? `${delta.start} → ${time} (${delta.seconds} s)` : time;
    const difference = (value: number | null) => value === null ? 'unknown' : `${value} B`;
    const changes = delta ? ` · Δ RX ${difference(delta.rx)} · TX ${difference(delta.tx)}` : '';
    return {
      label: sampleTime(time),
      detail: `${detail} · ${link}${changes}${intervals && !delta ? ' · No comparable interval' : ''}`,
      RX: intervals ? average(delta, 'rx') : reading.rx_bytes,
      TX: intervals ? average(delta, 'tx') : reading.tx_bytes,
    };
  });
  const hidden = view.hidden ?? null;
  const loading = resource.status === 'loading' || (resource.status === 'success' && resource.refreshing);
  const denied = resource.status === 'failed' && [401, 403].includes(resource.error.status ?? 0);
  const label = intervals ? 'Interval averages · if continuous' : timeline ? 'Recorded totals · separate readings'
    : detail ? 'Latest recorded reading' : 'Stored totals · interface comparison';
  const selected = row ? rows.indexOf(row) : -1;
  return (
    <div className={detail ? css.detail : css.grid}>
      <Plate className={css.chart}>
        <PlateHead title={intervals ? 'Average traffic · B/s' : 'Byte counters'} level={detail ? 3 : 2} meta={label}>
          {enough(available) && <span className={css.segment} role="group" aria-label="Stored sample range">
            {[0, ...(shortRange ? [6] : []), 24].map(n => (
              <button type="button" key={n} aria-pressed={n === range} onClick={() => change({ ...view, range: n })}>
                {n ? `Last ${Math.min(count, n)}` : 'Totals'}
              </button>
            ))}
          </span>}
        </PlateHead>
        <PlateBody tight>
          {row && <>
            <div className={css.legend}>
              <strong>{row.name}{rows.some(r => r.name === row.name && r !== row) && ` · ${row.object_id}`}</strong>
              {directions.map(d => (
                <button type="button" key={d} aria-pressed={hidden !== d}
                  onClick={() => change({ ...view, hidden: hidden === d ? null : d })}>
                  <i className={css[d]} />{d} <b>{bytes(total(row)[d])}</b>
                </button>
              ))}
              <span>stored totals · {row.observation?.freshness ?? 'unknown'}</span>
            </div>
            {bars.some(b => b.RX !== null || b.TX !== null)
              ? <Bars key={`${row.object_id}:${range}:${intervals}`} bars={bars} hidden={hidden}
                  index={timeline ? bars.length - 1 : selected} timeline={timeline} rate={intervals} />
              : 'No exact byte totals.'}
          </>}
          {!row && 'No interfaces to chart.'}
        </PlateBody>
        <PlateFoot>
          {lostSelection && <span>Selected interface no longer listed.</span>}
          {timeline && <span>Stored order · UTC · spacing is not elapsed time · ? gap. {intervals
            ? 'Device, boot and counter continuity unverified.'
            : 'No continuity assumed.'}</span>}
          {timeline && series.slice(1).some(p => p.decreased) && <span>Counter fell · possible reset.</span>}
          {timeline && series.slice(1).some(p => p.reversed) && <span>Sample times repeated or reversed.</span>}
          {timeline && history?.sweeps.slice(-range).some(s => !s.complete_inventory)
            && <span>Includes incomplete or targeted sweeps.</span>}
          <span role="status">{loading ? 'Reading stored history…' : resource.status === 'failed'
            ? denied ? 'Stored history access denied.' : 'Stored history unavailable.'
            : !history?.sweeps.length ? 'No history in the bounded read.'
            : !count ? 'History does not match this reading.'
            : !timeline && range ? 'Insufficient readings in range.' : null}
            {history?.limited && ' Earlier sweeps omitted.'}
            {history && ' Within the last 512 saved sweeps.'}</span>
          <button type="button" className="btn sm" onClick={refresh} disabled={loading}>Re-read history</button>
        </PlateFoot>
      </Plate>
      {!detail && <Summary rows={rows} selected={row?.object_id}
        select={object => change({ ...view, object, range: range || 24 })} />}
    </div>
  );
}
