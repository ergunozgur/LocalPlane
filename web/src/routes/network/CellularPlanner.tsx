import { useState } from 'react';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead, PlateSection } from '@/components/primitives/Plate';
import { Tag } from '@/components/primitives/Chip';
import { describeMode, modeKey, type Modem } from './cellularModes';
import { RadioField } from './RadioField';
import form from './NetworkProfileEditor.module.css';
import styles from './RadioWorkspace.module.css';

const families = ['IPv4', 'IPv6', 'IPv4v6'] as const;

function validApn(value: string) {
  return value.length <= 63 && /[a-z]/i.test(value) && !/\d{10}/.test(value)
    && value.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(part));
}

/** A local comparison, not a Change Engine plan. APNs never enter a request. */
export function CellularPlanner({ name, modem, stillFresh }: {
  name: string;
  modem: Modem;
  stillFresh: () => boolean;
}) {
  const caps = modem.capabilities;
  const automatic = caps.nm_auto === 'available';
  const current = caps.current_mode;
  const modes = caps.modes ?? [];
  const [choices, setChoices] = useState<string[]>([]);
  const [source, setSource] = useState('keep');
  const [manual, setManual] = useState('');
  const [ip, setIp] = useState('');
  const [pair, setPair] = useState('');
  const [roaming, setRoaming] = useState('');
  const [preview, setPreview] = useState(false);

  const apn = source === 'manual' ? manual : choices.find((_, i) => source === `choice:${i}`);
  const validSource = source === 'keep' || (source === 'auto' && automatic) || (apn !== undefined && validApn(apn));
  const mode = modes.find(item => modeKey(item) === pair);
  const valid = validSource && (!ip || caps.ip_families?.some(family => family === ip))
    && (!pair || !!mode) && (!roaming || (automatic && ['home', 'allow'].includes(roaming)));
  const changed = source !== 'keep' || ip || roaming || (mode && (!current || modeKey(current) !== pair));
  const duplicate = choices.some(item => item.toLowerCase() === manual.toLowerCase());
  function addChoice() {
    if (!stillFresh() || !validApn(manual) || duplicate || choices.length >= 5) return;
    setChoices([...choices, manual]);
    setSource(`choice:${choices.length}`);
    setManual('');
    setPreview(false);
  }

  return <Plate aria-label="Cellular planner" className={form.profile}>
    <PlateHead title="APN and radio" level={3} meta={name} chips={<Tag>Local preview only</Tag>} />
    <PlateBody tight>
      <p className={styles.note}>Saved and applied APNs are unknown. Nothing is sent or saved.</p>
      <fieldset aria-label="Cellular draft" onChangeCapture={() => { setPreview(false); stillFresh(); }}>
        <h4 className={styles.section}>Data context</h4>
        <RadioField label="APN source" dirty={source !== 'keep'} help={!automatic
          ? `Automatic unavailable · NetworkManager binding or version: ${caps.nm_auto}.`
          : source === 'auto' && 'NetworkManager requests carrier defaults. A matching carrier entry is not verified.'}>
          <select value={source} onChange={event => setSource(event.target.value)}>
            <option value="keep">Leave unchanged · current APN unknown</option>
            <option value="auto" disabled={!automatic}>NetworkManager automatic · APN unset</option>
            <option value="manual">Manual APN</option>
            {choices.map((item, i) => <option key={item} value={`choice:${i}`}>Temporary draft · {item}</option>)}
          </select>
        </RadioField>
        {source === 'manual' && <RadioField label="Manual APN" dirty={!!manual} help={<>
          <p id="apn-format" className={validSource ? styles.note : styles.warning}>
            {validSource ? '' : 'Enter a valid APN. '}1–63 ASCII letters, digits, dots and internal hyphens.
            Use at least one letter, no empty labels, long numbers or credentials.
          </p>
          <div className={styles.actions}>
            <button type="button" className={styles.button} disabled={!validSource || duplicate || choices.length >= 5} onClick={addChoice}>
              Add temporary choice
            </button>
            {duplicate ? 'Already in the list.' : choices.length >= 5 ? 'Five choices added.' : null}
          </div>
        </>}>
          <input value={manual} autoComplete="off" autoCapitalize="none" spellCheck={false}
            aria-invalid={!validSource} aria-describedby="apn-format" onChange={event => setManual(event.target.value)} />
        </RadioField>}
        <RadioField label="Authentication" help="Methods unverified. Credentials are not collected.">
          <select disabled><option value="">Unknown · no method selected</option></select>
        </RadioField>
        <RadioField label="Bearer IP family" dirty={!!ip}
          help={`Modem support: ${caps.ip_families?.join(', ') || (caps.ip_families_status === 'reported' ? 'none reported' : caps.ip_families_status)}. Carrier acceptance unknown.`}>
          <select disabled={!caps.ip_families?.length} value={ip} onChange={event => setIp(event.target.value)}>
            <option value="">Leave unchanged · current family unknown</option>
            {families.map(family => <option key={family} disabled={!caps.ip_families?.includes(family)}
              value={family}>{family}</option>)}
          </select>
        </RadioField>
        <h4 className={styles.section}>Radio</h4>
        <RadioField label="Allowed and preferred modes" dirty={!!mode && (!current || modeKey(current) !== pair)} help={<>
          Current: {current ? describeMode(current) : caps.current_mode_status}.
          {' '}{modes.length ? 'Preference does not guarantee registration.'
            : `Mode combinations: ${caps.modes_status === 'reported' ? 'none reported' : caps.modes_status}.`}
        </>}>
          <select disabled={!modes.length} value={pair} onChange={event => setPair(event.target.value)}>
            <option value="">Leave unchanged</option>
            {modes.map((item, i) => <option key={i} value={modeKey(item)}>{describeMode(item)}</option>)}
          </select>
        </RadioField>
        <RadioField label="Roaming policy" dirty={!!roaming} help={<>
          Registration: {modem.registration ?? 'unknown'}. Policy unknown.
          {!automatic && ' A verified NetworkManager modem is required for policy choices.'}
          {roaming === 'home' && <p className={styles.warning}>Home only prevents data service on visited networks.</p>}
        </>}>
          <select value={roaming} disabled={!automatic} onChange={event => setRoaming(event.target.value)}>
            <option value="">Leave unchanged · policy unknown</option>
            <option value="home">Home network only</option>
            <option value="allow">Allow roaming</option>
          </select>
        </RadioField>
      </fieldset>
      <div className={form.toolbar}>
        <span>Changing service can affect billing, IPs and routes, and disconnect this session.</span>
        <button type="button" className={form.primary} disabled={!valid || !changed} onClick={() => { if (stillFresh()) setPreview(true); }}>Preview changes</button>
      </div>
    </PlateBody>
    {preview && valid && changed && <PlateSection title={`Before → proposed · ${name}`}>
      <KeyValueList>
        <KeyValue label="APN">Unknown → {source === 'keep' ? 'unchanged' : source === 'auto'
          ? 'NetworkManager automatic · APN unset' : `${apn} · ${source === 'manual' ? 'manual' : 'temporary draft'}`}</KeyValue>
        <KeyValue label="Authentication">Unknown → not specified</KeyValue>
        <KeyValue label="IP family">Unknown → {ip || 'unchanged'}</KeyValue>
        <KeyValue label="Radio">{current ? describeMode(current) : 'Unknown'} → {mode ? describeMode(mode) : 'unchanged'}</KeyValue>
        <KeyValue label="Roaming">Unknown → {roaming === 'allow' ? 'allow roaming' : roaming === 'home' ? 'home only' : 'unchanged'}</KeyValue>
      </KeyValueList>
      <p className={styles.warning}>This preview does not reconnect the modem. A real change may require re-registration
        and local access to restore the previous profile. No rollback or guarded execution is available.</p>
      <p className={styles.note}>After a reconnect, read the modem again to check registration, the matching bearer and IP addresses.
        Use Connectivity to check route selection separately.</p>
    </PlateSection>}
    <PlateFoot>Leaving this tab, reading again, going offline or expiry clears drafts.</PlateFoot>
  </Plate>;
}
