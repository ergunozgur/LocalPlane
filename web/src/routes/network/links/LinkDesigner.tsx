import { useEffect, useMemo, useRef, useState } from 'react';
import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { Tag } from '@/components/primitives/Chip';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import form from '../NetworkProfileEditor.module.css';
import { managerRisk } from '../managerRisk';
import { LinkPorts } from './LinkPorts';
import { LinkSettings } from './LinkSettings';
import {
  draftProblem, initialDraft, inventoryProblem, ipChoices, maxAgeSeconds, preview, type Draft, type Keyfile,
} from './linkProfiles';
import styles from './LinkDesigner.module.css';

type Props = { list: NetworkInterfaceList; fetchedAt: Date; pending: boolean; failed: boolean };

// Wall time covers tab suspension; elapsed time prevents a clock rollback extending the read.
function readClock(readAt: number) {
  const start = performance.now();
  const offset = Date.now() - readAt;
  return () => offset >= 0 ? Math.max(Date.now() - readAt, offset + (performance.now() - start)) : Infinity;
}

export function LinkDesigner(props: Props) {
  const [open, setOpen] = useState(false);
  const readAt = props.fetchedAt.getTime();
  const elapsed = useMemo(() => readClock(readAt), [readAt]);
  return (
    <div className={styles.designer}>
      <Plate quiet as="div">
        <PlateHead title="Link profiles" meta="Ethernet · VLAN · Bridge · Bond" chips={<Tag>Export only</Tag>}>
          <button type="button" className={form.button} aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Close designer' : 'Design link profiles'}
          </button>
        </PlateHead>
      </Plate>
      {open && <Editor {...props} elapsed={elapsed} />}
    </div>
  );
}

function Editor({ list, pending, failed, elapsed }: Props & { elapsed: () => number }) {
  const [draft, setDraft] = useState(initialDraft);
  const [source, setSource] = useState<NetworkInterfaceList | null>(list);
  const [files, setFiles] = useState<Keyfile[]>([]);
  const [error, setError] = useState(false);
  const changed = source !== list;
  const d = changed ? { ...draft, ports: [] } : draft;
  const selected = list.interfaces.filter(p => d.ports.includes(p.object_id));
  // Never restore previous selections or downloads if a failed read returns cached data.
  useEffect(() => {
    if (changed || failed || pending) {
      setFiles([]);
      setError(false);
      if (draft.ports.length) setSource(null);
    }
  }, [changed, failed, pending, draft.ports.length]);

  // Age each recorded observation from the read, not from the time the editor opened.
  const deadline = (age?: number | null) => (maxAgeSeconds - (age ?? 0)) * 1000;
  const sweepEnd = deadline(list.last_sweep?.age_seconds);
  const portEnd = (p: NetworkInterface) => deadline(p.observation?.age_seconds);
  const expires = Math.min(sweepEnd, ...selected.map(portEnd));
  const [, tick] = useState(0);
  const now = elapsed();
  const next = Math.min(...[sweepEnd, ...list.interfaces.map(portEnd)].filter(end => end > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => tick(n => n + 1), Math.ceil(next - elapsed()));
    return () => window.clearTimeout(timer);
  }, [next, elapsed]);

  const blocked = pending ? 'Waiting for updated observations…'
    : failed ? 'Observation or reread not confirmed. Use Observe network again.'
    : inventoryProblem(list) || (now >= sweepEnd ? 'Inventory expired. Use Observe network and reselect ports.' : '');
  const problem = blocked || (now >= expires ? 'Selected observation expired. Use Observe network and reselect ports.'
    : draftProblem(d, list));
  const ready = !problem && !changed && files.length > 0;
  function edit(patch: Partial<Draft>) {
    setSource(list);
    setDraft({ ...d, ...patch });
    setFiles([]);
    setError(false);
  }
  function expired() {
    if (elapsed() < expires) return false;
    tick(n => n + 1);
    return true;
  }
  function review() {
    if (expired()) return;
    try {
      setFiles(preview(d, list));
      setError(false);
    } catch {
      setError(true);
    }
  }

  return (
    <div className={styles.editor}>
      <LinkSettings draft={d} edit={edit} />
      <DraftSummary draft={d} selected={selected} />
      <LinkPorts list={list} draft={d} selected={selected} blocked={blocked} expired={p => now >= portEnd(p)}
        setPorts={ports => edit({ ports })} />
      <div className={styles.full}>
        {changed && draft.ports.length > 0 && <p>Selection and downloads cleared. Reselect by object ID after the inventory read.</p>}
        <div className={styles.bar}>
          <button type="button" className={form.primary} disabled={Boolean(problem) || ready} onClick={review}>Preview keyfiles</button>
          <span role="status">{problem || (ready ? `${files.length} new ${files.length === 1 ? 'profile' : 'profiles'}`
            : error ? 'Preview unavailable' : 'Ready to preview')}</span>
        </div>
        {error && <p role="alert">Could not create profiles. Check browser support for secure random IDs and retry.</p>}
      </div>
      {ready && <Keyfiles files={files} draft={d} selected={selected} expired={expired} />}
    </div>
  );
}

