import { useId, type ReactNode } from 'react';
import { Tag } from '@/components/primitives/Chip';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import form from '../NetworkProfileEditor.module.css';
import { initialDraft, ipChoices, type Draft, type LinkKind } from './linkProfiles';
import styles from './LinkDesigner.module.css';

const kinds: Record<LinkKind, string> = { ethernet: 'Ethernet', vlan: 'VLAN', bridge: 'Bridge', bond: 'Bond' };

function Field({ label, value, help, children }: {
  label: string; value: string; help?: string; children: (description: string | undefined) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={form.row} data-dirty={Boolean(value)}>
      <label className={form.field}><span>{label}</span>{children(help ? id : undefined)}</label>
      {help && <span className={form.help} id={id}>{help}</span>}
    </div>
  );
}

export function LinkSettings({ draft: d, edit }: { draft: Draft; edit: (patch: Partial<Draft>) => void }) {
  const dirty = d.ports.length > 0 || Object.entries(d).some(([k, v]) => k !== 'kind' && k !== 'ports' && v !== '');
  const controller = d.kind === 'bridge' || d.kind === 'bond';
  return (
    <Plate as="div" className={styles.settings}>
      <PlateHead level={3} title="Link settings" meta="NetworkManager" chips={<Tag>{dirty ? 'Edited' : 'New'}</Tag>}>
        <button type="button" className={form.button} disabled={!dirty}
          onClick={() => edit({ ...initialDraft, kind: d.kind })}>Reset draft</button>
      </PlateHead>
      <PlateBody tight>
        <div className={styles.segment} role="group" aria-label="Profile type">
          {(Object.keys(kinds) as LinkKind[]).map(kind => (
            <button type="button" key={kind} aria-pressed={kind === d.kind}
              onClick={() => { if (kind !== d.kind) edit({ ...initialDraft, kind }); }}>
              {kinds[kind]}
            </button>
          ))}
        </div>
        <div className={styles.help}>Switching type or closing discards this draft.</div>
        {d.kind !== 'ethernet' && (
          <Field label="New interface name" value={d.name} help="1–15 ASCII characters · must be unused">
            {id => <input aria-describedby={id} value={d.name} autoComplete="off" spellCheck={false}
              onChange={e => edit({ name: e.target.value })} />}
          </Field>
        )}
        {d.kind === 'ethernet' && <>
          <Field label="MTU (bytes)" value={d.mtu} help="576–9216 · IPv6 requires at least 1280">
            {id => <input aria-describedby={id} inputMode="numeric" value={d.mtu} onChange={e => edit({ mtu: e.target.value })} />}
          </Field>
          <Field label="Speed negotiation" value={d.negotiation}
            help={d.negotiation === 'fixed' ? 'Match the peer’s speed and duplex.' : 'Observed rates are not device capabilities.'}>
            {id => (
              <select aria-describedby={id} value={d.negotiation} onChange={e => edit({ negotiation: e.target.value, speed: '', duplex: '' })}>
                <option value="">Choose…</option><option value="auto">Autonegotiate</option>
                <option value="advertise">Advertise one BASE-T mode</option>
                <option value="fixed">Off · force 10/100</option>
              </select>
            )}
          </Field>
          {(d.negotiation === 'fixed' || d.negotiation === 'advertise') && <>
            <Field label="Speed (Mb/s)" value={d.speed}>
              {() => (
                <select value={d.speed} onChange={e => edit({ speed: e.target.value, duplex: '' })}>
                  <option value="">Choose…</option>
                  {(d.negotiation === 'fixed' ? [10, 100] : [10, 100, 1000, 2500, 5000, 10000])
                    .map(speed => <option key={speed}>{speed}</option>)}
                </select>
              )}
            </Field>
            <Field label="Duplex" value={d.duplex}>
              {() => (
                <select value={d.duplex} disabled={!d.speed} onChange={e => edit({ duplex: e.target.value })}>
                  <option value="">Choose…</option><option value="full">Full</option>
                  {Number(d.speed) <= 100 && <option value="half">Half</option>}
                </select>
              )}
            </Field>
          </>}
        </>}
        {d.kind === 'vlan' && (
          <Field label="802.1Q VLAN ID" value={d.tag} help="1–4094 · check the switch trunk and existing tags">
            {id => <input aria-describedby={id} inputMode="numeric" value={d.tag} onChange={e => edit({ tag: e.target.value })} />}
          </Field>
        )}
        {d.kind === 'bridge' && (
          <Field label="Spanning tree (STP)" value={d.stp}>
            {() => (
              <select value={d.stp} onChange={e => edit({ stp: e.target.value })}>
                <option value="">Choose…</option><option value="true">Enabled</option><option value="false">Disabled</option>
              </select>
            )}
          </Field>
        )}
        {d.kind === 'bond' && (
          <Field label="Bond mode" value={d.mode}>
            {() => (
              <select value={d.mode} onChange={e => edit({ mode: e.target.value })}>
                <option value="">Choose…</option><option value="active-backup">Active backup</option>
                <option value="802.3ad">802.3ad · LACP</option>
              </select>
            )}
          </Field>
        )}
        <details key={d.kind} open className={form.advanced}>
          <summary>Advanced · IP{d.kind === 'bond' && ' and monitoring'}</summary>
          {d.kind === 'bond' && (
            <Field label="MII monitoring (ms)" value={d.monitor} help="50–10000 · carrier only, not reachability">
              {id => <input aria-describedby={id} inputMode="numeric" value={d.monitor} onChange={e => edit({ monitor: e.target.value })} />}
            </Field>
          )}
          <Field label={`IP on ${controller ? 'controller' : 'profile'}`} value={d.ip}>
            {() => (
              <select value={d.ip} onChange={e => edit({ ip: e.target.value })}>
                <option value="">Choose…</option>
                {Object.entries(ipChoices).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
            )}
          </Field>
        </details>
      </PlateBody>
    </Plate>
  );
}
