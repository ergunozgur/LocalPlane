import type { ReactNode } from 'react';
import { fields, useSystemObservation, type SystemReport } from './useSystemObservation';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { PageHeader } from '../PageHeader';
import styles from './ClockStatus.module.css';

const kernels = {
  ok: 'Normal state reported',
  insert: 'Leap second pending (insert)',
  delete: 'Leap second pending (delete)',
  leap: 'Leap second in progress',
  wait: 'Waiting after leap second',
  error: 'Unsynchronized or clock error',
};
const sources = {
  SystemNTPServers: 'System',
  LinkNTPServers: 'Link',
  RuntimeNTPServers: 'Runtime',
  FallbackNTPServers: 'Fallback',
};
const rtcStates = {
  read: 'Read',
  not_exposed: 'No rtc0 reading exposed',
  denied: 'Read denied',
  unavailable: 'Reading unavailable',
};
const samples = {
  usable: 'Usable exchange',
  unavailable: 'No NTP message available',
  server_alarm: 'Server reported unsynchronized',
  stratum_zero: 'Stratum 0 is not a time reference',
  ignored: 'Message ignored by timesyncd',
  invalid: 'Unusable NTP message',
};

type ClockReport = SystemReport<'clock'>;
type ClockEvidence = NonNullable<ClockReport['clock']>;
type Result = { report: ClockReport; received: string };

function utc(value: string) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function readable(report: ClockReport) {
  // The shared client parses JSON but does not check a mismatched response
  // version. Never turn absent or non-boolean evidence into a diagnosis.
  if (!fields(report, 'status', 'observed_at', 'clock') || !utc(report.observed_at)) return false;
  if (report.status === 'unavailable') return report.clock === null;
  if (!['ok', 'partial'].includes(report.status)) return false;
  const c = report.clock;
  if (!c || !fields(c, 'config', 'rtc', 'sync', 'host_utc', 'zone', 'local') || !utc(c.host_utc)) return false;
  const { sync, rtc, config } = c;
  if (!fields(sync, 'can_ntp', 'ntp', 'synchronized', 'kernel', 'services', 'timesyncd_lists',
    'server_named', 'timed_out', 'sample_status', 'sample')
    || !fields(rtc, 'status', 'mode', 'reading')
    || !fields(config, 'locale_conf', 'default_locale', 'keymap', 'layout')) return false;
  const { sample } = sync;
  return [c.local, c.zone, config.locale_conf, config.default_locale, config.keymap,
    config.layout, rtc.reading, rtc.mode].every((v) => v === null || typeof v === 'string')
    && Object.hasOwn(rtcStates, rtc.status)
    && (rtc.status === 'read') === (rtc.reading !== null)
    && (rtc.mode === null || rtc.mode === 'UTC' || rtc.mode === 'LOCAL')
    && [sync.can_ntp, sync.ntp, sync.synchronized, sync.server_named]
      .every((v) => v === null || typeof v === 'boolean')
    && typeof sync.timed_out === 'boolean'
    && (sync.kernel === null || Object.hasOwn(kernels, sync.kernel))
    && Array.isArray(sync.services) && sync.services.length <= 6
    && sync.services.every(row => fields(row, 'unit', 'state')
      && ['systemd-timesyncd', 'chronyd', 'chrony', 'ntpd', 'ntp', 'ntpsec'].includes(row.unit)
      && ['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading', 'maintenance', 'refreshing'].includes(row.state))
    && Array.isArray(sync.timesyncd_lists) && sync.timesyncd_lists.length <= 4
    && sync.timesyncd_lists.every(row => fields(row, 'list', 'count', 'matches_name') && Object.hasOwn(sources, row.list)
      && Number.isInteger(row.count) && row.count >= 0 && row.count <= 128
      && (row.matches_name === null || typeof row.matches_name === 'boolean'))
    && Object.hasOwn(samples, sync.sample_status)
    && (sync.sample_status === 'usable'
      ? sample !== null && fields(sample, 'received_at', 'server_minus_host_ns', 'stratum')
        && utc(sample.received_at) && Number.isSafeInteger(sample.server_minus_host_ns)
        && Math.abs(sample.server_minus_host_ns) <= 86_400_000_000_000 && sample.server_minus_host_ns % 500 === 0
        && Number.isInteger(sample.stratum) && sample.stratum >= 1 && sample.stratum <= 15
      : sample === null);
}

function yesNo(value: boolean | null) {
  return value === null ? 'Unknown' : value ? 'Yes' : 'No';
}

function stamp(value: string) {
  return <time dateTime={value} className="mono">{value.replace('T', ' ').replace(/\+00:00$/, ' UTC')}</time>;
}

