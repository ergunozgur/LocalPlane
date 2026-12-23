/**
 * Settings.
 *
 * Browser preferences, effective policy and read-only installation diagnostics.
 *
 * The information architecture is what makes them additive: each area is a section on this
 * page or a sibling route, and per-user preferences already have a scope in
 * `PreferencesProvider`.
 */
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { HostRecord } from './HostRecord';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { AppearanceSelect } from '@/components/layout/AppearanceSelect';
import { PageHeader } from './PageHeader';
import styles from './Settings.module.css';
import { useViewer } from '@/identity/viewer';
import { endpoints } from '@/api/endpoints';
import type { Installation, InstallationBuild, InstallationMaintenance } from '@/api/types';
import { ApiError } from '@/api/client';

export function Settings(): JSX.Element {
  const [params] = useSearchParams();
  return params.has('trail') ? <HostRecord /> : <ConsoleSettings />;
}

function ConsoleSettings(): JSX.Element {
  const viewer = useViewer();
  return (
    <>
      <PageHeader
        title="Settings"
        annotation="Preferences here affect how this browser presents LocalPlane. None of them is consulted by any safety or domain judgement, and none of them is authority for anything."
      />

      <Plate>
        <PlateHead title="Appearance" level={3} meta="how this console looks" />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Theme" hint="stored in this browser">
              <AppearanceSelect />
            </KeyValue>
          </KeyValueList>
        </PlateBody>
      </Plate>

      <Plate style={{ marginTop: 14 }}>
        <PlateHead title="Data & state" level={3} meta="stored evidence · read-only" />
        <PlateBody>
          <Link to="?trail=host">Trace host record</Link>
          <p className={styles.notice}>Provider coverage, network interfaces, intent revisions and operational records.</p>
        </PlateBody>
      </Plate>

      {/* Console settings. These are real LocalPlane concepts — the confirmation
          policy is published in every plan, the guard window is a policy constant, and the
          observation interval governs freshness — but no settings endpoint exists, so each
          states what is in force and that it cannot be changed here. */}
      <Plate style={{ marginTop: 14 }}>
        <PlateHead
          title="Console settings"
          level={3}
          meta="what governs observation and writes on this host"
        />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Observation interval" hint="not configurable in this build">
              <span className={styles.deferred}>
                Observation is taken on request and at startup. Nothing polls, and there is no
                interval to set.
              </span>
            </KeyValue>
            <KeyValue label="Connection guard" hint="not configurable in this build">
              <span className={styles.deferred}>
                The guard window is a policy constant published in each plan, not a setting.
                There is no request field for it anywhere in the API.
              </span>
            </KeyValue>
            <KeyValue label="Confirmations" hint="not configurable in this build">
              <span className={styles.deferred}>
                Required for medium and high risk, for anything that can remove the management
                path, and for anything that cannot be undone. The policy in force is recorded
                on every plan.
              </span>
            </KeyValue>
          </KeyValueList>
          <p className="note" style={{ marginTop: 11, maxWidth: '80ch' }}>
            No settings endpoint exists in this build. These are stated so the policy in force
            is visible, not so it can be edited here.
          </p>
        </PlateBody>
      </Plate>

      <Plate style={{ marginTop: 14 }}>
        <PlateHead title="Identity" level={3} meta="who this session is attributed to" />
        <PlateBody>
          <KeyValueList>
            <KeyValue label="Viewer">{viewer.displayName}</KeyValue>
            <KeyValue label="User id" hint="this build has no user model">
              <span className="mono">{viewer.id ?? 'none'}</span>
            </KeyValue>
            <KeyValue label="Attribution">
              <span className="mono">{viewer.attribution}</span>
            </KeyValue>
          </KeyValueList>
          <p className="note" style={{ marginTop: 11, maxWidth: '80ch' }}>
            This browser crossed the authentication boundary, but LocalPlane has no user model.
            New confirmations record <span className="mono">authenticated_request</span> without
            inventing a person; historical records retain their original source. Nothing here grants or withholds permission: the backend
            refuses what must be refused whether or not this console draws a control.
          </p>
        </PlateBody>
      </Plate>

      <InstallationPlate />
    </>
  );
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string');
const nullableString = (value: unknown) => value === null || typeof value === 'string';
const buildShape = (value: unknown): boolean => object(value) && typeof value.status === 'string'
  && typeof value.process === 'string'
  && ['build_id', 'version', 'source_commit', 'source_tree', 'source_digest'].every((k) => nullableString(value[k]))
  && (value.source_dirty === null || typeof value.source_dirty === 'boolean') && strings(value.reasons);
const errorShape = (value: unknown): boolean => value === null || (object(value)
  && typeof value.code === 'string' && typeof value.message === 'string');
const maintenanceShape = (value: unknown): boolean => object(value) && typeof value.status === 'string'
  && ['active', 'closed', 'clear', 'disabled', 'unknown'].includes(value.status)
  && typeof value.active === 'boolean' && typeof value.as_of === 'string' && errorShape(value.refusal)
  && (value.window === null || (object(value.window) && typeof value.window.state === 'string'
    && (value.window.window_id === undefined || nullableString(value.window.window_id))
    && (value.window.generation === undefined || value.window.generation === null || typeof value.window.generation === 'number')));

// The diagnostic and each maintenance sample have microsecond timestamps.
// Date.parse alone would admit an earlier sample in the same millisecond.
function readMicros(stamp: string) {
  const parts = stamp.match(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,6}))?(?:Z|[+-]\d\d:\d\d)$/);
  if (!parts) return NaN;
  const fraction = (parts[1] ?? '').padEnd(6, '0');
  return Date.parse(stamp) * 1000 + Number(fraction.slice(3));
}

