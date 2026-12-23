import { Link } from 'react-router-dom';
import type { NetworkInterface, RadioObservation } from '@/api/types';
import { Plate, PlateBody, PlateFoot, PlateHead, PlateSection } from '@/components/primitives/Plate';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Tag } from '@/components/primitives/Chip';
import { DataTable } from '@/components/primitives/DataTable';
import { formatTimestamp } from '@/domain/format';
import { InterfaceTabLink } from './ConfigureWorkspace';
import type { useRadio } from './useRadio';
import { CellularPlanner } from './CellularPlanner';
import { WifiPlanner } from './WifiPlanner';
import { describeMode, supportedModes, type Modem } from './cellularModes';
import { apSupport, reportedBands, reportedSecurity, wifiFlags, type Wifi } from './wifiCapabilities';
import styles from './RadioWorkspace.module.css';

const stateText = {
  observed: 'Radio read complete.',
  partial: 'Partial observation. Missing values are unknown.',
  conflict: 'Interface or provider identity changed or was ambiguous. Refresh network inventory and reopen this interface.',
  denied: 'Provider access denied.',
  absent: 'No matching modem net port was reported.',
  unavailable: 'Radio read unavailable. Check the agent and provider, then try again.',
  interrupted: 'No current reading. Check the connection and read again.',
  refused: 'Radio request refused. Check your session and access before trying again.',
  busy: 'Another radio read is in progress. Try again when it finishes.',
  stale: 'The interface inventory is stale or has changed.',
  unsupported: 'Radio reading is not supported for this interface or agent.',
};

