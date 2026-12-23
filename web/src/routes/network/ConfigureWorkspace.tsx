import type { ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { runUrl } from '@/domain/recordLink';
import type { NetworkInterface } from '@/api/types';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { NetworkProfileEditor } from './NetworkProfileEditor';
import type { ConnectivityController } from './useConnectivity';
import styles from './NetworkProfileEditor.module.css';

export function InterfaceTabLink({ tab, children }: {
  tab: 'configure' | 'intent' | 'connectivity' | 'traffic' | 'radio'; children: ReactNode;
}) {
  const [params] = useSearchParams();
  const next = new URLSearchParams(params);
  next.set('tab', tab);
  return <Link className={styles.link} to={{ search: next.toString() }}>{children}</Link>;
}

export function ConfigureWorkspace({ controller, iface, denied, refreshing, rejectProfile }: {
  controller: ConnectivityController; iface: NetworkInterface; denied: boolean; refreshing: boolean;
  rejectProfile: (reason: 'denied' | 'stale') => void;
}) {
  const s = controller.state;
  const navigate = useNavigate();
  const reading = refreshing || s.reading || s.pending === 'observe';
  const snapshot = s.snapshot;
  const error = denied ? 'Workspace access denied. Profile drafts are unavailable.'
    : s.readError ? `Stored read failed · ${s.readError}`
      : s.objectId !== iface.object_id || (snapshot && snapshot.object_id !== iface.object_id)
        ? 'Stored settings do not match this interface.' : null;

  return <div className={styles.stack}>
    <Plate>
      <PlateHead title="Link settings" level={3} meta="guarded separately">
        <button type="button" className={styles.button} disabled={reading || !!s.pending || denied}
          onClick={controller.reread}>Re-read stored evidence</button>
      </PlateHead>
      <PlateBody tight>
        Observed MTU · <Value mono value={iface.link?.mtu} /> · <InterfaceTabLink tab="intent">Intent and drift · MTU controls</InterfaceTabLink>
      </PlateBody>
      <PlateFoot>
        <InterfaceTabLink tab="connectivity">Connectivity · evidence and diagnostics</InterfaceTabLink>
        {iface.interface_kind === 'wireless' && <InterfaceTabLink tab="radio">Wi-Fi · join and hotspot plans</InterfaceTabLink>}
        {!denied && s.objectId === iface.object_id && <Link className={styles.link} to={`/network?view=neighbours&source=${encodeURIComponent(iface.object_id)}`}>
          Neighbours · passive cache
        </Link>}
      </PlateFoot>
    </Plate>
    {snapshot && !error && !reading
      ? <NetworkProfileEditor key={snapshot.profile_editor?.digest} snapshot={snapshot} iface={iface} blocked={false}
          openRun={id => navigate(runUrl(id))}
          onRejected={() => rejectProfile('stale')} onDenied={() => rejectProfile('denied')} />
      : <Plate>
          <PlateHead title="Network profile" level={3} meta="stored evidence" />
          <PlateBody>
            {error ? <p role="alert">{error}</p> : <p role="status">{reading ? 'Reading profile evidence…' : 'No stored profile evidence available.'}</p>}
          </PlateBody>
        </Plate>}
  </div>;
}
