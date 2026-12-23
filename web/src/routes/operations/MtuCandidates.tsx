import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import { reconcileMtu } from '@/api/interfaceManagement';
import type { Finding } from '@/api/types';
import { DataTable } from '@/components/primitives/DataTable';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { ResourceView } from '@/components/states/ResourceView';
import { formatTimestamp } from '@/domain/format';
import { changeUrl, runUrl } from '@/domain/recordLink';
import { useResource } from '@/hooks/useResource';
import { recordIdError } from './recordEvidence';
import { ReadFailure } from './MtuTrace';
import styles from './FindingDetail.module.css';

const limit = 50;

// Neither FindingEvidence nor ChangeSummary identifies the other. The full Run's
// published preview can name a finding; don't fetch a page of details to guess one.
export function MtuCandidates({ finding }: { finding: Finding }): JSX.Element {
  const { host_id, object_id } = finding;
  const { resource } = useResource(`mtu-history:${JSON.stringify([host_id, object_id])}`, async signal => {
    if (!host_id?.trim() || !object_id?.trim()) throw new Error('Missing host or object identity.');
    const page = await endpoints.changes({ object_id, limit }, { signal });
    if (page?.host_id !== host_id) throw new Error('History does not match the host of this finding.');
    if (!Array.isArray(page.changes) || page.count !== page.changes.length || page.count > limit ||
        page.changes.some(row => row?.object_id !== object_id || !row.operation)) {
      throw new Error('History is incomplete or does not match the selected object.');
    }
    const rows = page.changes.filter(row => row.operation === reconcileMtu);
    if (rows.some(row => row.change_kind !== 'field' || row.field !== 'mtu' ||
        !row.change_id || recordIdError('change', row.change_id) || !row.run_id || recordIdError('run', row.run_id)) ||
        new Set(rows.map(row => row.change_id)).size !== rows.length ||
        new Set(rows.map(row => row.run_id)).size !== rows.length) {
      throw new Error('MTU history lacks unambiguous record identities.');
    }
    return { rows, count: page.count };
  });

  return <Plate aria-label="MTU history candidates">
    <PlateHead title="MTU history candidates" level={3} />
    <PlateBody>
      <p className={styles.historyNote}>
        Same stored object only: <code>{host_id} · {object_id}</code>. This finding identifies no specific
        Change. Other object IDs are excluded. A reused name can hide a hardware replacement.
        Neither a matching MTU nor a date proves cause.
        Open a Run to check which finding its preview addressed.
      </p>
      {resource.status === 'failed' ? <>
        <p className={styles.historyNote}>Stored object history unavailable.</p>
        <ReadFailure error={resource.error} />
      </> : <ResourceView resource={resource} loadingLabel="Reading stored Changes…">
        {({ rows, count }, meta) => meta.refreshing ? <p role="status">Refreshing stored Changes…</p> : <>
          <p className={styles.historyNote}>
            Read {meta.fetchedAt.toLocaleString()} · {rows.length} MTU candidates in {count} object Changes,
            newest first (limit {limit}). {count === limit && 'Older Changes may be missing.'}
          </p>
          {rows.length ? <DataTable caption="Same-object MTU candidates" rows={rows} rowKey={row => row.change_id}
            columns={[
              { key: 'time', header: 'Created', render: row => formatTimestamp(row.created_at) ?? 'unknown' },
              { key: 'plan', header: 'MTU · bytes', render: row =>
                `${row.before_value ?? '?'} → ${row.desired_value ?? '?'}` },
              { key: 'ids', header: 'Records', render: row => <div className={styles.records}>
                <Link to={runUrl(row.run_id)}>Run {row.run_id}</Link>
                <Link to={changeUrl(row.change_id)}>Change {row.change_id}</Link>
              </div> },
              { key: 'result', header: 'Result / recovery', render: row =>
                <>{row.result ?? 'unknown'}<br />{row.recovery_state ?? 'unknown'}</> },
            ]} /> : <p>No MTU Changes in this read.</p>}
        </>}
      </ResourceView>}
    </PlateBody>
  </Plate>;
}
