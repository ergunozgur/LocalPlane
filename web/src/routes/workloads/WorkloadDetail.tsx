/**
 * One container, in the shared object workspace.
 *
 * Lifecycle uses only the selected record. The backend has a Docker executor, but
 * neither its availability on this host nor the operator's route follows from inventory.
 *
 * Usage, logs, init pressure and bind capacity require independent explicit reads.
 */
import { useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import { useResource } from '@/hooks/useResource';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { DataTable } from '@/components/primitives/DataTable';
import { Tag } from '@/components/primitives/Chip';
import { StatusPill } from '@/components/semantic/StatusPill';
import { ManagementChip } from '@/components/semantic/SemanticGlyph';
import { Value } from '@/components/semantic/UnknownValue';
import { Empty } from '@/components/states/SurfaceState';
import { ResourceView } from '@/components/states/ResourceView';
import { ObjectWorkspace, ObjectColumns, type ObjectTab } from '@/components/object/ObjectWorkspace';
import { ObjectRelationships } from '@/components/object/ObjectRelationships';
import { ScopeBar } from '@/components/layout/ScopeBar';
import { ResourceUsage } from '@/components/semantic/ResourceUsage';
import { ContainerLogPanel } from '@/components/semantic/ContainerLogPanel';
import { Disclosure } from '@/components/semantic/Evidence';
import { inventoryMembership, LABEL_PROJECT, LABEL_SERVICE } from '@/domain/workloads';
import {
  humanise,
  containerHealth,
  containerState,
  freshness as freshnessOf,
  health as healthOf,
  ownershipState,
} from '@/domain/vocabulary';
import { formatTimestamp } from '@/domain/format';
import {
  bindScope,
  bindingFact,
  emptyAttachmentsContext,
  networkModeContext,
  portTarget,
} from '@/domain/container-networking';
import { emptyMountsContext, reportedMountAccess } from '@/domain/container-mounts';
import { CapacityPanel, PressurePanel } from './WorkloadEvidence';
import { NetworkStack } from './NetworkStack';
import { RecordedOrigin } from './RecordedOrigin';
import { exactContainer, imageReference, projectName, recordedLabel, serviceName } from './originFields';
import { StopImpact } from './StopImpact';
import styles from './WorkloadDetail.module.css';

export function WorkloadDetail(): JSX.Element {
  const { objectId = '' } = useParams();
  return <ContainerDetail key={objectId} objectId={objectId} />;
}

function ContainerDetail({ objectId }: { objectId: string }): JSX.Element {
  const { resource } = useResource(
    `container:${objectId}`,
    useCallback((signal) => endpoints.container(objectId, { signal }), [objectId]),
  );
  return (
    <ResourceView resource={resource} what="container" loadingLabel="Reading container…">
      {(data, meta) => {
        if (data.object_id !== objectId || data.kind !== 'docker.container') {
          return <Empty title="Container identity mismatch" explanation="The stored record does not match the requested object. Return to Workloads and check the inventory." />;
        }
        const attributable = exactContainer(data) && data.observation !== null;
        const project = attributable ? recordedLabel(data.labels[LABEL_PROJECT], projectName)
          : { text: null, reason: 'Unconfirmed' };
        const service = attributable ? recordedLabel(data.labels[LABEL_SERVICE], serviceName).text : null;
        const groupName = project.text ?? data.name;
        const reference = imageReference(data.image.reference);

        const tabs: ObjectTab[] = [
          {
            id: 'overview',
            label: 'Overview',
            render: () => (
              <ObjectColumns
                main={
                  <>
                    <Plate>
                      <PlateHead title="Runtime" level={3} meta="what Docker last reported for this stored record" />
                      <PlateBody>
                        <KeyValueList columns="auto">
                          <KeyValue label="State"><Value value={data.runtime.state} mono /></KeyValue>
                          <KeyValue label="PID"><Value value={data.runtime.pid} mono /></KeyValue>
                          <KeyValue label="Exit code">
                            <Value value={data.runtime.exit_code} mono reason="the container has not exited" />
                          </KeyValue>
                          <KeyValue label="Started"><Value value={formatTimestamp(data.runtime.started_at)} /></KeyValue>
                          <KeyValue label="Finished"><Value value={formatTimestamp(data.runtime.finished_at)} /></KeyValue>
                          <KeyValue label="Restart count"><Value value={data.runtime.restart_count} mono /></KeyValue>
                          <KeyValue label="OOM killed">
                            <Value
                              value={data.runtime.oom_killed === null ? null : data.runtime.oom_killed ? 'yes' : 'no'}
                              mono
                            />
                          </KeyValue>
                          <KeyValue label="Restart policy">
                            <Value value={data.restart_policy.name} mono />
                          </KeyValue>
                          <KeyValue label="Error"><Value value={data.runtime.error} mono /></KeyValue>
                          <KeyValue label="Log driver"><Value value={data.log_driver} mono /></KeyValue>
                        </KeyValueList>
                      </PlateBody>
                    </Plate>

                    <Plate>
                      <PlateHead title="Identity" level={3} meta="what this container is, and who says so" />
                      <PlateBody>
                        <KeyValueList columns="auto">
                          <KeyValue label="Container id">
                            <Tag title={data.container_id}>{data.short_id}</Tag>
                          </KeyValue>
                          <KeyValue label="Object id">
                            <Tag title={data.object_id}>{data.object_id}</Tag>
                          </KeyValue>
                          <KeyValue label="Image reference"><Value value={reference} mono /></KeyValue>
                          <KeyValue label="Engine image ID"><Value value={data.image.image_id} mono /></KeyValue>
                          <KeyValue label="Platform"><Value value={data.platform} mono /></KeyValue>
                          <KeyValue label="Created"><Value value={formatTimestamp(data.created_at)} /></KeyValue>
                          <KeyValue label="Ownership" hint={humanise(data.ownership.reason)}>
                            {/* The reason is a long typed code; it belongs beside the pill rather
                                than inside it, where it was being ellipsised into nonsense. */}
                            <StatusPill semantic={ownershipState(data.ownership.state)} size="sm" />
                          </KeyValue>
                        </KeyValueList>
                      </PlateBody>
                    </Plate>
                  </>
                }
                side={<ObservationPlate data={data} />}
              />
            ),
          },
          {
            id: 'lifecycle',
            label: 'Lifecycle',
            render: () => (
              <StopImpact
                container={{
                  ...data,
                  // Keep the same display boundary on the way to saved labels.
                  labels: { [LABEL_PROJECT]: project.text ?? '', [LABEL_SERVICE]: service ?? '' },
                }}
                refreshing={meta.refreshing}
              />
            ),
          },
          {
            id: 'declaration',
            label: project.text ? 'Declaration' : 'Labels',
            render: () => (
              <RecordedOrigin container={data} observation={<ObservationPlate data={data} />} />
            ),
          },
          {
            id: 'networking',
            label: 'Networking',
            render: () => (
              <ObjectColumns
                main={
                  <>
                    <Plate>
                      <PlateHead title="Network context" level={3} meta="Docker-reported mode and attachments" />
                      <PlateBody>
                        <KeyValueList>
                          <KeyValue label="Network mode">
                            <Value value={data.network_mode} mono reason="Docker did not report a network mode" />
                          </KeyValue>
                          <KeyValue label="Meaning"><span className={styles.networkContext}>{networkModeContext(data.network_mode)}</span></KeyValue>
                        </KeyValueList>
                        {data.networks.length === 0 ? (
                          <Empty title="No attachment records" explanation={emptyAttachmentsContext(data.network_mode)} />
                        ) : (
                          <>
                            <KeyValueList>
                              {data.networks.map((network, index) => (
                                <KeyValue key={`${network.name}-${network.network_id ?? index}`} label={<span className="mono">{network.name}</span>}>
                                  <span className={styles.addressPair}>
                                    <Value value={network.ip_address} mono reason="no IPv4 address was reported" />
                                    <Value value={network.ipv6_address} mono reason="no IPv6 address was reported" />
                                  </span>
                                </KeyValue>
                              ))}
                            </KeyValueList>
                            <Disclosure summary="Attachment facts" count={data.networks.length}>
                              {data.networks.map((network, index) => (
                                <KeyValueList key={`${network.name}-${network.network_id ?? index}`}>
                                  <KeyValue label="Name"><span className="mono">{network.name}</span></KeyValue>
                                  <KeyValue label="Network id"><Value value={network.network_id} mono reason="not reported" /></KeyValue>
                                  <KeyValue label="IPv4"><Value value={network.ip_address} mono reason="not reported" /></KeyValue>
                                  <KeyValue label="IPv6"><Value value={network.ipv6_address} mono reason="not reported" /></KeyValue>
                                  <KeyValue label="Gateway"><Value value={network.gateway} mono reason="not reported" /></KeyValue>
                                  <KeyValue label="MAC"><Value value={network.mac_address} mono reason="not reported" /></KeyValue>
                                  <KeyValue label="Aliases">
                                    {network.aliases.length > 0 ? <span className="mono">{network.aliases.join(', ')}</span> : <Value value={null} reason="no aliases reported" />}
                                  </KeyValue>
                                </KeyValueList>
                              ))}
                            </Disclosure>
                          </>
                        )}
                      </PlateBody>
                    </Plate>

                    <NetworkStack subject={data} refreshing={meta.refreshing} />

                    <Plate>
                      <PlateHead title="Port records" level={3} meta="reported publication, not a reachability test" />
                      <DataTable
                        caption="Docker-reported container targets and host bindings"
                        rows={data.ports}
                        rowKey={(row) => `${row.container_port ?? 'missing'}-${row.protocol}-${row.host_ip ?? 'missing'}-${row.host_port ?? 'missing'}-${row.published}`}
                        emptyState={<Empty title="No port records" explanation="This does not establish no listeners or connectivity." />}
                        columns={[
                          {
                            key: 'target',
                            header: 'Container target',
                            render: (row) => <span className="mono">{portTarget(row)}</span>,
                          },
                          {
                            key: 'publication',
                            header: 'Reported binding',
                            render: (row) => <span className="mono">{bindingFact(row)}</span>,
                          },
                          {
                            key: 'scope',
                            header: 'Bind-address scope',
                            render: (row) => row.published ? bindScope(row.host_ip) : 'No host binding reported',
                          },
                        ]}
                      />
                    </Plate>
                  </>
                }
                side={<ObservationPlate data={data} />}
              />
            ),
          },
          {
            id: 'mounts',
            label: 'Mounts',
            count: data.mounts.length,
            render: () => (
              <ObjectColumns
                main={<>
                  <CapacityPanel data={data} />
                  <MountsPanel mounts={data.mounts} />
                </>}
                side={<ObservationPlate data={data} />}
              />
            ),
          },
          {
            id: 'resources',
            label: 'Resources',
            render: () => (
              <ObjectColumns
                main={
                  <>
                    <Plate>
                      <PlateHead title="Resource usage" level={3} meta="Docker stats · independent sample" />
                      <PlateBody>
                        <ResourceUsagePanel
                          key={JSON.stringify([data.object_id, data.container_id, data.runtime.started_at,
                            data.runtime.pid, data.runtime.restart_count,
                            data.runtime.started_at ? null : data.observation?.observation_id])}
                          objectId={data.object_id}
                        />
                      </PlateBody>
                    </Plate>
                    <PressurePanel data={data} />
                  </>
                }
              />
            ),
          },
          {
            id: 'relationships',
            label: 'Relationships',
            render: () => (
              <ObjectColumns
                main={
                  <WorkloadRelationships subject={data} />
                }
              />
            ),
          },
          {
            id: 'logs',
            label: 'Logs',
            render: () => (
              <ObjectColumns
                main={
                  <Plate>
                    <PlateHead title="Logs" level={3} meta="what this container has written" />
                    <PlateBody>
                      <ContainerLogPanel objectId={data.object_id} containerId={data.container_id} />
                    </PlateBody>
                  </Plate>
                }
              />
            ),
          },
        ];

        return (
          <>
            <ScopeBar
              crumbs={[
                { label: data.identity.value.slice(0, 12), to: '/' },
                { label: 'workloads', to: '/workloads' },
                { label: groupName, mono: true },
                // A one-service project names its service the same as itself. Saying it
                // twice looks like a bug rather than like a hierarchy.
                ...(service && service !== groupName
                  ? [{ label: service, mono: true }]
                  : []),
                { label: data.short_id, mono: true },
              ]}
              observedAt={meta.fetchedAt}
            />

            <ObjectWorkspace
              objectId={data.object_id}
              name={data.name}
              kind="container"
              mark={healthOf(data.health?.state)}
              observedAt={meta.fetchedAt}
              headline={
                project.text
                  ? `Compose labels place this container in project ${project.text}${service ? ` as service ${service}` : ''}. This is provider grouping evidence, not LocalPlane Application identity.`
                  : `Compose project label: ${project.reason}. Whether a declaration exists is unknown.`
              }
              path={[
                { label: 'workloads', to: '/workloads' },
                ...(project.text
                  ? [{ label: project.text, to: `/workloads?group=${encodeURIComponent(project.text)}` }]
                  : []),
                ...(service && service !== groupName
                  ? [{ label: service }]
                  : []),
                { prefix: 'container', label: data.short_id },
              ]}
              chips={
                <>
                  <StatusPill semantic={containerState(data.runtime.state)} size="sm" token={data.runtime.state} />
                  <StatusPill semantic={healthOf(data.health?.state)} size="sm" token="object health" />
                  <StatusPill
                    semantic={containerHealth(data.container_health.status)}
                    size="sm"
                    token="health check"
                  />
                  <StatusPill semantic={inventoryMembership(data.observed_in_latest_sweep)} size="sm" />
                  <ManagementChip state={data.management.state} />
                </>
              }
              contextFact={attributable && <span className="mono">{reference}</span>}
              tabs={tabs}
            />
          </>
        );
      }}
    </ResourceView>
  );
}

function WorkloadRelationships({ subject }: { subject: import('@/api/types').DockerContainer }): JSX.Element {
  const { resource: interfaces } = useResource(
    'interfaces', useCallback((signal) => endpoints.interfaces({ signal }), []),
  );
  const { resource: containers } = useResource(
    'containers', useCallback((signal) => endpoints.containers({ signal }), []),
  );
  const { resource: managementPath } = useResource(
    'management-path', useCallback((signal) => endpoints.managementPath({ signal }), []),
  );
  return (
    <ObjectRelationships subject={subject} interfaces={interfaces} containers={containers} managementPath={managementPath} />
  );
}

function MountsPanel({ mounts }: { mounts: import('@/api/types').ContainerMount[] }): JSX.Element {
  // Docker may report records that agree on every display field. Their order is local to this
  // observation, which makes it a safe key only for this rendered snapshot.
  const rows = mounts.map((mount, index) => ({ mount, index }));

  return (
    <Plate>
      <PlateHead title="Mounts" level={3} meta="Docker-reported mount records; not a storage or path join" />
      <DataTable
        caption="Docker-reported mounts"
        rows={rows}
        rowKey={(row) => `mount-${row.index}`}
        emptyState={<Empty title="No mount records" explanation={emptyMountsContext()} />}
        columns={[
          { key: 'destination', header: 'Destination', render: ({ mount }) => <Value value={mount.destination} mono reason="not reported" /> },
          { key: 'type', header: 'Type', render: ({ mount }) => <Value value={mount.type} mono reason="not reported" /> },
          {
            key: 'access',
            header: 'Reported access',
            render: ({ mount }) => <Value value={reportedMountAccess(mount)} mono reason="not reported" />,
          },
          { key: 'name', header: 'Volume name', render: ({ mount }) => <Value value={mount.name} mono reason="not reported" /> },
          { key: 'source', header: 'Daemon source', render: ({ mount }) => <Value value={mount.source} mono reason="not reported" /> },
        ]}
      />
      {mounts.length > 0 ? (
        <Disclosure summary="Exact mount facts" count={mounts.length}>
          {mounts.map((mount, index) => (
            <KeyValueList key={`${mount.type ?? 'missing'}-${mount.destination ?? 'missing'}-${index}`}>
              <KeyValue label="Destination"><Value value={mount.destination} mono reason="not reported" /></KeyValue>
              <KeyValue label="Type"><Value value={mount.type} mono reason="not reported" /></KeyValue>
              <KeyValue label="Volume name"><Value value={mount.name} mono reason="not reported" /></KeyValue>
              <KeyValue label="Daemon source"><Value value={mount.source} mono reason="not reported" /></KeyValue>
              <KeyValue label="Driver"><Value value={mount.driver} mono reason="not reported" /></KeyValue>
              <KeyValue label="Raw mode"><Value value={mount.mode} mono reason="not reported" /></KeyValue>
              <KeyValue label="Read/write"><Value value={mount.read_write === null ? null : String(mount.read_write)} mono reason="not reported" /></KeyValue>
              <KeyValue label="Propagation"><Value value={mount.propagation} mono reason="not reported" /></KeyValue>
            </KeyValueList>
          ))}
        </Disclosure>
      ) : null}
    </Plate>
  );
}

/** Observation is context for whatever tab is open, so it sits beside the body. */
function ObservationPlate({ data }: { data: import('@/api/types').DockerContainer }): JSX.Element {
  // For an undated observation the API supplies response time and "never_observed".
  const observedAt = data.observation && data.observation.age_seconds !== null
    && data.observation.freshness !== 'never_observed'
    ? formatTimestamp(data.observation.observed_at) : null;
  return (
    <Plate>
      <PlateHead title="Observation" level={3} meta="who read this, and when" />
      <PlateBody>
        {data.observation ? (
          <KeyValueList>
            <KeyValue label="Latest inventory">
              <StatusPill semantic={inventoryMembership(data.observed_in_latest_sweep)} size="sm" />
            </KeyValue>
            <KeyValue label="Freshness">
              <StatusPill semantic={freshnessOf(observedAt ? data.observation.freshness : null)} size="sm" />
            </KeyValue>
            <KeyValue label="Provider" hint={data.observation.provider_version}>
              <Value value={data.observation.provider} mono />
            </KeyValue>
            <KeyValue label="Observed at">{observedAt ?? 'Time unknown'}</KeyValue>
            <KeyValue label="Coverage">
              {data.observation.fidelity} observation · gaps reported: {data.observation.gaps.length}
            </KeyValue>
          </KeyValueList>
        ) : (
          <Empty title="Never observed" explanation="Nothing has read this container." />
        )}
      </PlateBody>
    </Plate>
  );
}

/**
 * Resource usage, fetched only when this tab is open.
 *
 * Deliberately not a list-row concern: one stats call per container would turn the Workloads
 * list into N requests against a backend with a known concurrency defect.
 */
export function ResourceUsagePanel({ objectId }: { objectId: string }): JSX.Element {
  const { resource, refresh } = useResource(
    `container-stats:${objectId}`,
    useCallback((signal) => endpoints.containerStats(objectId, { signal }), [objectId]),
    { kind: 'consent' },
  );

  return (
    <ResourceView
      resource={resource}
      what="resource sample"
      loadingLabel="Sampling…"
      idle={
        <>
          <p className="note">Resource usage is sampled only when you ask. Nothing is collected automatically.</p>
          <button type="button" className={styles.resample} onClick={refresh}>
            Sample usage
          </button>
        </>
      }
    >
      {(stats, meta) => (
        <>
          <ResourceUsage stats={stats} />
          <button
            type="button"
            className={styles.resample}
            onClick={refresh}
            disabled={meta.refreshing}
          >
            Sample again
          </button>
        </>
      )}
    </ResourceView>
  );
}
