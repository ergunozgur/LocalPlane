/** Recent runs — what has been planned from here, and how it ended. */
import { useCallback } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import { useResource } from '@/hooks/useResource';
import { Plate, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { DataTable } from '@/components/primitives/DataTable';
import { StatusPill } from '@/components/semantic/StatusPill';
import { Value } from '@/components/semantic/UnknownValue';
import { ResourceView } from '@/components/states/ResourceView';
import { Empty } from '@/components/states/SurfaceState';
import { runUrl } from '@/domain/recordLink';
import { recordedState, recordIdError } from '@/routes/operations/recordEvidence';
import { formatRelative } from '@/domain/format';
import { WidgetAction } from './shared';

const LIMIT = 6;

export function ActivityWidget(): JSX.Element {
  const { resource } = useResource(
    'runs:recent',
    useCallback((signal) => endpoints.runs({ limit: 20 }, { signal }), []),
  );

  return (
    <Plate quiet style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <PlateHead
        title="Recent runs"
        meta="up to six newest plans and attempts"
        asOf={resource.status === 'success' ? resource.fetchedAt.toLocaleTimeString() : null}
      >
        <WidgetAction to="/operations?work=find">Find unfinished runs ›</WidgetAction>
      </PlateHead>
      <ResourceView resource={resource} loadingLabel="Reading runs…">
        {(list, meta) => (
          <>
            <DataTable
              caption="Recent runs"
              rows={list.runs.slice(0, LIMIT)}
              rowKey={(row) => row.run_id}
              emptyState={
                <Empty
                  title="No runs"
                  explanation="No stored runs were returned for this host."
                />
              }
              columns={[
                {
                  key: 'state',
                  header: 'State',
                  render: (row) => <StatusPill size="sm" semantic={recordedState(row.state)} />,
                },
                {
                  key: 'operation',
                  header: 'Operation',
                  render: (row) => !row.run_id || recordIdError('run', row.run_id) || row.host_id !== list.host_id
                    ? <span>{row.operation} · identity unavailable</span> : (
                    <Link to={runUrl(row.run_id)} className="mono">
                      {row.operation}
                      <span className="visually-hidden"> · {row.run_id}</span>
                    </Link>
                  ),
                },
                {
                  key: 'object',
                  header: 'Target',
                  render: (row) => <span title={row.object_id}><Value value={row.object_name} mono /></span>,
                },
                {
                  key: 'when',
                  header: 'Created',
                  render: (row) => <Value value={formatRelative(row.created_at, meta.fetchedAt)} />,
                },
              ]}
            />
            <PlateFoot
              source={
                <>
                  {meta.refreshing && 'Refreshing · earlier result · '}
                  A Run is not proof of a host write.
                </>
              }
            >
              <WidgetAction to="/operations">Runs and changes ›</WidgetAction>
            </PlateFoot>
          </>
        )}
      </ResourceView>
    </Plate>
  );
}
