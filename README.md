<div align="center">

<br>
<br>
<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/localplane-wordmark-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/localplane-wordmark-light.svg">
  <img src="docs/images/localplane-wordmark-light.svg" alt="LocalPlane" width="360">
</picture>

<br>
<br>

**Observe everything. Manage what you choose.**

<br>

A local-first operations control plane for understanding Linux systems and making guarded,
evidence-backed changes.

<br>

</div>

> [!IMPORTANT]
> **Early development / pre-release.** LocalPlane is not production-ready. Its APIs, data
> model, packaging, and deployment requirements may change.

> [!WARNING]
> **Pre-release single-process operator console.** LocalPlane requires a locally initialized
> master credential. Plain-HTTP browser sessions are loopback development only. The supported
> non-loopback shape is a direct backend HTTPS listener serving one configured built console;
> it is not proxy deployment, public exposure, or a production-readiness claim.

LocalPlane turns provider facts into an operational model: identity, observation, evidence,
ownership, intent, findings, Runs, Changes, verification, recovery, and history. It respects
the system that owns each fact. Missing, stale, or incomplete evidence remains `unknown`;
LocalPlane does not convert uncertainty into a reassuring answer.

Linux is the first deeply supported platform, not the permanent conceptual boundary.

![LocalPlane V4.2 UI direction: host overview, topology, drift, and findings](docs/images/localplane-v4.2-ui-direction-overview.png)

*V4.2 is product and interface direction, not a screenshot of the current application and
not a feature matrix. The implemented Operator Console includes limited systemd service
Composer controls and covers a subset of these surfaces.*

## Current capabilities

