import { Link } from 'react-router-dom';
import type { ConnectivitySnapshot, NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { Tag } from '@/components/primitives/Chip';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { SourcePicker } from '../SourcePicker';
import { useStoredSource } from '../useStoredSource';
import styles from '../ConnectivityPanel.module.css';
import { ResolverScopes } from '../ResolverScopes';
import { accessLost } from '../useConnectivity';
import { connectivityLink } from '../uplinks/evidence';
import { Resolution } from './Resolution';
import local from './DnsView.module.css';

function diagnosticHint(source: NetworkInterface, { policy, resolver }: ConnectivitySnapshot) {
  if (!source.observed_in_latest_sweep || source.observation?.freshness !== 'current') {
    return 'Active lookups need current interface inventory.';
  }
  if (policy.status !== 'valid' || !policy.dns) return 'DNS authorization not established.';
  if (!policy.dns.length) return 'No authorized DNS names reported.';
  if (!resolver.evidence.host_id || !resolver.evidence.agent_instance_id) {
    return 'Use Observe connectivity first. Answer comparison needs host and agent evidence.';
  }
  return 'If Connectivity confirms matching scope, resolve the same authorized name and type twice to compare answers.';
}

function validateDns({ resolver, client_resolver, profile, applied }: ConnectivitySnapshot, host: string) {
  // Uncollected and failed reads can have no host stamp.
  if ([resolver, client_resolver, profile, applied].some(({ evidence, value }) =>
    (value != null || evidence.status === 'observed' || evidence.host_id != null) && evidence.host_id !== host)) {
    throw new Error('Stored DNS evidence does not match this host or interface record.');
  }
}

export function DnsView({ list, blocked }: { list: NetworkInterfaceList; blocked: boolean }) {
  const selection = useStoredSource(list, blocked, 'dns', validateDns);
  const { source, id, snapshot, failure, reading, readAt, refresh } = selection;
  const resolver = snapshot?.resolver;
  const evidence = resolver?.evidence;

  return <div className={local.grid}>
    <Plate lead aria-label="Resolution">
      <PlateHead title="Resolution" meta="Stored DNS" asOf={readAt ? `read ${readAt.toLocaleTimeString()}` : null}
        chips={evidence && <Tag>{evidence.status === 'observed' ? evidence.freshness : evidence.status.replace('_', ' ')}</Tag>}>
        {id && <button className="btn sm" type="button" disabled={!!reading} onClick={refresh}>Re-read stored DNS</button>}
      </PlateHead>
      {!blocked && list.host_id && list.interfaces.length > 0 && <SourcePicker list={list} {...selection} />}
      {!snapshot && (blocked || !list.host_id || !list.interfaces.length || reading || failure) && <PlateBody tight>
        {blocked || !list.host_id ? <p role="status" className={styles.warning}>DNS paused · interface inventory is pending or could not be verified.</p>
          : !list.interfaces.length ? <p className={styles.note}>No stored interface records. Use Observe network to check inventory.</p>
            : null}
        {reading && <p role="status" className={styles.note}>Reading stored DNS…</p>}
        {failure && <p role="alert" className={styles.warning}>{accessLost(failure)
          ? 'Access to stored DNS denied. Restore access before re-reading.'
          : `Stored DNS read failed · ${failure.message}`}</p>}
      </PlateBody>}
      {snapshot && <Resolution snapshot={snapshot} />}
    </Plate>
    <Plate aria-label="Matching scopes">
      <PlateHead title="Matching scopes" meta="No query sent" />
      {resolver?.value && evidence?.status === 'observed' && evidence.source === 'systemd-resolved'
        ? <ResolverScopes resolver={resolver} />
        : <PlateBody><p className={styles.note}>{snapshot
          ? 'No stored systemd-resolved observation. Open diagnostics and choose Observe connectivity.'
          : id || blocked ? 'Comparison needs a verified DNS record.' : 'Choose a record to compare a name against its saved domains.'}</p></PlateBody>}
      {snapshot && source && <PlateFoot>
        <Link to={connectivityLink(source.object_id)}>Open DNS diagnostics in Connectivity · <code>{source.name} · {source.object_id}</code></Link>
        <span className={styles.note}>{diagnosticHint(source, snapshot)} A reply does not identify its upstream.</span>
      </PlateFoot>}
    </Plate>
  </div>;
}
