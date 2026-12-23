/**
 * One interface, in the shared object workspace.
 *
 * Seven independent reads, each with its own state, because they fail independently:
 * provenance can be unavailable while the interface itself reads fine, and an operator is
 * better served by three good panels and one honest error than by a page that refuses to
 * render.
 *
 * The tab strip is assembled from what this interface *is*. A
 * Traffic tab exists only where the kernel supplied counters; it is not rendered empty and
 * it is not rendered disabled. The safety tabs (intent and drift, protection) are always
 * present, because "nothing is retained" and "protection unknown" are answers an operator
 * must be able to reach, not absences to be assembled away.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { NetworkInterface, ReconciliationResult } from '@/api/types';
import { optional, useResource, type Resource } from '@/hooks/useResource';
import { Plate, PlateBody, PlateFoot, PlateHead, PlateSection } from '@/components/primitives/Plate';
import { Comparator } from '@/components/semantic/Comparator';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { DataTable } from '@/components/primitives/DataTable';
import { StatusPill } from '@/components/semantic/StatusPill';
import { ConfidenceLadder, ManagementChip, ReconciliationChip } from '@/components/semantic/SemanticGlyph';
import { Value } from '@/components/semantic/UnknownValue';
import { Conclusion, Disclosure, Gaps, RawEvidence } from '@/components/semantic/Evidence';
import { ResourceView } from '@/components/states/ResourceView';
import { Empty } from '@/components/states/SurfaceState';
import { ObjectWorkspace, ObjectColumns, type ObjectTab } from '@/components/object/ObjectWorkspace';
import { ObjectRelationships } from '@/components/object/ObjectRelationships';
import { ProtectionPanel } from '@/components/semantic/ProtectionPanel';
import { IntentPanel } from '@/components/semantic/IntentPanel';
import { ScopeBar } from '@/components/layout/ScopeBar';
import {
  fidelity as fidelityOf,
  freshness as freshnessOf,
  health as healthOf,
  ownershipState,
  protection as protectionOf,
  sourceStatus,
} from '@/domain/vocabulary';
import { addressLifetimeState, formatAddressLifetime, formatBytes, formatCount, formatTimestamp, formatTypedValue } from '@/domain/format';
import { inventoryMembership } from '@/domain/inventory';
import { ConnectivityWorkspace } from './ConnectivityWorkspace';
import { InterfaceControls } from './InterfaceControls';
import { accessLost, useConnectivity, type ConnectivityController } from './useConnectivity';
import { ConfigureWorkspace, InterfaceTabLink } from './ConfigureWorkspace';
import { RadioWorkspace } from './RadioWorkspace';
import { exact } from './trafficPair';
import { TrafficChart, type ChartView } from './TrafficChart';
import { useTrafficHistory } from './trafficHistory';
import { useRadio } from './useRadio';
import styles from './InterfaceDetail.module.css';

export function InterfaceDetail(): JSX.Element {
  const { objectId = '' } = useParams();
  const connectivity = useConnectivity(objectId);

  const { resource: iface } = useResource(
    `interface:${objectId}`,
    useCallback((signal) => endpoints.interfaceDetail(objectId, { signal }), [objectId]),
  );
  const { resource: protection } = useResource(
    `interface-protection:${objectId}`,
    useCallback((signal) => endpoints.interfaceProtection(objectId, { signal }), [objectId]),
  );
  const { resource: provenance } = useResource(
    `interface-provenance:${objectId}`,
    useCallback((signal) => endpoints.interfaceProvenance(objectId, { signal }), [objectId]),
  );
  const { resource: evidence } = useResource(
    `interface-evidence:${objectId}`,
    useCallback((signal) => endpoints.interfaceEvidence(objectId, { signal }), [objectId]),
  );
  // An observed object has no intent, and the backend answers 404 for it. That is the
  // absence of a thing rather than a broken read, so it is treated as an optional resource.
  const { resource: intent } = useResource(
    `interface-intent:${objectId}`,
    useCallback((signal) => endpoints.interfaceIntent(objectId, { signal }), [objectId]),
  );
  const { resource: reconciliation } = useResource(
    `interface-reconciliation:${objectId}`,
    useCallback((signal) => endpoints.interfaceReconciliation(objectId, { signal }), [objectId]),
  );
  const { resource: intentHistory } = useResource(
    `interface-intent-history:${objectId}`,
    useCallback((signal) => endpoints.interfaceIntentHistory(objectId, { signal }), [objectId]),
  );
  const { resource: interfaces } = useResource(
    'interfaces',
    useCallback((signal) => endpoints.interfaces({ signal }), []),
  );
  const { resource: containers } = useResource(
    'containers',
    useCallback((signal) => endpoints.containers({ signal }), []),
  );
  const { resource: managementPath } = useResource(
    'management-path',
    useCallback((signal) => endpoints.managementPath({ signal }), []),
  );
  const denied = [iface, managementPath, protection, provenance, evidence, intent, reconciliation, intentHistory, interfaces]
    .some(read => read.status === 'failed' && accessLost(read.error));
  const rejectProfile = useProfileBoundary(connectivity, denied);
  const [params] = useSearchParams();
  const [chart, setChart] = useState<ChartView>({});
  const selected = iface.status === 'success' && iface.data.object_id === objectId ? iface.data : null;
  const matches = interfaces.status === 'success' ? interfaces.data.interfaces.filter(row => row.object_id === objectId) : [];
  const host = !denied && interfaces.status === 'success' && matches.length === 1 ? interfaces.data.host_id : undefined;
  const observedHost = selected && selected.observation?.observation_id === matches[0]?.observation?.observation_id
    ? host : undefined;
  const radio = useRadio(objectId, observedHost);
  const history = useTrafficHistory(selected?.statistics ? host : undefined, params.get('tab') === 'traffic');
  const workspace = useRef<HTMLDivElement>(null);
  const tab = params.get('tab');
  const entered = useRef<{ objectId: string; tab: string | null }>();
  useLayoutEffect(() => {
    if (!selected || (entered.current?.objectId === objectId && entered.current.tab === tab)) return;
    entered.current = { objectId, tab };
    // Panel links and Back can remove the focused control. Respect focus moved
    // elsewhere during the read and leave ordinary evidence updates alone.
    const active = document.activeElement;
    const tabs = workspace.current?.querySelector('[role="tablist"]');
    if (active === document.body || tabs?.contains(active)) {
      tabs?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
    }
  }, [objectId, selected, tab]);

  return (
    <ResourceView resource={iface} what="interface" loadingLabel="Reading interface…">
      {(data, meta) => {
        if (data.object_id !== objectId) return <p role="alert">Interface identity does not match this address.</p>;
        // The protection verdict decides whether the tab is flagged and whether the head
        // carries it. It is read here rather than only inside the panel because a guarded
        // object must say so before an operator opens anything.
        const guarded = protection.status === 'success' ? protection.data : null;

        const tabs: ObjectTab[] = [
          {
            id: 'overview',
            label: 'Overview',
            render: () => (
              <div className={styles.overview}>
                <OverviewSummary data={data} resource={reconciliation} />
                <Plate>
                  <PlateHead title="Link" level={3} meta="kernel observation" asOf={observedTime(data)} />
                  <PlateBody>
                    <KeyValueList>
                      <KeyValue label="Operstate"><Value value={data.link?.operstate} mono /></KeyValue>
                      <KeyValue label="Admin up">
                        <Value value={typeof data.link?.admin_up === 'boolean' ? data.link.admin_up ? 'up' : 'down' : null} mono />
                      </KeyValue>
                      <KeyValue label="Carrier">
                        <Value value={typeof data.link?.carrier === 'boolean' ? data.link.carrier ? 'yes' : 'no' : null} mono />
                      </KeyValue>
                      <KeyValue label="MTU"><Value value={data.link?.mtu} mono /> · <InterfaceTabLink tab="intent">MTU controls</InterfaceTabLink></KeyValue>
                      <KeyValue label="MAC"><Value value={data.link?.mac_address} mono /></KeyValue>
                      <KeyValue label="Speed" hint={typeof data.link?.speed_mbps === 'number' ? 'Mbps' : undefined}>
                        <Value value={data.link?.speed_mbps} mono />
                      </KeyValue>
                      <KeyValue label="Duplex"><Value value={data.link?.duplex} mono /></KeyValue>
                      <KeyValue label="Link kind"><Value value={data.link?.link_kind} mono /></KeyValue>
                      <KeyValue label="ifindex"><Value value={data.link?.ifindex} mono /></KeyValue>
                      <KeyValue label="Master"><Value value={data.link?.master} mono /></KeyValue>
                    </KeyValueList>
                  </PlateBody>
                  <PlateFoot source={data.observation ? `${data.observation.provider} · ${data.observation.method}` : 'Unknown'} />
                </Plate>
                <Plate>
                  <PlateHead title="Counters" level={3} meta="cumulative" asOf={observedTime(data)} />
                  <PlateBody><Counters data={data} /></PlateBody>
                  <PlateFoot>
                    {data.statistics ? <>Totals can reset. Start times are unknown. <InterfaceTabLink tab="traffic">Traffic</InterfaceTabLink></> : 'No counter source reported.'}
                  </PlateFoot>
                </Plate>
                <Plate>
                  <PlateHead title="Identity" level={3} />
                  <PlateBody>
                    <KeyValueList>
                      <KeyValue label="Object id"><Value value={data.object_id} mono /></KeyValue>
                      <KeyValue label="Kind"><Value value={data.interface_kind} mono /></KeyValue>
                      <KeyValue label="Identity basis" hint={data.identity.confidence}>
                        <span className={styles.confidenceRow}>
                          <Value value={data.identity.basis} mono />
                          <ConfidenceLadder level={data.identity.confidence} />
                        </span>
                      </KeyValue>
                      <KeyValue label="Identity value"><Value value={data.identity.value} mono /></KeyValue>
                      <KeyValue label="First seen"><Value value={formatTimestamp(data.first_seen_at)} /></KeyValue>
                      <KeyValue label="Last seen"><Value value={formatTimestamp(data.last_seen_at)} /></KeyValue>
                    </KeyValueList>
                  </PlateBody>
                </Plate>
                <ObservationPlate data={data} />
              </div>
            ),
          },
          {
            id: 'configure',
            label: 'Configure',
            render: () => <ConfigureWorkspace controller={connectivity} iface={data} denied={denied}
              refreshing={meta.refreshing} rejectProfile={rejectProfile} />,
          },
          {
            id: 'radio',
            label: data.interface_kind === 'wwan' ? 'Modem' : 'Wi-Fi',
            hidden: data.interface_kind !== 'wwan' && data.interface_kind !== 'wireless',
            render: () => observedHost ? <RadioWorkspace iface={data} radio={radio} />
              : denied ? <p role="alert">Network access lost. Reload after access is restored.</p>
              : <p role="status">Waiting for matching interface inventory. Re-read records if the interface changed.</p>,
          },
          {
            id: 'addressing',
            label: 'Addressing',
            count: data.addresses === null ? null : data.addresses.length,
            render: () => (
              <ObjectColumns
                main={
                  <Plate>
                    <PlateHead title="Addresses" level={3} />
                    {data.addresses === null ? (
                      <PlateBody>
                        <Empty
                          title="No address source was available"
                          explanation="This is not an interface with no addresses — it is an interface whose addresses were not read."
                        />
                      </PlateBody>
                    ) : (
                      <DataTable
                        caption="Addresses"
                        rows={data.addresses}
                        rowKey={(row) => `${row.family}-${row.address}-${row.prefix_length}`}
                        emptyState={
                          <PlateBody>
                            <Empty
                              title="No addresses"
                              explanation="No addresses were reported in this stored observation. This does not establish current absence."
                            />
                          </PlateBody>
                        }
                        columns={[
                          { key: 'family', header: 'Family', render: (r) => <span className="mono">{r.family}</span> },
                          {
                            key: 'address',
                            header: 'Address',
                            render: (r) => <span className="mono">{r.address}/{r.prefix_length}</span>,
                          },
                          { key: 'scope', header: 'Scope', render: (r) => <Value value={r.scope} mono /> },
                          {
                            key: 'dynamic',
                            header: 'Dynamic',
                            render: (r) => (
                              <Value value={r.dynamic === null ? null : r.dynamic ? 'yes' : 'no'} mono />
                            ),
                          },
                          {
                            key: 'valid',
                            header: 'Valid',
                            render: (r) => (
                              <LifetimeValue
                                state={addressLifetimeState(r.valid_lifetime_state, r.valid_lifetime_s)}
                                seconds={r.valid_lifetime_s}
                              />
                            ),
                          },
                          {
                            key: 'preferred',
                            header: 'Preferred',
                            render: (r) => (
                              <LifetimeValue
                                state={addressLifetimeState(r.preferred_lifetime_state, r.preferred_lifetime_s)}
                                seconds={r.preferred_lifetime_s}
                              />
                            ),
                          },
                        ]}
                      />
                    )}
                  </Plate>
                }
              />
            ),
          },
          {
            id: 'connectivity',
            label: 'Connectivity',
            render: () => <ConnectivityWorkspace controller={connectivity} iface={data} managementPath={managementPath}
              protection={protection} workspaceDenied={denied} />,
          },
          {
            id: 'intent',
            label: 'Intent and drift',
            warn: data.reconciliation === 'drifted',
            render: () => (
              <ObjectColumns
                main={
                  <>
                    <InterfaceControls key={objectId} iface={data} refreshing={meta.refreshing}
                      inventoryCurrent={!!observedHost && interfaces.status === 'success' && !interfaces.refreshing &&
                        interfaces.data.last_sweep?.freshness === 'current'}
                      intent={intent} history={intentHistory} managementPath={managementPath} />
                    <IntentPanel
                      object={data}
                      intent={optional(intent)}
                      reconciliation={optional(reconciliation)}
                      history={optional(intentHistory)}
                    />
                  </>
                }
              />
            ),
          },
          {
            id: 'protection',
            label: 'Protection',
            warn: guarded !== null && guarded.status !== 'clear',
            render: () => <ObjectColumns main={<ProtectionPanel resource={protection} />} />,
          },
          {
            id: 'provenance',
            label: 'Provenance',
            render: () => (
              <ObjectColumns
                main={
                  <Plate>
                    <PlateHead title="Provenance" level={3} meta="who made this, and who configures it" />
                    <PlateBody>
                      <ResourceView resource={provenance} what="provenance">
                        {(prov) => (
                          <>
                            <Conclusion
                              semantic={ownershipState(prov.state)}
                              token={prov.state}
                              why={prov.reason}
                            />

                            <PlateSection title="Claims">
                              {prov.claims.length === 0 ? (
                                <Empty title="No claim was made" explanation="No source attributed this object." />
                              ) : (
                                <KeyValueList>
                                  {prov.claims.map((claim) => (
                                    <KeyValue
                                      key={`${claim.relation}-${claim.owner.provider}`}
                                      label={claim.relation.replace(/_/g, ' ')}
                                    >
                                      <span className="mono">{claim.owner.provider}</span>
                                      {claim.owner.label ? (
                                        <span className={styles.ownerLabel}>{claim.owner.label}</span>
                                      ) : null}
                                      <ConfidenceLadder level={claim.confidence} />
                                      <span className={styles.confidenceWord}>{claim.confidence}</span>
                                    </KeyValue>
                                  ))}
                                </KeyValueList>
                              )}
                            </PlateSection>

                            <PlateSection title="Sources consulted">
                              <KeyValueList>
                                {prov.sources.map((source) => (
                                  <KeyValue
                                    key={source.source}
                                    label={<span className="mono">{source.source}</span>}
                                  >
                                    <span className={styles.sourceRow}>
                                      <StatusPill semantic={sourceStatus(source.status)} size="sm" />
                                      <span className={styles.outcome}>{source.outcome}</span>
                                      {source.gap ? <span className={styles.gapFlag}>left a gap</span> : null}
                                    </span>
                                  </KeyValue>
                                ))}
                              </KeyValueList>
                            </PlateSection>

                            <PlateSection title="Ordinary adoption policy">
                              <KeyValueList>
                                <KeyValue label="Eligible">
                                  {prov.adoption.eligible ? 'yes' : 'no'}
                                </KeyValue>
                                <KeyValue label="Reason">
                                  <Value value={prov.adoption.reason} mono />
                                </KeyValue>
                                {prov.adoption.blocked_by ? (
                                  <KeyValue label="Blocked by">
                                    <Value value={prov.adoption.blocked_by.provider} mono />
                                  </KeyValue>
                                ) : null}
                              </KeyValueList>
                              <Gaps items={prov.adoption.evidence_gaps ?? []} label="Evidence gaps" />
                            </PlateSection>
                          </>
                        )}
                      </ResourceView>
                    </PlateBody>
                  </Plate>
                }
              />
            ),
          },
          {
            // Assembled away, not rendered empty: an interface whose source supplied no
            // counters has no Traffic tab, and the Overview does not pretend otherwise.
            id: 'traffic',
            label: 'Traffic',
            hidden: !data.statistics,
            render: () => (
              <>
                {host && <TrafficChart detail list={{ host_id: host, interfaces: [data] }}
                  historyRead={history} view={chart} change={setChart} />}
                <Plate>
                  <PlateHead title="Counters" level={3} meta="Cumulative totals can reset. Start times are unknown."
                    asOf={observedTime(data)} />
                  <Counters data={data} />
                  <PlateFoot>
                    {!host && (interfaces.status === 'loading' ? 'Reading inventory…' : 'History unavailable for this selection.')}
                    <Link to="/network?view=traffic">Compare interfaces ›</Link>
                  </PlateFoot>
                </Plate>
              </>
            ),
          },
          {
            id: 'relationships',
            label: 'Relationships',
            render: () => (
              <ObjectColumns
                main={
                  <ObjectRelationships
                    subject={data}
                    interfaces={interfaces}
                    containers={containers}
                    managementPath={managementPath}
                  />
                }
              />
            ),
          },
          {
            id: 'evidence',
            label: 'Evidence',
            render: () => (
              <ObjectColumns
                main={
                  <Plate>
                    <PlateHead title="Raw evidence" level={3} meta="what the provider returned" />
                    <PlateBody>
                      <ResourceView resource={evidence} what="evidence">
                        {(ev) => (
                          <>
                            <p className={styles.rawNote}>
                              A developer view. The panels on the other tabs are the
                              authoritative reading of this.
                            </p>
                            <Disclosure summary="Raw evidence">
                              <RawEvidence value={ev.evidence} />
                            </Disclosure>
                          </>
                        )}
                      </ResourceView>
                    </PlateBody>
                  </Plate>
                }
                side={<ObservationPlate data={data} />}
              />
            ),
          },
        ];

        return (
          <div ref={workspace} className={styles.workspace}>
            <ScopeBar
              crumbs={[
                { label: 'network', to: '/network' },
                { label: data.interface_kind },
                { label: data.name, mono: true },
              ]}
              observedAt={meta.fetchedAt}
            />

            <ObjectWorkspace
              objectId={data.object_id}
              name={data.name}
              kind={data.interface_kind}
              mark={healthOf(data.health?.state)}
              observedAt={meta.fetchedAt}
              tone={data.reconciliation === 'drifted' ? 'attention' : undefined}
              headline={data.management.state === 'managed' ? 'Managed · compare observed and intended settings.'
                : 'No intended state is retained.'}
              path={[
                { label: 'network', to: '/network' },
                { prefix: data.interface_kind, label: data.name },
              ]}
              chips={
                <>
                  {/* The head carries the mark twice — standalone before the name, and
                      inside the health chip. Not three times: the pill draws its own. */}
                  <StatusPill semantic={healthOf(data.health?.state)} size="sm" token={data.health?.reason} />
                  <StatusPill semantic={inventoryMembership(data.observed_in_latest_sweep)} size="sm" />
                  <StatusPill semantic={freshnessOf(data.observation?.freshness ?? 'never_observed')} size="sm" />
                  <ManagementChip state={data.management.state} />
                  <ReconciliationChip state={data.reconciliation} />
                  {guarded ? (
                    <StatusPill semantic={protectionOf(guarded.status)} size="sm" token={guarded.status} />
                  ) : null}
                </>
              }
              contextFact={
                data.link?.mtu === null || data.link?.mtu === undefined ? null : `mtu ${data.link.mtu}`
              }
              tabs={tabs}
            />
          </div>
        );
      }}
    </ResourceView>
  );
}

