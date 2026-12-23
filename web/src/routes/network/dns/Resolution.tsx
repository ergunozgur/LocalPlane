import type { ConnectivityEvidence, ConnectivitySnapshot } from '@/api/types';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { PlateBody, PlateFoot } from '@/components/primitives/Plate';
import { Disclosure } from '@/components/semantic/Evidence';
import styles from '../ConnectivityPanel.module.css';
import { UplinkTable } from '../uplinks/UplinkTable';

type Resolver = NonNullable<ConnectivitySnapshot['resolver']['value']>;
type Scope = NonNullable<Resolver['links']>[number];

function Values({ items }: { items: string[] | null | undefined }) {
  if (!items) return <>Unknown</>;
  if (!items.length) return <>None reported</>;
  return <>
    <span className="mono">{items.slice(0, 3).join(', ')}</span>
    {items.length > 3 && <Disclosure summary={`${items.length - 3} more`}>
      <span className="mono">{items.slice(3).join(', ')}</span>
    </Disclosure>}
  </>;
}

function Scopes({ value }: { value: Resolver }) {
  const global: Scope = {
    servers: value.global_servers ?? null,
    routing_domains: value.global_routing_domains ?? null,
    domains: value.global_domains ?? null,
  };
  const rows = [global, ...(value.links ?? [])].map((scope, index) => ({ scope, index }));
  return <>
    <UplinkTable caption="Stored resolver scopes" rows={rows} rowKey={row => String(row.index)} columns={[
      { key: 'scope', header: 'Scope', render: ({ index, scope }) => index === 0 ? 'Global'
        : <>Link · <span className="mono">{scope.interface || 'name unknown'}</span></> },
      { key: 'servers', header: 'Servers', render: ({ scope }) => <Values items={scope.servers} /> },
      { key: 'domains', header: 'Domains', render: ({ scope }) => <Values items={scope.routing_domains?.map(domain =>
        `${domain.route_only ? '~' : ''}${domain.name}${typeof domain.route_only !== 'boolean' ? ' (type unknown)' : ''}`) ?? scope.domains} /> },
      { key: 'default', header: 'DNS default', render: ({ scope, index }) => !index ? 'Link only'
        : typeof scope.dns_default_route !== 'boolean' ? 'Unknown' : scope.dns_default_route ? 'Yes' : 'No' },
    ]} />
    <PlateBody tight>
      {!value.links?.length && <p className={styles.warning}>Link coverage unknown · only global settings recorded.</p>}
      <p className={styles.note}>~ route-only · unprefixed search domains also match. DNS defaults are separate from IP routes.</p>
    </PlateBody>
  </>;
}

function stamp(e: ConnectivityEvidence) {
  return `${e.status.replace('_', ' ')} · ${e.observed_at ?? 'time unknown'} · ${e.freshness} at read · ${e.completeness}`;
}

function Priority({ section }: { section: ConnectivitySnapshot['profile'] | ConnectivitySnapshot['applied'] }) {
  const settings = section.evidence.status === 'observed' && section.value?.ip_settings;
  return <>
    <span className="mono">{settings && settings.length
      ? settings.map(item => `${item.family} ${item.dns_priority ?? 'unknown'}`).join(' · ') : 'Unknown'}</span>
    <div className={styles.note}>{section.evidence.source ?? 'Source unknown'} · {stamp(section.evidence)}</div>
  </>;
}

export function Resolution({ snapshot }: { snapshot: ConnectivitySnapshot }) {
  const { resolver: { evidence, value }, client_resolver: client } = snapshot;
  const observed = evidence.status === 'observed' && value;
  const config = client.evidence.status === 'observed' && client.value;
  return <>
    {observed && <Scopes value={observed} />}
    <PlateFoot source={`${evidence.source ?? 'Source unknown'} · ${stamp(evidence)}`} />
    <PlateBody tight>
      {!!evidence.gaps?.length && <Disclosure summary="Resolver limitations" count={evidence.gaps.length} defaultOpen={!observed}>
        {evidence.gaps.map((gap, i) => <p key={i} className={styles.note}>{gap}</p>)}
      </Disclosure>}
      <Disclosure summary="Client settings and DNS priorities">
        <KeyValueList>
          <KeyValue label="Client">
            {config ? <>{config.client_mode} · <Values items={config.client_nameservers} /></> : 'Unknown'}
            <div className={styles.note}>{client.evidence.source ?? 'Source unknown'} · {stamp(client.evidence)}</div>
          </KeyValue>
          <KeyValue label="Profile priority"><Priority section={snapshot.profile} /></KeyValue>
          <KeyValue label="Applied priority"><Priority section={snapshot.applied} /></KeyValue>
        </KeyValueList>
        <p className={styles.note}>Client stubs are not upstream servers. Configuration priorities do not establish which server answered.</p>
      </Disclosure>
    </PlateBody>
  </>;
}
