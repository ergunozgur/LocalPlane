# Project status

[Back to the repository overview](../README.md)

LocalPlane is in early development and pre-release. This page separates what exists from
the foundations it provides, designs that are accepted but not built, longer-term direction,
and questions that remain unresolved.

Versioned installation and offline maintenance tooling are under development; the
[installation contract](installation.md) and [recovery procedure](maintenance-and-update.md)
describe their required boundaries. Do not infer installed-runtime acceptance from
source, mocked fixtures or offline identity checks. Matching bundle/controller,
direct-HTTPS installation, update/failure/recovery and rendered diagnostics proof
remain required before declaring that journey supported.

## Status vocabulary

| Status | Meaning |
| --- | --- |
| **CURRENT** | Implemented in this tree and supported by current source or generated contract |
| **FOUNDATION** | Implemented structure intended to support more capability, without claiming that capability exists |
| **ACCEPTED-NOT-IMPLEMENTED** | A design decision exists, but the code and user-facing behavior do not |
| **FUTURE** | Direction only; not a release promise or current roadmap commitment |
| **UNRESOLVED** | Evidence, product scope, or deployment design is still open |

## Current product position

| Area | Status | Truth today |
| --- | --- | --- |
| Release maturity | **CURRENT** | Pre-release, local development software; APIs and packaging may change |
| Linux networking | **CURRENT** | Observation, provider evidence, management/intent, reconciliation, guarded MTU execution, recorded traffic comparisons and [local Wi-Fi plans](wifi-join-plan.md) |
| NetworkManager profile changes | **CURRENT** | [Opt-in Apply and Keep](connectivity.md#apply-and-keep-static-ipv4) for one NetworkManager 1.46.0 Ethernet DHCP-to-static IPv4 profile through the device-bound console. Other drafts remain previews. |
| Docker | **CURRENT** | Explicit read-only container-inventory observation with retained-record/latest-membership context, bounded logs/current stats, Docker-reported networking and mount facts, and start/stop/restart through the Engine API |
| systemd | **CURRENT** | Bounded loaded-unit observation, readable service execution/restart context, explicit consent-gated bounded current-boot service journal reads, and eligible service start/stop/restart through D-Bus; incomplete potential-effect evidence blocks rather than clearing protection |
| System evidence | **CURRENT** | Saved startup comparisons and explicit transient [clock](system-clock.md), [kernel](system-kernel.md) and [local package](system-packages.md) snapshots |
| Storage pressure | **CURRENT** | Transient mounted filesystem byte/inode availability, exact mount evidence and immediate kernel block backing; ext4/xfs only in the agent mount namespace |
| Runs and Changes | **CURRENT** | Immutable previews, confirmation, typed apply, fresh verification, and durable recovery holds |
| Operator Console | **CURRENT** | Scoped attention including unresolved holds, explicit inventory observation with stored-reread recovery, membership-qualified summaries/relationships, cross-domain search, and a limited authenticated systemd service Composer |
| OpenAPI integration | **CURRENT** | The committed snapshot and generated TypeScript types reflect this integrated backend tree |
| Relationship model | **CURRENT** | Object-scoped Relationships tabs on network interfaces and Docker containers show only identifier-backed Docker network, container, master-interface and guarded management-path joins; unread streams and unresolved targets stay explicit |
| Host explorer breadth | **FOUNDATION** | Object workspaces and provider seams exist; files, broader storage management/topology, package management, users, processes, and general logs are not implemented |
| Authentication and browser sessions | **CURRENT** | One local master Bearer credential, derived 12-hour non-sliding in-memory browser sessions, logout, and router-level enforcement |
| Cookie Origin/CSRF boundary | **CURRENT** | Cookie-authenticated unsafe requests require exact accepted Origin; Bearer requests are exempt |
| Frontend write workflow | **CURRENT** | Eligible systemd service actions in Composer, [interface intent and MTU actions](../web/README.md#interface-management-and-mtu), and separately enabled static IPv4 Apply and Keep. Run requirements grant no authority |
| Direct HTTPS console delivery | **CURRENT** | Optional single-process backend HTTPS with one configured built same-origin console snapshot; default remains numeric-loopback HTTP with no console mount |
| Docker management-path protection | **UNRESOLVED** | Container lifecycle cannot prove whether a particular container carries the operator route |
| Database request concurrency | **CURRENT** | A process-local reentrant lock serializes runtime use of the shared SQLite connection, holding transactions through commit or rollback and reads through row retrieval; forced-contention request regressions cover overlapping refreshes and reads during rollback. Multi-process deployment is not validated |
| Broader infrastructure control plane | **FUTURE** | More systems, networks, workloads, applications, and providers are direction, not current capability |
| Unified metrics, logs, and historical replay | **FUTURE** | [Recorded traffic intervals](network-traffic-history.md), uplink replay over saved sweeps and bounded workload samples exist, not general time series, log aggregation or host replay |
| Fleet and automation | **FUTURE** | Not implemented and not a near-term commitment stated by this document |

### Service incident evidence

From an individual service workspace, the Journal tab performs no request until the operator
acknowledges the sensitive-message warning and explicitly reads. Results are ephemeral, limited
to the current boot and recent service messages, and are cleared when the workspace/tab closes
or identity changes. Access follows the agent's effective OS permissions and the fixed set of
system journal files the agent can enumerate/read; installed native libsystemd support is an
optional access mechanism, not a privilege increase. Coverage is reported as complete only for
that bounded query/file enumeration, partial when some files are inaccessible, or unknown when
the provider cannot establish coverage. Completeness does not mean all history or a frozen view.
System-manager service reads do not aggregate user-manager journals. Exact systemd unit matching
can omit manager messages; journal text may contain secrets and is not reliably redacted, and
matching messages do not establish cause.
Metadata-only records are retained: an absent MESSAGE field is distinct from present but empty
message text and neither is treated as an empty journal result.
Journal access does not determine whether Start or Restart is eligible: those actions remain in
Lifecycle and use the existing immutable preview, confirmation, durable Run and verification path.

## Inventory truth and refresh

Overview distinguishes unresolved recovery holds, open Findings, and reported failed-service
evidence. An incomplete or stale assessment is not an all-clear, and zero Findings is not
proof that nothing needs attention. Holds link to their existing Change records; this workflow
does not release or retry them.

Network, System and Docker explicitly collect provider evidence, show the provider result,
then reread stored snapshots. Stored rereads can be retried independently after collection;
failed collection leaves prior facts with their original observation age. Counts identify
latest recorded membership versus retained or unknown membership, not live presence. Fresh
host identity or an answering agent does not make the inventories current. Retained objects
and historical relationships remain available for investigation.

The global record reread does not collect inventories, resample filesystems/container usage,
reprobe the agent, or read log/journal content. Those controls are separate and explicit.
Address lifetimes preserve unknown, finite (including zero), and explicitly infinite values;
ambiguous historical nulls remain unknown.

## Investigate a Docker workload

Open a container in Workloads. In **Resources**, sample Docker usage or observe the
initial process's cgroup separately. CPU usage can exceed 100% across cores. Docker
memory adjusted for cache is unknown when the subtraction cannot be verified.
Pressure stall information (PSI) describes time lost waiting for CPU, memory or I/O.
High use alone does not establish stalls. The selected cgroup can include other
tasks. This is not a census of the container.

Check the leaf limits and the available ancestor limits together. A local `max`
does not rule out a tighter shared ancestor. CPU time, throttling and event counters
are cumulative, not changes during the read. Missing controllers, files and
incomplete ancestry remain explicit gaps.

In **Mounts**, choose one bind destination and observe capacity. Open the Storage
detail for the exact byte and inode counters from that read. The visible target
mount record must match a pinned ext4 or XFS filesystem in the agent's view by
kernel device and filesystem type. Only binds of filesystem roots are supported.
For other binds the metadata cannot distinguish a directory from a file. The
agent never follows the Docker source or opens the container root. The match does
not prove current application path resolution, source directory identity, write
access or remaining quota. Capacity is shared. Do not sum it across binds.

Both reads require an already trusted direct local Docker Engine, matching
agent and attested socket paths, a verified systemd main process, peer pidfd
support, a common PID view, a non-root cgroup v2 path and readable init
namespace metadata. Select a running container that is not paused or restarting.
Access to Docker alone does not guarantee access to these kernel records. No
privileges are added. Unknown evidence is not a reason to grant broader access.
The Engine service identifies the provider, not a service running in the container.
The read checks identity before and after collection. It is not atomic and cannot
exclude a change that was reversed between checks. After a generation change,
refresh Docker inventory and select again.

`POST /api/v1/docker/containers/{object_id}/evidence` accepts the stored
`observation_id` with `section: "pressure"` or `section: "capacity"` plus the
zero-based `mount_index` in the full stored mount list for capacity. Fresh Docker
inspections must contain one matching bind, regardless of list order. The request
is authenticated and uses the normal cookie Origin check. Send a fixed-length
JSON body of at most 256 bytes within one second. A 409 means the selection
changed or inventory does not show a running, unpaused container. A 503 means
there was no verified agent answer. No caller path or PID is accepted. Results are
no-store and are not written to inventory, Activity or history. Reads are explicit
and independent of inventory refresh, usage and logs. One workload collection
runs at a time with a three-second overall deadline and no queue. Once mount
sampling starts, only 0.5 seconds remain for that work and final checks, subject
to the overall deadline. A timed-out worker keeps its slot until reaped.
Repeated mount-table checks share the 512 KiB input budget with other evidence.
Large tables or deep mount paths can therefore leave capacity unknown. Limit
checks cover up to 32 non-root cgroups including the leaf. Counters are decimal
strings to preserve exact values.

## Mounted filesystem pressure

Storage answers which listed mount has little or no usable byte or inode capacity, with
independent available percentages, sorting/filtering, exact counters, reserved-space accounting
and immediate backing-device evidence. It samples only on explicit request through the
authenticated read-only `POST /api/v1/storage/filesystems/observe`; cookie Origin checks still
apply. The agent method is `storage.observe_filesystems`. Neither accepts caller paths.

Only ext4/xfs with supported ancestors are sampled. Other filesystems remain visible with
unknown counters. Btrfs may span devices; its topology is not inferred. The namespace is the
agent's, not necessarily the host's. Observation IDs scope mount IDs and selection resets on a
new response; paths and reusable kernel IDs are not durable storage objects. There is no
database retention, host total across bind mounts, directory scan, cleanup, SMART, backup,
health, growth or root-cause claim. Device names come only from a kernel major:minor sysfs join;
the console does not enumerate device-mapper/RAID lower topology. A separate
[local CLI](mount-topology.md) traces a current mountinfo row, not a saved console
sample. Missing backing remains unknown.

Collection reads at most 1 MiB per mount table, displays at most 128 rows, limits framed output
to 512 KiB, allows 500 ms per sampled mount and a 3-second total parent collection wait. Paths
have at most 64 components and 4096 characters. A disposable child pins components with O_PATH,
rejects symlinks/unsupported ancestors, verifies fdinfo mount ID and device against the exact
current mount table before/after statistics, and revalidates namespace/table evidence. This
detects changes; it is not a namespace freeze or proof of zero possible path-resolution race.
The parent starts a fresh work window on each sample-start signal, not a new overall wait.
The window includes result delivery until the next signal or completion. A timeout reports
which limit had expired when checked, or both if the check was late. It does not identify a
mount or a cause. No partial counters are returned: the mount count is unknown, not zero.
One process-wide slot remains held until actual child exit/reap; SIGKILL does not guarantee
cancellation of blocked kernel I/O. Busy distinguishes another request in progress from a
previous collector not yet reaped. Neither starts a replacement. Wait, then choose
**Refresh filesystems** to request a fresh observation.

Capability discovery reports the mechanism as degraded with filesystem access unverified;
startup does not probe mounted filesystems. Actual per-request coverage, denial, unsupported
ancestors, malformed/truncated evidence and refresh failure remain explicit. Decimal strings
preserve exact kernel counters across the API; zero/sentinel/inconsistent inode accounting is
unknown, not zero available inodes.

Synthetic validation uses `tests/storage_fixture.py` and an injected storage provider. Its
`FixtureStorageService` can also serve a disposable agent socket for rendered development
checks, with backend startup observation disabled and normal authentication retained. It
performs no startup host probes and refuses other methods. There is no production fixture
switch or authentication bypass.

## Recovery console and durable continuity

Systemd service Changes expose object-scoped recovery beside the original immutable outcome.
Open the exact Change from its Run or recovery alert. **Refresh recorded status** only reads
the existing Change, original Run and authoritative unresolved-hold count. **Assess current
service state** is a separate explicit non-mutating assessment, even when a retry grant is
outstanding. An inconclusive assessment keeps the hold; running alone cannot prove a restart.

Review the original service, action and possible interruption. **Retry** is one
[operator decision](operator-decision-api.md) on the exact held Change and revision.
Navigation, refresh and assessment never grant or spend authority. The backend checks
current executor, job, freshness and authorization requirements.

Manual release has a separate decision and optional recorded note. It does
not mutate the host, verify or repair the service, or upgrade the original uncertain outcome.
Chronological attempts retain pre-write evidence, dispatch, host effect, post-write verification,
grant references, refusals and release statements. Current lock state is separate from the
historical recovery-required result, and host hold counts are reread rather than decremented.

Closing a view detaches from the same durable Run; it does not cancel it. The service Composer retains
write-attempt intent in session storage before dispatch and refuses dispatch if retention is
unavailable. Lost apply, confirmation or recovery responses are reconciled through reads,
never automatic write replay. A missing grant in one read is not proof a confirmation was
never delivered. Intent markers survive reload in the same tab, not cleared browser storage
or independent browser sessions; backend single-use/revision guards remain necessary.
A structured, recognized pre-handler authentication refusal is different from lost delivery:
after sign-in and a fresh successful read of the same record, only that definitively refused
intent can be released for another deliberate click. Reattachment never resends the request.
Transport failures, malformed or unrecognized authentication responses, and unrelated historical
or legacy apply markers remain blocking.
The same fresh-read rule applies to the recovery backend's exact pre-dispatch revision/grant
mismatch refusals. Generic conflicts or server errors do not establish safe non-delivery.
If a completed retry leaves the hold open, review the new evidence before deciding
again. An assessment or revision change alone never renews a lost confirmation.
Visible attached views watch active or ambiguous records with non-overlapping GETs, bounded
to 20 reads at three-second intervals. Watching stops on detach, hidden views, authentication
failure, settled state or budget exhaustion; manual refresh remains available. Sign-in returns
to the same URL and rereads its records without reissuing writes. Missing recovery metadata
or unreadable current status cannot enable recovery controls.

Lifecycle completion receipts are bounded to 4096 entries and held in process memory.
Missing, old-agent or post-restart receipts fail closed and can prevent automatic proof or manual release.
A completion receipt proves executor completion, not service verification.
At capacity, new lifecycle dispatches are refused without evicting existing receipts. An exact
correlated refusal records `not_written`; a lost or unreadable refusal remains uncertain and
can keep a hold unresolved because no receipt was registered for that refused attempt.
LocalPlane does not automatically restart the agent or renew recovery authority.

## Object and operational-record search

The authenticated shell includes a read-only palette for objects and operational records. On
opening, it reads existing typed lists for network interfaces, loaded systemd units, Docker
containers, and recent Runs, Changes and Findings, including resolved Findings. Results open
the existing detail views using their stable object or record IDs. Search does not create
Applications, plan operations or execute them. Type `>` for loaded-service actions, limited to
`start`, `stop` and `restart`; follow the action with a service name or stable ID to narrow targets.
Selection opens Lifecycle with that exact action and target staged, not a new Run. Detail is
re-read and invalid, inapplicable, stale or unknown target evidence cannot enable the staged
action. Only an explicit **Plan** creates a Run, whose immutable preview and confirmation are
handled by the existing Composer. Navigation, Back and reload do not plan or execute anything.
Loaded-service discovery is not proof of protection clearance or execution eligibility.

Record search covers the latest 50 Runs by creation time, 100 Changes by creation time and
100 Findings by episode opening time, not exhaustive history. It matches only the returned
records by record or target identity/name, operation or Finding description, and recorded
state/outcome. At most 40 matches are displayed; refining the query searches the loaded lists,
not older history. Loading and failed sources remain explicit, and query misses do not prove
that no older record exists. Reopening reads the lists again.

## Object-scoped operational records

Network interfaces, systemd units and containers share a Machine record view. It reads up to
12 Runs and 12 Changes by creation time and 12 Findings by episode opening time for the object's
stable ID, including resolved Findings. The combined view shows at most 12 entries; kind
filters expose each source's loaded records. These are bounded reads, not exhaustive history.
Loading, refresh and failed streams remain explicit; failed streams can be retried independently.

Each record links to its existing detail view. Runs remain visible even when they produced a
Change, including when the Changes stream is unavailable. Runs and Changes can describe the
same attempt, not two separate mutations. Recorded run state and host effect remain distinct;
a resolved Finding does not by itself prove repair. This view observes records and does not
plan, confirm, apply or cancel an operation.

## What the screenshot means

The V4.2 image is an approved product and interface direction built from illustrative data.
It is not a current-product screenshot, a release checklist, or a promise that every pictured
surface will ship. Source and generated contract decide what is **CURRENT**.

## Current limitations that affect safe use

- Authentication uses one local credential; there are no users, roles, RBAC, or named identity.
- Browser sessions are process-local, expire absolutely after 12 hours, and disappear on restart.
- Plain-HTTP browser use requires a numeric loopback bind. Optional [direct HTTPS](../README.md#direct-https-operator-console) validates operator-supplied certificate/key files and snapshots a protected built-console copy at startup. Restart to replace either. This is not proxy support, public exposure or production readiness.
- Rootful Docker socket access is effectively root-equivalent.
- Console host writes are limited to eligible systemd services, MTU and opt-in static Ethernet IPv4, including only the recovery actions supported by each operation. The narrow pre-release direct HTTPS serving shape is accepted; broader production packaging and exposure remain unresolved.
- Container lifecycle lacks authoritative operator-route protection.
- Ordinary systemd execution blocks on unresolved protection. The [interactive decision](operator-decision-api.md)
  can accept specific risks, including interruption of the operator path or agent.
  It cannot grant systemd permission or turn missing verification into success.
- Shared-connection request concurrency is covered for the supported single-process shape;
  this does not establish production readiness or validate multi-process deployment.

## Direction without commitments

LocalPlane is intended to make heterogeneous infrastructure operable through a coherent
model while retaining provider-specific truth. Likely areas of expansion include deeper
Linux exploration, relationships, storage, packages, processes, logs, metrics, applications,
additional runtimes, fleet operation, and automation. Each area requires its own provider,
authority, safety, retention, and recovery decisions before it can move to **CURRENT**.

No ordering or delivery date is implied here.