// The controller survives tab changes. Staleness affects one stored read; access
// loss invalidates the selection until a read started after that refusal succeeds.
function useProfileBoundary({ state, update }: ConnectivityController, denied: boolean) {
  const { snapshot, readAt, reading, objectId, pending, result } = state;
  const selection = useMemo(() => ({ objectId }), [objectId]);
  const [refusal, setRefusal] = useState<{ selection: typeof selection; readAt: Date | null; reason: 'denied' | 'stale' }>();
  const refusedRead = useRef<typeof selection | null>(null);
  useLayoutEffect(() => {
    const response = refusal?.selection === selection ? refusal : undefined;
    if (refusal) setRefusal(undefined);
    const refused = denied || response?.reason === 'denied' || refusedRead.current === selection;
    // Observe includes a subsequent stored GET. Keep the refusal through that
    // whole request, and through late DNS/TCP replies, but not passive routes.
    const outstanding = reading || (pending !== null && pending !== 'route');
    refusedRead.current = refused && outstanding ? selection : null;
    if (refused && (snapshot || (result && 'kind' in result))) {
      update({
        snapshot: null, readAt: null, readError: reading ? null : 'Access lost. Re-read stored evidence after access is restored.',
        result: null, actionError: null, dnsResults: [], destination: '', dnsName: '', tcpTarget: '', recordType: 'A',
        policyRefused: false,
      });
    } else if (response?.reason === 'stale' && response.readAt === readAt && snapshot?.profile_editor) {
      update({ snapshot: { ...snapshot, profile_editor: null,
        profile_blocker: 'Profile evidence changed or expired. Drafts and plans were discarded.' } });
    }
  }, [denied, selection, reading, pending, result, snapshot, readAt, refusal, update]);

  return (reason: 'stale' | 'denied') => {
    setRefusal(previous => previous?.selection === selection && previous.reason === 'denied'
      ? previous : { selection, reason, readAt });
  };
}

