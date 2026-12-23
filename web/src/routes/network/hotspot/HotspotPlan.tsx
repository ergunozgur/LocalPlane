import { useState } from 'react';
import { Tag } from '@/components/primitives/Chip';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { formatTimestamp } from '@/domain/format';
import { RadioField } from '../RadioField';
import type { PlannerProps } from '../WifiPlanner';
import { apSupport, bandOptions, CAP_AP, CCMP, RSN, wifiFlags, type Wifi } from '../wifiCapabilities';
import form from '../NetworkProfileEditor.module.css';
import styles from '../RadioWorkspace.module.css';
import { checkAddresses, type AddressDraft } from './addresses';
import css from './HotspotPlan.module.css';

const empty = { ssid: '', security: '', band: '', subnet: '', gateway: '', start: '', end: '', sharing: 'local' };
const addressFields = [
  ['subnet', 'Private IPv4 subnet'], ['gateway', 'Gateway'], ['start', 'DHCP start'], ['end', 'DHCP end'],
] as const;

function radioRequirements(wifi: Wifi) {
  const issues: string[] = [];
  if (wifi.enabled === false || wifi.hardware_enabled === false) issues.push('Wi-Fi or hardware disabled');
  else if (wifi.enabled === null || wifi.hardware_enabled === null) issues.push('Enablement unknown');
  if (wifi.mode === 'Access point') issues.push('Already in access point mode · changes could disconnect clients');
  else if (wifi.active_ap === true && wifi.mode === 'Infrastructure') issues.push('Active AP reported in station mode · switching could interrupt the link');
  else if (wifi.active_ap === true) issues.push('Active AP reported · link impact unknown');
  else if (wifi.active_ap === null) issues.push('Active AP unknown');
  return issues.join('. ');
}

function securityNote(security: string, flags: number | null) {
  if (security === 'open') return 'No encryption or authentication.';
  if (security === 'sae') return 'WPA3 and SAE support unverified.';
  if (security === 'wpa2') return flags !== null && flags & RSN && flags & CCMP
    ? 'RSN and CCMP reported · AP authentication unverified.'
    : 'RSN and CCMP not both confirmed.';
  return 'No password collected.';
}

function assignments(values: string[] | undefined) {
  return values ? values.join(', ') || 'None reported' : 'Unknown';
}