function Sync({ clock }: { clock: ClockEvidence }) {
  const { sync } = clock;
  const { sample, synchronized, services } = sync;
  const age = sample && Math.floor((Date.parse(clock.host_utc) - Date.parse(sample.received_at)) / 1000);
  const warning = synchronized === false || sync.kernel === 'error';
  return (
    <Plate tone={warning ? 'warn' : undefined}>
      <PlateHead title="Synchronization" />
      <PlateBody>
        <dl className={styles.rows}>
          <dt>timedate1</dt>
          <dd><strong>{synchronized === null ? 'Sync unknown'
            : synchronized ? 'Reported synchronized' : 'Reported unsynchronized'}</strong></dd>
          <dt>Kernel · ntp_gettimex</dt><dd>{sync.kernel ? kernels[sync.kernel] : 'Unknown'}</dd>
          <dt>NTP available · CanNTP</dt><dd>{yesNo(sync.can_ntp)}</dd>
          <dt>NTP enabled · NTP</dt><dd>{yesNo(sync.ntp)}</dd>
          <dt>systemd units</dt>
          <dd>{services.length ? services.map(({ unit, state }) => (
            <div key={unit}><span className="mono">{unit}.service</span> · {state}</div>
          )) : 'No service state available'}</dd>
        </dl>
        <p className={styles.note}>
          {sync.timed_out && 'The local read deadline interrupted some checks. '}
          {warning ? 'Check the time source before relying on log order or certificate dates. '
            : 'A running service alone does not confirm synchronization. '}
          Only readable unit names are shown; aliases can refer to one service.
        </p>
        <h3 className={styles.group}>systemd-timesyncd</h3>
        <dl className={styles.rows}>
          <dt>Configured servers</dt>
          <dd>{Object.entries(sources).map(([key, label]) => {
            const row = sync.timesyncd_lists.find((entry) => entry.list === key);
            return `${label}: ${row?.count ?? 'Unknown'}${row?.matches_name ? ' (name match)' : ''}`;
          }).join(' · ')}</dd>
          <dt>Server named</dt><dd>{yesNo(sync.server_named)}{sync.server_named && ' · name withheld'}</dd>
          <dt>Sample offset</dt>
          <dd>{sample ? <strong className="mono">
            {sample.server_minus_host_ns > 0 ? '+' : ''}{sample.server_minus_host_ns / 1_000_000} ms
          </strong> : `Unknown · ${samples[sync.sample_status]}`}</dd>
          {sample && <>
            <dt>Sample received</dt><dd>{stamp(sample.received_at)}</dd>
            <dt>At host reading</dt><dd>{age !== null && age >= 0
              ? `${age} s earlier` : 'Clock order uncertain'} · stratum {sample.stratum}</dd>
          </>}
        </dl>
        <p className={styles.note}>
          {sample && 'Server minus host at that exchange, not current drift. The named server may have changed. '}
          Counts are configuration, not reachability. Chrony and other clients’ peers and offsets are not read.
        </p>
      </PlateBody>
      <PlateFoot source="timedate1 · systemd1 · timesync1 · Linux kernel" label="interfaces" />
    </Plate>
  );
}

function Snapshot({ report, received }: Result) {
  const { clock } = report;
  return <>
    <p className={styles.stamp}>
      <span>Collected {stamp(report.observed_at)}</span>
      <span>Browser received {stamp(received)}</span>
    </p>
    {clock ? (
      <div className={styles.columns}>
        <Plate>
          <PlateHead title="Host clock" />
          <PlateBody>
            <dl className={styles.rows}>
              <dt>Local reading</dt><dd>{clock.local ? stamp(clock.local) : 'Unknown'}</dd>
              <dt>Zone · /etc/localtime</dt><dd className="mono">{clock.zone ?? 'Name unknown'}</dd>
              <dt>Host UTC</dt><dd>{stamp(clock.host_utc)}</dd>
              <dt>RTC · rtc0</dt><dd>{clock.rtc.reading ? stamp(clock.rtc.reading) : rtcStates[clock.rtc.status]}</dd>
              <dt>RTC mode · adjtime</dt><dd>{clock.rtc.mode ?? 'Unknown'}</dd>
            </dl>
            <p className={styles.note}>RTC mode is configuration, not a check of the hardware clock.</p>
            <h3 className={styles.group}>Locale &amp; keyboard</h3>
            <dl className={styles.rows}>
              <dt>LANG · locale.conf</dt><dd className="mono">{clock.config.locale_conf ?? 'Unknown'}</dd>
              <dt>LANG · default/locale</dt><dd className="mono">{clock.config.default_locale ?? 'Unknown'}</dd>
              <dt>Console keymap</dt><dd className="mono">{clock.config.keymap ?? 'Unknown'}</dd>
              <dt>XKB layout</dt><dd className="mono">{clock.config.layout ?? 'Unknown'}</dd>
            </dl>
          </PlateBody>
          <PlateFoot source="System defaults, not session settings" label="scope" />
        </Plate>
        <Sync clock={clock} />
      </div>
    ) : <p>Clock evidence is unavailable on this host.</p>}
  </>;
}

export function ClockStatus({ navigation }: { navigation?: ReactNode }) {
  const { sample: last, pending, error, observe } = useSystemObservation('clock', readable);

  return <>
    <PageHeader title="Time & locale"
      annotation="This host · Point-in-time readings. Browser receipt uses a separate clock and cannot measure host offset.">
      <button className="btn" type="button" onClick={() => void observe()} disabled={pending}>
        {pending ? 'Observing clock…' : 'Observe clock'}
      </button>
    </PageHeader>
    {navigation}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <div role="status" className={styles.state}>
      {pending && 'Reading host clock and sync evidence. '}
      {last ? <>
        {(pending || error) && 'Earlier result · '}
        {last.report.status === 'partial' ? 'Partial snapshot · Some sources could not be verified.'
          : last.report.status === 'unavailable' ? 'Unsupported host' : 'Clock snapshot'}
      </> : !pending && !error && 'Not observed. Observe the clock to check synchronization and host defaults.'}
    </div>
    {last && <Snapshot {...last} />}
  </>;
}