function observedTime(data: NetworkInterface) {
  return data.observation?.freshness === 'never_observed' ? null : formatTimestamp(data.observation?.observed_at);
}

function OverviewSummary({ data, resource }: { data: NetworkInterface; resource: Resource<ReconciliationResult> }) {
  const managed = data.management.state === 'managed';
  return <Plate tone={data.reconciliation === 'drifted' ? 'attention' : undefined}>
    <PlateHead title={managed ? 'Observed ↔ Intended' : 'Observed'} level={3}
      meta={managed ? 'controlled fields' : 'no retained intent'} asOf={observedTime(data)}>
      <InterfaceTabLink tab="configure">Configure</InterfaceTabLink>
    </PlateHead>
    {managed && <ResourceView resource={resource} what="interface comparison">
      {result => {
        const comparison = result.reconciliation;
        if (!comparison || result.object_id !== data.object_id || result.management.state !== 'managed'
          || !result.intent || !data.intent || result.intent.intent_id !== data.intent.intent_id || result.intent.version !== data.intent.version
          || comparison.state !== data.reconciliation || comparison.observation?.observation_id !== data.observation?.observation_id
          || comparison.observation?.sweep_id !== data.observation?.sweep_id) {
          return <PlateBody>Comparison unavailable for this observation and intent. Refresh stored records.</PlateBody>;
        }
        return <>
          {comparison.fields.length ? <Comparator source={`v${result.intent.version}`} rows={comparison.fields.map(row => {
            const comparable = data.observation?.freshness === 'current' && data.observed_in_latest_sweep === true
              && !!comparison.observation && row.observed !== null && row.observed !== undefined;
            return {
              field: row.field,
              observed: <Value value={formatTypedValue(row.observed)} mono />,
              intended: formatTypedValue(row.intended),
              relation: !comparable ? 'na' : row.comparison === 'matches' ? 'eq' : row.comparison === 'differs' ? 'ne' : 'na',
              drift: comparable && row.comparison === 'differs',
            };
          })} /> : <PlateBody>No controlled fields reported.</PlateBody>}
          <PlateFoot source={comparison.reason} label="comparison">
            {formatTimestamp(comparison.as_of)} · <InterfaceTabLink tab="intent">Intent and drift</InterfaceTabLink>
          </PlateFoot>
        </>;
      }}
    </ResourceView>}
    <PlateBody tight>
      <KeyValueList>
        <KeyValue label="Addresses">
          <Value mono value={data.addresses?.map(a => `${a.address}/${a.prefix_length}`).join(', ')
            || (data.addresses ? 'None reported' : null)} />
        </KeyValue>
        <KeyValue label="Configured by">
          <Value mono value={data.ownership.configured_by?.owner.provider} />
        </KeyValue>
      </KeyValueList>
    </PlateBody>
  </Plate>;
}

