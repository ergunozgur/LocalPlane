/**
 * Runtime — the engine behind these workloads, the images they run from, and which runtimes
 * are actually observed.
 *
 * The design direction puts Engine, Images and Runtimes beside the workload list. They are
 * kept here as their own surface rather than crowding the list, and each states plainly
 * what this build can and cannot see:
 *
 *  - **Engine**: the agent reads containers and networks. It does not call
 *    `docker system info`, so storage driver, cgroup version, image and volume counts and
 *    live-restore have no contract. They are named as unavailable rather than omitted,
 *    because the shape of what is missing is itself useful.
 *  - **Images**: derived from stored containers, including stopped and retained records.
 *    There is no independent image inventory.
 *  - **Runtimes**: compose-backed and standalone Docker are distinguishable from evidence
 *    already published. The rest carry the Engine plate's point — that Workloads is the
 *    domain and Docker is only what is present today — as explicitly undetectable, not as
 *    absent.
 */
import { useCallback } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { DockerContainer } from '@/api/types';
import { useResource } from '@/hooks/useResource';
import { useEstateCounts, useHostName } from '@/hooks/useEstateCounts';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { DataTable } from '@/components/primitives/DataTable';
import { Value } from '@/components/semantic/UnknownValue';
import { ResourceView } from '@/components/states/ResourceView';
import { Degraded, Empty } from '@/components/states/SurfaceState';
import { PageHeader } from '../PageHeader';
import { ScopeBar } from '@/components/layout/ScopeBar';
import { SweepCaveat } from '@/dashboard/widgets/shared';
import {
  engineFacts,
  groupContainers,
  imagesInUse,
  inventoryMembership,
  runtimeRows,
  type RuntimeRow,
} from '@/domain/workloads';
import { formatRelative, formatTimestamp } from '@/domain/format';
import { freshness } from '@/domain/vocabulary';
import styles from './WorkloadRuntime.module.css';

/** A fact the design shows that no contract in this build supplies. */
function Unavailable({ why }: { why: string }): JSX.Element {
  return (
    <span className={styles.unavailable} title={why}>
      not observed by this build
    </span>
  );
}