export function RadioWorkspace({ iface, radio }: {
  iface: NetworkInterface;
  radio: ReturnType<typeof useRadio>;
}) {
  const cellular = iface.interface_kind === 'wwan';
  const observation = iface.observation?.observation_id;
  const reading = radio.reading?.id === iface.object_id && radio.reading.observation === observation
    ? radio.reading : undefined;
  const data = reading?.data;
  const stale = !observation || iface.observed_in_latest_sweep !== true || iface.observation?.freshness !== 'current'
    || reading?.status === 'stale';
  const unsupported = !iface.link?.is_physical || !iface.link.device_path || !iface.link.ifindex
    || iface.identity.basis === 'kernel_name';
  const earlier = stale || unsupported || reading?.stale || reading?.pending || !['observed', 'partial'].includes(reading?.status ?? '');
  const modem = cellular ? data?.cellular : null;
  const wifi = cellular ? null : data?.wifi;
  const indicator = (cellular ? modem?.enabled : wifi?.active_ap) ?? null;
  const label = cellular ? toggle(indicator) : flag(indicator, 'AP reported', 'No active AP', 'AP unknown');
  const stamp = formatTimestamp(data?.read_at) ?? 'Time unknown';
  const draftKey = `${iface.object_id}:${observation}:${reading?.revision}`;
  return <div className={styles.workspace}>
    <div className={styles.grid}>
      <Plate className={data ? styles.primaryPanel : undefined}>
        <PlateHead title={cellular ? 'Modem' : 'Radio'} level={3} meta={cellular ? 'ModemManager' : 'NetworkManager'}
          mark={earlier || indicator === null ? undefined : {
            tone: indicator ? 'good' : 'neutral',
            label: cellular ? `Modem ${label}` : label,
            description: 'Reported at read time, not a connectivity check.',
          }}
          chips={data && <Tag>{earlier ? 'Earlier' : label}</Tag>}>
          <button className={styles.button} type="button" disabled={stale || unsupported || reading?.pending}
            onClick={() => { if (observation) void radio.observe(observation); }}>
            {cellular ? 'Read modem' : 'Read Wi-Fi'}
          </button>
        </PlateHead>
        <div role="status" className={styles.status}>
          {stale ? <p className={styles.warning}>{stateText.stale} <Link to="/network">Observe network</Link>, then reopen this interface.</p>
            : unsupported ? <p className={styles.warning}>A physical radio with a durable identity is required.</p>
            : reading?.pending ? <p className={styles.state}>Reading radio and kernel state for {iface.name}…</p>
            : reading?.stale && (reading.status === 'observed' || reading.status === 'partial')
              ? <p className={styles.warning}>Reading expired. Drafts discarded. Read again for current evidence.</p>
            : reading?.status ? reading.status !== 'observed' && <p className={styles.state} data-state={reading.status}>{stateText[reading.status]}</p>
            : <p className={styles.note}>No reading yet for {iface.name}. Passive only · no scan or probe.
              {cellular ? ' Read the modem to check service and preview APN settings.' : ' Read Wi-Fi to check a join or hotspot plan.'}</p>}
          {data && <p className={styles.note}>{earlier ? 'Earlier result' : 'Read'} · {iface.name} · <span className="mono">{stamp}</span>
            {reading?.stale ? ' · stale' : ''}{data.access_denied ? ' · some properties denied' : ''}</p>}
        </div>
        {modem && <ModemFacts name={iface.name} modem={modem} earlier={earlier} />}
        {wifi && <WifiFacts wifi={wifi} />}
      </Plate>
      {data && <div className={styles.side}>
        <Plate>
          <PlateHead title="Signal" level={3} meta={earlier ? 'earlier reading' : 'single reading'} asOf={stamp} />
          {modem && <ModemSignal modem={modem} earlier={earlier} />}
          {wifi && <PlateBody tight>
            <KeyValueList>
              <KeyValue label="Strength"><Percent value={wifi.strength} /></KeyValue>
              <KeyValue label="Frequency"><span className="mono">{unit(wifi.frequency_mhz, ' MHz')}</span></KeyValue>
              <KeyValue label="Link bitrate"><span className="mono">{unit(wifi.bitrate_kbps, ' kbit/s')}</span></KeyValue>
            </KeyValueList>
          </PlateBody>}
        </Plate>
        <Kernel data={data} earlier={earlier} />
      </div>}
      {data && wifi && !earlier && (data.access_denied
        ? <p className={styles.warning}>Join plan unavailable. Hotspot plan unavailable. Check provider access and read Wi-Fi again.</p>
        : <WifiPlanner key={draftKey} iface={iface} wifi={wifi} network={data.network} stillFresh={radio.stillFresh} />)}
      {modem && !earlier && <CellularPlanner key={draftKey} name={iface.name} modem={modem} stillFresh={radio.stillFresh} />}
    </div>
  </div>;
}

function ModemFacts({ name, modem, earlier }: { name: string; modem: Modem; earlier: boolean }) {
  const caps = modem.capabilities;
  return <>
    <PlateSection title="Identity and SIM">
      <KeyValueList>
        <KeyValue label="Model" hint={earlier && toggle(modem.enabled)}><span className="mono">{modem.model ?? 'Unknown'}</span></KeyValue>
        <KeyValue label="SIM">{flag(modem.sim_object, 'SIM object reported', 'No SIM object · presence unknown')}</KeyValue>
        <KeyValue label="Lock">{modem.lock ?? 'Unknown'}</KeyValue>
        <KeyValue label="Supported radios">{supportedModes(caps)}</KeyValue>
      </KeyValueList>
    </PlateSection>
    <PlateSection title="Service">
      <KeyValueList>
        <KeyValue label="Operator">{modem.operator ?? 'Unknown'}</KeyValue>
        <KeyValue label="Registration">{modem.registration ?? 'Unknown'}</KeyValue>
        <KeyValue label={earlier ? 'Earlier access' : 'Current access'}><strong>{modem.technologies?.join(' · ') || 'Unknown'}</strong></KeyValue>
        <KeyValue label={earlier ? 'Earlier mode' : 'Current mode'}>{caps.current_mode
          ? describeMode(caps.current_mode) : caps.current_mode_status}</KeyValue>
        <KeyValue label="Applied APN">Unknown</KeyValue>
      </KeyValueList>
    </PlateSection>
    <PlateSection title={`Data bearers · ${name}`}><Bearers modem={modem} /></PlateSection>
    <PlateFoot source="ModemManager">Registration alone does not establish a data connection.</PlateFoot>
  </>;
}

