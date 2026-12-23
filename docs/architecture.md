# Architecture

[Back to the repository overview](../README.md)

LocalPlane is an early, single-host control plane. Its current architecture keeps provider
access, operational judgement, persistence, and privilege in separate components.

## Current component topology

```mermaid
flowchart TB
    Browser[Operator Console]
    Backend[Backend<br/>FastAPI and SQLite]
    Agent[Host agent]
    Helper[Privileged helper<br/>one MTU operation]
    Kernel[Linux networking<br/>sysfs and netlink]
    Docker[Docker Engine API<br/>Unix socket]
    Systemd[systemd system manager<br/>D-Bus]
    NM[NetworkManager]
    Tail[Tailscale evidence]

    Browser -->|same-origin /api/v1| Backend
    Backend -->|optional direct HTTPS and built assets| Browser
    Backend -->|closed newline-JSON protocol<br/>AF_UNIX| Agent
    Backend -->|opt-in IPv4 writer over system D-Bus| NM
    Agent --> Kernel
    Agent --> Docker
    Agent --> Systemd
    Agent -->|observations and capability checks| NM
    Agent --> Tail
    Agent -->|closed helper protocol<br/>AF_UNIX| Helper
    Helper -->|set interface MTU only| Kernel
```

### Operator Console

The console is a React/Vite client of the HTTP API. It has no direct connection to the
agent, helper or host providers. It reads stored records, requests observations and
lets the operator adopt an interface, revise intent or release it without changing
the host. [Browser decisions](operator-decision-api.md) can apply eligible systemd
service actions, reconcile MTU and, with separate setup, change one Ethernet IPv4
profile. Recovery controls depend on the operation. Docker lifecycle is available
through the backend API, not the console.

### Backend

The backend owns:

- the HTTP API and public representations;
- normalized objects, observations, intent, findings, Runs, and Changes;
- ownership, management, protection, health, freshness, and reconciliation judgements;
- planning, confirmation, execution eligibility, verification, and recovery state;
- the SQLite store and its numbered, checksummed migrations.

Provider state is not copied into a second authoritative mirror. LocalPlane persists what it
observed, the evidence behind it, and LocalPlane's own intent and history.

The backend also talks **directly** to NetworkManager over the system bus for the
[opt-in DHCP-to-static IPv4 transaction](connectivity.md#apply-and-keep-static-ipv4).
The agent supplies evidence, not a write RPC. The backend checks the connection and
provider authority, creates a 60-second device checkpoint, saves the profile and
reapplies it. Keep requires a new connection to the new address through that device
and fresh verification. Expiry alone proves neither restoration nor access.

### Agent

The agent collects host evidence and owns ephemeral host handles. It checks request
and provider preconditions and reports typed outcomes. It cannot grant operator
authority. Its Unix-socket protocol has a closed method vocabulary and bounded messages.

Provider integration follows the provider's authoritative interface where available:

- Docker through the Docker Engine HTTP API on a Unix socket;
- systemd through `org.freedesktop.systemd1` on the system D-Bus;
- Linux network observation through sysfs and netlink, with a bounded route query;
- NetworkManager and Tailscale as evidence sources for ownership/provenance;
- filesystem capacity and selected workload evidence in the agent's namespace,
  plus on-demand clock, kernel and local package reads.

There is no caller-selectable command, argv, Docker endpoint, D-Bus destination, object
path, member, signature, or arbitrary provider method.

### Privileged helper

The helper is a separately versioned boundary for one fixed kernel mutation: setting an
interface MTU. It validates peer credentials before parsing a request and exposes no shell,
executable path, arbitrary arguments, or general network administration primitive.

Docker access is different: the agent talks directly to the daemon. A rootful Docker socket
is effectively a host-authority boundary and must be treated as privileged deployment
access, even though it is not held by the helper.

## Authority boundaries

```mermaid
flowchart LR
    Providers[Provider truth] --> Observations[Observed facts and evidence]
    Observations --> Judgements[Backend judgements]
    Intent[LocalPlane intent] --> Judgements
    Judgements --> Plans[Immutable plans]
    Plans --> Decision[Confirmation and current checks]
    Decision -->|if eligible| TypedDispatch[Closed typed dispatch]
    TypedDispatch --> Providers
    Providers --> FreshRead[Fresh provider read]
    FreshRead --> Verification[Verify and settle any guard]
    Verification --> Outcome[Recorded outcome and any recovery hold]
```

Providers remain authoritative for the facts they own. LocalPlane is authoritative for its
own intent, records, policy decisions, and audit history. The interface between them is
typed rather than reduced to a generic resource action.

## Current request and observation model

Stored `GET` routes normally read the database and do not contact the host. Explicit refresh
routes contact providers and record observations. Docker logs and current statistics are
on-demand samples and are not stored as a metrics or log database.

`GET /api/v1/agent` and `GET /api/v1/agent/capabilities` perform a handshake
and can update LocalPlane records, not the host. `GET /api/v1/installation`
also contacts the agent but does not ingest the reply. Recorded identity is
not proof that the agent is reachable.

## Current deployment boundary

The backend binds to loopback by default and fails closed without a restrictively stored master
credential. API callers use that credential as a Bearer token. Browsers exchange it once for a
random, in-memory session whose raw token is delivered only in an `HttpOnly`, `SameSite=Strict`
cookie. Cookie-authenticated unsafe requests require an exact accepted `Origin`; Bearer requests
are Origin-exempt. Sessions expire absolutely after 12 hours and are invalidated by restart.

The default is numeric-loopback HTTP for development, without a console mount.
For [direct HTTPS](../README.md#direct-https-operator-console), one backend process
terminates TLS with an operator-supplied certificate and key. Configure a protected
built console directory to serve the index and fingerprinted assets on that origin.
The backend snapshots them at startup; restart to replace the build or rotate TLS
material. The API, docs and OpenAPI remain authenticated.

Management-path evidence comes from the accepted socket, not forwarded headers.
The Vite development proxy cannot prove the operator's path. Reverse-proxy
termination, public exposure and multi-worker sessions are not supported. Direct
HTTPS is a pre-release option, not a production-readiness claim.

## Extension model

The current subsystem seam is a closed operation registry, not a general plugin system.
Network, Docker, and systemd keep provider-specific models and operations while sharing the
Run/Change, evidence, verification, and history grammar. New providers should add thin,
typed adapters and reuse that core without forcing unlike resources into a lowest-common-
denominator action API.