function Counters({ data: { statistics: stats } }: { data: NetworkInterface }) {
  if (!stats) return <p className={styles.rawNote}>Counters unavailable for this observation.</p>;
  const rows = [
    { name: 'Bytes', rx: stats.rx_bytes, tx: stats.tx_bytes, format: formatBytes },
    { name: 'Packets', rx: stats.rx_packets, tx: stats.tx_packets, format: formatCount },
    { name: 'Errors', rx: stats.rx_errors, tx: stats.tx_errors, format: formatCount },
    { name: 'Dropped', rx: stats.rx_dropped, tx: stats.tx_dropped, format: formatCount },
  ];
  return <DataTable caption="Interface counters" rows={rows} rowKey={row => row.name} columns={[
    { key: 'name', header: 'Total', render: row => row.name },
    ...(['rx', 'tx'] as const).map(key => ({
      key, header: key.toUpperCase(), align: 'right' as const,
      render: (row: typeof rows[number]) => row[key] !== null && row[key] !== undefined && !exact(row[key])
        ? 'Not exact' : <Value value={row.format(row[key])} mono reason={`${key.toUpperCase()} ${row.name} unknown`} />,
    })),
  ]} />;
}

function LifetimeValue({
  state,
  seconds,
}: {
  state: 'unknown' | 'finite' | 'infinite';
  seconds: number | null;
}): JSX.Element {
  if (state === 'infinite') {
    return <span className={styles.forever}>forever</span>;
  }
  return (
    <span className={state === 'unknown' ? styles.unknownLifetime : 'mono'}>
      {formatAddressLifetime(state, seconds)}
    </span>
  );
}

