import type { DnsResult } from '@/api/types';
import { DataTable } from '@/components/primitives/DataTable';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Value } from '@/components/semantic/UnknownValue';
import { compareDnsAnswers } from './compareDnsAnswers';
import styles from './ConnectivityPanel.module.css';

const fields = [
  { label: 'Outcome', value: (r: DnsResult) => r.outcome.replaceAll('_', ' ') },
  { label: 'Vantage', value: (r: DnsResult) => r.vantage },
  { label: 'Started', value: (r: DnsResult) => r.started_at },
  { label: 'Completed', value: (r: DnsResult) => r.ended_at },
  { label: 'Truncated', value: (r: DnsResult) => r.truncated === null || r.truncated === undefined ? 'Unknown' : r.truncated ? 'Yes' : 'No' },
  { label: 'Answers', value: (r: DnsResult) => r.answers?.length ? r.answers.join(', ') : 'None reported' },
  { label: 'Detail', value: (r: DnsResult) => r.detail },
];

function Pair({ first, second }: { first: DnsResult; second: DnsResult }): JSX.Element {
  const diff = compareDnsAnswers(first, second);
  return <>
    {'reason' in diff ? <p className={styles.warning}>{diff.reason}</p> : <>
      <p className={styles.state}>{diff.added.length || diff.removed.length ? 'Address set changed' : 'Same address set'}</p>
      <div className={styles.facts}><KeyValueList>
        <KeyValue label="Added"><span className="mono">{diff.added.join(', ') || 'None'}</span></KeyValue>
        <KeyValue label="Removed"><span className="mono">{diff.removed.join(', ') || 'None'}</span></KeyValue>
        <KeyValue label="Unchanged"><span className="mono">{diff.unchanged.join(', ') || 'None'}</span></KeyValue>
      </KeyValueList></div>
    </>}
    <DataTable caption="DNS request evidence" rows={fields} rowKey={field => field.label} columns={[
      { key: 'field', header: 'Evidence', render: field => field.label },
      { key: 'first', header: 'Earlier', render: field => <Value value={field.value(first)} mono /> },
      { key: 'second', header: 'Later', render: field => <Value value={field.value(second)} mono /> },
    ]} />
  </>;
}

export function DnsComparison({ results, host, pending, clear }: {
  results: readonly DnsResult[]; host: string; pending: boolean; clear: () => void;
}): JSX.Element | null {
  const [first, second] = results;
  if (!first) return null;
  return <section aria-label="DNS answer comparison" className={styles.policy}>
    <div className={styles.toolbar}>
      <strong>DNS answers · <span className="mono">{first.name} ({first.record_type})</span> · Host <span className="mono">{host}</span></strong>
      <button type="button" onClick={clear}>Clear DNS results</button>
    </div>
    <div role="status">
      {pending ? <p className={styles.state}>New request pending · showing earlier DNS evidence. Clearing discards the reply without cancelling the request.</p> : null}
      {second ? <Pair first={first} second={second} /> :
        <p className={styles.state}>First request · {first.outcome.replaceAll('_', ' ')} · {first.ended_at ?? 'completion time unknown'}. Use Resolve name again to compare.</p>}
    </div>
    <p className={styles.note}>Only the last two DNS results here are compared. Changing target or scope, losing access, re-reading evidence or leaving Connectivity resets the comparison. Replies may be cached. Neither replies nor timing identify the upstream server or the physical route.</p>
  </section>;
}
