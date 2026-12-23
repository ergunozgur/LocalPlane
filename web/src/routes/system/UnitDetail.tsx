/**
 * One systemd unit, in the shared object workspace.
 *
 * Relationships retain the manager's declared direction and source evidence. They are
 * investigation links, not a prediction of what an operation would affect.
 *
 * This is where the assembly rule earns its keep: a `.service` has no Socket tab and a
 * `.socket` has no Timer tab, because those are properties of one unit rather than sections
 * every unit owns. The Lifecycle tab is present on all of them — *"there is nothing to set,
 * and here is why" is an answer worth showing* — and it is the panel, not this route, that
 * reads the execution gate.
 */
import { useCallback, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { serviceIntent } from '@/domain/serviceIntent';
import { endpoints } from '@/api/endpoints';
import { useResource } from '@/hooks/useResource';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { DataTable } from '@/components/primitives/DataTable';
import { Tag } from '@/components/primitives/Chip';
import { StatusPill } from '@/components/semantic/StatusPill';
import { Value } from '@/components/semantic/UnknownValue';
import { Gaps } from '@/components/semantic/Evidence';
import { LifecyclePanel } from '@/components/semantic/LifecyclePanel';
import { ServiceJournal } from '@/components/semantic/ServiceJournal';
import { ResourceView } from '@/components/states/ResourceView';
import { Empty } from '@/components/states/SurfaceState';
import { ObjectWorkspace, ObjectColumns, type ObjectTab } from '@/components/object/ObjectWorkspace';
import { ScopeBar } from '@/components/layout/ScopeBar';
import {
  automaticRestartCount,
  executionOutcome,
  formatSystemdDuration,
  unitNote,
} from '@/domain/systemd';
import {
  freshness as freshnessOf,
  health as healthOf,
  unitActiveState,
  unitFileState,
  unitLoadState,
} from '@/domain/vocabulary';
import { formatTimestamp } from '@/domain/format';
import { ServiceTimeline } from './ServiceTimeline';
import { timestampText } from './serviceTiming';
import { TimerDetail } from './TimerDetail';
import { targetPath, timerTargets, type TimerMatch } from './timerTarget';
import styles from './UnitDetail.module.css';

export function UnitDetail(): JSX.Element {
  const { objectId = '' } = useParams();
  const [params] = useSearchParams();
  // A new proposal must re-read detail, even when it names the same object. Tab
  // changes are not new proposals and retain the existing resource lifecycle.
  const identity = JSON.stringify([objectId, params.getAll('operation'), params.getAll('target')]);
  return <UnitDetailContent key={identity} objectId={objectId} />;
}

function UnitDetailContent({ objectId }: { objectId: string }): JSX.Element {
  const [params] = useSearchParams();
  const [relationFilter, setRelationFilter] = useState('');

  const { resource: unit } = useResource(
    `systemd-unit:${objectId}`,
    useCallback((signal) => endpoints.systemdUnit(objectId, { signal }), [objectId]),
  );
  const { resource: list } = useResource(
    'systemd-units',
    useCallback((signal) => endpoints.systemdUnits({ signal }), []),
  );

  const capability = list.status === 'success' ? list.data.capability : null;

  return (
    <ResourceView resource={unit} what="unit" loadingLabel="Reading unit…">
      {(data, meta) => {
        if (data.object_id !== objectId) return <p role="alert">Unit detail does not match the requested target. No service action can be planned.</p>;
        const intent = serviceIntent(params, objectId, data, meta.refreshing);
        const inventory = list.status === 'success' ? list.data : null;
        const fromTimer = params.get('fromTimer');
        const origin = fromTimer && inventory?.units.find(row => row.object_id === fromTimer && row.unit_type === 'timer');
        const match: TimerMatch = data.unit_type !== 'timer' || !inventory || meta.refreshing ||
          (list.status === 'success' && list.refreshing)
          ? { gap: list.status === 'failed' ? 'Inventory unavailable' : 'Reading unit inventory' }
          : timerTargets(inventory)(data);
        const tabs: ObjectTab[] = [
          {
            id: 'timer',
            label: 'Timer',
            hidden: data.unit_type !== 'timer',
            render: () => <TimerDetail unit={data} sweep={inventory?.last_sweep ?? null} match={match} />,
          },
          {
            id: 'overview',
            label: 'Overview',
            render: () => (
              <ObjectColumns
                main={
                  <Plate>
                    <PlateHead title="State" level={3} meta="as the manager reports it" />
                    <PlateBody>
                      <KeyValueList columns="auto">
                        <KeyValue label="Load state">
                          <StatusPill semantic={unitLoadState(data.load_state)} size="sm" token={data.load_state} />
                        </KeyValue>
                        <KeyValue label="Active state">
                          <StatusPill semantic={unitActiveState(data.active_state)} size="sm" token={data.active_state} />
                        </KeyValue>
                        <KeyValue label="Sub state"><Value value={data.sub_state} mono /></KeyValue>
                        <KeyValue label="Unit file">
                          <StatusPill semantic={unitFileState(data.unit_file_state)} size="sm" token={data.unit_file_state} />
                        </KeyValue>
                        <KeyValue label="Preset"><Value value={data.unit_file_preset} mono /></KeyValue>
                        <KeyValue label="Unit type"><Value value={data.unit_type} mono /></KeyValue>
                        <KeyValue label="Transient">
                          <Value value={data.transient === null ? null : data.transient ? 'yes' : 'no'} mono />
                        </KeyValue>
                        <KeyValue label="Invocation id">
                          <Value value={data.invocation_id} mono reason="no invocation ID reported" />
                        </KeyValue>
                        <KeyValue label="Fragment path"><Value value={data.fragment_path} mono /></KeyValue>
                        <KeyValue label="Current job">
                          <Value value={data.current_job?.id} mono reason="no job is queued for this unit" />
                        </KeyValue>
                      </KeyValueList>

                      {data.drop_in_paths && data.drop_in_paths.length > 0 ? (
                        <div className={styles.dropins}>
                          <div className="label">Drop-ins</div>
                          <ul className={styles.dropinList}>
                            {data.drop_in_paths.map((path) => (
                              <li key={path}><Tag title={path}>{path}</Tag></li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </PlateBody>
                  </Plate>
                }
                side={<>
                  <ObservationPlate data={data} />
                  {data.service ? <ServiceDiagnosis service={data.service} /> : null}
                </>}
              />
            ),
          },
          {
            id: 'lifecycle',
            label: 'Lifecycle',
            render: () => (
              <ObjectColumns main={<LifecyclePanel unit={data} capability={capability} intent={intent} />} />
            ),
          },
          {
            id: 'timeline',
            label: 'Timeline',
            hidden: data.unit_type !== 'service',
            render: () => (
              <ObjectColumns
                main={<ServiceTimeline unit={data} list={list} refreshing={meta.refreshing} />}
                side={<ObservationPlate data={data} />}
              />
            ),
          },
          {
            id: 'journal',
            label: 'Journal',
            hidden: data.unit_type !== 'service' || !data.service,
            render: () => <ObjectColumns main={<ServiceJournal key={`${data.object_id}:${data.canonical_id}`} objectId={data.object_id} canonicalId={data.canonical_id} />} />,
          },
          {
            id: 'relationships',
            label: 'Relationships',
            count: data.relationships.length + (data.incoming_references?.references.length ?? 0),
            render: () => (
              <ObjectColumns
                main={
                  <>
                  <Plate>
                    <PlateHead
                      title="References from this unit"
                      level={3}
                      meta="declared source → target relations"
                    />
                    <PlateBody>
                      <label className={styles.filterRow}>
                        <span className="visually-hidden">Filter relationships</span>
                        <input
                          type="search"
                          className={styles.input}
                          value={relationFilter}
                          onChange={(event) => setRelationFilter(event.target.value)}
                          placeholder="Filter both directions by kind or unit…"
                        />
                      </label>
                      <RelationshipTable relationships={data.relationships} filter={relationFilter}
                        timerPath={data.unit_type !== 'timer' ? undefined : match.target ? targetPath(data, match.target) : null} />
                      <p className={styles.agentNote}>Stored observations, not an action effect graph or proof of safety.</p>
                    </PlateBody>
                  </Plate>
                  <Plate>
                    <PlateHead title="Referenced by" level={3} meta="source unit → this unit · original relation kind" />
                    <PlateBody>
                      <IncomingReferences context={data.incoming_references} filter={relationFilter} />
                    </PlateBody>
                  </Plate>
                  </>
                }
                side={<ObservationPlate data={data} />}
              />
            ),
          },
          {
            // Assembled from the unit's type: a service has no socket facts, and a Socket tab
            // sitting there empty would suggest the manager withheld them.
            id: 'socket',
            label: 'Socket',
            hidden: !data.socket,
            render: () => (
              <ObjectColumns
                main={
                  data.socket ? (
                    <Plate>
                      <PlateHead
                        title="Socket"
                        level={3}
                        meta="what this socket listens on, and what it has accepted"
                      />
                      <PlateBody>
                        <KeyValueList columns="auto">
                          <KeyValue label="Accepts connections">
                            <Value
                              value={data.socket.accept === null ? null : data.socket.accept ? 'yes' : 'no'}
                              mono
                            />
                          </KeyValue>
                          <KeyValue label="Accepted"><Value value={data.socket.accepted} mono /></KeyValue>
                          <KeyValue label="Connections"><Value value={data.socket.connections} mono /></KeyValue>
                          <KeyValue label="Refused"><Value value={data.socket.refused} mono /></KeyValue>
                          <KeyValue label="Result"><Value value={data.socket.result} mono /></KeyValue>
                        </KeyValueList>
                        {data.socket.listen && data.socket.listen.length > 0 ? (
                          <div className={styles.listen}>
                            <div className="label">Listening</div>
                            <ul className={styles.listenList}>
                              {data.socket.listen.map((entry, index) => (
                                <li key={`${entry.kind}-${entry.address}-${index}`}>
                                  <Tag title={`${entry.kind} ${entry.address}`}>
                                    {entry.kind} {entry.address}
                                  </Tag>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </PlateBody>
                    </Plate>
                  ) : null
                }
              />
            ),
          },
          {
            id: 'service',
            label: 'Service facts',
            hidden: !data.service,
            render: () => (
              <ObjectColumns
                main={
                  data.service ? (
                    <ServiceFacts service={data.service} />
                  ) : null
                }
              />
            ),
          },
          {
            // Present only where the backend proved this unit contains LocalPlane's own
            // agent. It carries the warn dot because an operator reading any other tab of
            // this unit needs to know before they act on it.
            id: 'agent',
            label: 'This unit runs the agent',
            hidden: !data.agent_process_containment,
            warn: Boolean(data.agent_process_containment),
            render: () => (
              <ObjectColumns
                main={
                  data.agent_process_containment ? (
                    <Plate tone="attention">
                      <PlateHead
                        title="LocalPlane's own agent"
                        level={3}
                        meta="this unit contains the process observing this host"
                      />
                      <PlateBody>
                        <KeyValueList>
                          <KeyValue label="Status">
                            <Value value={data.agent_process_containment.status} mono />
                          </KeyValue>
                          <KeyValue label="Method">
                            <Value value={data.agent_process_containment.method} mono />
                          </KeyValue>
                          <KeyValue label="Cgroup">
                            <Value value={data.agent_process_containment.cgroup} mono />
                          </KeyValue>
                          <KeyValue label="Invocation">
                            <Value value={data.agent_process_containment.invocation_id} mono />
                          </KeyValue>
                        </KeyValueList>
                        <Gaps items={data.agent_process_containment.gaps} label="Correlation gaps" />
                        <p className={styles.agentNote}>
                          Stopping this unit would stop the agent that observes this host. That is
                          why the backend correlates it, and why a lifecycle action against it would
                          be protected.
                        </p>
                      </PlateBody>
                    </Plate>
                  ) : null
                }
              />
            ),
          },
          {
            id: 'timestamps',
            label: 'Timestamps',
            render: () => (
              <ObjectColumns
                main={
                  <Plate>
                    <PlateHead title="Timestamps" level={3} meta="as the manager reports them" />
                    <PlateBody>
                      <KeyValueList columns="auto">
                        {Object.entries(data.timestamps).map(([key, value]) => (
                          <KeyValue key={key} label={<span className="mono">{key}</span>}>
                            <Value
                              value={timestampText(value, key.endsWith('_monotonic'))}
                              reason={value === 0
                                ? 'Zero timestamp: this event may have never happened'
                                : 'No usable timestamp recorded'}
                            />
                          </KeyValue>
                        ))}
                      </KeyValueList>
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
                { label: 'system', to: '/system' },
                { label: data.unit_type, to: `/system?type=${data.unit_type}` },
                { label: data.canonical_id, mono: true },
              ]}
              observedAt={meta.fetchedAt}
            />

            <ObjectWorkspace
              objectId={data.object_id}
              name={data.canonical_id}
              kind={data.unit_type}
              mark={healthOf(data.health?.state)}
              observedAt={meta.fetchedAt}
              actions={origin && <Link to={`/system/${encodeURIComponent(origin.object_id)}?tab=timer`}>Back to timer</Link>}
              tone={data.agent_process_containment ? 'attention' : undefined}
              headline={[data.description, unitNote(data)].filter(Boolean).join(' · ') || undefined}
              path={[
                { label: 'system', to: '/system' },
                { label: data.unit_type, to: `/system?type=${data.unit_type}` },
                { label: data.canonical_id },
              ]}
              chips={
                <>
                  <StatusPill semantic={unitActiveState(data.active_state)} size="sm" token={data.active_state} />
                  <StatusPill semantic={unitLoadState(data.load_state)} size="sm" />
                  <StatusPill semantic={healthOf(data.health?.state)} size="sm" />
                </>
              }
              contextFact={<span className="mono">{data.sub_state}</span>}
              tabs={tabs}
            />
          </>
        );
      }}
    </ResourceView>
  );
}

/** Service execution evidence is context, not a replacement for state, health, or freshness. */
function ServiceDiagnosis({ service }: { service: import('@/api/types').SystemdServiceFacts }): JSX.Element {
  const [params] = useSearchParams();
  const timeline = new URLSearchParams(params);
  timeline.set('tab', 'timeline');
  const outcome = executionOutcome(service);
  const restarts = automaticRestartCount(service.n_restarts);
  return (
    <Plate>
      <PlateHead title="Execution diagnosis" level={3} meta="manager-reported service evidence" />
      <PlateBody>
        <KeyValueList columns="auto">
          <KeyValue label="Manager result"><Value value={service.result} mono reason="the manager did not report a service result" /></KeyValue>
          <KeyValue label="Main execution"><Value value={outcome} reason="the manager did not report a main execution outcome" /></KeyValue>
          <KeyValue label="Automatic restarts"><Value value={restarts} reason="the manager did not report its automatic-restart counter" /></KeyValue>
          <KeyValue label="Restart policy"><Value value={service.restart} mono reason="the manager did not report a restart policy" /></KeyValue>
          <KeyValue label="Restart delay"><Value value={formatSystemdDuration(service.restart_usec)} reason="the manager did not report a restart delay" /></KeyValue>
        </KeyValueList>
        <p className={styles.agentNote}>
          Active state, health, and observation freshness remain separate above and alongside this evidence.
          Restart count is the manager&apos;s reported counter, not a rate or time-window history.
        </p>
        <Link to={`?${timeline}`}>Trace execution timeline</Link>
      </PlateBody>
    </Plate>
  );
}

function ServiceFacts({ service }: { service: import('@/api/types').SystemdServiceFacts }): JSX.Element {
  return (
    <Plate>
      <PlateHead title="Service facts" level={3} meta="readable context and raw manager values" />
      <PlateBody>
        <KeyValueList columns="auto">
          <KeyValue label="Service type"><Value value={service.type} mono /></KeyValue>
          <KeyValue label="Main process ID"><Value value={service.main_pid} mono /></KeyValue>
          <KeyValue label="Control process ID"><Value value={service.control_pid} mono /></KeyValue>
          <KeyValue label="Main execution process ID"><Value value={service.exec_main_pid} mono /></KeyValue>
          <KeyValue label="Main execution started (monotonic µs)">
            <Value value={service.exec_main_start_timestamp_monotonic} mono reason="the manager did not report a main execution start" />
          </KeyValue>
        </KeyValueList>
        <details className={styles.rawFacts}>
          <summary>Raw manager facts</summary>
          <KeyValueList columns="auto">
            {Object.entries(service).map(([key, value]) => (
              <KeyValue key={key} label={<span className="mono">{key}</span>}>
                <Value value={value === null || value === undefined ? null : String(value)} mono />
              </KeyValue>
            ))}
          </KeyValueList>
        </details>
      </PlateBody>
    </Plate>
  );
}

/** Observation is context for whatever tab is open, so it sits beside the body. */
function ObservationPlate({ data }: { data: import('@/api/types').SystemdUnit }): JSX.Element {
  return (
    <Plate>
      <PlateHead title="Observation" level={3} meta="latest unit detail · outgoing reference evidence" />
      <PlateBody>
        {data.observation ? (
          <>
          <KeyValueList>
            <KeyValue label="Freshness">
              <StatusPill semantic={freshnessOf(data.observation.freshness === 'never_observed'
                ? null : data.observation.freshness)} size="sm" />
            </KeyValue>
            <KeyValue label="Provider" hint={data.observation.provider_version}>
              <Value value={data.observation.provider} mono />
            </KeyValue>
            <KeyValue label="Method"><Value value={data.observation.method} mono /></KeyValue>
            <KeyValue label="Fidelity"><Value value={data.observation.fidelity} mono /></KeyValue>
            <KeyValue label="Observed at">
              <Value value={data.observation.freshness === 'never_observed' ? null : formatTimestamp(data.observation.observed_at)} />
            </KeyValue>
            <KeyValue label="In latest sweep">
              <Value
                value={
                  data.observed_in_latest_sweep === null
                    ? null
                    : data.observed_in_latest_sweep ? 'yes' : 'no'
                }
              />
            </KeyValue>
          </KeyValueList>
          <Gaps items={data.observation.gaps} label="Observation gaps" />
          </>
        ) : (
          <Empty title="Observation unavailable" explanation="The source and freshness of this unit record are unknown." />
        )}
      </PlateBody>
    </Plate>
  );
}

function IncomingReferences({ context, filter }: {
  context: import('@/api/types').SystemdUnit['incoming_references'];
  filter: string;
}): JSX.Element {
  if (!context) return <Empty title="Incoming references unavailable" explanation="No inventory projection was supplied; dependents are unknown." />;
  const sweep = context.last_inventory_sweep;
  const needle = filter.trim().toLowerCase();
  const rows = context.references.filter((row) =>
    [row.source_canonical_id, row.relationship.kind, row.relationship.group].some((value) => value.toLowerCase().includes(needle)),
  );
  return <>
    <p className={styles.agentNote}>
      Latest loaded-unit inventory snapshot only; outgoing detail may be newer. Unloaded units,
      unresolved targets and unreported relationship properties are not covered. Even an ok
      inventory is not a complete dependency graph. No matches does not prove no dependents.
    </p>
    <KeyValueList columns="auto">
      <KeyValue label="Inventory status"><Value value={sweep?.status} reason="no inventory sweep recorded" mono /></KeyValue>
      <KeyValue label="Inventory freshness"><StatusPill semantic={freshnessOf(context.inventory_freshness)} size="sm" /></KeyValue>
      <KeyValue label="Inventory completed"><Value value={formatTimestamp(sweep?.completed_at)} /></KeyValue>
      <KeyValue label="Observed units"><Value value={sweep?.object_count} /></KeyValue>
    </KeyValueList>
    <Gaps items={sweep?.issues.map((issue) => `${issue.source}: ${issue.code} — ${issue.message}`) ?? []} label="Inventory issues" />
    {context.excluded_ambiguous_count > 0 ? <p role="note">{context.excluded_ambiguous_count} candidate references excluded: conflicting alias ownership in this snapshot.</p> : null}
    <div className={styles.relationScroll}>
      <DataTable
        caption="Incoming unit references"
        rows={rows}
        rowKey={(row) => `${row.source_object_id}:${row.relationship.kind}:${row.relationship.target_unit}`}
        emptyState={<Empty title={needle ? 'No incoming reference matches' : 'No stored incoming references'} explanation="Only resolved references in this inventory snapshot can be shown. Dependents outside this evidence remain unknown." />}
        columns={[
          { key: 'source', header: 'Source unit', render: (row) => <Link className="mono" to={`/system/${encodeURIComponent(row.source_object_id)}?tab=relationships`}>{row.source_canonical_id}</Link> },
          { key: 'kind', header: 'Relation to this unit', render: (row) => <span className="mono">{row.relationship.kind}</span> },
          { key: 'group', header: 'Group', render: (row) => <Value value={row.relationship.group} mono /> },
          { key: 'evidence', header: 'Source observation', render: (row) => <>
            <StatusPill semantic={freshnessOf(row.source_observation?.freshness)} size="sm" />
            <div><Value value={formatTimestamp(row.source_observation?.observed_at)} /></div>
            <div><Value value={row.source_observation?.fidelity} mono /></div>
            <Gaps items={row.source_observation?.gaps ?? []} label="Source gaps" />
            <details><summary>Evidence</summary><KeyValueList>
              <KeyValue label="Provider"><Value value={row.source_observation?.provider} mono /></KeyValue>
              <KeyValue label="Method"><Value value={row.source_observation?.method} mono /></KeyValue>
              <KeyValue label="Observation"><Value value={row.source_observation?.observation_id} mono /></KeyValue>
              <KeyValue label="Sweep"><Value value={row.source_observation?.sweep_id} mono /></KeyValue>
              <KeyValue label="Declared target"><Value value={row.relationship.target_unit} mono /></KeyValue>
              <KeyValue label="Relation source"><Value value={row.relationship.source} mono /></KeyValue>
            </KeyValueList></details>
          </> },
        ]}
      />
    </div>
  </>;
}

function RelationshipTable({
  relationships,
  filter,
  timerPath,
}: {
  relationships: import('@/api/types').SystemdRelationship[];
  filter: string;
  timerPath: string | null | undefined;
}): JSX.Element {
  const needle = filter.trim().toLowerCase();
  const rows = useMemo(
    () =>
      relationships.filter(
        (relation) =>
          !needle ||
          relation.kind.toLowerCase().includes(needle) ||
          relation.group.toLowerCase().includes(needle) ||
          relation.target_unit.toLowerCase().includes(needle),
      ),
    [relationships, needle],
  );

  return (
    <div className={styles.relationScroll}>
      <DataTable
        caption="Unit relationships"
        rows={rows}
        rowKey={(row) => `${row.kind}:${row.target_unit}`}
        emptyState={
          <Empty
            title={needle ? 'No relationship matches' : 'No stored outgoing references'}
            explanation={
              needle
                ? 'No declared relationship matches this filter.'
                : 'No outgoing references in this stored observation. Missing or partial evidence does not prove absence.'
            }
          />
        }
        columns={[
          {
            key: 'kind',
            header: 'Relation',
            render: (row) => <span className="mono">{row.kind}</span>,
          },
          {
            key: 'group',
            header: 'Group',
            render: (row) => <Value value={row.group} mono />,
          },
          {
            key: 'target',
            header: 'Target unit',
            render: (row) => {
              const path = row.kind === 'Triggers' && timerPath !== undefined
                ? timerPath
                : row.target_object_id && `/system/${encodeURIComponent(row.target_object_id)}`;
              return path ? (
                <Link to={path} className="mono">
                  {row.canonical_target ?? row.target_unit}
                </Link>
              ) : (
                <span className="mono">{row.canonical_target ?? row.target_unit}</span>
              );
            },
          },
          {
            key: 'resolution',
            header: 'Resolution',
            render: (row) => (
              <StatusPill semantic={relationResolution(row.resolution)} size="sm" />
            ),
          },
          {
            key: 'estate',
            header: 'In estate',
            render: (row) => (
              <Value
                value={row.estate_state}
                mono
                reason="this target is outside the observed estate"
              />
            ),
          },
        ]}
      />
    </div>
  );
}

/**
 * How a declared relationship was resolved against the observed estate.
 *
 * `referenced` is not a failure — a unit may legitimately name a target systemd has not
 * loaded — so it reads neutral rather than as a warning.
 */
function relationResolution(token: string): import('@/domain/vocabulary').Semantic {
  switch (token) {
    case 'resolved':
      return {
        tone: 'good',
        label: 'resolved',
        description: 'The target was matched to a unit in the observed estate.',
      };
    case 'referenced':
      return {
        tone: 'neutral',
        label: 'referenced',
        description:
          'The unit names this target, and it was not matched to an observed unit. Not a failure — systemd need not have loaded it.',
      };
    case 'external':
      return {
        tone: 'neutral',
        label: 'external',
        description: 'The target lies outside the estate LocalPlane observes.',
      };
    default:
      return {
        tone: 'unknown',
        label: token,
        description: 'This build does not recognise this resolution value.',
      };
  }
}
