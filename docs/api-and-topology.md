# API and topology

[Back to the repository overview](../README.md)

The HTTP API exposes LocalPlane's normalized operational model. It does not provide generic
access to provider protocols, and this document does not duplicate the generated schema.

For exact paths, request bodies, response fields, and enums, use the committed
[OpenAPI snapshot](../web/openapi.json) or run the backend and open `/docs`.

## Current topology

```mermaid
flowchart LR
    Console[Operator Console] -->|same-origin /api/v1| API[FastAPI backend]
    API -->|optional direct HTTPS and built assets| Console
    API --> Store[(SQLite)]
    API -->|AF_UNIX typed protocol| Agent[Host agent]
    Agent -->|sysfs and netlink| Linux[Linux network state]
    Agent -->|HTTP over AF_UNIX| Docker[Docker Engine]
    Agent -->|org.freedesktop.systemd1| Systemd[systemd]
    Agent -->|fixed MTU request| Helper[Privileged helper]
    Helper -->|set MTU| Linux
    Agent -->|observations and capability checks| NM
    API -->|opt-in profile writer over system D-Bus| NM[NetworkManager]
```

The console calls `/api/v1` on its own origin. In development, Vite proxies `/api` to the
loopback backend because the backend has no CORS middleware. The proxy is a development
convenience, not a security boundary. For non-loopback console access use
[direct backend HTTPS](../README.md#direct-https-operator-console), not a TLS proxy.

## Authentication

Every current user-facing API operation requires authentication. Automation and API clients send
`Authorization: Bearer <master-secret>`. `POST /api/v1/session` requires that master Bearer and
returns a derived browser session only through `Set-Cookie`; `GET /api/v1/session` reports bounded
session state, and cookie-authenticated `DELETE /api/v1/session` revokes it.

Ordinary operations accept either the master Bearer or a valid browser cookie. Cookie-authenticated
POST, PUT, PATCH, and DELETE require an exact same-origin value, with at most one configured Vite
development origin. Missing and foreign origins fail with 403. Bearer calls do not require Origin.
`/docs`, `/redoc`, and `/openapi.json` are protected too. Authentication identifies no person and
does not replace the Change Engine or provider/privilege safety boundaries.

## API domains

| Domain | Purpose |
| --- | --- |
| Status, installation, host, agent | Backend status, build and schema diagnostics, stored host identity, agent connectivity and cached capabilities |
| Network | Interfaces, intent, protection, reconciliation, traffic history, connectivity, radio and neighbour evidence, diagnostics and profile decisions |
| Docker | Stored containers plus explicit refresh, bounded log reads, current statistics and [selected workload evidence](project-status.md#investigate-a-docker-workload) |
| systemd | Stored loaded units, explicit bounded inventory refresh and on-demand service journal reads |
| Storage | Transient filesystem capacity and immediate backing evidence in the agent's mount namespace |
| System | Saved service startup audit and transient clock, kernel and local package evidence |
| Management path | Request-scoped connection/route evidence and stored protection context |
| Observations | Sweep history and completeness |
| Findings | Durable drift and ownership-conflict records |
| Runs | Create, inspect, preview, confirm, apply, keep a guard, cancel, and grant a bounded self-impact override |
| Changes | Inspect mutation history and unresolved recovery holds; confirm, retry, or resolve recovery through separate endpoints |

The committed OpenAPI document defines the supported routes for this pre-release snapshot;
it is not a long-term compatibility guarantee.

## Reads, observations, and records

Most `GET` routes read stored state and never contact the host. Provider observation is
explicit so a response can distinguish a stored fact from a new read:

- `POST /network/observations/refresh`
- `POST /docker/containers/observations/refresh`
- `POST /systemd/observations/refresh`
- `POST /management-path/observations/refresh`

`GET /systemd/startup-audit` compares saved service observations. For fresh evidence
use `POST /system/clock/observe`, `POST /system/kernel/observe` or
`POST /system/packages/observe` with **no body or query string**. These authenticated
reads share one agent slot, with eight seconds and 256 KiB per read. Nothing is
recorded. Capability describes the read mechanism, not access to each source.
`system_busy` means wait for the prior worker to exit, even after `timeout`.
`unsupported_method` can indicate an older agent. `unauthorized_peer` concerns
backend access to the agent, not the browser session.

Filesystem observations, container logs/statistics and service journal reads also use `POST`.
They collect on demand, not as a side effect of navigation or the console's global stored-record
reread. Content reads retain their separate acknowledgment boundary. Filesystem evidence and
container samples are transient; a new read does not establish retained inventory membership.

`GET /agent` and `GET /agent/capabilities` are exceptions to store-only GET behavior: they
perform a handshake and record identity and the agent's cached capability evidence. A handshake
does not rediscover provider capabilities or refresh inventories. The console dates these checks
separately and excludes them from the global stored-record reread.
`GET /installation` asks the agent for its identity without recording the reply.
Check the source and reachability before relying on a reported build.

`GET /history/runs` and `GET /history/changes` list this host's stored LocalPlane attempts,
not host activity or live state. `domain` (operation namespace) and `risk` combine with Run
`state` or Change `result`, `mutation`, `verification` and `recovery`. `total_count` counts
all matches before taking the newest `limit` (default and maximum 100). Risk comes only from
the matching Run's published preview. `unknown` includes missing or inconsistent evidence;
`medium_or_higher` includes only medium and high. These lists do not re-evaluate plans.

`GET /changes/recovery-holds` is a pure stored read. Its `total_count` counts all unresolved
holds, independently of the bounded `changes` list; `count`, `limit` and `truncated` describe
the displayed page. A later release does not rewrite a Change's original recovery-required
outcome, but excludes it from this unresolved-hold result.

Inventory `count` fields count retained records, not necessarily current provider objects.
`observed_in_latest_sweep` states membership in the latest recorded inventory, independently
of each observation's age and fidelity. Partial or failed collection does not prove absence.
Each sweep also publishes its own `freshness` and `age_seconds` under the configured backend
TTL. Fresh targeted object evidence cannot make an older full inventory current, including an
inventory that returned no objects.
The console preserves history and qualifies relationship counterparts with this evidence.

Address `valid_lifetime_state` and `preferred_lifetime_state` distinguish `unknown`, `finite`
and `infinite`; the corresponding nullable seconds retain finite zero. Only an explicit kernel
infinite sentinel establishes no expiry. Older null lifetimes without that distinction remain
unknown until observed again; they cannot be safely backfilled as infinite.

Adoption, release, intent revision, Run creation/confirmation/cancellation, recovery
confirmation/resolution, and the self-impact override change LocalPlane records only.

Six `POST` routes under `/api/v1` can result in a host write:

- Bodyless `/runs/{id}/apply` and `/changes/{id}/recovery/retry` for retained MTU
  reconciliation (helper), Docker container or systemd service start/stop/restart.
- [Browser decisions](operator-decision-api.md) `/runs/{id}/operator-apply` and
  `/changes/{id}/recovery/operator-retry` for MTU and systemd services only.
- `/runs/{id}/profile-apply` and `/runs/{id}/profile-keep` for the
  [opt-in NetworkManager Ethernet DHCP-to-static IPv4 transaction](connectivity.md#apply-and-keep-static-ipv4).
  This writer is not an agent RPC, helper command or generic Run executor.

The profile plan publishes a Run without changing networking. Use `GET /runs/{id}/profile-status`
to review it. Both decisions require the device-bound HTTPS console, a browser session
(not Bearer), exact same-origin `Origin`, the preview ID and digest, a session-bound
review token and `accept_outcomes: true`. Apply saves and reapplies under a timed device
checkpoint. Keep requires a new connection at the new address, fresh review and the exact
Change ID. It destroys the verified checkpoint only after checking the path, receipts
and both settings layers. [Request bodies and recovery](operator-decision-api.md#apply-and-keep-an-ethernet-ipv4-change)
describe what to inspect if a reply is lost. Never replay either request.

`/changes/{id}/recovery/operator-release` and `/changes/{id}/recovery/profile-release`
only release reviewed holds; they do not restore the host or establish success. Profile
inspection cannot substitute for a missing receipt. A lock may persist indefinitely.
See the [safety model](safety-model.md).

## Reading a Run

Read `preview.what.kind` on the Run or `preview.kind` in a Run list. The
[three plan shapes](product-model.md#field-changes-actions-and-profiles) are
`field`, `action` and `profile`. The Change uses `change_kind`. Use
`profile-status` for the requested IPv4 settings.

Ordinary MTU Apply requires the target off the management path for an unguarded
plan and on it for a guarded plan. An unknown path blocks ordinary MTU execution
but can be a warning for an explicit browser decision. Docker and systemd
lifecycle actions have no automatic rollback. Check the [operation-specific
gates](safety-model.md#ordinary-execution-gates) and inspect the Change rather
than repeating an uncertain write.

## Object and relationship topology

```mermaid
flowchart TB
    Host[Host]
    Interface[Network interface]
    Address[Address and route evidence]
    Container[Docker container]
    Network[Docker network]
    Unit[systemd unit]
    Run[Run]
    Change[Change]
    Finding[Finding]

    Host --> Interface
    Interface --> Address
    Container --> Network
    Network -. evidence-backed join .-> Interface
    Unit -->|typed requirement or activation relation| Unit
    Run --> Interface
    Run --> Container
    Run --> Unit
    Run --> Change
    Finding --> Interface
```

Relationships use authoritative identifiers and typed provider evidence. Docker bridge
relationships join on network IDs and published IPAM/link evidence, not display names.
systemd preserves distinctions between requirements, ordering, conflicts, activation, and
outcome handling. Ordering is not treated as dependency.

A target may be current, referenced but not observed, external to the bounded inventory, or
unresolved. The API retains that distinction instead of fabricating a complete graph.

## Console coverage

The console consumes the integrated contract for overview, network, Docker, systemd,
management-path evidence, sweeps, findings, Runs and Changes. Explicit inventory observation
is followed by a stored-record reread; if that reread fails it can be retried without collecting
again. Observation and stored-read failures remain separate from the age of retained facts.
Separately, [service Lifecycle](service-restart.md) shows the direct result of an explicit,
bodyless management-path observation for the browser connection, not a revised preview.
Observation does not authorize an operation. The console provides separate MTU and
service decisions, eligible hold reviews and the opt-in IPv4 workflow. It does not
offer Docker lifecycle controls.
Topology renders only evidence-backed, membership-qualified relationships and identifies
missing coverage rather than inferring that there are no objects.

The V4.2 image in the repository overview includes directional surfaces with no current
contract. It must not be used to infer API or topology support.

## Contract workflow

`web/openapi.json` is the committed backend snapshot and
`web/src/api/schema.d.ts` is generated from it. When the backend contract changes, refresh
both from the same running backend and review the pair together. Commands and safety notes
are in [Development](development.md#openapi-and-generated-types).
