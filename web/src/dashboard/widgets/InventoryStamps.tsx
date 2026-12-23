import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { Host, Sweep, SweepList } from '@/api/types';
import { useRecordRead } from '@/components/object/recordEvidence';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { PlateSection } from '@/components/primitives/Plate';
import { StatusPill } from '@/components/semantic/StatusPill';
import { parseTimestamp } from '@/domain/format';
import { sweepStatus } from '@/domain/vocabulary';
import { useResource, type Resource } from '@/hooks/useResource';
import styles from './ObservationWidget.module.css';

const limit = 20;
type Inventory = { host_id: string; last_sweep: Sweep | null };
type Source = {
  label: string;
  provider: string;
  capability: string;
  to: string;
  action: string;
  read: ReturnType<typeof useRecordRead<Inventory>>;
};

function matches(sweep: Sweep, source: Source) {
  return sweep.scope === 'inventory' && sweep.capability === source.capability
    && sweep.provider === source.provider;
}

// Network can report OK for the interfaces while recording other provider gaps.
function clean(sweep: Sweep) {
  return sweep.status === 'ok' && Array.isArray(sweep.issues) && !sweep.issues.length
    && Array.isArray(sweep.missing) && !sweep.missing.length;
}

function Stamp({ sweep, retained = false }: { sweep: Sweep; retained?: boolean }) {
  const time = sweep.completed_at;
  const known = typeof time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(time)
    && parseTimestamp(time);
  const freshness = known && !retained && (sweep.freshness === 'current' || sweep.freshness === 'stale')
    ? sweep.freshness : 'freshness unknown';
  return <>
    {known ? <time className="mono" dateTime={time}>{time}</time> : 'time unknown'} · {freshness}
  </>;
}

function Attempt({ source, hostId, history }: {
  source: Source;
  hostId: string | undefined;
  history: Sweep[] | undefined;
}) {
  const { data, earlier, resource } = source.read;
  const failure = resource.status === 'failed'
    ? `Stored read failed (${resource.error.code ?? resource.error.status ?? resource.error.kind}).` : null;
  if (!data) return <>{failure ? `${failure} Latest unknown.` : 'Reading inventory…'}</>;
  if (!hostId) return <>Host unverified · latest unknown</>;
  if (data.host_id !== hostId) return <>Host mismatch · latest unknown</>;
  const latest = data.last_sweep;
  if (!latest) return <>{failure} No inventory stamp · latest unknown</>;
  if (!latest.sweep_id || !matches(latest, source)) return <>Source or scope mismatch · latest unknown</>;

  // Both endpoints order by receipt, then row ID, not completion time. Only join
  // the recent window behind the exact inventory head, never by a timestamp.
  const recent = history?.filter(sweep => sweep.scope === 'inventory' && sweep.capability === source.capability);
  const head = recent?.[0];
  const conflict = head && (head.sweep_id !== latest.sweep_id || head.status !== latest.status
    || head.provider !== latest.provider || head.completed_at !== latest.completed_at || clean(head) !== clean(latest));
  // A retryable list error can leave an earlier head on screen. A successful
  // history read anchored to that same head still establishes its predecessor.
  const previous = !conflict
    ? recent?.slice(1).find(sweep => matches(sweep, source) && clean(sweep)) : undefined;
  const ok = clean(latest);
  const status = latest.status === 'ok' && !ok
    ? { tone: 'warn' as const, label: 'ok with gaps', description: 'The sweep reported OK but coverage is incomplete or unknown.' }
    : sweepStatus(latest.status);
  return <>
    {earlier && <div>{failure ?? 'Re-reading…'} Earlier record · latest unknown</div>}
    {conflict && <div>Records disagree · latest unknown. Re-read stored records.</div>}
    <div className={styles.sweepRow}>
      <StatusPill semantic={status} size="sm" />
      {ok && Number.isSafeInteger(latest.object_count) && latest.object_count >= 0 &&
        <span className={styles.count}>{latest.object_count} objects</span>}
      {!!latest.issues?.length && <span>
        {latest.issues.length} issue(s) · {latest.issues[0]?.source}: {latest.issues[0]?.code}
      </span>}
    </div>
    <div>{ok ? 'Collected' : 'Attempt ended'} <Stamp sweep={latest} retained={earlier} /></div>
    {!ok && <div>Prior OK by receipt: {previous ? <Stamp sweep={previous} /> : 'unknown'}</div>}
  </>;
}

function recentSweeps(resource: Resource<SweepList>, hostId: string | undefined) {
  if (resource.status !== 'success' || resource.refreshing || !hostId) return;
  const list = resource.data;
  if (list?.host_id !== hostId || !Array.isArray(list.sweeps) || list.sweeps.length !== list.count
    || list.count > limit || list.sweeps.some(sweep => !sweep?.sweep_id)
    || new Set(list.sweeps.map(sweep => sweep.sweep_id)).size !== list.count) return;
  return list.sweeps;
}

export function InventoryStamps({ host }: { host: Resource<Host> }) {
  // Share the Overview's existing stored reads, including on a console re-read.
  const network = useRecordRead('interfaces', signal => endpoints.interfaces({ signal }));
  const system = useRecordRead('systemd-units', signal => endpoints.systemdUnits({ signal }));
  const docker = useRecordRead('containers', signal => endpoints.containers({ signal }));
  const { resource } = useResource('sweeps', signal => endpoints.sweeps(limit, { signal }));
  const sources: Source[] = [
    { label: 'Network', provider: 'linux.network', capability: 'network.observe',
      to: '/network', action: 'Observe network', read: network },
    { label: 'System', provider: 'systemd', capability: 'systemd.units.observe',
      to: '/system', action: 'Observe units', read: system },
    { label: 'Docker', provider: 'docker', capability: 'docker.containers.observe',
      to: '/workloads', action: 'Refresh Docker inventory', read: docker },
  ];
  const hostId = host.status === 'success' ? host.data.host_id : undefined;
  const history = recentSweeps(resource, hostId);
  return <PlateSection title="Observation">
    <section aria-label="Inventory observations">
      <p className={styles.caveat}>
        Latest inventory attempts by receipt. Times show completion. Freshness at read applies to
        the attempt, not retained objects. Opening a list does not collect.
      </p>
      <KeyValueList>
        {sources.map(source => (
          <KeyValue key={source.capability} label={<>
            <Link to={source.to} aria-label={`Open ${source.label} inventory`}>{source.label} ›</Link>
            <span className={styles.provider}>{source.provider}</span>
          </>}>
            <Attempt source={source} hostId={hostId} history={history} />
            <div className={styles.action}>On that page: {source.action}</div>
          </KeyValue>
        ))}
      </KeyValueList>
      <div className={styles.caveat}>
        {history ? `Prior OK search: ${history.length} recent sweeps across all sources (limit ${limit}).`
          : resource.status === 'failed' ? `Recent history unavailable (${resource.error.code ?? resource.error.status ?? resource.error.kind}).`
          : resource.status !== 'success' || resource.refreshing ? 'Reading history…' : 'Recent history unverified.'}
      </div>
    </section>
  </PlateSection>;
}