function DraftSummary({ draft: d, selected }: { draft: Draft; selected: NetworkInterface[] }) {
  const controller = d.kind === 'bridge' || d.kind === 'bond';
  const names = selected.map(p => p.name).join(', ');
  return (
    <Plate as="div" quiet className={styles.summary}>
      <PlateHead level={3} title="Current draft" meta="autoconnect off" />
      <PlateBody tight>
        <KeyValueList>
          <KeyValue label="Interface"><code>{(d.kind === 'ethernet' ? names : d.name) || '—'}</code></KeyValue>
          {d.kind !== 'ethernet' && <KeyValue label={controller ? 'Ports' : 'Parent'}><code>{names || '—'}</code></KeyValue>}
          {d.kind === 'ethernet' && <KeyValue label="Ethernet">
            <code>{d.mtu || '—'} bytes · {d.negotiation || '—'}
              {d.speed && ` ${d.speed} Mb/s ${d.duplex || '—'}`}</code>
          </KeyValue>}
          {d.kind === 'vlan' && <KeyValue label="VLAN ID"><code>{d.tag || '—'}</code></KeyValue>}
          {d.kind === 'bridge' && <KeyValue label="STP">{d.stp ? d.stp === 'true' ? 'Enabled' : 'Disabled' : '—'}</KeyValue>}
          {d.kind === 'bond' && <KeyValue label="Bond"><code>{d.mode || '—'} · MII {d.monitor || '—'} ms</code></KeyValue>}
          <KeyValue label="Addressing">{ipChoices[d.ip as keyof typeof ipChoices] ?? 'Not selected'}</KeyValue>
        </KeyValueList>
        <div className={styles.effects}>
          <strong>If activated later</strong>
          {d.kind === 'ethernet' && <p>Verify MTU, speed and duplex at both ends.</p>}
          {d.kind === 'vlan' && <p>No parent profile exported. Existing parent/tag combinations are unknown.</p>}
          {controller && <p>Ports have no independent IP settings. Each needs activation and can start the controller, not the reverse.</p>}
          {d.kind === 'bridge' && <p>{d.stp === 'false' ? 'STP off: redundant paths can cause a broadcast loop.'
            : 'Check for loops and allow for STP convergence.'}</p>}
          {d.kind === 'bond' && d.mode === '802.3ad' && <p>Port files do not set speed or duplex. Verify matching full-duplex links and a switch LACP group.</p>}
          {selected.some(p => p.management.state === 'managed') && <p>Activation can conflict with retained LocalPlane intent or cause drift.</p>}
          {d.ip && <p>No IP, routes or DNS are copied. {d.ip !== 'disabled' && 'Automatic addressing can introduce routes and DNS. '}
            Activation can displace profiles and disconnect this session. Arrange independent recovery first.</p>}
        </div>
      </PlateBody>
      <PlateFoot>Export only. Nothing installed or activated. Management access and reachability are unverified.</PlateFoot>
    </Plate>
  );
}

function Keyfiles({ files, draft: d, selected, expired }: {
  files: Keyfile[]; draft: Draft; selected: NetworkInterface[]; expired: () => boolean;
}) {
  const [index, setIndex] = useState(0);
  const file = files[index]!;
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return (
    <div className={styles.full} tabIndex={-1} ref={heading} role="region" aria-label="Keyfile preview">
      <Plate as="div">
        <PlateHead level={3} title="Keyfile preview" meta="observed → proposed if activated" />
        <PlateBody tight>
          {selected.map(p => (
            <div key={p.object_id}>
              <code>{p.name} · {p.object_id}</code> · controller {p.link?.master ?? 'not reported'} · {p.addresses === null
                ? 'addresses unknown' : p.addresses.length
                  ? p.addresses.map(a => `${a.address}/${a.prefix_length}`).join(', ') : 'no addresses'}
              {d.kind === 'vlan' ? ` → parent of ${d.name}, tag ${d.tag}; no parent edits`
                : d.kind === 'ethernet' ? ` · MTU ${p.link?.mtu ?? '?'} → ${d.mtu} bytes · ${d.negotiation === 'auto' ? 'autonegotiate'
                  : `${d.negotiation === 'fixed' ? 'force' : 'advertise'} ${d.speed} Mb/s ${d.duplex}`}`
                  : ` → ${d.kind} port on ${d.name}, no port IP`}
              {managerRisk(p) && <p>{managerRisk(p)}</p>}
            </div>
          ))}
          <p>Local download only. Nothing installed or activated. Profiles bind by name, not object ID. Recheck names, existing profiles and filenames before use; never overwrite them.</p>
          {files.length > 1 && <p>Download each file. Match port masters to this controller’s UUID. New previews use fresh UUIDs; do not mix sets.</p>}
          <div className={styles.bar}>
            {files.length > 1 && <label className={form.field}>Keyfile
              <select value={index} onChange={e => setIndex(Number(e.target.value))}>
                {files.map((f, i) => <option key={f.filename} value={i}>{i + 1} / {files.length} · {f.filename}</option>)}
              </select>
            </label>}
            <a download={file.filename} href={`data:application/octet-stream;charset=utf-8,${encodeURIComponent(file.text)}`}
              onClick={e => { if (expired()) e.preventDefault(); }}>Download {file.filename}</a>
          </div>
          <pre tabIndex={0}>{file.text}</pre>
        </PlateBody>
      </Plate>
    </div>
  );
}
