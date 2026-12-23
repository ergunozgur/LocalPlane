/**
 * One typed function per backend endpoint.
 *
 * This is the adapter seam. Production binds it to the real backend; a future website demo
 * can substitute an object of the same shape backed by fixtures, without a component
 * knowing. Nothing here interprets a response — that is the domain layer's job — and nothing
 * here invents a value when a request fails.
 *
 * Run controls bind systemd service planning, confirmation, apply and pre-write cancel.
 * Recovery uses separate assessment, grant, exact retry and manual-release endpoints.
 * Other managed mutation surfaces remain unbound.
 */
import { request, type RequestOptions } from './client';
import type * as T from './types';
import { storageResponse } from './storage';

type Opts = Pick<RequestOptions, 'signal'>;

export const endpoints = {
  filesystems: (o?: Opts) => request<T.StorageObservation>('/storage/filesystems/observe', { ...o, method: 'POST' }).then(storageResponse),
  /* ------------------------------------------------------------ authentication & session */
  session: (o?: Opts) => request<T.SessionStatus>('/session', o),
  login: (masterCredential: string) =>
    request<T.SessionStatus>('/session', { method: 'POST', bearer: masterCredential }),
  logout: () => request<void>('/session', { method: 'DELETE' }),

  /* ------------------------------------------------------------------ status & identity */
  status: (o?: Opts) => request<T.BackendStatus>('/status', o),
  installation: (o?: Opts) => request<unknown>('/installation', o),
  host: (o?: Opts) => request<T.Host>('/host', o),
  agent: (o?: Opts) => request<T.AgentStatus>('/agent', o),
  capabilities: (o?: Opts) => request<T.Capabilities>('/agent/capabilities', o),

  /* -------------------------------------------------------------------------- network */
  interfaces: (o?: Opts) => request<T.NetworkInterfaceList>('/network/interfaces', o),
  traffic: (o?: Opts) => request<T.TrafficHistory>('/network/traffic', o),
  observeNeighbours: (id: string, body: T.NeighbourRequest, o?: Opts) =>
    request<T.NeighbourObservation>(`/network/interfaces/${encodeURIComponent(id)}/neighbours`,
      { ...o, method: 'POST', body, timeoutMs: 8_000 }),
  observeRadio: (id: string, body: T.RadioRequest) =>
    request<T.RadioObservation>(`/network/interfaces/${encodeURIComponent(id)}/radio`, { method: 'POST', body, timeoutMs: 20_000 }),
  connectivity: (id: string, o?: Opts) =>
    request<T.ConnectivitySnapshot>(`/network/interfaces/${encodeURIComponent(id)}/connectivity`, o),
  previewNetworkProfile: (id: string, body: T.ProfileDraft) =>
    request<T.ProfilePlan>(`/network/interfaces/${encodeURIComponent(id)}/connectivity/profile/preview`, { method: 'POST', body }),
  planProfile: (id: string, body: T.ProfileDraft) =>
    request<T.ProfileStatus>(`/network/interfaces/${encodeURIComponent(id)}/connectivity/profile/plan`, { method: 'POST', body }),
  profileStatus: (id: string) => request<T.ProfileStatus>(`/runs/${encodeURIComponent(id)}/profile-status`),
  applyProfile: (id: string, body: T.ProfileDecision) =>
    request<T.ProfileStatus>(`/runs/${encodeURIComponent(id)}/profile-apply`, { method: 'POST', body, timeoutMs: 20000 }),
  keepProfile: (id: string, body: T.ProfileKeep) =>
    request<T.ProfileStatus>(`/runs/${encodeURIComponent(id)}/profile-keep`, { method: 'POST', body, timeoutMs: 15000 }),
  observeConnectivity: (id: string) =>
    request<T.ConnectivitySnapshot>(`/network/interfaces/${encodeURIComponent(id)}/connectivity/observations/refresh`, { method: 'POST' }),
  connectivityRoute: (id: string, body: T.RouteRequest) =>
    request<T.RouteResult>(`/network/interfaces/${encodeURIComponent(id)}/connectivity/route`, { method: 'POST', body }),
  connectivityDiagnostic: (id: string, body: T.DnsRequest | T.TcpRequest) =>
    request<T.DnsResult | T.TcpResult>(`/network/interfaces/${encodeURIComponent(id)}/connectivity/diagnostics`, { method: 'POST', body }),
  interfaceDetail: (id: string, o?: Opts) =>
    request<T.NetworkInterface>(`/network/interfaces/${encodeURIComponent(id)}`, o),
  interfaceProtection: (id: string, o?: Opts) =>
    request<T.ObjectProtection>(`/network/interfaces/${encodeURIComponent(id)}/protection`, o),
  interfaceProvenance: (id: string, o?: Opts) =>
    request<T.Provenance>(`/network/interfaces/${encodeURIComponent(id)}/provenance`, o),
  interfaceEvidence: (id: string, o?: Opts) =>
    request<T.Evidence>(`/network/interfaces/${encodeURIComponent(id)}/evidence`, o),
  interfaceIntent: (id: string, o?: Opts) =>
    request<T.Intent>(`/network/interfaces/${encodeURIComponent(id)}/intent`, o),
  interfaceReconciliation: (id: string, o?: Opts) =>
    request<T.ReconciliationResult>(
      `/network/interfaces/${encodeURIComponent(id)}/reconciliation`,
      o,
    ),
  interfaceIntentHistory: (id: string, o?: Opts) =>
    request<T.IntentHistory>(`/network/interfaces/${encodeURIComponent(id)}/intent/history`, o),

  /* --------------------------------------------------------------------------- systemd */
  systemdUnits: (o?: Opts) => request<T.SystemdUnitList>('/systemd/units', o),
  systemdUnit: (id: string, o?: Opts) =>
    request<T.SystemdUnit>(`/systemd/units/${encodeURIComponent(id)}`, o),
  systemdJournal: (id: string, o: Opts) =>
    request<T.SystemdJournalResponse>(`/systemd/units/${encodeURIComponent(id)}/journal`, {
      ...o,
      method: 'POST',
      body: { acknowledge_sensitive: true },
    }),

  /* ---------------------------------------------------------------------------- docker */
  containers: (o?: Opts) => request<T.DockerContainerList>('/docker/containers', o),
  container: (id: string, o?: Opts) =>
    request<T.DockerContainer>(`/docker/containers/${encodeURIComponent(id)}`, o),
  /**
   * Read the Docker inventory and record the provider result. This contacts Docker but has no
   * lifecycle or host-write path; callers must re-read the stored list before presenting rows
   * as updated.
   */
  refreshContainers: (o?: Opts) =>
    request<T.ContainerObservationResult>('/docker/containers/observations/refresh', {
      ...o,
      method: 'POST',
    }),
  /**
   * Container resource usage. `POST` because that is what the backend declares, though it
   * reads: it samples the daemon and writes nothing. Fetched on demand from a detail page
   * only — never once per row of a list.
   */
  containerStats: (id: string, o?: Opts) =>
    request<T.ContainerStats>(`/docker/containers/${encodeURIComponent(id)}/stats`, {
      ...o,
      method: 'POST',
    }),
  containerEvidence: (id: string, body: T.EvidenceRequest, o?: Opts) =>
    request<T.WorkloadEvidence>(`/docker/containers/${encodeURIComponent(id)}/evidence`, {
      ...o, method: 'POST', body, headers: { 'cache-control': 'no-store' },
    }),
  /** Container logs, bounded by the backend's own line and byte limits. */
  containerLogs: (id: string, tail: number, o?: Opts) =>
    request<T.ContainerLogs>(`/docker/containers/${encodeURIComponent(id)}/logs`, {
      ...o,
      method: 'POST',
      query: { tail },
    }),

  /* ----------------------------------------------------------- management path & sweeps */
  managementPath: (o?: Opts) => request<T.ManagementPath>('/management-path', o),
  observeManagementPath: () =>
    request<T.ManagementPathObservation>('/management-path/observations/refresh', { method: 'POST' }),
  sweeps: (limit?: number, o?: Opts) =>
    request<T.SweepList>('/observations/sweeps', { ...o, ...(limit ? { query: { limit } } : {}) }),

  /* ---------------------------------------------------------------- runs, changes, findings */
  runHistory: (query: T.RunHistoryQuery, o?: Opts) =>
    request<T.RunHistory>('/history/runs', { ...o, query }),
  changeHistory: (query: T.ChangeHistoryQuery, o?: Opts) =>
    request<T.ChangeHistory>('/history/changes', { ...o, query }),
  runs: (params?: { state?: string; object_id?: string; limit?: number }, o?: Opts) =>
    request<T.RunList>('/runs', { ...o, ...(params ? { query: params } : {}) }),
  createServiceRun: (operation: T.SystemdServiceOperation) =>
    request<T.Run>('/runs', { method: 'POST', body: { operation } }),
  confirmRun: (id: string, body: T.ConfirmRunRequest) =>
    request<T.Run>(`/runs/${encodeURIComponent(id)}/confirm`, { method: 'POST', body }),
  applyRun: (id: string) =>
    request<T.Run>(`/runs/${encodeURIComponent(id)}/apply`, { method: 'POST' }),
  cancelRun: (id: string) =>
    request<T.Run>(`/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  run: (id: string, o?: Opts) => request<T.Run>(`/runs/${encodeURIComponent(id)}`, o),
  runPreview: (id: string, o?: Opts) =>
    request<T.RunPreview>(`/runs/${encodeURIComponent(id)}/preview`, o),

  changes: (params?: { object_id?: string; result?: string; limit?: number }, o?: Opts) =>
    request<T.ChangeList>('/changes', { ...o, ...(params ? { query: params } : {}) }),
  change: (id: string, o?: Opts) => request<T.Change>(`/changes/${encodeURIComponent(id)}`, o),
  recoveryHolds: (o?: Opts) => request<T.RecoveryHolds>('/changes/recovery-holds', o),
  assessRecovery: (id: string, revision: number) =>
    request<T.Change>(`/changes/${encodeURIComponent(id)}/recovery/assess`, { method: 'POST', headers: { 'If-Recovery-Revision': String(revision) } }),
  confirmRecovery: (id: string, revision: number, body: T.RecoveryConfirmRequest) =>
    request<T.Change>(`/changes/${encodeURIComponent(id)}/recovery/confirm`, { method: 'POST', body, headers: { 'If-Recovery-Revision': String(revision) } }),
  retryRecovery: (id: string, revision: number, confirmation: string) =>
    request<T.Change>(`/changes/${encodeURIComponent(id)}/recovery/retry`, { method: 'POST', headers: { 'If-Recovery-Revision': String(revision), 'If-Recovery-Confirmation': confirmation } }),
  resolveRecovery: (id: string, revision: number, body: T.RecoveryResolveRequest) =>
    request<T.Change>(`/changes/${encodeURIComponent(id)}/recovery/resolve`, { method: 'POST', body, headers: { 'If-Recovery-Revision': String(revision) } }),

  /* --------------------------------------------------------------- explicit observations */
  refreshNetwork: (o?: Opts) =>
    request<T.RefreshResult>('/network/observations/refresh', { ...o, method: 'POST' }),
  refreshSystemd: (o?: Opts) =>
    request<T.SystemdObservationResult>('/systemd/observations/refresh', { ...o, method: 'POST' }),

  findings: (params?: { status?: string; object_id?: string; limit?: number }, o?: Opts) =>
    request<T.FindingList>('/findings', { ...o, ...(params ? { query: params } : {}) }),
  finding: (id: string, o?: Opts) => request<T.Finding>(`/findings/${encodeURIComponent(id)}`, o),
} as const;

export type Endpoints = typeof endpoints;
