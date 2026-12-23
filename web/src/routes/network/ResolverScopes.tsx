import { useId, useState } from 'react';
import type { ConnectivitySnapshot } from '@/api/types';
import { ContextTable } from './InterfaceRecord';
import { PlateBody } from '@/components/primitives/Plate';
import { explainScopes } from './compareResolverScopes';
import styles from './ConnectivityPanel.module.css';
import local from './ResolverScopes.module.css';

export function ResolverScopes({ resolver }: { resolver: ConnectivitySnapshot['resolver'] }): JSX.Element {
  const [name, setName] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const help = useId();
  const { evidence, value } = resolver;
  if (evidence.status !== 'observed' || evidence.source !== 'systemd-resolved' || !value) {
    return <PlateBody><p className={styles.note}>Offline DNS comparison needs a stored systemd-resolved observation. Check the gaps above before using Observe connectivity in the Destination workbench.</p></PlateBody>;
  }
  const result = submitted ? explainScopes(value, name) : null;
  return <PlateBody>
    <h4 className={styles.state}>DNS routing · offline</h4>
    <p className={styles.note}>Partial coverage · the collector samples global settings and the selected link in sequence. Other links could tie or match more closely.</p>
    <form aria-label="Offline DNS routing" autoComplete="off" onSubmit={(event) => {
      event.preventDefault();
      setSubmitted(true);
    }}>
      <div className={local.controls}>
        <label className={styles.field}>Absolute DNS name
          <input value={name} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            aria-describedby={help} aria-invalid={submitted && !result}
            onChange={(event) => { setName(event.target.value); setSubmitted(false); }} />
        </label>
        <div className={styles.toolbar}>
          <button type="submit">Compare scopes</button>
          <button type="button" disabled={!name && !submitted} onClick={() => { setName(''); setSubmitted(false); }}>Clear</button>
        </div>
      </div>
      <p className={styles.note} id={help}>Use a multi-label ASCII host name ending in a dot. Compared here only, without saving the name or sending a query.</p>
    </form>
    {submitted && !result ? <p role="alert" className={styles.warning}>Enter an absolute unicast host name with a final dot. Addresses, reverse names, .local and .localhost are not supported.</p> : null}
    <div role="status">
      {result ? <p className={styles.state}>
        {result.best >= 0
          ? `${result.tied ? 'Tie' : 'Longest match'} among recorded scopes with servers · ${result.best} ${result.best === 1 ? 'label' : 'labels'}`
          : result.fallback ? 'No matching domain with servers · check DNS default routes and global servers'
            : 'No confirmed domain match with servers · fallback unknown'}
      </p> : null}
    </div>
    {result ? <>
      <p className={styles.note}>Observed {evidence.observed_at ?? 'at an unknown time'} · freshness {evidence.freshness}. Search and route-only domains both count as suffixes. The table shows each scope’s servers, not where traffic will go. It excludes mDNS and local answers.</p>
      {!value.links?.length ? <p className={styles.warning}>Link coverage unknown. Only global evidence can be compared.</p> : null}
      <ContextTable caption="Recorded DNS scope comparison" rows={result.rows} rowKey={(row) => String(row.index)} columns={[
        { key: 'scope', header: 'Scope', render: ({ index, scope }) => index === 0 ? 'Global' : <>Link · <span className="mono">{scope.interface || 'name unknown'}</span></> },
        { key: 'match', header: 'Matching domains', render: ({ matches, unknown }) => <>
          {matches.map(({ name, route_only, count }, i) => <div key={i}>
            <span className="mono">{route_only ? '~' : ''}{name}</span> · {typeof route_only !== 'boolean' ? 'type unknown' : route_only ? 'route-only' : 'search'} · {count} {count === 1 ? 'label' : 'labels'}
          </div>)}
          {unknown ? 'Some domains unknown' : !matches.length ? 'None' : null}
        </> },
        { key: 'servers', header: 'Servers', render: ({ scope }) => <span className="mono">{scope.servers ? scope.servers.join(', ') || 'None' : 'Unknown'}</span> },
        { key: 'reason', header: 'Comparison', render: ({ reason }) => reason },
      ]} />
    </> : null}
  </PlateBody>;
}
