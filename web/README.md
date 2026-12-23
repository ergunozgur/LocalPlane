# LocalPlane Operator Console

[Back to the repository overview](../README.md)

The authenticated browser interface for LocalPlane, a local-first operations control plane for
understanding Linux systems and making guarded, evidence-backed changes.

**Observe everything. Manage what you choose.**

> [!IMPORTANT]
> **Experimental and pre-release.** The console covers a subset of the product direction.
> Interfaces, data shapes, and layout may change.

> [!WARNING]
> The console requires a derived browser session. Plain-HTTP browser sessions are supported only
> for loopback development. For non-loopback access, use [direct backend HTTPS](../README.md#direct-https-operator-console)
> with one backend process serving a protected build on the same origin. This does not
> support reverse-proxy termination or imply production readiness.

## Current behavior

The console presents stored and explicitly sampled backend data for host overview,
networking, workloads, systemd, storage, topology, Runs, Changes, and findings. It preserves evidence,
freshness, and `unknown` values instead of filling gaps with fallback data.

For loaded systemd services:

- Open a service's Lifecycle tab and plan start, stop or restart.
- Open its Change Composer, inspect the exact target and likely effects, then choose the named Apply action once. Access can drop. There is no service rollback or Keep.
- Reopen the same durable Run from Operations, refresh its state and inspect its Change for mutation and verification outcomes.
- Cancel only before the write boundary. Closing Composer does not cancel execution or imply rollback.

A lost response is an unknown outcome. Composer uses session storage to retain the
Apply attempt across reloads in this tab. It rereads records without replaying the
write. Inspect the same Run and Change, including any [recovery hold](../docs/project-status.md#recovery-console-and-durable-continuity),
before considering another action.

### Interface management and MTU

1. Use **Network → Observe network**, then open the interface’s **Intent and drift** tab. Refreshing stored records alone does not observe the host. Adoption records the observed MTU and admin state. Save a revision to change desired values, adopt runtime to replace all controlled values from observation, or release to stop tracking drift. These are record changes, not writes or rollback. Admin state cannot be applied here.
2. For MTU drift, observe the management path from the actual connection and choose **Plan MTU**. Loopback cannot prove the path. Review the Run and exact outcomes, then choose **Apply MTU** once or cancel. A stale plan needs a new preview.
3. If offered, the guard must arm before writing. Request **Keep** over the changed path before expiry to prevent reversal. Otherwise the agent attempts restoration. A late Keep request can collect the result but can still keep a change if the guard is holding. Without a guard there is no timed reversal or Keep.
4. Reopen the same ID under **MTU Runs** after navigation or response loss. Follow **Change → MTU recovery**. **Refresh recorded status** reads stored evidence; it does not attempt recovery. Check the lock and attempts before acting. Never repeat an uncertain request.
5. **Assess current MTU** needs a matching physical interface with a permanent MAC and a separate proven management path. Proof of the original **desired** MTU releases the hold; missing evidence does not.
6. **Retry MTU once** checks again and may write the original desired value, even on the management path. Connectivity can drop; no automatic rollback or Keep protects Retry. **Release hold** only unlocks. See [operator decisions](../docs/operator-decision-api.md) for reachability and limits.

Rollback targets the **previous** MTU. Only a restoration readback can verify it, not guard expiry, a write acknowledgement or hold release. Neither recovery nor rollback rewrites the original outcome. A verified MTU does not prove traffic delivery or persistence after reboot.

### Ethernet IPv4

After observing connectivity, open **Configure** to compare a profile draft.
Preview does not apply it. Only the [device-bound HTTPS workflow](../docs/connectivity.md#apply-and-keep-static-ipv4)
can change one eligible NetworkManager Ethernet profile from DHCP to static IPv4.
Arrange independent access and save the new-address Run link **before Apply**.
The 60-second device checkpoint starts before the save. Reconnect at the new
address through that device, review the same Run and choose Keep to retain the
change. On response loss, inspect the Run and Change; never replay either decision.
Expiry does not prove that the saved profile or access was restored.

The committed OpenAPI snapshot and generated types are integrated with the backend in this
tree, including systemd lifecycle planning and execution records. Contract availability does
not make a console control exist.

## Current surfaces

- **Overview** — host identity, estate counts, operational summary, attention, and recent
  records.
- **Network** — interface state, intent and drift, [traffic history](../docs/network-traffic-history.md),
  routes, DNS, uplinks, [neighbours](../docs/network-neighbour-cache.md),
  [radio evidence and diagnostics](../docs/connectivity.md). Downloading
  [link profiles](../docs/network-link-profiles.md) does not install or activate them.
- **Workloads** — retained Docker container list/detail, provider-derived Compose-project grouping,
  explicit read-only Docker inventory refresh with complete/partial/uncertain outcome and stored-list
  re-read recovery, bounded logs, and on-demand current statistics. Latest-inventory membership,
  observation freshness, runtime and health remain separate; the project breadcrumb and
  `/workloads?group=<project>` filter the list to that exact provider label.
  [Compare saved inventories](../docs/inventory-comparison.md) by object ID.
  Lifecycle evidence cannot rule out a container carrying your connection.
  There are no Docker start, stop or restart controls.
- **System** — bounded loaded systemd units with state, enablement, relationships, and typed
  service/socket/timer detail; the unit-type dropdown and `/system?type=<unit-type>` filter the
  list together. In Sockets, search recorded listener kinds and addresses and inspect
  activation relationships, not live port checks. The Timers view lists known upcoming times first.
  Use the section links or **Search objects** (Ctrl/Cmd+K) for:
  - **Startup** (`/system?view=startup`) — compare saved service enablement and runtime.
    Follow service or trigger links to investigate; re-reading the audit does not refresh units.
  - [Clock](../docs/system-clock.md) (`?view=clock`) — compare UTC, local time and sync evidence.
  - [Kernel](../docs/system-kernel.md) (`?view=kernel`) — compare live sysctls with ordered declarations.
  - [Packages](../docs/system-packages.md) (`?view=packages`) — inspect installed versions, holds and
    cached candidates, not verified upgrades.

  Only the dedicated **Observe** buttons collect these three snapshots. On a transient
  failure, **Earlier result** shows the last successful read and its time. Leaving the
  view or losing access clears it. If busy, wait for the prior read to exit and try
  again. A timeout does not guarantee immediate exit. No system settings change.
- **Operations** — Runs, Changes, and findings with detail views and backend-backed filters.
- **Topology** — evidence-backed network and container relationships inside the overview.
- **Settings** — appearance, session state and explicit **Read installation diagnostics**
  for build, schema and maintenance evidence. Recorded agent data is not a live check.
- **Storage** — on Overview, choose **Observe filesystems** for a single sample. Compare the
  lowest available byte and inode percentages separately. Select a mount for exact counters
  and open that observation in Storage without another read. Bind mounts can share capacity;
  the rows are not additive. The handoff stays in memory, not browser history. Refreshing
  replaces the sample and clears the selection, even if a mount ID is reused. After a
  failed read, an earlier sample may be available separately for reference, not selection.
  Storage shows per-mount capacity and inode pressure, with immediate kernel backing only
  where supplied. System/virtual and unsupported/unresolved mounts remain separately reachable;
  the console does not infer disk topology, health, SMART or reclaimable space.
  Inspecting supplied backup snapshot metadata does not access a repository,
  verify its contents or perform a restore.
- **Search objects** — a read-only palette available from every authenticated route with the
  app-bar button or Ctrl/Cmd+K. Search objects, views and bounded recent Runs, Changes
  and Findings. Type `> restart` followed by a service name to stage an action in
  Lifecycle. Selection does not create a Run or execute anything. Lists are fetched
  on open, not while typing. Partial read failures remain visible.

Network charts use stored samples, not a live feed. Conditional interval averages
are not current speeds. General host metrics and Docker Engine system information
have no corresponding API here; unavailable data is not zero.

## Trace recorded evidence

- **Home → Summary → Observation** compares Network, System and Docker inventory
  attempts by receipt. Completion time and freshness describe the attempt, not every
  object. Prior OK searches only the latest 20 sweeps across sources. Open a source
  for its stored list; collection requires the separate observation or refresh button.
- **System → Services → service → Timeline** (or search `timeline sshd.service`)
  shows one stored observation, not a failure history. State transitions need not
  date a failure. **Open service journal** stays on that unit when service facts
  are available. Opening it does not read messages.
- **Operations → Findings → MTU drift → MTU history candidates** filters the latest
  50 Changes for that object. Candidates do not prove cause. Check the exact **Run**
  for the finding named in its preview, guard and verification, then **Change** for
  the hold and recovery attempts. Opening these views performs no recovery.
  Neither expiry nor release proves restoration.
- **Workloads → running container → Resources → Pressure and limits**: choose
  **Observe pressure**, then **Reobserve pressure** to [compare two reads](../docs/workload-pressure-reads.md).
  Counter increases are not rates. Gauges are snapshots. Leaving Resources clears
  the pair; comparison requires Web Crypto in a secure context.
- **Storage → Find Docker consumers** searches stored mounts, not a filesystem sample.
  Bind sources are paths on the Docker daemon host. A match does not prove shared storage
  or current use. Open a row for that object's **Mounts** (`?tab=mounts`); the latest
  record may differ. In **Networking → Network stack**, follow a full-ID declaration to
  its target or direct consumer. This does not verify a shared namespace. Names, prefixes
  and retained-only records cannot establish a current link. Back returns to the previous
  object, not a saved snapshot; recheck inventory membership and observation time.
- **Network → interface → Connectivity → Resolver evidence → Compare scopes** compares
  an absolute name such as `app.corp.example.` against recorded systemd-resolved domains.
  No query is sent. Global and selected-link evidence is partial: other links may tie or
  match more closely. The result does not identify which server answered.
- **Workloads → container → Logs** opens without reading output. **Read recent logs**,
  changing the line limit and rereading contact Docker for a bounded tail, not a stream.
  **System → service → Journal** requires acknowledgment and reads the current boot's last
  15 minutes for that exact unit (up to 100 entries); manager messages may be absent.
  Both can contain sensitive text. Check truncation and journal-file coverage warnings.
  Message and stream/priority filters only narrow the loaded excerpt. Clear filters to
  see all loaded rows; **Earlier result** is not a successful fresh read.

## Not implemented

- Users, roles, RBAC, named identity, or persistent/multi-process browser sessions
- Reverse-proxy trust or a production deployment contract
- Continuous live inventory monitoring
- General host replay (uplink replay only evaluates a policy against saved sweeps)
- General host metrics, unified logs, storage or package management, user or process management
- Arbitrary command execution, dashboard editing, terminal access, fleet operation, or automation

The V4.2 image in the repository overview is product/interface direction, not a capture of
this application and not a current feature matrix.

## Backend relationship

The console is a client of the LocalPlane HTTP API. It has no direct connection to the
agent, helper, Docker, systemd, or the host.

It calls `/api/v1` on its own origin. Because the backend registers no CORS middleware, the
Vite development server proxies `/api` to the backend without rewriting the request origin.
The proxy is a development convenience, not a security boundary.

Container logs, statistics and [selected workload evidence](../docs/project-status.md#investigate-a-docker-workload)
use `POST` for on-demand reads. They do not write the host or LocalPlane records.

## Requirements

- Node.js 22.20.0 to match CI
- npm with the committed lockfile
- For local development, a running loopback backend with an initialized master credential

## Quick start

Initialize authentication and start the backend as described in the repository quick start.
Then, from `web/`:

```sh
npm ci
npm run dev -- --host 127.0.0.1 --strictPort
```

On first load, enter the master credential. The console sends it only in the Bearer header of the
session-exchange request, clears its React input state after submission, and thereafter uses the
derived `HttpOnly` cookie. It does not store the master in browser storage.

This starts the development server on `http://127.0.0.1:5178`. It proxies `/api` to
`http://127.0.0.1:8080` by default:

```sh
LOCALPLANE_API_ORIGIN=http://127.0.0.1:8080 npm run dev -- --host 127.0.0.1 --strictPort
```

Build production assets:

```sh
npm run build
```

Output is written to `web/dist`. Building assets does not establish a production serving or
security topology.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOCALPLANE_API_ORIGIN` | `http://127.0.0.1:8080` | Backend origin proxied by the development server and read by `api:snapshot` |
| `LOCALPLANE_API_BEARER` | none | Required master Bearer credential for `api:snapshot`; never written to generated files |

There is no build-time API-base setting. The built console calls `/api/v1` on the origin that
served it.

## Development commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Type-check and build production assets |
| `npm run preview` | Serve built assets locally for inspection |
| `npm run typecheck` | Run the full TypeScript project check |
| `npm run lint` | Run ESLint |
| `npm test` | Run the test suite once |
| `npm run test:watch` | Run tests in watch mode |
| `npm run api:snapshot` | Replace the committed OpenAPI snapshot from a running backend |
| `npm run api:types` | Regenerate TypeScript declarations from the snapshot |

## System unit relationship investigation

System unit Relationships includes **References from this unit** (the latest stored unit
observation) and **Referenced by** (source observations from the latest loaded-unit inventory
snapshot). The shared filter matches kind, group or unit. Incoming links open the source unit's
Relationships tab and preserve the original source-to-target relation kind; they do not invent
inverse relations or predict action effects.

Incoming references require an exact same-host resolved/current target object ID. Historical
unresolved IDs are excluded, as are candidate edges with demonstrably conflicting alias ownership
in the snapshot. Inventory status/time/freshness, issues and source observation fidelity/gaps
remain visible. A newer targeted read does not replace the incoming inventory snapshot, and a
failed latest inventory never falls back to a previous successful one. Missing/unloaded units,
unresolved targets and unreported relationship properties remain outside coverage—even an `ok`
inventory or an empty result cannot prove that a unit has no dependents or that an action is safe.

## OpenAPI and generated types

`openapi.json` is the committed backend contract snapshot. `src/api/schema.d.ts` is generated
from it with `openapi-typescript`, allowing a clean checkout and CI to type-check without a
running backend.

To refresh both against the intended loopback backend:

```sh
LOCALPLANE_API_ORIGIN=http://127.0.0.1:8080 \
  LOCALPLANE_API_BEARER='<master-secret>' npm run api:snapshot
npm run api:types
```

Both commands write generated files. Refresh and review the pair together whenever the
backend contract changes.

## Project structure

```text
web/
  src/
    api/           request boundary, endpoint adapter, and generated schema
    components/    layout, primitives, object workspaces, and semantic views
    dashboard/     overview grid and density model
    domain/        vocabulary, formatting, and execution presentation
    hooks/         request state and layout hooks
    auth/          authenticated boot, login, expiry, and logout boundary
    identity/      no-user authenticated attribution seam
    preferences/   appearance preferences
    routes/        domain pages and object detail routes
    styles/        design tokens and base styles
    assets/fonts/  self-hosted third-party webfonts
  openapi.json     committed backend contract snapshot
  scripts/         contract refresh tooling
```

## Security and licences

The console establishes a browser session but adds no user, role, or client-side authorization
model. Authentication remains separate from the backend's operation-safety and privilege
boundaries. Plain HTTP remains loopback-development-only. The backend must terminate
the operator's connection itself. Read the repository [safety model](../docs/safety-model.md)
before changing deployment.

LocalPlane is licensed under the [Apache License 2.0](../LICENSE). The bundled Inter,
JetBrains Mono, and Instrument Serif files, their immutable sources, hashes, copyrights, and
licence text are recorded in [NOTICE](../NOTICE).
