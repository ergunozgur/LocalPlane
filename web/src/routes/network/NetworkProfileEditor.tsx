import { useEffect, useRef, useState, type ReactNode } from 'react';
import { endpoints } from '@/api/endpoints';
import { ApiError } from '@/api/client';
import type { ConnectivitySnapshot, NetworkInterface, ProfileFamily, ProfilePlan } from '@/api/types';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Tag } from '@/components/primitives/Chip';
import { accessLost } from './useConnectivity';
import { changes, describe, formValues, labels, type FormValues } from './profileFields';
import styles from './NetworkProfileEditor.module.css';

function instant(value?: string | null) {
  return value && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
}

export function NetworkProfileEditor({ snapshot, iface, blocked, onDenied, onRejected, openRun }: {
  snapshot: ConnectivitySnapshot; iface: NetworkInterface; blocked: boolean; onDenied?: () => void; onRejected?: () => void;
  openRun?: ((id: string) => void) | undefined;
}): JSX.Element {
  const { profile_editor: editor, profile: { value: saved, evidence }, applied } = snapshot;
  const expiry = instant(editor?.expires_at);
  const [rejected, setRejected] = useState<string>();
  const [denied, setDenied] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!(expiry > Date.now())) return;
    const timer = window.setTimeout(() => tick(n => n + 1), expiry - Date.now() + 1);
    return () => window.clearTimeout(timer);
  }, [expiry]);
  const stale = editor && rejected === editor.digest;
  if (denied || blocked || snapshot.object_id !== iface.object_id) {
    return <Plate><PlateBody><span role="alert">{denied ? 'Access lost. Drafts and plans were discarded.' : 'Profile unavailable for this selection.'}</span></PlateBody></Plate>;
  }
  const available = !stale && editor && editor.families.length > 0 && saved && applied.value
    && saved.provider === 'NetworkManager' && applied.value.provider === saved.provider
    && saved.state === 'saved' && !!editor.digest && !!editor.observation_id
    && iface.observed_in_latest_sweep && iface.observation?.freshness === 'current'
    && iface.ownership.configured_by?.owner.provider === 'networkmanager' && iface.ownership.configured_by.owner.instance === saved.uuid
    && iface.ownership.configured_by.owner.version === evidence.provider_version
    && evidence.provider_version === applied.evidence.provider_version
    && editor.observation_id === iface.observation?.observation_id && saved.device_ifindex === iface.link?.ifindex
    && saved.bound_interface === iface.name && applied.value.bound_interface === iface.name
    && saved.uuid && saved.uuid === applied.value.uuid && saved.device_identity && saved.version && applied.value.version
    && evidence.freshness === 'current' && applied.evidence.freshness === 'current'
    && instant(evidence.observed_at) === instant(applied.evidence.observed_at) && expiry > Date.now();
  return <Plate aria-label="Network profile editor" className={styles.profile}>
    <PlateHead title="IP configuration" level={3} meta={saved?.provider ?? 'Provider unknown'}
      chips={<Tag>{available ? 'Draft' : 'Read only'}</Tag>} />
    <PlateBody tight>
      {available ? <>
        <KeyValueList>
          <KeyValue label="Saved profile"><span className="mono">{saved.name} · {saved.uuid}</span></KeyValue>
          <KeyValue label="IP settings">Saved revision {saved.version} and applied version {applied.value?.version} matched at {evidence.observed_at}</KeyValue>
          <KeyValue label="Kernel addresses"><span className="mono">
            {snapshot.kernel.value?.addresses?.map(a => a.prefix === null || a.prefix === undefined ? a.address : `${a.address}/${a.prefix}`).join(', ') || (snapshot.kernel.value?.addresses ? 'None reported' : 'Unknown')}
          </span> · {snapshot.kernel.evidence.freshness} at read · {snapshot.kernel.evidence.observed_at ?? 'time unknown'}</KeyValue>
        </KeyValueList>
        <p className={styles.note}>Preview one family at a time from saved settings, not leases. Leaving or re-reading discards drafts. Evidence expires {editor.expires_at}.</p>
        {editor.families.map((family, index) => <FamilyEditor key={`${iface.object_id}:${saved.device_identity}:${saved.uuid}:${editor.digest}:${family.family}`}
          family={family} first={index === 0} objectId={iface.object_id} digest={editor.digest} expiry={expiry} openRun={openRun}
          onDenied={() => { setDenied(true); onDenied?.(); }}
          onStale={() => { setRejected(editor.digest); onRejected?.(); }} />)}
      </> : <>
        <p className={styles.warning} role={stale ? 'alert' : undefined}>
          {stale || (editor && !(expiry > Date.now())) ? 'Profile evidence changed or expired. Drafts and plans were discarded.'
            : snapshot.profile_blocker ?? 'A matching, current saved profile and applied connection are required.'}
        </p>
        {([['Profile', snapshot.profile], ['Applied', applied]] as const).map(([label, layer]) =>
          <div className={styles.layer} key={label}>
            <p className={styles.note}>{label} · {layer.evidence.status} · {layer.evidence.freshness} at read · {layer.evidence.observed_at ?? 'time unknown'}</p>
            {layer.value && <KeyValueList>
              <KeyValue label="UUID"><span className="mono">{layer.value.uuid ?? 'Unknown'}</span></KeyValue>
              <KeyValue label="Addresses"><span className="mono">
                {layer.value.addresses?.map(a => `${a.address}/${a.prefix ?? '?'}`).join(', ') || (layer.value.addresses ? 'None reported' : 'Unknown')}
              </span></KeyValue>
              {layer.value.ip_settings?.map((ip, index) =>
                <KeyValue key={index} label={ip.family === 'ipv4' ? 'IPv4' : 'IPv6'}>
                  <span className="mono">{ip.method ?? 'Method unknown'} · gateway {ip.gateway ?? 'unknown'} · metric {ip.route_metric ?? 'unknown'}
                    {' · DNS '}{ip.dns_servers?.join(', ') || (ip.dns_servers ? 'empty list' : 'unknown')}</span>
                </KeyValue>)}
            </KeyValueList>}
          </div>)}
        <p className={styles.note}>Observe network inventory, then use Observe connectivity in Connectivity to refresh the editor.</p>
      </>}
    </PlateBody>
    {available && <PlateFoot label="device" source={saved.device_identity}>Preview does not save or apply changes.</PlateFoot>}
  </Plate>;
}

