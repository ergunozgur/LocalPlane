import { useState } from 'react';
import type { NetworkInterface, NetworkInterfaceList, TrafficHistory } from '@/api/types';
import { Tag } from '@/components/primitives/Chip';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { useRefreshVersion } from '@/hooks/useResource';
import field from '../ConnectivityPanel.module.css';
import { historyFor, sampleTime, useTrafficHistory } from '../trafficHistory';
import { accessLost } from '../useConnectivity';
import { recordedCarrier, replay, type Policy } from './carrierReplay';
import { UplinkTable } from './UplinkTable';
import local from './Uplinks.module.css';
import css from './FailoverReplay.module.css';

const defaults = { failures: '3', spacing: '30', hold: '30' };
const settings = [
  ['failures', 'Failure threshold', 2, 24, 'consecutive off samples'],
  ['spacing', 'Maximum spacing', 1, 86400, 'seconds between samples'],
  ['hold', 'Hold-down', 0, 86400, 'seconds from first on sample'],
] as const;

function Timeline({ list, row, history, policy }: {
  list: NetworkInterfaceList; row: NetworkInterface; history: TrafficHistory; policy: Policy;
}) {
  if (!history.sweeps.length) return <PlateBody>No sweeps in the stored window.</PlateBody>;
  const points = recordedCarrier(list, row, history);
  if (typeof points === 'string') return <PlateBody>{points}</PlateBody>;
  const rows = replay(points, policy);
  const first = rows.find(r => r.event === 'threshold');
  const firstHold = rows.find(r => r.event === 'hold');
  const longest = Math.max(...rows.map(r => r.span));
  const gaps = rows.filter(r => r.gap).length;
  return <>
    <PlateBody tight>
      <div role="status">
        <KeyValueList>
          <KeyValue label="First threshold">{first?.at ? <code>{sampleTime(first.at)} UTC</code>
            : longest < policy.failures ? 'Insufficient samples' : 'Not met in comparable runs'}</KeyValue>
          {first && <KeyValue label="First hold met">{firstHold?.at
            ? <code>{sampleTime(firstHold.at)} UTC</code> : 'Not established in these samples'}</KeyValue>}
          <KeyValue label="Coverage">{gaps} gaps · longest comparable run: {longest} samples</KeyValue>
        </KeyValueList>
        {longest < policy.failures && <div className={css.note}>Need {policy.failures} comparable readings in a row,
          at most {policy.spacing} s apart. Wider spacing leaves more time unobserved.</div>}
      </div>
      <div className={css.plot} aria-hidden="true">
        {rows.map(r => <span key={r.index} data-gap={!!r.gap} data-carrier={r.carrier ?? 'unknown'}
          data-event={r.event} />)}
      </div>
      <div className={css.legend} aria-hidden="true">
        <span>● On / off (upper / lower)</span><span>┊ Gap</span><span>◆ Threshold</span><span>■ Hold met</span>
      </div>
    </PlateBody>
    <div className={css.ledger}>
      <UplinkTable caption="Carrier replay in sweep order" rows={rows} rowKey={r => String(r.index)}
        columns={[
          { key: 'time', header: 'Sample · UTC', render: r => r.at
            ? <time className="mono" dateTime={r.at}>{sampleTime(r.at)}</time> : '—' },
          { key: 'carrier', header: 'Carrier', render: r => typeof r.carrier !== 'boolean' ? 'Unknown' : r.carrier ? 'On' : 'Off' },
          { key: 'spacing', header: 'Δ seconds', align: 'right', render: r => <code>{r.seconds ?? '—'}</code> },
          { key: 'result', header: 'Draft result', render: r => r.event ? <strong>{r.decision}</strong> : r.decision },
        ]} />
    </div>
  </>;
}

