import { useId, useRef, useState } from 'react';
import type { SystemReport } from './useSystemObservation';
import styles from './KernelStatus.module.css';

type Parameter = SystemReport<'kernel'>['rows'][number];
type Review = { row: Parameter; choice?: 'adopt' | 'reconcile' };

function routingEffect(live: string, declared: string) {
  if (live === '1' && declared === '0') return 'Disabling forwarding could interrupt routed traffic.';
  if (live === '0' && declared === '1') return 'Enabling forwarding could open paths between networks, subject to routes and firewall rules.';
  return 'Check whether the kernel accepts these forwarding values.';
}

export function KernelStatusResolution({ row, live, declared }: {
  row: Parameter; live: string; declared: string;
}) {
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<Review>();
  // Two observations can share a timestamp and key. Never carry a choice across reads.
  const open = review?.row === row;
  const ipv4 = row.key === 'net.ipv4.ip_forward';
  const forwarding = ipv4 || row.key === 'net.ipv6.conf.all.forwarding';
  const defaults = declared === '0' ? 'host' : declared === '1' ? 'router' : 'host or router';

  return <div onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.stopPropagation();
      setReview(undefined);
      toggle.current?.focus();
    }
  }}>
    {forwarding && <p>Forwarding can affect host and workload routing. Dependencies in this namespace are unknown.</p>}
    <button type="button" className={styles.toggle} ref={toggle} aria-expanded={open}
      aria-label={`Compare resolutions for ${row.key}`} aria-controls={open ? id : undefined}
      onClick={() => setReview(open ? undefined : { row })}>Compare resolutions</button>
    {open && <div id={id} className={styles.review}>
      <table aria-label={`Resolution options for ${row.key}`}>
        <caption>Before → after · Select an option to see what to verify. Nothing is written.</caption>
        <thead><tr>
          <th scope="col">Layer</th>
          <th scope="col"><label><input type="radio" name={id} checked={review.choice === 'adopt'}
            onChange={() => setReview({ row, choice: 'adopt' })} /> Adopt running value</label></th>
          <th scope="col"><label><input type="radio" name={id} checked={review.choice === 'reconcile'}
            onChange={() => setReview({ row, choice: 'reconcile' })} /> Reconcile to declaration</label></th>
        </tr></thead>
        <tbody>
          <tr><th scope="row">Declared</th>
            <td className="mono">{declared} → {live}</td><td className="mono">{declared} → {declared}</td></tr>
          <tr><th scope="row">Live</th>
            <td className="mono">{live} → {live}</td><td className="mono">{live} → {declared}</td></tr>
          <tr><th scope="row">Effect</th>
            <td>File only. No live change now. May take effect on reload or boot.</td>
            <td>Live change now, if accepted. A later writer can override it.
              {ipv4 && <strong> Changing live ip_forward resets other IPv4 settings to {defaults} defaults.</strong>}
            </td></tr>
        </tbody>
      </table>
      {forwarding && <p><strong>{routingEffect(live, declared)}</strong>
        {ipv4 && ' The IPv4 reset also occurs on reload if live ip_forward changes.'}
        {' '}Check routes, firewall rules and workload connectivity separately.</p>}
      <p>The selected line is evidence, not an edit target. Confirm file ownership, loader order and later writers.</p>
      {row.origins.some(o => o.path === '/etc/sysctl.conf') &&
        <p>Check /etc/sysctl.conf and any links. If the files disagree after adoption, the result may be unresolved.</p>}
      <p aria-live="polite">
        {review.choice === 'adopt' && <>After adoption, expect the selected declaration to change to <code>{live}</code> and live to stay at <code>{live}</code>. </>}
        {review.choice === 'reconcile' && <>After reconciliation, expect live to change to <code>{declared}</code> and the selected declaration to stay at <code>{declared}</code>. </>}
        Use <strong>Observe kernel</strong> again to compare both values and the selected source in the agent’s view.
        Check for a rejected or adjusted value if they still differ. A match cannot prove what ran or what will survive a reboot.
      </p>
    </div>}
  </div>;
}
