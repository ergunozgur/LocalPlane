/**
 * Named domain types over the generated OpenAPI tree.
 *
 * Components import from here and never from `schema.d.ts`. That indirection is the seam
 * that keeps a backend contract change compiling into one file instead of a hundred, and it
 * is why the generated file can be regenerated without ceremony.
 */
import type { components, paths } from './schema';

type S = components['schemas'];

/* -------------------------------------------------------------------- status & identity */
export type BackendStatus = S['BackendStatus'];
export type Host = S['Host'];
export type AgentStatus = S['AgentStatus'];
export type AgentIdentity = S['AgentIdentity'];
export type Capabilities = S['Capabilities'];
export type Capability = S['Capability'];
export type ErrorBody = S['ErrorBody'];
export type SessionStatus = S['SessionStatus'];
export type StorageObservation = S['StorageObservation'];
export type Installation = S['InstallationStatus'];
export type InstallationBuild = S['InstallationBuild'];
export type InstallationMaintenance = S['InstallationMaintenance'];
export type StorageMount = S['StorageMount'];
export type StorageCounters = S['StorageCounters'];

/* -------------------------------------------------------------------------- observation */
export type Sweep = S['Sweep'];
export type SweepList = S['SweepList'];
export type Observation = S['Observation'];
export type ProviderIssue = S['ProviderIssue'];
export type ProviderReadingSummary = S['ProviderReadingSummary'];
export type Freshness = S['Freshness'];

/* ------------------------------------------------------------------------------ network */
export type NetworkInterface = Omit<S['NetworkInterface'], 'addresses'> & { addresses: Address[] | null };
export type NetworkInterfaceList = Omit<S['NetworkInterfaceList'], 'interfaces'> & {
  interfaces: NetworkInterface[];
};
export type Link = S['Link'];
export type LifetimeState = 'unknown' | 'finite' | 'infinite';
export type Address = S['Address'] & {
  /** Agent-normalised lifetime classification, added atomically with the seconds value. */
  valid_lifetime_state?: LifetimeState;
  preferred_lifetime_state?: LifetimeState;
};
export type Statistics = S['Statistics'];
export type TrafficHistory = S['TrafficHistory'];
export type TrafficReading = S['TrafficReading'];
export type Ownership = S['Ownership'];
export type OwnershipClaimSummary = S['OwnershipClaimSummary'];
export type AdoptionEligibility = S['AdoptionEligibility'];
export type Intent = S['Intent'];
export type IntentSummary = S['IntentSummary'];
export type ReconciliationResult = S['ReconciliationResult'];
export type ReconciliationState = S['ReconciliationState'];
export type ConnectivitySnapshot = S['ConnectivitySnapshot'];
export type RadioRequest = S['RadioRequest'];
export type NeighbourRequest = S['NeighbourRequest'];
export type NeighbourObservation = S['NeighbourObservation'];
export type Neighbour = S['Neighbour'];
export type RadioObservation = S['RadioObservation'];
export type ProfileFamily = S['ProfileFamily'];
export type ProfileFields = S['ProfileFields'];
export type ProfileDraft = S['ProfileDraft'];
export type ProfilePlan = S['ProfilePlan'];
export type ProfileStatus = S['Status'];
export type ProfileDecision = S['Decision'];
export type ProfileKeep = S['Keep'];
export type ConnectivityEvidence = S['ConnectivityEvidence'];
export type ConnectivityRoute = S['ConnectivityRoute'];
export type ConnectivityRule = S['ConnectivityRule'];
export type ConnectivityProfile = S['ConnectivityProfile'];
export type ConnectivityApplied = S['ConnectivityApplied'];
export type ConnectivityIPSettings = S['ConnectivityIPSettings'];
export type ConnectivityPolicy = S['ConnectivityPolicy'];
export type RouteRequest = S['RouteRequest'];
export type RouteResult = S['RouteResult'];
export type DnsRequest = S['DnsRequest'];
export type TcpRequest = S['TcpRequest'];
export type DnsResult = S['DnsResult'];
export type TcpResult = S['TcpResult'];

/* --------------------------------------------------------------- protection & provenance */
export type ObjectProtection = S['ObjectProtection'];
export type ProtectionReasonView = S['ProtectionReasonView'];
export type ManagementPath = S['ManagementPath'];
export type ManagementPathObservation = S['ManagementPathObservationResult'];
export type ManagementPathEvidence = S['ManagementPathEvidence'];
export type Provenance = S['Provenance'];
export type OwnershipClaim = S['OwnershipClaim'];
export type ConsultedSource = S['ConsultedSource'];
export type Evidence = S['Evidence'];
export type IntentHistory = S['IntentHistory'];
export type IntentRevision = S['IntentRevision'];