| Domain | Observation | Management |
| --- | --- | --- |
| Linux networking | Interfaces, addresses, link state, provider evidence, ownership, intent, reconciliation, provenance, and request-scoped route evidence | Adopt/release an eligible interface, revise retained intent, reconcile MTU, or [apply static Ethernet IPv4](docs/connectivity.md#apply-and-keep-static-ipv4) with device-bound TLS |
| Docker | Containers, runtime state, configuration, ports, mounts, networks, health, bounded logs, current statistics and [selected init pressure and shared bind capacity](docs/project-status.md#investigate-a-docker-workload) on supported hosts | Backend only: start, stop, or restart one validated container through the Docker Engine API. Whether it carries the operator's connection is unresolved. |
| systemd | A bounded loaded-unit estate, unit state, enablement, typed relationships, service/socket/timer detail, lifecycle evidence, and LocalPlane containment | Start, stop, or restart one eligible loaded service through systemd's D-Bus API |
| Storage | On-demand byte and inode availability for eligible ext4/XFS mounts in the agent namespace, with immediate kernel backing and explicit gaps. A separate [local mount report](docs/mount-topology.md) can trace lower devices. | None; read-only investigation |
| System evidence | Saved service startup comparisons and on-demand clock, kernel and local package snapshots | No settings changes or package management |
| Operational records | Observations, evidence, findings, Runs, Changes, verification, recovery, and history | Execute only a published and confirmed typed plan through the shared write path |

The backend has eight host-mutation operation types:

- `network.interface.reconcile_mtu`
- `network.profile.ipv4_static` (opt-in browser decisions only)
- `docker.container.start`, `docker.container.stop`, `docker.container.restart`
- `systemd.service.start`, `systemd.service.stop`, `systemd.service.restart`

There is no generic command, shell, arbitrary Docker request, general D-Bus execution,
terminal, or provider passthrough surface.

The React/Vite Operator Console shows host overview, networking, workloads, systemd,
storage pressure, topology, Runs, Changes, and findings. Its read-only global palette searches observed objects
and bounded recent operational records, then opens their detail views. Authenticated systemd
service start/stop/restart uses the Change Composer. Network interface controls live under
**Intent and drift** and **Configure**; Docker lifecycle controls remain absent. Review the outcomes and
choose Apply once. [Operator decisions](docs/operator-decision-api.md) explain when Keep
is available and how Retry differs from rollback or releasing a hold.
Lost responses reattach to the same Run/Change through bounded reads,
never automatic write replay. See [project status](docs/project-status.md) for scope and limits.

The console distinguishes re-reading stored records from collecting provider evidence.
Network, System and Docker have explicit inventory observation controls; failed observations
do not make older evidence fresh. Overview includes unresolved recovery holds separately from
Findings, and inventory summaries distinguish latest-sighted membership from retained history.
Filesystem observations, container samples and sensitive log/journal reads require their own
controls; the global record reread does not repeat them.

### Follow evidence across the console

- **Network → interface → Modem** (or search `modem wwan0` for that interface).
  Choose **Read modem**. A modem offering 5G may be using LTE. Check registration,
  the matching bearer and installed routes separately; none proves internet access.
  [APN and radio previews](docs/connectivity.md#preview-apn-and-radio-choices) stay in
  memory, disappear on leaving the tab and never activate service. Wireless interfaces
  offer **Wi-Fi → Read Wi-Fi**. [Check a join plan](docs/wifi-join-plan.md)
  locally. Reading again replaces the readings and clears the draft; an older
  agent can show link measurements without reporting supported bands.
- **Wi-Fi → Read Wi-Fi → Hotspot plan** (search `hotspot` and the interface name).
  Check advertised bands, SSID, security, gateway and DHCP range. Overlap checks
  cover only this interface. A capability is not an active connection. Channel
  rules, simultaneous station use and isolation remain unverified. No key is
  collected and nothing is saved, shared or started.
- **Network → Neighbours → Read cache**. Pick a physical interface, or carry
  the selection from Routes or DNS. Filter [kernel cache entries](docs/network-neighbour-cache.md)
  without scanning. An entry does not prove a device is still there.
- **Network → Interfaces → Design link profiles**. Choose Ethernet, VLAN,
  bridge or bond and select eligible physical ports by record ID. Preview and
  download NetworkManager keyfiles locally. Nothing is installed or activated.
- **Network → Routes** or **DNS** (also in Search). Choose an interface record
  to read its stored connectivity snapshot. Switch between the two views to
  keep that record. Routes shows namespace routes, not just that interface;
  follow a policy rule to its table. DNS compares recorded domains offline,
  without sending a query. Re-reading does not refresh stale evidence. Open
  **Connectivity → Observe connectivity** on the record to collect it.
- **Network → Traffic → Set baseline**. Choose **Observe network** for a new
  inventory. Compare dated counters. The [history chart](docs/network-traffic-history.md)
  shows interval averages for comparable samples, not live speed. A reused name is
  not a match; decreases can indicate resets. Leaving Traffic clears the comparison.
- **Network → Uplinks → Installed defaults → Preview metrics**. Select a stored
  interface observation first. Compare known metrics within one report, address
  family and table. Re-reading clears the draft. Rank is not a route decision,
  a reachability test or a change to the host.
- **Network → Uplinks → Open replay** (search `failover replay`). Choose the
  record, consecutive off samples, maximum spacing and hold-down. Gaps break
  the sequence. This replays up to 24 stored sweeps, not probe results; it
  cannot prove an outage or a usable backup, and never switches routes.
- **Network → interface → Intent and drift → Observe management path** checks
  this connection. A failed or wrong-host reply supersedes earlier proof for
  the same endpoints. Stale or unchecked evidence needs a fresh observation;
  re-reading stored records cannot establish a new path.
- **Intent and drift → MTU Runs → Change** or search `MTU recovery` for
  recent Changes and Operations history. Check the current hold separately
  from the original outcome. [Assessment and retry](web/README.md#interface-management-and-mtu)
  target the desired MTU, not the pre-change value.
- **Network → interface → Connectivity**. **Compare scopes** matches an absolute
  name locally without sending it. Separately, select an authorized name and type
  and choose **Resolve name** twice. Compare the last two replies before leaving
  the tab. Partial answers cannot establish address loss. Cached replies do not
  identify the upstream server or prove which interface carried a query.
  Switch to **Configure**. The [Network profile editor](docs/connectivity.md#preview-a-networkmanager-profile)
  previews a draft. For one supported DHCP Ethernet profile, see
  [opt in to IPv4 Apply and Keep](docs/connectivity.md#apply-and-keep-static-ipv4).
  **Opting in changes which addresses and interface can reach the console.**
- **System → Kernel → Observe kernel**. On a confirmed difference, choose
  **Compare resolutions** to see how adopting the running value differs from
  changing the live setting. Neither option writes anything. Observe again
  to check both values; a match does not prove persistence or connectivity.
- **Workloads → Inspect members**. Compare Compose labels and latest inventory
  membership. Open the exact container ID, not its same-named replacement.
  Browser Back restores the project filter. Labels do not prove application ownership.
- **Workloads → container → Lifecycle**. Review recorded ownership, ports and
  network dependencies. Even a confirmed interface cannot rule out a proxy or
  VPN in the container. This view neither clears nor performs a stop.
  **Inspect saved labels** opens **Declaration** or **Labels**. Compare the
  recorded Engine image ID with the tag and container labels. These are not
  verified build or deployment records. The view omits full source URLs;
  that does not mean they were removed from the stored record.
- **Storage → Inspect backup snapshots**. Paste a sanitized `restic snapshots --json`
  array (one repository, up to 50 entries and 128 KiB). Select a full ID and
  compare a path with the declared roots. The text stays in this view; close
  it to clear it. Exclusions are not evaluated. Verify file contents, repository
  integrity and a test restore separately. For a path under a recorded root,
  **Check restore destination** compares the proposed layout with up to 16
  supplied paths. Use sanitized aliases and paths. No overlap is not clearance:
  no destination is read and no dry run or restore is performed.
- **Operations → Changes → open a Change → Change audit**. Compare the original
  Apply confirmation, dispatch and verification with later recovery attempts.
  A grant alone does not prove a retry, and releasing a hold does not rewrite
  the original outcome. This is recorded evidence, not a signed audit export.
- **Overview → Recent runs → Find unfinished runs**, or search `unfinished runs`.
  Choose a state group and open the exact Run ID. Use browser Back to return to the group.
  Separate reads can miss transitions; for attempts beyond the newest 20 per
  state, use exact ID lookup in Operations. Opening a Run does not replay it.
  **Run requirements** explains the next step. Use the service Composer for
  eligible service actions and **Intent and drift → MTU Runs** on the interface
  for MTU actions. For static IPv4, reopen the exact Run at the new address
  to review Keep. Guard expiry alone does not prove restoration.

### Which adapter or controller backs a Linux device?

Run `python -m localplane.device_bindings` locally with LocalPlane installed, or
`PYTHONPATH=src python -m localplane.device_bindings` from a checkout. This read-only
report needs no daemon. It reads `/sys`; use `--sysfs PATH` for a synthetic sysfs tree.

Find the interface and `ifindex`, or block name and `dev` (major:minor). Indented lines
show observed ancestors nearest first, including USB interfaces, devices and upstream
PCI/PCIe functions. Drivers and IDs belong only to their own line. USB speed describes
that device's upstream connection, not Ethernet speed or measured throughput. Root hubs
have no upstream USB connection. No mount or virtual backing is inferred.

Each row is sampled separately, not an atomic inventory or a persistent identity.
Rerun after hotplug. `unknown` means evidence was missing, invalid, ambiguous, unreadable
or changing; `unsupported` means ancestry outside this reader's scope. Scans consider
up to 256 entries per class and paths up to 48 components beneath the sysfs root.

## How a change works

```text
observe and collect evidence
  -> plan
  -> publish an immutable preview
  -> confirm the exact plan and arm any required guard
  -> execute through the owning provider
  -> observe again through the ordinary read path
  -> verify and, if guarded, check the changed path before Keep
  -> recover or hold for an operator when the outcome cannot be proved
```

A **Run** is the request and plan for one typed operation. A **Change** begins only when
execution enters a path on which a host write may occur; it is not proof that a write
occurred. Provider acceptance is not verified success. LocalPlane takes a
fresh observation and evaluates the evidence required by that operation.

## Architecture at a glance

```mermaid
flowchart LR
    Console[Operator Console] -->|same-origin /api/v1| Backend[Backend and SQLite]
    Backend -->|optional direct HTTPS and built assets| Console
    Backend -->|typed Unix-socket protocol| Agent[Host agent]
    Backend -->|opt-in IPv4 writer over system D-Bus| NM[NetworkManager]
    Agent -->|observations and capability checks| NM
    Agent --> Network[Linux networking]
    Agent -->|Engine API| Docker[Docker]
    Agent -->|system D-Bus| Systemd[systemd]
    Agent -->|one fixed MTU operation| Helper[Optional privileged helper]
    Helper -->|set MTU| Network
```

The agent observes provider facts and executes closed provider operations. The backend owns
the operational judgements, persistence, plans, Runs, Changes, and HTTP API. The optional
helper exposes one privileged MTU mutation and is not a general root broker.
The [static IPv4 writer](docs/connectivity.md#apply-and-keep-static-ipv4) runs in
the backend, not through the agent or helper. It needs separate NetworkManager
authorization and a device-bound HTTPS connection.

Docker daemon access is a privileged deployment boundary. On a typical rootful Docker host,
access to its Unix socket is effectively root-equivalent even when the agent process UID is
not root.

## Documentation

- [Architecture](docs/architecture.md) — current components, authority boundaries, and
  deployment topology
- [Product model](docs/product-model.md) — objects, evidence, ownership, intent, Runs,
  Changes, and unknown state
- [Safety model](docs/safety-model.md) — write boundaries, protection, verification, and
  recovery
- [API and topology](docs/api-and-topology.md) — API domains, refresh semantics, and
  evidence-backed relationships
- [Project status](docs/project-status.md) — current, foundational, accepted, future, and
  unresolved work
- [Development](docs/development.md) — local setup, validation, contracts, and repository
  layout
- [Versioned installation](docs/installation.md) — immutable bundle and explicit administrator steps
- [Maintenance and recovery](docs/maintenance-and-update.md) — offline backup, update, compatible revert and same-window restore
- [Operator Console](web/README.md) — frontend behavior and development commands

## Development quick start

These commands start a developer checkout, not a self-contained installed release.
For the versioned bundle contract and its required runtime validation, see
[installation](docs/installation.md).

Requirements: Linux and Python 3.11 or newer. Docker and systemd support depend on the host
and the agent's available provider permissions.

```sh
python3 -m venv .venv
.venv/bin/pip install -e '.[dev]'
```

Initialize the master credential once from the repository root. The parent directory must be
owned by the invoking service identity and must not be group- or world-writable:

```sh
install -d -m 700 var
.venv/bin/localplane-auth init
```

The command creates `var/localplane-master.secret` atomically with mode `0600`, refuses to
overwrite it, and prints the generated credential once. Store that output securely. Normal
backend startup never creates or replaces the credential and fails closed if the file is missing,
malformed, unreadable, or insecure.

Start the agent and backend in separate terminals:

```sh
.venv/bin/localplane-agent
```

```sh
.venv/bin/localplane-backend
```

The agent handles `SIGTERM` and `SIGINT` by stopping its accept loop and removing its
Unix socket, allowing a clean restart. Existing daemon request handlers are not drained;
an interrupted in-flight operation must not be assumed to have completed or been undone.

The backend listens on `127.0.0.1:8080` by default, without mounting console assets. API and automation callers send
`Authorization: Bearer <master-secret>`. The Operator Console exchanges the master credential
once for an `HttpOnly`, `SameSite=Strict` browser cookie. Sessions expire absolutely after 12
hours, do not slide, and are invalidated by backend restart or logout.

Interactive API documentation at `http://127.0.0.1:8080/docs` and the generated contract at
`http://127.0.0.1:8080/openapi.json` are authenticated surfaces too.

### Direct HTTPS Operator Console

For the supported direct, same-origin console shape, use the [web toolchain](web/README.md#requirements)
and configure the backend with operator-supplied paths before startup. Use a fresh shell
with the ordinary listener settings, not the device-bound profile configuration.

```sh
set -eu
(cd web && npm ci && npm run build)
export LOCALPLANE_CONSOLE_DIR="$HOME/localplane-console" # replace with a new service-owned path
if test -e "$LOCALPLANE_CONSOLE_DIR" || test -L "$LOCALPLANE_CONSOLE_DIR"; then
  echo "choose a new console directory" >&2
  exit 1
fi
mkdir -m 0700 "$LOCALPLANE_CONSOLE_DIR"
mkdir -m 0700 "$LOCALPLANE_CONSOLE_DIR/assets"
install -m 0600 web/dist/index.html "$LOCALPLANE_CONSOLE_DIR/index.html"
for asset in web/dist/assets/*; do
  case "$asset" in *.map) continue ;; esac
  install -m 0600 "$asset" "$LOCALPLANE_CONSOLE_DIR/assets/${asset##*/}"
done
export LOCALPLANE_HOST=192.0.2.10 # replace with the operator-controlled HTTPS address
export LOCALPLANE_TLS_CERT_PATH=/path/to/operator-console-cert.pem
export LOCALPLANE_TLS_KEY_PATH=/path/to/operator-console-key.pem
.venv/bin/localplane-backend
```

Open `https://192.0.2.10:8080/` after replacing the example address. `8080` is the default;
set `LOCALPLANE_PORT` when the backend uses a different operator-selected port.

`LOCALPLANE_TLS_CERT_PATH` and `LOCALPLANE_TLS_KEY_PATH` are a pair: set neither for the
default HTTP development mode, or set both for direct HTTPS. HTTP startup accepts only a numeric
loopback `LOCALPLANE_HOST`; `localhost` is not bind-proof. A non-loopback bind requires the TLS
pair. The key must be a service-owned, unencrypted PEM regular file with mode `0400` or `0600`.
Certificate and key paths reject links and hard links and require trusted directory ancestors that
are not group/other writable (apart from a root-owned sticky directory). The certificate's trust,
hostname coverage, and expiry remain the operator and browser client's responsibility. The backend
loads the operator-supplied files into its in-process TLS context memory; it does not copy their
contents into LocalPlane records or return them through the API or console. LocalPlane does not
issue, provision, or upload certificates or keys.

`LOCALPLANE_CONSOLE_DIR` must name the new protected installed copy, not an arbitrary checkout
directory. Its parent directories must already be trusted and not group/other writable; for a
same-user service, a suitable location below a protected home directory is illustrative, not an
assumption about every home directory. Do not broadly change permissions on a checkout or existing
parent to make this pass. Group/other-writable build files and asset directories fail closed.
The trusted path check allows a root-owned sticky ancestor, as for TLS inputs.

Only the installed build's index and flat, fingerprinted compiled assets are admitted (at most 512
entries, 16 MiB per asset, 64 MiB total, and a 1 MiB index). Startup takes an in-memory snapshot;
requests do not look up files. Restart the backend to replace the installed build or rotate the
certificate/key. The index is `no-store`; assets use ETag revalidation. Same-origin `/api/v1`
requests and real SPA deep links are supported, but API, docs, and OpenAPI paths retain their
normal authentication and errors rather than falling back to the index. This is not a source-tree/
general file server. Do not put a reverse proxy or TLS terminator in front of this supported shape,
and do not treat TLS, authentication, or an available capability as permission to apply a change.

The privileged helper is not needed for observation or Docker/systemd lifecycle actions.
It is needed for the MTU write and requires an explicit peer UID or GID allowlist. See
[Development](docs/development.md#optional-privileged-helper) before enabling it.

## Direction and limits

LocalPlane's current foundation is single-host and Linux-first. The longer-term direction is
a coherent control plane for systems, networks, workloads, and applications that preserves
provider-specific semantics while unifying evidence, relationships, operations,
verification, recovery, and history.

That direction is non-promissory. Host exploration beyond the implemented domains, unified
logs and metrics, storage and package management, first-class applications, fleet operation, automation,
and terminal access are not current capabilities. See [Project status](docs/project-status.md)
for the authoritative classification.

## Licence

LocalPlane is licensed under the [Apache License 2.0](LICENSE). Third-party font notices and
licence text are recorded in [NOTICE](NOTICE).