/** Observation is context for whatever tab is open, so it is rendered beside more than one. */
function ObservationPlate({ data }: { data: NetworkInterface }): JSX.Element {
  return (
    <Plate>
      <PlateHead title="Observation" level={3} meta="source and fidelity" />
      <PlateBody>
        {data.observation ? (
          <>
            <KeyValueList>
              <KeyValue label="Freshness">
                <StatusPill
                  semantic={freshnessOf(data.observation.freshness)}
                  size="sm"
                  token={data.observation.freshness}
                />
              </KeyValue>
              <KeyValue label="Fidelity">
                <StatusPill
                  semantic={fidelityOf(data.observation.fidelity)}
                  size="sm"
                  token={data.observation.fidelity}
                />
              </KeyValue>
              <KeyValue label="Provider" hint={data.observation.provider_version}>
                <Value value={data.observation.provider} mono />
              </KeyValue>
              <KeyValue label="Method"><Value value={data.observation.method} mono /></KeyValue>
              <KeyValue label="Observed at">
                <Value value={formatTimestamp(data.observation.observed_at)} />
              </KeyValue>
              <KeyValue label="In latest sweep">
                <Value
                  value={
                    data.observed_in_latest_sweep === null
                      ? null
                      : data.observed_in_latest_sweep
                        ? 'yes'
                        : 'no'
                  }
                />
              </KeyValue>
            </KeyValueList>
            <Gaps items={data.observation.gaps} label="Fields the source did not supply" />
          </>
        ) : (
          <Empty
            title="Never observed"
            explanation="This object exists in LocalPlane's records but nothing has read it."
          />
        )}
      </PlateBody>
    </Plate>
  );
}
