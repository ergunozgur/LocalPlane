import { Link } from 'react-router-dom';
import type { DockerContainer } from '@/api/types';
import { ObjectColumns } from '@/components/object/ObjectWorkspace';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Disclosure } from '@/components/semantic/Evidence';
import { Value } from '@/components/semantic/UnknownValue';
import { bindingFact, portTarget } from '@/domain/container-networking';
import { parseTimestamp } from '@/domain/format';
import { humanise } from '@/domain/vocabulary';
import { composeLabel, inventoryMembership, LABEL_PROJECT, LABEL_SERVICE } from '@/domain/workloads';
import styles from './WorkloadDetail.module.css';

function stackContext(mode: string | null) {
  if (!mode) return 'Network stack unknown.';
  if (mode === 'host') return 'Host networking needs no published ports. Check host listeners.';
  if (mode === 'container' || mode.startsWith('container:') || mode.startsWith('service:')) {
    return 'Requests a shared stack. Check the target and shared loopback. A name alone cannot identify the target.';
  }
  return 'Check attachments and whether other containers reference this stack.';
}

export function StopImpact({ container: c, refreshing }: { container: DockerContainer; refreshing: boolean }) {
  const observation = c.observation;
  // For an unreadable stored timestamp the API substitutes the response time.
  const dated = observation !== null && observation.freshness !== 'never_observed'
    && observation.age_seconds !== null && parseTimestamp(observation.observed_at) !== null;
  const path = `/workloads/${encodeURIComponent(c.object_id)}`;
  const published = c.ports.filter(port => port.published);
  const first = published[0];
  const project = composeLabel(c.labels[LABEL_PROJECT]);
  const service = composeLabel(c.labels[LABEL_SERVICE]);
  const identified = c.identity?.basis === 'provider_id' && c.identity.confidence === 'high'
    && c.identity.value === c.container_id && /^[a-f0-9]{64}$/.test(c.container_id);

  function ownerClaim(relation: 'created_by' | 'configured_by') {
    const claim = c.ownership[relation];
    if (!identified || !observation || c.ownership.state !== 'attributed' || claim?.relation !== relation ||
        claim.owner?.provider !== 'docker' || claim.owner.instance !== c.container_id) return 'Unknown';
    return `Docker · ${claim.confidence}`;
  }

  return <ObjectColumns
    main={<>
      <Plate>
        <PlateHead title="Stop impact unknown" level={3} meta="read-only" />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Container"><Value value={c.name} mono /> · recorded state: {c.runtime.state ?? 'unknown'}</KeyValue>
            <KeyValue label="Docker ID">
              <Value value={c.container_id} mono />{!identified && ' · Identity uncertain'}
            </KeyValue>
            <KeyValue label="Observed at">
              {dated ? <><Value value={observation.observed_at} mono /> · {observation.freshness} at read</> : 'Observation time unknown'}
            </KeyValue>
            <KeyValue label="Your access">
              Stopping this container could disconnect you if it carries a proxy or VPN.
              {' '}<Link to="/network?view=uplinks">Review the interface management path in Uplinks</Link>.
              Even a confirmed interface does not identify which containers carry this session.
            </KeyValue>
            <KeyValue label="Dependents">
              Other containers and external clients could lose service. Check upstream routes
              and proxy configuration with the service owner.
            </KeyValue>
            <KeyValue label="Recovery">
              No automatic rollback. If this session drops, recovery is unverified. Check a separate way back in before a stop.
            </KeyValue>
            <KeyValue label="Console">
              No start, stop or restart workflow. A login or mounted Docker socket proves neither
              permission to stop this container nor continued access.
            </KeyValue>
          </KeyValueList>
          <Disclosure summary="Why no lifecycle controls?">
            The backend has a Docker executor. Console control is deferred deliberately, not missing by oversight:
            the agent needs separate Docker permissions and this inventory cannot establish a protected route or recovery.
          </Disclosure>
        </PlateBody>
      </Plate>
      <Plate>
        <PlateHead title="Network clues" level={3} meta="recorded, not tested" />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Mode">
              <Value value={c.network_mode} mono /> · {stackContext(c.network_mode)}
            </KeyValue>
            <KeyValue label="Port records">
              {!observation ? 'Unknown' : first ? <>
                <span className="mono">{bindingFact(first)} → {portTarget(first)}</span>
                {published.length > 1 && ` · ${published.length - 1} more published`}
              </> : 'No published ports recorded. This does not rule out listeners or dependencies.'}
            </KeyValue>
            <KeyValue label="Inspect">
              <Link to={`${path}?tab=networking`}>Network stack, consumers and ports</Link>
              {' '}· declarations do not verify live sharing or traffic.
            </KeyValue>
          </KeyValueList>
        </PlateBody>
      </Plate>
    </>}
    side={<>
      <Plate>
        <PlateHead title="Recorded evidence" level={3} />
        <PlateBody>
          {refreshing && <p role="status">Re-reading the record. Earlier evidence shown.</p>}
          <KeyValueList>
            <KeyValue label="Object"><Value value={c.object_id} mono /></KeyValue>
            <KeyValue label="Inventory">{inventoryMembership(c.observed_in_latest_sweep).label}</KeyValue>
            {observation ? <>
              <KeyValue label="Coverage">{observation.fidelity} observation · not a full inventory check</KeyValue>
              {observation.gaps.length > 0 && <KeyValue label="Gaps">{observation.gaps.join(', ')}</KeyValue>}
              <KeyValue label="Sweep"><Value value={observation.sweep_id} mono /></KeyValue>
              <KeyValue label="Observation"><Value value={observation.observation_id} mono /></KeyValue>
            </> : <KeyValue label="Observation">Unknown · no dated evidence</KeyValue>}
          </KeyValueList>
          <div className={styles.networkContext}>
            Reopen the container from <Link to="/workloads">Workloads</Link> and compare full Docker IDs. A replacement can reuse the name.
          </div>
        </PlateBody>
      </Plate>
      <Plate>
        <PlateHead title="Ownership" level={3} meta="provider claims" />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Created by">{ownerClaim('created_by')}</KeyValue>
            <KeyValue label="Configured by">{ownerClaim('configured_by')}</KeyValue>
            {c.ownership.state !== 'attributed' && <KeyValue label="Attribution">{humanise(c.ownership.reason)}</KeyValue>}
            {!!c.ownership.evidence_gaps?.length && <KeyValue label="Gaps">{c.ownership.evidence_gaps.join(', ')}</KeyValue>}
            <KeyValue label="Project label"><Value value={project ?? 'Unknown'} mono /></KeyValue>
            <KeyValue label="Service label"><Value value={service ?? 'Unknown'} mono /></KeyValue>
          </KeyValueList>
          <div className={styles.networkContext}>
            <Link to={`${path}?tab=declaration`}>Inspect saved labels</Link>. Compose labels do not establish who operates the service or depends on it.
          </div>
        </PlateBody>
      </Plate>
    </>}
  />;
}
