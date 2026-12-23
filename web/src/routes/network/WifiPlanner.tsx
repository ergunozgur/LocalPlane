import { useState } from 'react';
import type { NetworkInterface, RadioObservation } from '@/api/types';
import { FilterChips } from '@/components/primitives/FilterChips';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Tag } from '@/components/primitives/Chip';
import { RadioField } from './RadioField';
import { HotspotPlan } from './hotspot/HotspotPlan';
import { bands, CCMP, FREQ_VALID, RSN, wifiFlags, type Wifi } from './wifiCapabilities';
import form from './NetworkProfileEditor.module.css';
import styles from './RadioWorkspace.module.css';

function checkBand(flags: number, label: string) {
  const band = bands.find(item => item.label === label);
  if (!band) return 'Choose a band to compare.';
  if (!(flags & FREQ_VALID)) return 'Unknown · no valid frequency list from NetworkManager.';
  if (flags & band.flag) return `Supported · the radio reports ${label}.`;
  if (label === '6 GHz') return 'Unknown · older providers may not report 6 GHz.';
  return `Contradicted · ${label} is missing from the reported bands.`;
}

function checkSecurity(flags: number, security: string) {
  if (!security) return 'Choose a security family to compare.';
  if (security === 'open') return 'Unknown · these flags do not verify open access. Traffic would be unencrypted.';
  if (security === 'sae') return 'Unknown · RSN cannot confirm WPA3 or SAE support.';
  if (!(flags & (RSN | CCMP))) return 'Unknown · no RSN or CCMP evidence.';
  if (!(flags & RSN)) return 'Contradicted · CCMP is reported without the required RSN flag.';
  if (!(flags & CCMP)) return 'Contradicted · RSN is reported without the required CCMP cipher.';
  return 'Supported · RSN and CCMP reported separately. Authentication is unverified.';
}

export type PlannerProps = {
  iface: NetworkInterface;
  wifi: Wifi;
  network: RadioObservation['network'];
  stillFresh: () => boolean;
};

export function WifiPlanner(props: PlannerProps) {
  const [plan, setPlan] = useState('join');
  return <>
    <FilterChips legend="Temporary Wi-Fi plans" value={plan}
      options={[{ value: 'join', label: 'Join plan' }, { value: 'hotspot', label: 'Hotspot plan' }]}
      onChange={next => { if (next && props.stillFresh()) setPlan(next); }} />
    <JoinPlan {...props} visible={plan === 'join'} />
    <HotspotPlan {...props} visible={plan === 'hotspot'} />
  </>;
}