function WifiFacts({ wifi }: { wifi: Wifi }) {
  const flags = wifiFlags(wifi);
  return <>
    <PlateSection title="Wireless link">
      <KeyValueList>
        <KeyValue label="Active AP" hint={wifi.active_ap ? 'SSID not read' : null}>
          {flag(wifi.active_ap, 'Reported', 'None reported')}
        </KeyValue>
        <KeyValue label="Mode">{wifi.mode ?? 'Unknown'}</KeyValue>
        <KeyValue label="Wi-Fi" hint="NetworkManager-wide">{toggle(wifi.enabled)}</KeyValue>
        <KeyValue label="Hardware" hint="NetworkManager-wide">{toggle(wifi.hardware_enabled)}</KeyValue>
      </KeyValueList>
    </PlateSection>
    <PlateSection title="Device capabilities">
      <KeyValueList>
        <KeyValue label="Hotspot support">{apSupport(flags)}</KeyValue>
        <KeyValue label="Reported bands">{reportedBands(flags)}</KeyValue>
        <KeyValue label="Security flags">{reportedSecurity(flags)}</KeyValue>
      </KeyValueList>
    </PlateSection>
    <PlateFoot source="NetworkManager">{flags !== null && <Tag>0x{flags.toString(16)}</Tag>} No scan or saved profile lookup.</PlateFoot>
  </>;
}

function Percent({ value }: { value: number | null }) {
  if (value === null) return <>Unknown</>;
  return <span className={styles.percent}>
    <strong>{value}%</strong>
    <span aria-hidden="true" className={styles.track}><span style={{ width: `${value}%` }} /></span>
  </span>;
}

function ModemSignal({ modem, earlier }: { modem: Modem; earlier: boolean }) {
  const { lte, nr5g } = modem;
  const metrics = [
    { name: 'RSSI', suffix: ' dBm', lte: lte?.rssi, nr: undefined },
    { name: 'RSRP', suffix: ' dBm', lte: lte?.rsrp, nr: nr5g?.rsrp },
    { name: 'RSRQ', suffix: ' dB', lte: lte?.rsrq, nr: nr5g?.rsrq },
    { name: 'SNR', suffix: ' dB', lte: lte?.snr, nr: nr5g?.snr },
  ];
  return <>
    <PlateBody tight>
      <KeyValueList>
        <KeyValue label="Quality" hint={flag(modem.recent, earlier ? 'recent at read time' : 'recent', 'not recent', 'recency unknown')}>
          <Percent value={modem.quality} />
        </KeyValue>
      </KeyValueList>
    </PlateBody>
    {lte || nr5g ? <div className={styles.scroll} role="region" aria-label="Signal measurements" tabIndex={0}>
      <DataTable caption="Modem readings" rows={metrics} rowKey={row => row.name} columns={[
        { key: 'name', header: 'Metric', render: row => row.name },
        { key: 'lte', header: 'LTE', align: 'right', render: row => unit(row.lte, row.suffix) },
        { key: 'nr', header: '5G NR', align: 'right', render: row => unit(row.nr, row.suffix) },
      ]} />
    </div> : null}
    <PlateFoot source="ModemManager">{lte || nr5g
      ? 'Recency applies to quality only. Measurements do not identify current access.'
      : 'LTE and 5G NR measurements not reported.'}</PlateFoot>
  </>;
}

function flag(value: boolean | null, yes: string, no: string, unknown = 'Unknown') {
  return value === null ? unknown : value ? yes : no;
}
function toggle(value: boolean | null) { return flag(value, 'Enabled', 'Disabled'); }
function unit(value: number | null | undefined, suffix: string) {
  return value === null || value === undefined ? 'Unknown' : `${value}${suffix}`;
}

