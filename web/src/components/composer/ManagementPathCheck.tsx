import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { ManagementPath, ManagementPathObservation } from '@/api/types';
import { useResource } from '@/hooks/useResource';
import styles from './Composer.module.css';

function readable(path: ManagementPath | null | undefined): path is ManagementPath {
  return !!path?.transport && typeof path.transport.usable === 'boolean' &&
    typeof path.reason === 'string' && Array.isArray(path.missing_evidence) &&
    path.missing_evidence.every(value => typeof value === 'string') &&
    Number.isFinite(Date.parse(path.as_of)) && path.evidence_ttl_seconds > 0;
}

function PathReading({ path }: { path: ManagementPath }): JSX.Element {
  const { evidence, reason, transport } = path;
  const [expired, setExpired] = useState(false);
  const remaining = path.evidence_ttl_seconds * 1000 -
    (Date.parse(path.as_of) - Date.parse(evidence?.observed_at ?? ''));
  useEffect(() => {
    if (!(remaining > 0)) return;
    const timer = setTimeout(() => setExpired(true), remaining);
    return () => clearTimeout(timer);
  }, [remaining]);
  const stale = reason === 'evidence_stale' || reason === 'interface_observation_stale' ||
    (evidence && (expired || remaining <= 0));
  const confirmed = path.state === 'confirmed' && reason === 'management_path_confirmed' && transport.usable && evidence &&
    path.object_id && remaining > 0 && !stale && !path.missing_evidence.length;
  const status = stale ? 'Stale' : confirmed ? 'Confirmed at reading' :
    reason === 'management_path_unobserved' ? 'Not observed' :
    evidence ? 'Partial · unresolved' : 'Unresolved';
  return <>
    <strong>{status}</strong> · {transport.peer_address ?? 'Unknown peer'} → {transport.local_endpoint_address ?? 'Unknown endpoint'}
    {confirmed ? <> via {path.object_name ?? path.object_id}</> : null}
    {evidence ? <> · observed {evidence.observed_at} · valid for up to {path.evidence_ttl_seconds}s</> : null}
    {!confirmed ? <>
      {' · '}{expired && path.state === 'confirmed' ? 'Observation window elapsed' : reason}
      {path.missing_evidence.length ? ` · Missing: ${path.missing_evidence.join(', ')}` : ''}
      {!transport.usable ? (reason === 'transport_peer_local' || reason === 'local_endpoint_local'
        ? ' · Connect directly over TLS from a non-local browser.'
        : ' · Check that the backend can identify both endpoints of the direct TLS connection.') :
        <> · Check <Link to="/network">Network → Observe network</Link>, then observe this path.</>}
    </> : null}
  </>;
}

export function ManagementPathCheck({ available, planning, onBusy, onRecorded }: {
  available: boolean;
  planning: boolean;
  onBusy: (busy: boolean) => void;
  onRecorded: () => void;
}): JSX.Element {
  const { resource } = useResource('management-path', (signal) => endpoints.managementPath({ signal }),
    { kind: available ? 'stored' : 'consent' });
  const [result, setResult] = useState<ManagementPathObservation | 'busy' | 'failed' | null>(null);
  const active = useRef(false);
  // ServicePlan is keyed by target. Ignore late replies when leaving that owner.
  useEffect(() => () => { active.current = false; }, []);
  const observe = async () => {
    if (!available || planning || active.current) return;
    active.current = true;
    setResult('busy');
    onBusy(true);
    try {
      const response = await endpoints.observeManagementPath();
      if (!active.current) return;
      if (!readable(response?.management_path) || typeof response.recorded !== 'boolean' ||
          response.recorded !== response.management_path.transport.usable) throw new Error();
      setResult(response);
      if (response.recorded) onRecorded();
    } catch { if (active.current) setResult('failed'); }
    finally {
      if (active.current) {
        active.current = false;
        onBusy(false);
      }
    }
  };
  const path = result && typeof result !== 'string' ? result.management_path :
    result === null && resource.status === 'success' ? resource.data : null;
  return <section hidden={!available} aria-label="Management path" className={styles.note}>
    <div className={styles.actions}>
      <button className={styles.button} type="button" disabled={!available || planning || result === 'busy'}
        onClick={() => void observe()}>Observe management path</button>
      <span>Checks this browser connection. No host changes.</span>
    </div>
    <p role="status">
      {result === 'busy' ? 'Observing management path…' :
        result === 'failed' ? 'Observation failed · recording unknown. Check the connection and try again.' :
        readable(path) ? <>{result ? result.recorded ? 'Recorded' : 'Not recorded' : 'Stored evidence'} · <PathReading key={path.as_of} path={path} /></> :
        resource.status === 'loading' ? 'Reading management path…' : 'Stored path unavailable. Observe to check this connection.'}
    </p>
    Observation never updates an existing preview or authorizes execution.
  </section>;
}