function JoinPlan({ iface: { name }, wifi, network, stillFresh, visible }: PlannerProps & { visible: boolean }) {
  const [ssid, setSsid] = useState('');
  const [band, setBand] = useState('');
  const [security, setSecurity] = useState('');
  const bytes = new TextEncoder().encode(ssid).length;
  const [uplink, setUplink] = useState('');
  const [metric, setMetric] = useState('');
  if (!visible) return null;
  const flags = wifiFlags(wifi);
  const disabled = wifi.enabled === false || wifi.hardware_enabled === false;
  const family = uplink === 'IPv4' || uplink === 'IPv6' ? uplink : null;
  const defaults = family === 'IPv4' ? network?.defaults4 : network?.defaults6;
  const validMetric = !metric || (/^(0|[1-9]\d{0,9})$/.test(metric) && Number(metric) <= 4294967295);

  return <Plate aria-label="Wi-Fi join plan" className={form.profile}>
    <PlateHead title="Wi-Fi profile draft" level={3} meta={name} chips={<Tag>Local only</Tag>}>
      <button className={styles.button} type="button" disabled={!ssid && !band && !security && !uplink}
        onClick={() => { setSsid(''); setBand(''); setSecurity(''); setUplink(''); setMetric(''); }}>Clear draft</button>
    </PlateHead>
    <PlateBody tight>
      <p className={styles.note}>Nothing is sent or saved. Leaving this tab, reading again, going offline or expiry clears the draft.</p>
      {disabled && <p className={styles.warning}>NetworkManager reports Wi-Fi or hardware disabled. Radio support does not mean you can join now.</p>}
      {flags === null && <p className={styles.warning}>Radio capabilities unknown. Check provider support and read Wi-Fi again.</p>}
      <fieldset aria-label="Join draft" onChangeCapture={stillFresh}>
        <h4 className={styles.section}>Network</h4>
        <RadioField label="SSID" dirty={!!ssid} help={
          <p id="ssid-length" className={bytes > 32 ? styles.warning : styles.note}>
            {bytes}/32 UTF-8 bytes · {bytes > 32 ? 'Too long. ' : ''}Enter 1–32 bytes of text. Spaces count.
          </p>}>
          <input value={ssid} autoComplete="off" autoCapitalize="none" spellCheck={false}
            aria-invalid={bytes > 32} aria-describedby="ssid-length" onChange={event => setSsid(event.target.value)} />
        </RadioField>
        <RadioField label="Desired band" dirty={!!band}>
          <select value={band} onChange={event => setBand(event.target.value)}>
            <option value="">Choose band</option>
            {bands.map(item => <option key={item.label}>{item.label}</option>)}
          </select>
        </RadioField>
        <RadioField label="Security family" dirty={!!security}>
          <select value={security} onChange={event => setSecurity(event.target.value)}>
            <option value="">Choose security</option>
            <option value="open">Open · unencrypted</option>
            <option value="wpa2">WPA2 · RSN + CCMP</option>
            <option value="sae">WPA3 Personal · SAE</option>
          </select>
        </RadioField>
        <RadioField label="Default route" dirty={!!uplink}>
          <select value={uplink} onChange={event => { setUplink(event.target.value); setMetric(''); }}>
            <option value="">Not specified</option>
            <option value="local">Local only · no default</option>
            <option value="IPv4">Consider an IPv4 default</option>
            <option value="IPv6">Consider an IPv6 default</option>
          </select>
        </RadioField>
        {family && <RadioField label={`${family} route metric`} dirty={!!metric} help={
          <span id="metric-format">Optional · 0–4294967295. Changing the default route clears this metric.
            {family === 'IPv6' && ' NetworkManager IPv6 metric 0 can become 1024.'}</span>}>
          <input inputMode="numeric" autoComplete="off" value={metric} aria-invalid={!validMetric}
            aria-describedby="metric-format" onChange={event => setMetric(event.target.value)} />
        </RadioField>}
      </fieldset>
      <div role="status" aria-label="Join checks" className={styles.checks}>
        <h4 className={styles.section}>Join checks</h4>
        <KeyValueList>
          <KeyValue label="SSID length">{!bytes ? 'Enter a network name.' : bytes > 32
            ? 'Too long · shorten the name.' : 'Valid length · network identity unverified.'}</KeyValue>
          <KeyValue label="Band">{checkBand(flags ?? 0, band)}</KeyValue>
          <KeyValue label="Security">{checkSecurity(flags ?? 0, security)}</KeyValue>
          {family && <KeyValue label="Uplink">
            {family} defaults on {name}: {defaults ?? 'unknown'} · all tables.
            {!validMetric ? ' Enter a whole metric in range.' : ' A draft cannot predict route selection.'}
          </KeyValue>}
          {uplink === 'local' && <KeyValue label="Uplink">No default proposed. Joining alone does not select an uplink.</KeyValue>}
        </KeyValueList>
        {band === '6 GHz' && (security === 'open' || security === 'wpa2') &&
          <p className={styles.warning}>Plan conflict · 6 GHz excludes WPA2 and unencrypted open networks. Choose another band or check WPA3.</p>}
      </div>
    </PlateBody>
    <PlateFoot source="NetworkManager device flags">The proposed network, allowed channels and reachability are unverified.</PlateFoot>
  </Plate>;
}