export function WorkloadRuntime(): JSX.Element {
  const { resource } = useResource(
    'containers',
    useCallback((signal) => endpoints.containers({ signal }), []),
  );
  const counts = useEstateCounts();
  const hostName = useHostName();

  return (
    <ResourceView resource={resource} what="container list" loadingLabel="Reading runtime…">
      {(list, meta) => {
        // Retained rows remain reachable on Workloads, but cannot establish a current runtime
        // count after they were not seen (or membership was not recorded) in the latest sweep.
        const latestSighted = list.containers.filter((container) => container.observed_in_latest_sweep === true);
        const groups = groupContainers(latestSighted);
        const engine = engineFacts(list.last_sweep, list.containers);
        const images = imagesInUse(list.containers);
        const unknownIds = images.filter((row) => row.imageId === null).length;
        const knownIds = images.length - unknownIds;
        const inventory = list.last_sweep;
        const rows = runtimeRows(groups, list.last_sweep);
        const runtimeCaveat = list.last_sweep ? (
          SweepCaveat({ sweep: list.last_sweep })
        ) : (
          <Degraded tone="unknown" title="No completed container inventory is recorded">
            Runtime-group assessment is limited to the containers returned in this read.
          </Degraded>
        );

        return (
          <>
            <ScopeBar
              crumbs={[{ label: hostName, to: '/' }, { label: 'workloads', to: '/workloads' }, { label: 'runtime' }]}
              tabs={[
                { to: '/workloads', label: 'Container groups', count: counts.containerGroups, end: true },
                { to: '/workloads/runtime', label: 'Runtime' },
              ]}
              observedAt={meta.fetchedAt}
            />

            <PageHeader
              title="Runtime"
              annotation="Current runtime evidence comes from Docker containers. Docker is the only runtime this build observes; unsupported detectors do not establish that other runtimes are absent."
            />

            <div className={styles.columns}>
              <div className={styles.column}>
                <Plate quiet>
                  <PlateHead
                    title="Engine"
                    meta="the container runtime represented by the latest recorded inventory"
                    asOf={meta.fetchedAt.toLocaleTimeString()}
                  />
                  <PlateBody>
                    <KeyValueList>
                      <KeyValue label="Provider">
                        <Value value={engine.provider} mono />
                      </KeyValue>
                      <KeyValue label="Version">
                        <Value value={engine.version} mono />
                      </KeyValue>
                      <KeyValue label="Latest-sighted records">
                        {engine.latestSightedContainers === null ? (
                          <Value value={null} reason="the container list could not be read" />
                        ) : (
                          <span className="mono">
                            {engine.latestSightedContainers}{' '}
                            <span className={styles.sub}>
                              {engine.reportedRunningLatestSighted} reported running ·{' '}
                              {engine.latestSightedContainers - (engine.reportedRunningLatestSighted ?? 0)} not reported running
                            </span>
                          </span>
                        )}
                      </KeyValue>
                      <KeyValue label="Retained, not seen"><Value value={engine.retainedNotSeen} mono reason="the container list could not be read" /></KeyValue>
                      <KeyValue label="Membership unknown"><Value value={engine.membershipUnknown} mono reason="the container list could not be read" /></KeyValue>
                      <KeyValue label="Last read">
                        <Value value={formatRelative(engine.observedAt)} />
                      </KeyValue>
                      <KeyValue label="Storage driver">
                        <Unavailable why="The agent reads containers and networks; it does not call docker system info." />
                      </KeyValue>
                      <KeyValue label="Cgroup">
                        <Unavailable why="No engine-info contract exists in this build." />
                      </KeyValue>
                      <KeyValue label="Images">
                        <Unavailable why="No image endpoint exists. Images in use are listed below, derived from the containers." />
                      </KeyValue>
                      <KeyValue label="Volumes">
                        <Unavailable why="No volume endpoint exists. Container mounts are on each workload's detail page." />
                      </KeyValue>
                      <KeyValue label="Live restore">
                        <Unavailable why="No engine-info contract exists in this build." />
                      </KeyValue>
                    </KeyValueList>
                  </PlateBody>
                  <PlateFoot
                    source={
                      list.last_sweep
                        ? `${list.last_sweep.provider} ${list.last_sweep.provider_version} · ${list.last_sweep.capability}`
                        : 'no sweep'
                    }
                  />
                </Plate>

                <Plate quiet>
                  <PlateHead
                    title="Runtimes"
                    meta="what the current provider evidence can establish"
                    asOf={meta.fetchedAt.toLocaleTimeString()}
                  />
                  {runtimeCaveat ? <PlateBody tight>{runtimeCaveat}</PlateBody> : null}
                  <DataTable
                    caption="Runtimes"
                    rows={rows}
                    rowKey={(row) => row.name}
                    columns={[
                      {
                        key: 'name',
                        header: 'Runtime',
                        render: (row) => <span className="mono">{row.name}</span>,
                      },
                      {
                        key: 'detected',
                        header: 'Detected',
                        render: (row) => <Detection row={row} />,
                      },
                      {
                        key: 'groups',
                        header: 'Observed groups',
                        align: 'right',
                        render: (row) =>
                          row.observedGroups === null ? (
                            <Value
                              value={null}
                              reason={
                                row.detection === 'unsupported'
                                  ? 'this build has no detector for it'
                                  : 'the container inventory is unavailable'
                              }
                            />
                          ) : (
                            <span className="mono">{row.observedGroups}</span>
                          ),
                      },
                      {
                        key: 'note',
                        header: 'Notes',
                        render: (row) => <span className={styles.note}>{row.note}</span>,
                      },
                    ]}
                  />
                  <PlateFoot source="compose labels on the observed containers">
                    <span className={styles.aside}>
                      a workload is a thing being run; the runtime is only how it is being run
                    </span>
                  </PlateFoot>
                </Plate>
              </div>

              <div className={styles.column}>
                <Plate quiet>
                  <PlateHead
                    title="Images in stored records"
                    meta={inventory
                      ? `Latest inventory: ${inventory.status} · ${freshness(inventory.freshness).label}`
                      : 'No inventory recorded'}
                    asOf={formatTimestamp(inventory?.completed_at)}
                    chips={
                      <span className={styles.countChip}>
                        {knownIds} known {knownIds === 1 ? 'ID' : 'IDs'}
                        {unknownIds > 0 && ` · ${unknownIds} ${unknownIds === 1 ? 'record' : 'records'} without ID`}
                      </span>
                    }
                  />
                  <DataTable
                    caption="Images in use by stored container record"
                    rows={images}
                    rowKey={(row) => row.key}
                    emptyState={
                      <Empty
                        title="No stored containers"
                        explanation="There are no container records to check for image IDs."
                      />
                    }
                    columns={[
                      {
                        key: 'imageId',
                        header: 'Engine image ID',
                        width: '36%',
                        render: (row) => (
                          <div className={styles.imageId}>
                            {row.imageId === null ? 'Not reported' : <span className="mono">{row.imageId}</span>}
                            {row.consumers.length > 1 && (
                              <div className={styles.evidence}>{row.consumers.length} containers</div>
                            )}
                          </div>
                        ),
                      },
                      {
                        key: 'used',
                        header: 'Container · reference',
                        render: (row) => (
                          <ul className={styles.consumers}>
                            {row.consumers.map((container) => (
                              <ImageConsumer key={container.object_id} container={container} />
                            ))}
                          </ul>
                        ),
                      },
                    ]}
                  />
                  <PlateFoot source="stored containers, not a daemon image list">
                    <span className={styles.aside}>
                      The same tag can appear under different Engine image IDs. Records without an
                      ID are listed separately. Engine IDs are not registry manifest digests or update checks.
                    </span>
                  </PlateFoot>
                </Plate>
              </div>
            </div>
          </>
        );
      }}
    </ResourceView>
  );
}

function ImageConsumer({ container }: { container: DockerContainer }): JSX.Element {
  const { object_id, name, container_id, image, observation, runtime } = container;
  return (
    <li>
      <Link to={`/workloads/${encodeURIComponent(object_id)}`}>
        {name} <span className="mono">{container_id}</span>
      </Link>
      <div>
        {image.reference ? <span className="mono">{image.reference}</span> : 'Reference not reported'}
      </div>
      <div className={styles.evidence}>
        {inventoryMembership(container.observed_in_latest_sweep).label}
        {' · '}observation: {freshness(observation?.freshness).label}
        {' · '}recorded state: {runtime.state ?? 'unknown'}
      </div>
    </li>
  );
}

function Detection({ row }: { row: RuntimeRow }): JSX.Element {
  if (row.detection === 'observed') {
    return <span className={styles.observed}>yes</span>;
  }
  if (row.detection === 'absent') {
    return <span className={styles.absent}>none observed</span>;
  }
  if (row.detection === 'unknown') {
    return (
      <span
        className={styles.undetectable}
        title="The inventory was unavailable or incomplete, so zero returned groups do not establish absence."
      >
        unknown
      </span>
    );
  }
  return (
    <span
      className={styles.undetectable}
      title="This build has no detector for this runtime, so its absence here is not evidence that it is absent."
    >
      not detected by this build
    </span>
  );
}