function Bearers({ modem }: { modem: NonNullable<RadioObservation['cellular']> }) {
  const group = modem.bearers;
  if (!group) return <p className={styles.note}>Bearer state unknown.</p>;
  return <>
    {!group.matching.length && <p className={styles.note}>
      {group.unbound || group.other || group.unknown_interface ? 'No confirmed bearer match for this interface.' : 'No bearers reported.'}
    </p>}
    <KeyValueList>
      {group.matching.map((row, i) => <KeyValue key={i} label={`Match ${i + 1}`}>
        {flag(row.connected, 'Connected', 'Disconnected')} · {flag(row.suspended, 'suspended', 'not suspended', 'suspension unknown')}
        {' · '}{flag(row.multiplexed, 'multiplexed', 'not multiplexed', 'multiplexing unknown')}
      </KeyValue>)}
      {group.unbound > 0 && <KeyValue label="Unbound">{group.unbound} · {group.unbound_disconnected} confirmed disconnected</KeyValue>}
      {group.other > 0 && <KeyValue label="Other interfaces">{group.other}</KeyValue>}
      {group.unknown_interface > 0 && <KeyValue label="Interface unknown">{group.unknown_interface}</KeyValue>}
    </KeyValueList>
  </>;
}

function Kernel({ data, earlier }: { data: RadioObservation; earlier: boolean }) {
  const net = data.network;
  const addresses = net?.addresses;
  const hops = net?.default_routes;
  const noDefaults = net?.defaults4 === 0 && net.defaults6 === 0;
  const routes = hops?.map((hop, i) => <KeyValue key={i} label={`${hop.family} default`}>
    <span className="mono">{hop.gateway ? `via ${hop.gateway}` : 'Gateway not reported'} · table {hop.table ?? 'unknown'} · metric {hop.metric ?? 'unknown'}</span>
  </KeyValue>);
  return <Plate>
    <PlateHead title="IP and routes" level={3} meta={earlier ? 'earlier reading' : 'agent network namespace'} />
    <PlateBody tight>
      <KeyValueList>
        <KeyValue label="Addresses">
          <span className="mono">{addresses ? addresses.slice(0, 2).join(', ') || 'None reported' : 'Unknown'}</span>
          {addresses && addresses.length > 2 && <details>
            <summary>More addresses · {addresses.length - 2}</summary>
            <span className="mono">{addresses.slice(2).join(', ')}</span>
          </details>}
        </KeyValue>
        <KeyValue label="Default routes">
          IPv4: {net?.defaults4 ?? 'unknown'} · IPv6: {net?.defaults6 ?? 'unknown'}
        </KeyValue>
        {routes?.slice(0, 2)}
        {!routes?.length && !noDefaults && <KeyValue label="Next hops">Unknown</KeyValue>}
      </KeyValueList>
      {routes && routes.length > 2 && <details>
        <summary>More default hops · {routes.length - 2}</summary>
        <KeyValueList>{routes.slice(2)}</KeyValueList>
      </details>}
      <details>
        <summary>IP counts and scope</summary>
        <p className={styles.note}>IPv4: {net?.ipv4 ?? 'unknown'} · IPv6: {net?.ipv6 ?? 'unknown'} · excluding link-local,
          loopback and unspecified. Address usability not checked. Defaults cover all tables in the agent network namespace.</p>
      </details>
      <p className={styles.note}>{noDefaults ? 'No default route reported on this interface.' : 'An installed route does not establish path selection.'}
        {' '}Internet access and backup readiness are unverified.</p>
    </PlateBody>
    <PlateFoot source="Kernel"><InterfaceTabLink tab="connectivity">Check route selection</InterfaceTabLink></PlateFoot>
  </Plate>;
}