function installationShape(value: unknown): value is Installation {
  if (!object(value) || typeof value.generated_at !== 'string' || !Number.isSafeInteger(readMicros(value.generated_at))
    || !strings(value.gaps) || !buildShape(value.backend)
    || !maintenanceShape(value.maintenance) || !object(value.agent) || !object(value.console)
    || !object(value.schema_identity) || !object(value.providers)) return false;
  const { agent, console: consoleIdentity, schema_identity: schema, providers } = value;
  return typeof agent.reachable === 'boolean' && typeof agent.source === 'string'
    && ['live', 'recorded', 'unavailable'].includes(agent.source) && typeof agent.as_of === 'string'
    && nullableString(agent.agent_instance_id) && (agent.build === null || buildShape(agent.build))
    && errorShape(agent.error) && (agent.maintenance === null || maintenanceShape(agent.maintenance))
    && typeof consoleIdentity.status === 'string' && nullableString(consoleIdentity.actual_digest)
    && nullableString(consoleIdentity.manifest_digest) && strings(consoleIdentity.reasons)
    && typeof schema.status === 'string' && strings(schema.reasons) && Array.isArray(schema.applied)
    && schema.applied.every((row: unknown) => object(row) && typeof row.version === 'number'
      && typeof row.name === 'string' && typeof row.checksum === 'string')
    && ['agent_cached', 'recorded', 'unavailable'].includes(String(providers.source))
    && nullableString(providers.as_of) && strings(providers.reasons)
    && Array.isArray(providers.capabilities) && providers.capabilities.every((p: unknown) => object(p)
      && typeof p.capability === 'string' && typeof p.status === 'string' && nullableString(p.reason)
      && typeof p.discovered_at === 'string');
}

function packagedId(build: InstallationBuild | null, process: 'backend' | 'agent') {
  return build?.status === 'packaged' && build.process === process && build.build_id
    && /^sha256:[0-9a-f]{64}$/.test(build.build_id) ? build.build_id : null;
}

function windowId(window: InstallationMaintenance['window'] | undefined) {
  return window?.window_id?.trim() ? window.window_id : null;
}