function FamilyEditor({ family, first, objectId, digest, expiry, onStale, onDenied, openRun }: {
  family: ProfileFamily; first: boolean; objectId: string; digest: string; expiry: number; onStale: () => void; onDenied: () => void;
  openRun?: ((id: string) => void) | undefined;
}): JSX.Element {
  const { saved } = family;
  const ipv4 = family.family === 'ipv4';
  const title = ipv4 ? 'IPv4' : 'IPv6';
  const summary = useRef<HTMLElement>(null);
  const [form, setForm] = useState(() => formValues(saved));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<ProfilePlan>();
  const original = formValues(saved);
  const changed = (key: ProfilePlan['changed'][number]) => key === 'routes'
    ? JSON.stringify(form.routes) !== JSON.stringify(original.routes)
    : form[key] !== original[key] || (key === 'dns_servers' && form.emptyDns);
  const dirty = Object.keys(labels).some(key => changed(key as keyof typeof labels));
  const was = (key: keyof typeof labels) => changed(key) ? describe(saved, key, ipv4) : null;
  const update = (patch: Partial<FormValues>) => {
    setForm({ ...form, ...patch });
    setPlan(undefined);
    setError('');
  };
  const preview = async () => {
    if (!dirty || busy) return;
    setPlan(undefined);
    setError('');
    setBusy(true);
    try {
      if (Date.now() >= expiry) return onStale();
      const result = await endpoints.previewNetworkProfile(objectId, { digest, family: family.family, changes: changes(saved, form) });
      if (result.digest !== digest || result.family !== family.family || instant(result.expires_at) !== expiry
          || Date.now() >= expiry || result.execution !== 'unavailable' || !result.changed?.length) {
        return onStale();
      }
      setPlan(result);
    } catch (reason) {
      if (accessLost(reason)) return onDenied();
      if (reason instanceof ApiError && (reason.code === 'stale_profile_evidence' || reason.notFound)) return onStale();
      setError(reason instanceof ApiError && reason.code !== 'invalid_profile_draft' ? 'Preview unavailable. Check the entries and refresh evidence before retrying.'
        : reason instanceof Error ? reason.message : 'Could not preview this draft.');
    } finally { setBusy(false); }
  };
  const hint = (v: unknown) => v === null || v === undefined ? 'Not reported · unchanged' : 'Empty list';
  const manual = form.method === 'manual';
  const publish = async () => {
    if (!openRun || busy || !plan) return;
    setBusy(true);
    setError('');
    try {
      const run = await endpoints.planProfile(objectId, { digest, family: 'ipv4', changes: changes(saved, form) });
      if (run.object_id !== objectId || run.state !== 'preview' || !run.run_id || run.change_id ||
          instant(run.plan_expires_at) !== expiry || Date.now() >= expiry) return onStale();
      if (summary.current) openRun(run.run_id);
    } catch (reason) {
      if (accessLost(reason)) return onDenied();
      setError(reason instanceof ApiError ? reason.message : 'Run not confirmed. Check Operations. No Apply was requested.');
    } finally { setBusy(false); }
  };
  const addresses = <Field label="Static addresses / prefixes" was={was('addresses')}
    help={!family.addresses_editable ? 'Locked · extended or legacy addresses cannot be replaced.'
      : manual ? 'Required · address/prefix, comma-separated.' : 'Additional to automatic addressing. Clear the list to remove them.'}>
    <input disabled={!family.addresses_editable} value={form.addresses} placeholder={hint(saved.addresses)} maxLength={6528}
      onChange={e => update({ addresses: e.target.value })} />
  </Field>;
  return <details className={styles.family} open={first}>
    <summary ref={summary}><span>{title} · {describe(saved, 'method', ipv4)}</span> {dirty && <Tag>Modified</Tag>}</summary>
    <form aria-label={`${title} profile`} autoComplete="off" onSubmit={event => { event.preventDefault(); void preview(); }}>
      <fieldset disabled={busy}>
        <h4>IP method</h4>
        <Field label="Addressing" was={was('method')} help={!family.addresses_editable ? 'Locked · extended or legacy address settings.'
          : manual ? 'Static only · no lease requested.' : ipv4 ? 'DHCP can supply addresses, routes and DNS.'
            : form.method === 'dhcp' ? 'DHCPv6 alone does not provide a default gateway.' : 'Router advertisements can direct DHCPv6.'}>
          <select disabled={!family.addresses_editable} value={form.method ?? ''}
            onChange={e => update({ method: e.target.value as FormValues['method'] })}>
            {!form.method && <option value="">Not reported</option>}
            <option value="auto">{ipv4 ? 'Automatic (DHCP)' : 'Automatic (RA / SLAAC)'}</option>
            {!ipv4 && <option value="dhcp">DHCPv6 only</option>}
            <option value="manual">Manual (static)</option>
          </select>
        </Field>
        {manual || saved.addresses?.length || !family.addresses_editable ? addresses
          : <details className={styles.extra}>
              <summary>Additional static addresses {changed('addresses') && '· Modified'}</summary>{addresses}
            </details>}
        <Field label="Gateway" was={was('gateway')} help={family.never_default ? 'This family forbids a default route.'
          : !manual && ipv4 ? 'Leave unset for DHCP. A configured gateway needs a static subnet.' : 'On a configured subnet or an IPv6 link-local next hop.'}>
          <input disabled={!!family.never_default && !saved.gateway} value={form.gateway} maxLength={45}
            placeholder={saved.gateway ? 'Remove configured gateway' : 'Not reported · unchanged'}
            onChange={e => update({ gateway: e.target.value })} />
        </Field>
        <h4>DNS</h4>
        <Field label="DNS source" was={was('ignore_auto_dns')} help={!family.dns_editable ? 'Locked · legacy DNS entries cannot be replaced.'
          : manual ? 'Manual addressing does not request automatic DNS.' : null}>
          <select disabled={!family.dns_editable} value={form.ignore_auto_dns} onChange={e => update({ ignore_auto_dns: e.target.value })}>
            {typeof saved.ignore_auto_dns !== 'boolean' && <option value="">Not reported · unchanged</option>}
            <option value="allow">Allow automatic + configured</option>
            <option value="explicit">Configured only</option>
          </select>
        </Field>
        <Field label="Configured DNS servers" was={was('dns_servers')} help="Comma-separated addresses. An empty list supplies no explicit servers.">
          <input disabled={!family.dns_editable || form.emptyDns} value={form.dns_servers} placeholder={form.emptyDns ? 'Empty list' : hint(saved.dns_servers)}
            maxLength={6016} onChange={e => update({ dns_servers: e.target.value })} />
        </Field>
        {family.dns_editable && !saved.dns_servers && <button className={styles.button} type="button" onClick={() => update({ emptyDns: !form.emptyDns, dns_servers: '' })}>
          {form.emptyDns ? 'Leave unreported DNS unchanged' : 'Set empty DNS list'}
        </button>}
        <details className={styles.advanced}>
          <summary>Advanced · route metric and static routes {changed('routes') || changed('route_metric') ? '· Modified' : ''}</summary>
          <Field label="Route metric" was={was('route_metric')} help="−1 automatic · 0–4294967295 explicit">
            <input value={form.route_metric} placeholder="Not reported · unchanged" maxLength={10} onChange={e => update({ route_metric: e.target.value })} />
          </Field>
          <h4>Static routes</h4>
          {changed('routes') && <p className={styles.was}>Was · {was('routes')}</p>}
          {!family.routes_editable ? <p className={styles.note}>Locked · legacy or extended routes are preserved.</p> : <>
          {!form.routes.length && <p className={styles.note}>{hint(saved.routes)}</p>}
          {form.routes.map((route, i) => <div key={i} className={styles.route}>
            {(['destination', 'gateway', 'metric'] as const).map(field => <label className={styles.field} key={field}>
              {field === 'destination' ? 'Network / prefix' : field === 'gateway' ? 'Next hop (blank for direct)' : 'Metric (optional)'}
              <input maxLength={field === 'metric' ? 10 : 49} value={route[field]} onChange={e => update({
                routes: form.routes.map((r, n) => n === i ? { ...r, [field]: e.target.value } : r),
              })} />
            </label>)}
            <button type="button" className={styles.button} onClick={() => update({ routes: form.routes.filter((_, n) => n !== i) })}>Remove route {i + 1}</button>
          </div>)}
          <button className={styles.button} type="button" disabled={form.routes.length >= 128}
            onClick={() => update({ routes: [...form.routes, { destination: '', gateway: '', metric: '' }] })}>Add static route</button>
          </>}
        </details>
        <div className={styles.toolbar}>
          <span>{dirty ? 'Unsaved draft' : 'No edits'}</span>
          <button className={styles.button} type="button" disabled={!dirty && !error} onClick={() => {
            update(original);
            summary.current?.focus();
          }}>Discard draft</button>
          <button className={styles.primary} type="submit" disabled={!dirty}>Preview {title} changes</button>
        </div>
      </fieldset>
      {busy && <p className={styles.note} role="status">{plan ? 'Checking device and permission…' : 'Checking stored profile and draft…'}</p>}
      {error && <p className={styles.warning} role="alert">{error}</p>}
      {plan && <div role="status" className={styles.facts}>
        <p className={styles.state}>{title} · Saved → proposed</p>
        <KeyValueList>{plan.changed.map(key => <KeyValue key={key} label={labels[key]}>
          <span className="mono">{describe(plan.before, key, ipv4)} → {describe(plan.after, key, ipv4)}</span>
        </KeyValue>)}</KeyValueList>
        <p className={styles.note}>Not saved or applied. No route, DNS or management connection has been verified for this draft.</p>
        {plan.impacts.map(text => <p key={text} className={styles.warning}>{text}</p>)}
        {openRun && ipv4 && saved.method === 'auto' && manual && <>
          <p>For Apply, use one new address/prefix, gateway, explicit route metric and configured-only DNS. Requires the device-bound TLS console.</p>
          <button type="button" className={styles.primary} disabled={busy} onClick={() => void publish()}>
            Review IPv4 Apply
          </button>
        </>}
      </div>}
    </form>
  </details>;
}

function Field({ label, children, was, help }: { label: string; children: ReactNode; was: string | null; help: string | null }) {
  return <div className={styles.row} data-dirty={was !== null}>
    <label className={styles.field}><span>{label}</span>{children}</label>
    {was !== null && <span className={styles.was}>Was · {was}</span>}
    {help && <span className={styles.help}>{help}</span>}
  </div>;
}