export function FailoverReplay({ list, initialId, blocked }: {
  list: NetworkInterfaceList; initialId: string | undefined; blocked: boolean;
}) {
  const version = useRefreshVersion();
  const [opened, setOpened] = useState<{ list: NetworkInterfaceList; version: number; id: string }>();
  const [draft, setDraft] = useState(defaults);
  // Retire the draft on inventory change or global refresh, never auto-request
  // a replacement window. Keep the hook mounted so opening is a single read.
  const open = opened && opened.list === list && opened.version === version && !blocked;
  if (opened && !open) setOpened(undefined);
  const read = useTrafficHistory(open ? list.host_id : undefined, !!open);
  const history = historyFor(read, list.host_id);
  const row = list.interfaces.find(i => i.object_id === opened?.id);
  const invalid = settings.filter(([key, , min, max]) =>
    !/^\d+$/.test(draft[key]) || Number(draft[key]) < min || Number(draft[key]) > max);
  const policy = { failures: Number(draft.failures), spacing: Number(draft.spacing), hold: Number(draft.hold) };

  function toggle() {
    setDraft(defaults);
    const id = initialId ?? list.interfaces.find(i => i.observed_in_latest_sweep)?.object_id ?? list.interfaces[0]?.object_id;
    setOpened(open || !id ? undefined : { list, version, id });
  }

  return <>
    <Plate className={open ? local.backup : undefined}>
      <PlateHead title="Failover draft" meta="Recorded carrier" chips={<Tag>Offline</Tag>}>
        <button type="button" className={local.button} aria-expanded={!!open}
          disabled={blocked || !list.host_id || !list.interfaces.length} onClick={toggle}>
          {open ? 'Close replay' : 'Open replay'}
        </button>
      </PlateHead>
      {blocked && <PlateBody tight>Replay paused · check inventory and access.</PlateBody>}
      {open && <>
        <div className={css.form}>
          <label className={`${field.field} ${css.choice}`}>Replay interface
            <select value={opened.id} onChange={event => setOpened({ ...opened, id: event.target.value })}>
              {list.interfaces.map(i => <option key={i.object_id} value={i.object_id}>{i.name} · {i.object_id}</option>)}
            </select>
          </label>
          {settings.map(([key, label, min, max, unit]) => {
            const error = invalid.some(([k]) => k === key);
            return <label key={key} className={`${field.field} ${css.setting}`}>
              <span>{label}</span>
              <input aria-label={label} aria-describedby={`replay-${key}`} aria-invalid={error} inputMode="numeric" value={draft[key]}
                onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
              <span id={`replay-${key}`}>{unit}{error && <strong> · Enter {min}–{max}</strong>}</span>
            </label>;
          })}
          <div className={css.note}>After the threshold, off restarts the hold. A gap ends the run; what happened between samples is unknown.</div>
        </div>
        <PlateFoot>
          <span className={local.foot}>Temporary · no probes or route changes</span>
          <button type="button" className={local.button} onClick={() => setDraft(defaults)}>Reset settings</button>
        </PlateFoot>
      </>}
    </Plate>
    {open && <Plate className={local.destination}>
      <PlateHead title="Carrier replay" meta="One mark per sweep" asOf={read.resource.status === 'success' && history
        ? read.resource.fetchedAt.toLocaleTimeString() : null} />
      {row && <div className={local.path}>{row.name} · {row.object_id}</div>}
      {read.resource.status === 'failed' ? <PlateBody><span role="alert">
        {accessLost(read.resource.error) ? 'History access denied. Reopen after access is restored.'
          : read.resource.error.kind === 'malformed' ? 'Invalid or unmatched history. Check the host and refresh inventory.'
            : 'Stored history unavailable. Close and reopen to retry.'}
      </span></PlateBody> : !history || !row ? <PlateBody><span role="status">Reading stored history…</span></PlateBody>
        : invalid.length ? <PlateBody><span role="alert">Use whole numbers within the indicated ranges.</span></PlateBody>
          : <Timeline list={list} row={row} history={history} policy={policy} />}
      <PlateFoot>
        <span className={local.foot}>{history && `${history.sweeps.length} stored sweeps · within the latest 512${history.limited ? ' · truncated' : ''}. `}
          Carrier samples cannot prove continuity, connectivity or backup availability.</span>
      </PlateFoot>
    </Plate>}
  </>;
}