function generation(window: InstallationMaintenance['window'] | undefined) {
  return window && Number.isSafeInteger(window.generation) && window.generation > 0 ? window.generation : null;
}

function compare(backend: string | number | null, agent: string | number | null) {
  if (backend === null && agent === null) return 'Unknown for both components';
  if (backend === null) return 'Unknown for backend';
  if (agent === null) return 'Unknown for agent';
  return backend === agent ? 'Match' : 'Backend and agent differ';
}

function sampleAtRead(sample: InstallationMaintenance | null, started: number) {
  return sample && readMicros(sample.as_of) >= started ? sample : null;
}

// Marker inspection can fail after reading a valid window. Only the fence
// becomes unknown. The opening build is neither a live ID nor a target.
function fenceState(fence: InstallationMaintenance | null) {
  if (!fence || fence.status === 'unknown'
    || fence.active !== (fence.status === 'active')
    || (fence.window && fence.window.state !== fence.status)) return null;
  return fence.status;
}

function ComponentComparison({ data, liveAgent }: { data: Installation; liveAgent: boolean }): JSX.Element {
  const started = readMicros(data.generated_at);
  const backend = sampleAtRead(data.maintenance, started);
  const agent = liveAgent ? sampleAtRead(data.agent.maintenance, started) : null;
  const backendFence = fenceState(backend);
  const agentFence = fenceState(agent);
  const builds = compare(packagedId(data.backend, 'backend'), liveAgent ? packagedId(data.agent.build, 'agent') : null);
  return <section aria-label="Component comparison">
    <h4 className={styles.section}>Backend and agent at this read</h4>
    {!liveAgent ? <p className={styles.notice}>No live agent evidence for this read. Re-read when the agent is reachable.</p> : null}
    <KeyValueList>
      <KeyValue label="Packaged builds">{builds}</KeyValue>
      <KeyValue label="Fences">{backendFence && backendFence === agentFence
        ? `Both ${backendFence}` : compare(backendFence, agentFence)}</KeyValue>
      <KeyValue label="Window IDs">{compare(windowId(backend?.window), windowId(agent?.window))}</KeyValue>
      <KeyValue label="Generations">{compare(generation(backend?.window), generation(agent?.window))}</KeyValue>
      <KeyValue label="Separate checks">Loaded console: {data.console.status} · Schema: {data.schema_identity.status}</KeyValue>
      <KeyValue label="Intended bundle">Not checked here</KeyValue>
    </KeyValueList>
  </section>;
}

function MaintenanceRows({ fence, started }: { fence: InstallationMaintenance | null; started: string }): JSX.Element {
  const window = fence?.window ?? null;
  return <KeyValueList>
    <KeyValue label="Fence">
      {fence?.status ?? 'unknown'}
      {fence && !fenceState(sampleAtRead(fence, readMicros(started))) ? ' · not confirmed for this read' : null}
      {fence ? <span className={styles.evidenceStamp}>As of {fence.as_of || 'unknown'}</span> : null}
    </KeyValue>
    <KeyValue label="Window"><span className="mono">{windowId(window) ?? 'none reported'}</span></KeyValue>
    <KeyValue label="Generation">{generation(window) ?? 'unknown'}</KeyValue>
    {fence?.refusal ? <KeyValue label="Refusal">{fence.refusal.code} — {fence.refusal.message}</KeyValue> : null}
  </KeyValueList>;
}