/* ------------------------------------------------------------------------------ systemd */
export type SystemdUnit = S['SystemdUnit'];
export type SystemdUnitList = S['SystemdUnitList'];
export type SystemdAgentContainment = S['SystemdAgentContainment'];
export type SystemdJournalResponse = S['SystemdJournalResponse'];
export type SystemdJournalEntry = S['SystemdJournalEntry'];
export type SystemdRelationship = S['SystemdRelationship'];
export type SystemdServiceFacts = S['SystemdServiceFacts'];
export type SystemdSocketFacts = S['SystemdSocketFacts'];
export type SystemdTimerFacts = S['SystemdTimerFacts'];
export type SystemdJob = S['SystemdJob'];

/* ------------------------------------------------------------------------------- docker */
export type DockerContainer = S['DockerContainer'];
export type DockerContainerList = S['DockerContainerList'];
export type ContainerRuntime = S['ContainerRuntime'];
export type ContainerPort = S['ContainerPort'];
export type ContainerMount = S['ContainerMount'];
export type ContainerNetwork = S['ContainerNetwork'];
export type ContainerStats = S['ContainerStats'];
export type WorkloadEvidence = S['WorkloadEvidence'];
export type EvidenceRequest = S['PressureRequest'] | S['CapacityRequest'];
export type BindCapacity = S['BindCapacity'];
export type CgroupPressure = S['CgroupPressure'];
export type CgroupLimits = S['CgroupLimits'];
export type ContainerLogs = S['ContainerLogs'];
export type ContainerLogLine = S['ContainerLogLine'];
export type ContainerObservationResult = S['ContainerObservationResult'];

/* --------------------------------------------------------------- explicit observations */

export type RefreshResult = S['RefreshResult'];
export type SystemdObservationResult = S['SystemdObservationResult'];
export type RecoveryHolds = S['RecoveryHolds'];

/* --------------------------------------------------------------------- runs and changes */
export type Run = S['Run'];
export type SystemdServiceOperation = S['SystemdServiceLifecycleOperation'];
export type ConfirmRunRequest = S['ConfirmRunRequest'];
export type RunList = S['RunList'];
export type RunHistory = S['RunHistory'];
export type ChangeHistory = S['ChangeHistory'];
type Query<T> = { [K in keyof NonNullable<T>]?: NonNullable<NonNullable<T>[K]> | undefined };
export type RunHistoryQuery = Query<paths['/api/v1/history/runs']['get']['parameters']['query']>;
export type ChangeHistoryQuery = Query<paths['/api/v1/history/changes']['get']['parameters']['query']>;
export type RunSummary = S['RunSummary'];
export type RunPreview = S['RunPreview'];
export type RunEventView = S['RunEventView'];
export type RunGuard = S['RunGuard'];
export type RunCheckpoint = S['RunCheckpoint'];
export type PlanExecution = S['PlanExecution'];
export type PlanProtection = S['PlanProtection'];
export type PlanRisk = S['PlanRisk'];
export type PlanConfirmation = S['PlanConfirmation'];
export type PlanVerification = S['PlanVerification'];
export type PlanGuard = S['PlanGuard'];
export type PlanRecovery = S['PlanRecovery'];
export type PlanValidity = S['PlanValidity'];
export type PlanRationale = S['PlanRationale'];
export type PlanEvidence = S['PlanEvidence'];
export type PlannedChange = S['PlannedChange'];
export type PlanSystemdLifecycleContext = S['PlanSystemdLifecycleContext'];
export type PlanAuthorization = S['PlanAuthorization'];

export type Change = S['Change'];
export type ProfileInspection = S['ProfileInspection'];
export type ProfileReleaseRequest = S['ProfileReleaseRequest'];
export type ProfileInspectRequest = S['ProfileInspectRequest'];
export type ChangeList = S['ChangeList'];
export type ChangeSummary = S['ChangeSummary'];
export type ChangeMutation = S['ChangeMutation'];
export type ChangeVerification = S['ChangeVerification'];
export type ChangeRollback = S['ChangeRollback'];
export type ChangeRecovery = S['ChangeRecovery'];
export type RecoveryConfirmRequest = S['RecoveryConfirmRequest'];
export type RecoveryResolveRequest = S['RecoveryResolveRequest'];

export type Finding = S['Finding'];
export type FindingList = S['FindingList'];
export type FindingEvidence = S['FindingEvidence'];
export type OwnershipFindingEvidence = S['OwnershipFindingEvidence'];

/* -------------------------------------------------------------------------- shared bits */
export type Health = S['Health'];
export type HealthState = S['HealthState'];
export type Management = S['Management'];
export type ManagementState = S['ManagementState'];
export type Identity = S['Identity'];

/**
 * The closed operation vocabulary, mirrored from the request schema's discriminator rather
 * than retyped. A member added to the backend enum becomes a compile error here first.
 */
export type OperationType = S['ContainerLifecycleOperation']['type']
  | S['ReconcileMtuOperation']['type']
  | S['SystemdServiceLifecycleOperation']['type'];