export function HotspotPlan({ iface, network, wifi, stillFresh, visible }: PlannerProps & { visible: boolean }) {
  const [draft, setDraft] = useState(empty);
  if (!visible) return null;
  const update = (patch: Partial<typeof empty>) => {
    if (stillFresh()) setDraft({ ...draft, ...patch });
  };
  const flags = wifiFlags(wifi);
  const bands = bandOptions(flags);
  const radioNote = radioRequirements(wifi);
  const bytes = new TextEncoder().encode(draft.ssid).length;
  const incompatible = draft.band === '6 GHz' && (draft.security === 'open' || draft.security === 'wpa2');
  const read = network?.addresses?.filter(value => !value.includes(':'));
  const inventory = iface.addresses?.filter(row => row.family === 'inet')
    .map(row => `${row.address}/${row.prefix_length}`);
  // Both snapshots can reveal a conflict. Neither proves a prefix is still in use.
  const { errors, leases, suggestion } = checkAddresses(draft, [...(read ?? []), ...(inventory ?? [])]);
  const coverage = !read && !inventory ? 'IPv4 assignments unknown.'
    : !read || !inventory ? 'Partial coverage.' : 'Wi-Fi read and inventory.';
  const incomplete = addressFields.some(([key]) => !draft[key]);
  const sharing = draft.sharing === 'shared';
  const unresolved = [
    !bytes || bytes > 32 ? 'SSID' : null,
    !draft.security || incompatible ? 'security' : null,
    !draft.band ? 'band' : null,
    incomplete || Object.keys(errors).length ? 'address plan' : null,
  ].filter(Boolean);

  function addressField(key: keyof AddressDraft, label: string) {
    const error = errors[key];
    return <RadioField key={key} label={label} dirty={!!draft[key]} help={
      error && <span className={styles.warning} id={`hotspot-${key}`}>{error}</span>}>
      <input value={draft[key]} autoComplete="off" spellCheck={false}
        placeholder={key === 'subnet' ? 'Network/prefix' : undefined}
        aria-invalid={!!error} aria-describedby={error ? `hotspot-${key}` : undefined}
        onChange={event => update({ [key]: event.target.value })} />
    </RadioField>;
  }

  return <Plate aria-label="Hotspot plan" className={form.profile}>
    <PlateHead title="Hotspot plan" level={3} meta={iface.name} chips={<Tag>Temporary draft</Tag>}>
      <button className={styles.button} type="button" onClick={() => setDraft(empty)}>Discard</button>
    </PlateHead>
    <PlateBody tight>
      <div className={css.columns}>
        <div>
          <fieldset>
            <legend className={styles.section}>Access point</legend>
            <RadioField label="SSID" dirty={!!draft.ssid} help={
              <span id="hotspot-bytes" className={bytes > 32 ? styles.warning : undefined}>
                {bytes}/32 UTF-8 bytes · {bytes > 32 ? 'Shorten the name.' : 'Spaces count.'}
              </span>}>
              <input autoComplete="off" spellCheck={false} autoCapitalize="none" value={draft.ssid}
                aria-describedby="hotspot-bytes" aria-invalid={bytes > 32} onChange={event => update({ ssid: event.target.value })} />
            </RadioField>
            <RadioField label="Security family" dirty={!!draft.security} help={
              <span id="hotspot-security" className={incompatible ? styles.warning : undefined}>
                {incompatible ? '6 GHz excludes WPA2 and unencrypted access.' : securityNote(draft.security, flags)}
              </span>}>
              <select aria-describedby="hotspot-security" aria-invalid={incompatible} value={draft.security}
                onChange={event => update({ security: event.target.value })}>
                <option value="">Choose security</option>
                <option value="wpa2">WPA2 · RSN + CCMP</option>
                <option value="sae">WPA3 Personal · SAE</option>
                <option value="open">Open · unencrypted</option>
              </select>
            </RadioField>
          </fieldset>
          <fieldset>
            <legend className={styles.section}>Radio</legend>
            <KeyValueList>
              <KeyValue label="AP capability">{apSupport(flags)} · mode: {wifi.mode ?? 'unknown'}</KeyValue>
              <KeyValue label="Channel">Allowed channels unknown</KeyValue>
            </KeyValueList>
            {radioNote && <p className={styles.warning}>{radioNote}.</p>}
            {bands.length ? <RadioField label="Band" dirty={!!draft.band}>
              <select value={draft.band} onChange={event => update({ band: event.target.value })}>
                <option value="">Choose reported band</option>
                {bands.map(item => <option key={item.label}>{item.label}</option>)}
              </select>
            </RadioField> : <p className={styles.note}>No confirmed bands in this reading.</p>}
          </fieldset>
        </div>
        <div>
          <fieldset>
            <legend className={styles.section}>Network</legend>
            {addressFields.map(([key, label]) => addressField(key, label))}
            {suggestion && !draft.gateway && !draft.start && !draft.end &&
              <button type="button" className={styles.button} onClick={() => update(suggestion)}>Fill gateway and DHCP range</button>}
            <details>
              <summary>IPv4 assignments · {iface.name} only</summary>
              <KeyValueList>
                <KeyValue label="Wi-Fi read"><span className="mono">{assignments(read)}</span></KeyValue>
                <KeyValue label="Inventory" hint={formatTimestamp(iface.observation?.observed_at) ?? 'Time unknown'}>
                  <span className="mono">{assignments(inventory)}</span>
                </KeyValue>
              </KeyValueList>
            </details>
          </fieldset>
          <fieldset>
            <legend className={styles.section}>Sharing</legend>
            <RadioField label="Uplink" dirty={sharing} help={
              <span id="hotspot-sharing">{sharing
                ? 'NetworkManager IPv4 shared mode runs DHCP and DNS, forwards traffic and uses NAT. Uplink and firewall unverified.'
                : 'No forwarding intended. Verify DHCP and isolation separately; IPv4 shared mode would route traffic.'}</span>}>
              <select value={draft.sharing} aria-describedby="hotspot-sharing" onChange={event => update({ sharing: event.target.value })}>
                <option value="local">Local-only rescue</option>
                <option value="shared">Share uplink · IPv4</option>
              </select>
            </RadioField>
          </fieldset>
        </div>
      </div>
      <div role="status" aria-label="Hotspot checks" className={styles.checks}>
        <KeyValueList>
          <KeyValue label="Draft">{unresolved.length ? `Check ${unresolved.join(', ')}.` : `Proposed DHCP leases: ${leases}.`}</KeyValue>
          <KeyValue label="Overlap scope">{iface.name} only · {coverage} Other interfaces and routes unchecked.</KeyValue>
          <KeyValue label="Still unverified">{(flags === null || !(flags & CAP_AP)) && 'AP capability · '}
            AP and station concurrency, channel rules, security and isolation.
            {(draft.security === 'wpa2' || draft.security === 'sae') && ' A key is required but not collected.'}</KeyValue>
        </KeyValueList>
      </div>
    </PlateBody>
    <PlateFoot source="Draft only">Nothing saved or started. Leaving Wi-Fi, reading again, access loss or expiry clears the plan.</PlateFoot>
  </Plate>;
}