function BuildRows({ identity }: { identity: InstallationBuild | null }): JSX.Element {
  return <KeyValueList>
    <KeyValue label="Identity">{identity?.status ?? 'unknown'}</KeyValue>
    <KeyValue label="Build"><span className="mono">{identity?.build_id || 'unknown'}</span></KeyValue>
    <KeyValue label="Version">{identity?.version ?? 'unknown'}</KeyValue>
    <KeyValue label="Source digest"><span className="mono">{identity?.source_digest ?? 'unknown'}</span></KeyValue>
    <KeyValue label={identity?.source_dirty ? 'Base commit' : 'Source commit'}>
      <span className="mono">{identity?.source_commit ?? 'unknown'}</span>
      {identity?.source_dirty ? ' · modified candidate; digest identifies contents' : null}
    </KeyValue>
    <KeyValue label="Exact clean tree"><span className="mono">{identity?.source_tree ?? 'unknown'}</span></KeyValue>
    {identity?.reasons.length ? <KeyValue label="Reasons">{identity.reasons.join(' · ')}</KeyValue> : null}
  </KeyValueList>;
}

export function InstallationPlate(): JSX.Element {
  const [installation, setInstallation] = useState<Installation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController | null>(null);

  const read = async () => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setLoading(true);
    setError(null);
    try {
      const data = await endpoints.installation({ signal: request.signal });
      if (request.signal.aborted) return;
      if (!installationShape(data)) throw new Error('Installation response is unavailable or incompatible with this console.');
      setInstallation(data);
    } catch (err) {
      if (request.signal.aborted) return;
      if (err instanceof ApiError) {
        setError(`${err.code ?? err.kind}: ${err.message}`);
      } else {
        setError(String(err));
      }
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  };

  // Installation contacts the agent. Only a click starts a read, never a mount or effect replay.
  useEffect(() => () => pending.current?.abort(), []);

  if (!loading && !installation && !error) {
    return (
      <Plate style={{ marginTop: 14 }}>
        <PlateHead title="Installation" level={3} meta="build and maintenance evidence" />
        <PlateBody>
          <button type="button" className={styles.reRead} onClick={() => { void read(); }}>
            Read installation diagnostics
          </button>
          <p className={styles.notice}>Contacts the agent to compare the running components.</p>
        </PlateBody>
      </Plate>
    );
  }

  const agent = installation?.agent;
  const consoleIdentity = installation?.console;
  const previous = loading || error !== null;
  const liveAgent = installation !== null && agent?.source === 'live' && agent.reachable && !agent.error
    && readMicros(agent.as_of) === readMicros(installation.generated_at);

  return (
    <Plate className={styles.installation} style={{ marginTop: 14 }} aria-label="Installation diagnostics">
      <PlateHead
        title="Installation"
        level={3}
        meta="read-only build and maintenance evidence"
        asOf={installation?.generated_at}
      >
        <button type="button" className={styles.reRead} onClick={() => { void read(); }} disabled={loading}>
          {loading ? 'Reading…' : 'Re-read'}
        </button>
      </PlateHead>
      <PlateBody>
        <div aria-live="polite">
          {error ? <p role="alert" className={styles.error}>{error}</p> : null}
          {loading ? <p className={styles.deferred}>Reading installation diagnostics…</p> : null}
          {installation && previous ? <p className={styles.notice}>Previous diagnostic read — not refreshed. Current agreement is unknown.</p> : null}
          {installation && !previous ? <ComponentComparison data={installation} liveAgent={liveAgent} /> : null}
        </div>
        <p className={styles.notice}>
          After a restart, sign in again and re-read. From a fresh read, compare both build IDs, the loaded console digest and applied
          migration checksums offline against the intended bundle’s <code>release.json</code>. Matching builds do not
          verify the update or lift a maintenance fence.
        </p>
        {installation ? (
          <>
            {installation.gaps.length ? <p className={styles.deferred}>Diagnostic gaps: {installation.gaps.join(' · ')}</p> : null}
            <div className={styles.componentGrid}>
            <section aria-label="Backend build">
            <h4 className={styles.section}>{previous ? 'Previous backend' : 'Backend'}</h4>
            <KeyValueList>
              <KeyValue label="Evidence">Backend process · {installation.generated_at}</KeyValue>
            </KeyValueList>
            <BuildRows identity={installation.backend} />
            <MaintenanceRows fence={installation.maintenance} started={installation.generated_at} />
            </section>
            <section aria-label="Agent build">
            <h4 className={styles.section}>{previous ? 'Previous agent' : 'Agent'}</h4>
            <KeyValueList>
              <KeyValue label="Evidence">{agent?.source === 'live'
                ? (previous ? 'Previous response' : liveAgent ? 'Live agent' : 'Unconfirmed agent response')
                : agent?.source} · {agent?.as_of || 'timestamp unknown'}</KeyValue>
              <KeyValue label="Reachable at read">{liveAgent ? 'yes' : agent?.reachable ? 'unconfirmed' : 'no'}</KeyValue>
              <KeyValue label="Instance"><span className="mono">{agent?.agent_instance_id ?? 'unknown'}</span></KeyValue>
              {agent?.error ? <KeyValue label="Refusal">{agent.error.code} — {agent.error.message}</KeyValue> : null}
            </KeyValueList>
            <BuildRows identity={agent?.build ?? null} />
            <MaintenanceRows fence={agent?.maintenance ?? null} started={installation.generated_at} />
            </section>
            </div>

            <h4 className={styles.section}>{previous ? 'Previous loaded console' : 'Loaded console'}</h4>
            <KeyValueList>
              <KeyValue label="Identity">{consoleIdentity?.status ?? 'unknown'}</KeyValue>
              <KeyValue label="Actual digest"><span className="mono">{consoleIdentity?.actual_digest ?? 'unknown'}</span></KeyValue>
              <KeyValue label="Manifest digest"><span className="mono">{consoleIdentity?.manifest_digest ?? 'unknown'}</span></KeyValue>
              {consoleIdentity?.reasons.length ? <KeyValue label="Reasons">{consoleIdentity.reasons.join(' · ')}</KeyValue> : null}
            </KeyValueList>

            <h4 className={styles.section}>{previous ? 'Previous schema' : 'Schema'}</h4>
            <KeyValueList>
              <KeyValue label="Match">{installation.schema_identity.status}</KeyValue>
              <KeyValue label="Applied migrations">{installation.schema_identity.applied.length || 'unknown; no rows reported'}</KeyValue>
              {installation.schema_identity.reasons.length ? <KeyValue label="Reasons">{installation.schema_identity.reasons.join(' · ')}</KeyValue> : null}
            </KeyValueList>
            {installation.schema_identity.applied.length ? <details className={styles.schemaDetails}>
              <summary>Applied schema checksums</summary>
              <KeyValueList>{installation.schema_identity.applied.map((row) =>
                <KeyValue key={row.version} label={`${row.version} · ${row.name}`}><span className="mono">{row.checksum}</span></KeyValue>)}</KeyValueList>
            </details> : null}

            <h4 className={styles.section}>{previous ? 'Previous provider capability evidence' : 'Provider capability evidence'}</h4>
            <KeyValueList>
              <KeyValue label="Source">{installation.providers.source} · {installation.providers.as_of ?? 'timestamp unknown'}</KeyValue>
              {installation.providers.reasons.length ? <KeyValue label="Reasons">{installation.providers.reasons.join(' · ')}</KeyValue> : null}
              {installation.providers.capabilities.length ? installation.providers.capabilities.map((p) => (
                <KeyValue key={p.capability} label={p.capability}>
                  {p.status}{p.reason ? ` — ${p.reason}` : null}
                  <span className={styles.evidenceStamp}>discovered {p.discovered_at}</span>
                </KeyValue>
              )) : <KeyValue label="Capabilities">unknown; no capability evidence reported</KeyValue>}
            </KeyValueList>
          </>
        ) : !loading && !error ? <p className={styles.deferred}>Installation identity is unknown.</p> : null}
        <p className="note" style={{ marginTop: 11, maxWidth: '80ch' }}>
          Capability availability is not live provider health or permission to manage it.
          Recorded evidence may be stale. No setting here performs an update, restart or restore.
        </p>
      </PlateBody>
    </Plate>
  );
}
