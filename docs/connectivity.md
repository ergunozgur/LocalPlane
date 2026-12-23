# Connectivity diagnostics

## Comparing uplinks

In **Network → Uplinks**, choose a stored interface record. Its installed routes and
rules cover the agent network namespace, not just that link. Read another record to
compare snapshots; they may differ in time or coverage and are never merged. If needed,
use **Observe network**, then open the record’s **Connectivity → Observe connectivity**.
Re-reading stored routes alone does not collect new evidence.

Compare default metrics only within a family and table. Device labels in the snapshot
are not identity links. Use **Look up route** for a separate, unmarked numeric destination
lookup. Results require matching context and an observation timestamp within the request
(clock skew can prevent display); they expire after 30 seconds, on inventory expiry or
on editing the address. An expired inventory needs **Observe network** again.
Neither a second default nor a selected route proves working failover. The operator
management path is a separate assessment of the connection to LocalPlane.

## Reading the workspace

Profile configuration, applied configuration and observed kernel facts are independent
readings, not an automatic drift verdict. Each section retains its own source,
observation time, freshness, completeness and gaps. Stored evidence is not live health.
Unknown fields and unavailable sections are not empty inventories; a reported empty
list describes only that source at its observation time.

Configuration methods, gateways, route metrics, DNS priorities and ignore-automatic-DNS
flags are shown per IP family when reported. Automatic configuration can supply runtime
addresses, routes and DNS even when configured lists are empty. Empty configured DNS
does not mean global DNS absence. A configured route metric of `-1` means
automatic/provider-selected; it does not establish an effective metric. DNS priority is
not an IP route metric, and the workspace does not compare priorities to choose a resolver.
The **How to compare configuration sources** disclosure keeps these distinctions near
the three configuration plates; the family disclosures retain the actual values.

Resolver evidence separates global servers and domains, per-link contributions,
resolver-selected current server, and client resolver configuration. Current-server
scope ifindex `0` means resolver-global; a positive ifindex means link-scoped. Missing
scope stays unknown: a current server is neither silently added to the global list nor
proof of which server answered a diagnostic. Domains prefixed with `~` are route-only;
explicit routing-domain entries retain their reported route-only flag. DNS default-route
is not the IP default route. A client stub such as `127.0.0.53` is not an upstream server.
The **Resolver scope and domain details** disclosure provides the local interpretation.

Route and rule inventories describe installed entries, not a reimplementation of kernel
selection. Next hops retain separately labelled gateway, interface, ifindex and weight;
unknown metrics or selectors are not assumed zero or absent. Interface links require
authoritative identity evidence, not a matching display name.

## Read a radio

After **Observe network**, open a physical cellular or wireless interface and
choose **Modem → Read modem** or **Wi-Fi → Read Wi-Fi**. Each read is a
point-in-time observation, not saved history. Refresh inventory and reopen
the interface if it expired or the device changed. A durable identity,
matching kernel index and physical device path are required. The agent
keeps the sysfs directory generation from the full inventory in memory.
After an agent restart or device replacement, observe the network again.
Modems must expose a matching physical sysfs parent and unique net port;
wireless devices must expose the matching sysfs path in NetworkManager.

ModemManager registration is separate from the data bearer. Only bearers
reporting the selected net interface are matched. Disconnected bearers may
no longer report an interface. An unreadable bearer interface is not an
empty one. No SIM object does not establish physical absence. Signal quality
includes the modem's recency flag; detailed LTE and 5G NR values appear only
when already published. Wi-Fi and hardware enablement are NetworkManager-wide
flags. Mode, bitrate and active access point measurements refer to the selected
interface. No reported active AP does not prove disconnection. Nearby networks
and network names are not read. LocalPlane does not start either service, read
profiles for this action, enable measurements, scan, connect or send probes.

The address list includes kernel prefixes. Counts exclude link-local,
loopback and unspecified addresses. They do not establish address usability.
Default-route counts cover installed unicast entries across tables that
name this interface, not effective policy selection. Neither registration,
a connected bearer nor a route verifies Internet access or backup readiness.

Use **Read Wi-Fi** to refresh the link and [check a temporary join plan](wifi-join-plan.md).
The draft is not part of the read. Missing device capability flags leave support
unknown even when the current frequency is available.

### Preview APN and radio choices

After **Read modem**, use **APN and radio** to compare a manual APN or
choose among up to five temporary entries. Enter only an APN, never a
username, password or subscriber identifier. The planner accepts up to 63
ASCII characters, dot-separated letters, digits and internal hyphens, at
least one letter and no run of ten digits. There is no profile or credential
lookup. Authentication methods and the current APN are unknown.

Automatic leaves the APN **unset**, not explicitly empty. Automatic and
roaming policy choices require a managed NetworkManager modem bound to the
same ModemManager object and ports, 3GPP evidence and a recognized
NetworkManager version (1.46 or later in the 1.x series). This verifies a
mechanism, not a carrier database entry. Manual choices remain proposals
even without that binding. Only reported IP family bits and exact
allowed/preferred radio pairs are offered. Current access does not establish
support for a different mode or guarantee registration.

**Preview changes** compares choices in browser memory only. Re-reading,
leaving the tab, a browser offline event or expiry discards the draft. There is no submission,
execution or rollback. A real change could affect billing, drop the bearer,
replace addresses and routes, or interrupt management access. Recovery may
require local access and the original profile.

After a reconnect, read again explicitly. Check registration, matching bearer
and kernel addresses separately, then use **Connectivity** for a destination
route lookup. Returning online does not refresh the evidence or restore a draft.

## Preview a NetworkManager profile

Observe Network inventory, open the interface’s **Connectivity** workspace and
choose **Observe connectivity**. Switch to **Configure** on the same interface.
The **Network profile editor** compares one
family at a time with the saved profile. It needs a durable device identity,
matching current inventory ownership, a single active device, supported saved
and applied readings and separate saved and applied revisions. A missing
revision, an external, generated or unsaved profile, conflicting settings or
expired evidence blocks the comparison. Refresh both observations if stale.

Choose IPv4 automatic (DHCP), IPv6 automatic (router advertisements, with
DHCPv6 as directed), DHCPv6 only, or manual with explicit addresses and
prefixes. Automatic mode can retain supplemental static addresses. Clear a
reported list to remove its entries; acquired addresses are never copied.
Use a configured on-subnet gateway or an IPv6 link-local next hop. For example,
preview `192.0.2.4/24` with gateway `192.0.2.1`, DNS `192.0.2.53`, metric
`100` and route `198.51.100.0/24` via `192.0.2.2`. Leave a route’s next hop
blank for a direct route. Use Gateway for the default route. Extended routes,
policy tables and legacy address lists are not rewritten.

Allow automatic DNS alongside configured servers or ignore automatic DNS.
Clearing the configured servers alone does not disable automatic DNS. Unknown
values stay unreported unless explicitly supplied. The preview lists configured
differences and possible impacts, not predicted leases, effective routes or
proof of connectivity.

`POST /api/v1/network/interfaces/{object_id}/connectivity/profile/preview`
compares a typed draft against the latest stored evidence without a provider
call. Drafts are temporary; refreshing or leaving discards them. This is not a
published Run, a Change or an authorization to write. For interrupted Changes, see
[reviewing an IPv4 hold](operator-decision-api.md#review-an-interrupted-networkmanager-ipv4-change).

## Apply and Keep static IPv4

**Reachability changes first.** Opting in replaces the ordinary listener with
one direct HTTPS listener bound to a single Ethernet device. It listens on
**all IPv4 addresses reachable through that device**, including addresses
added later, not just the old or proposed address. Restrict access to trusted
clients. Device binding does not guarantee local TCP refusal: a process on
the same host may still connect to the device’s address via loopback.
**Keep** independently requires a fresh unicast return route to the peer
through the selected device. A local route via `lo` does not qualify.
Do not count on another interface, a tunnel or an SSH port forward as a
backup console path. Changing the address can cut off this console and
other sessions immediately. Arrange independent local or out-of-band
access **before** enabling this mode. Do not rely on a remote browser alone.
With the option unset the normal bind address and port are unchanged and
there is no profile dispatch.

The Run/Change transaction covers one narrower case: a saved,
single-device profile moving from plain DHCP to one IPv4 address with prefix,
gateway, metric and manual DNS. The observed baseline must have no supplemental
addresses, gateway, routes or DNS, the automatic metric and no default-route
restriction. An unknown in the passive editor is not a default. Only the private
1.46.0 Ethernet adapter can additionally check two complete non-secret
`GetSettings` and `GetAppliedConnection(0)` maps. On this interface omitted
`ipv4.route-metric`, `never-default`, `ignore-auto-dns` and configured DNS mean
automatic metric (−1), false, false and no explicit servers respectively.
This follows the [NetworkManager IPv4 setting defaults](https://networkmanager.dev/docs/api/1.46.0/settings-ipv4.html);
the adapter requires explicit automatic method and empty modern address and
route arrays, validates variants and rejects conflicting legacy forms. This
does not rewrite observations or describe DHCP-acquired DNS. Other configurations
remain preview-only. DNS here is the profile’s contribution, not the system resolver.

### Operator setup

1. Use Linux with unprivileged initial `SO_BINDTODEVICE` on a new socket,
   NetworkManager **1.46.0**, system D-Bus, `nmcli` and iproute2 (`ip`) available
   to the services. Use a single managed, connected Ethernet device with durable
   hardware identity, one active non-generated system profile bound by interface
   name, no secrets, extra routes or pending checkpoint. Reserve a free **new**
   address outside the DHCP pool on the client-reachable subnet. LocalPlane
   does not establish that the address is unused. Use a real host boot ID, machine ID,
   sysfs and the same host network namespace for both processes.
2. Use the same dedicated **non-root** account and private Unix socket for the
   agent and backend. A local administrator must first authorize that account
   for the three NetworkManager polkit actions
   `org.freedesktop.NetworkManager.network-control`,
   `org.freedesktop.NetworkManager.checkpoint-rollback` and
   `org.freedesktop.NetworkManager.settings.modify.system`. Check `nmcli general
   permissions` **as the service account**: all three must say `yes`, not
   `auth`. These OS permissions can affect other connections too; grant them
   only to a trusted service identity, not to all local users. No sudo, root
   backend, interactive authorization agent, raw socket capability or MTU
   helper is needed. A denied device bind fails startup; do not broaden service
   privileges to work around it.
3. The commands below use a source checkout, not a
   [versioned installation](installation.md). In the checkout’s `README.md`,
   see **Development quick start** and **Direct HTTPS Operator Console**
   for Python 3.11+, the installed package and its dependencies (including
   Jeepney and Uvicorn/h11), master credential initialization, protected copy
   of the built console and operator-provided PEM files. **Before starting**
   either process, use the following configuration instead of the example
   single-address bind. Use a trusted certificate covering the old and new IP
   addresses and any hostname used. No proxy, development origin or separate
   development web server. The backend must be able to launch the installed
   Python receipt module and write the same durable SQLite file.

From the checkout, in **both** service environments (replace `enp1s0`):

```sh
export LOCALPLANE_PROFILE_INTERFACE=enp1s0
export LOCALPLANE_AGENT_SOCKET="$PWD/var/agent.sock"
```

Start `.venv/bin/python -m localplane.agent` with the device active. Leave it
running. In a second terminal with those same two settings, also set:

```sh
unset LOCALPLANE_DEVELOPMENT_ORIGIN
export LOCALPLANE_HOST=0.0.0.0 LOCALPLANE_PORT=8443
export LOCALPLANE_DB_PATH="$PWD/var/localplane.db"
export LOCALPLANE_AUTH_SECRET_PATH="$PWD/var/localplane-master.secret"
export LOCALPLANE_CONSOLE_DIR="$HOME/localplane-console"
export LOCALPLANE_TLS_CERT_PATH=/path/to/console-cert.pem
export LOCALPLANE_TLS_KEY_PATH=/path/to/console-key.pem
.venv/bin/python -m localplane.backend
```

Use the protected paths actually prepared above. Check that the signed-in
agent capability `network.profile.ipv4_static` is available for this device.
Discovery reads the actual daemon, device, method signatures and permissions;
it creates no checkpoint and cannot itself authorize a write.

### Change and reconnect

1. Reach `https://OLD-IP:8443` directly from another machine through that
   Ethernet link. Sign in, observe Network inventory, open the interface →
   **Connectivity → Observe connectivity**, then **Configure → IPv4**. Use
   **Manual (static)**, one address/prefix, on-subnet gateway, **Configured
   only** DNS and one to eight DNS addresses. Expand **Advanced** and enter
   the route metric (for example `100`). Leave static routes empty.
2. **Preview IPv4 changes → Review IPv4 Apply** publishes a Run, not a write.
   Check the effects, target and versions. Have your sign-in ready. Save the exact Run URL shown for
   the new address. Select **Apply static IPv4** once. The checkpoint's
   **60 seconds start before Save**, not when you reconnect. Slow storage
   and verification consume that same time; the final two seconds are
   reserved for dispatch safety. NetworkManager owns the timer. Do not rely
   on restoration through a daemon restart, host reboot or suspend.
3. Open the saved Run URL at the new address or use the same path on the
   host name once it resolves there. Check the certificate and sign in again
   if required. Alternatively open the exact Run in **Operations**. Only a
   fresh connection through the selected device to the new address can
   **Keep this Change**. A request over another link must fail even when
   the return route uses the selected device. A valid session on its own
   cannot Keep. If a reply is lost, refresh the Run and linked Change; do
   not resend Apply or Keep.
4. To let the checkpoint restore, **do not Keep**. After timeout try the
   host name or DHCP address (which may have changed). If disconnected, use
   the independent console to check the device, lease and NetworkManager.
   Reopen the Run and inspect the linked Change. An expired window or backend
   restart before Keep leaves a reviewable hold, not a success or a statement
   that DHCP returned. Keep the agent, system bus, boot and database intact.
   Check saved and applied settings, then [review the hold](operator-decision-api.md#review-an-interrupted-networkmanager-ipv4-change).
   If the listener itself is inaccessible, use independent access to restore
   the previous backend bind configuration with the device option **unset**
   and restart the backend against the same store. This ends sessions and
   abandons Keep; it does not stop the daemon timer. Do not restart the
   agent while its identity is needed for review.

The transaction checks separate saved and applied versions and uses a timed
device checkpoint, **not** an unattended inverse for the saved profile. Keep
retains the static configuration only after both layers match, the new endpoint
and return route are proved, and the operator explicitly confirms. An incomplete
route observation cannot release the checkpoint. Rollback must prove both layers
returned to the observed DHCP settings. A device-only rollback can leave static
settings saved for the next activation; that is an unresolved change.

An unconfirmed checkpoint request can leave a hold even if no profile write
started. Neither elapsed time nor a lost reply releases a hold. Checkpoint
ownership, outstanding requests and both settings layers need independent
investigation. There is no automatic retry, generic unlock or reconstruction
of a missing acknowledgement from current settings.

The backend talks directly to NetworkManager over the system bus.
The writer is not registered on a generic Run route, agent RPC or helper.
It is composed for one authorized browser decision and pinned identity. It
checks the daemon’s method signatures and targets its unique bus name. A
single-device 60-second NetworkManager checkpoint can fire without a client;
the timer is not an application timer. `Update2` to disk compares the saved
version. `Reapply` receives the checked settings and the separate applied
generation. There is no atomic compare across both layers, the kernel and
the checkpoint: another manager can still race any call. The adapter does
not continue through known divergence or replay uncertain calls. Automatic
rollback can replace the active connection and advance both versions. A new
read can then describe the new binding but cannot authorize a write to it
or settle the old Run. Verify live addressing, selected routes, resolver
behavior and reachability separately.

Before each profile write the private writer starts a short-lived receiver
using the same Python executable and installed package (or explicit `src`
on `PYTHONPATH`). It passes the authenticated connection and reply coordinates,
not the settings. Only the writer sends the request. The receiver can outlive
the writer and match a successful NetworkManager reply by unique sender,
destination, serial and response shape. It records a receipt in the same
SQLite store only after the writer's Apply pipe also closes. The receiver
waits at most 90 seconds for a reply and another 90 for closure; expiry
provides no proof. Terminating the whole process group can lose evidence.
These receipts do not amend the original outcome or prove continuous access.

## Observation and explicit diagnostics

Route selection does not establish reachability or identify the operator's management
path. Connectivity observation is explicit and stores section evidence. Reading the workspace
does not trigger a refresh. A failed latest refresh is unavailable, not an empty result.
An interrupted or timed-out refresh may still be running. Read the stored evidence before
explicitly retrying; the agent refuses a second collection while the first remains active.
The explicit numeric route lookup queries kernel route selection without sending a packet;
it is not an active reachability check. Explicit DNS diagnostics use the configured
systemd-resolved service when policy and current host identity permit. They use DNS-only
resolution without search expansion; resolver cache, CNAME, DNSSEC, upstream behavior and
internal retries remain provider-controlled and may continue after a timeout. TCP
diagnostics connect once to an independently authorized numeric address/port and close
the socket without sending or reading application payload, TLS or banners. A handshake
does not prove service health; refusal does not identify the rejector, and timeout does
not identify a firewall. Neither action confirms the management path or binds traffic
to the workspace's selected interface.

When available, the returned passive route lookup is sampled between matching kernel
egress identity reads. Its label can differ from the selected workspace interface.
A stored object link additionally requires matching current host, boot, namespace,
agent, inventory and ifindex plus durable hardware identity. A name alone never creates
that relationship; changing, stale or unavailable associations remain unknown while
independently valid route facts are retained.

## Provider and collection mechanics

Profile evidence uses NetworkManager's read-only device and settings interfaces where
available. Applied-connection collection is enabled for NetworkManager 1.46.0; other
versions remain unavailable until their secret-exclusion behavior is verified. IP-family settings retain the provider's actual method, metric, gateway,
DNS priority and ignore-auto-DNS values; unknown and legacy DNS encodings are not treated
as empty. Resolved's global and per-link observations are independently qualified from
the client resolver file. Legacy resolver properties do not establish server port, TLS
name, or the server that answered a query. The route and rule inventories may be partial
when an address family or a provider field is unavailable.

## Administrator-provisioned target policy

Active diagnostics require an administrator-controlled target policy. Both backend and
agent load the policy once at startup. The default is
`/etc/localplane/diagnostic-targets.json`; `LOCALPLANE_DIAGNOSTIC_POLICY_PATH` selects an
absolute alternate path on each process. The policy file must be a regular non-symlink
owned by root and group `localplane`, mode `0640`, with root-owned ancestors not writable
by group or others. Both processes must use the same normalized policy and be restarted
after an administrative change. Missing policy means no targets; malformed, unsafe or
unreadable policy is separately reported and fails closed.

The version-1 file contains only `version`, `dns` and `tcp`; version 1 does not authorize
TCP execution. DNS names are absolute,
ASCII fully qualified names ending in a dot. TCP targets are exact numeric unicast
addresses and integer ports. Up to 32 names and 32 address/port pairs are accepted:

```json
{"version":1,"dns":["nas.ops.example.internal."],"tcp":[]}
```

Version 2 adds the administrator-attested complete control-plane IP deny set required
for TCP eligibility:

```json
{"version":2,"dns":["nas.ops.example.internal."],"tcp":[{"address":"192.168.50.20","port":443}],"control_plane":{"complete":true,"addresses":["192.168.50.1"]}}
```

The declaration accepts at most 128 exact numeric IP addresses, not ranges or names;
each denied address takes precedence over all allowed ports. `complete` is an
administrator attestation, not automatically discovered topology. LocalPlane cannot
detect every undeclared topology change. If the declaration cannot be maintained, use
DNS only with TCP targets empty. Policy metadata describes the backend's loaded policy,
not confirmation that the agent has loaded an identical one or that TCP is operational.

Before changing management topology, provision `tcp: []`, restart **both** backend and
agent, and wait for any active attempt to finish before making the change. Afterwards,
reconcile the control-plane addresses and desired TCP pairs, then restart both processes
with matching policy before re-enabling TCP. Saving the file alone does not disable the
previously loaded targets; there is no hot reload, policy editor or enable flag.

There are no default targets, wildcards, ranges, caller-selected DNS servers, or policy
editors. A listed target is not by itself permission to send traffic: current host and
local and broadcast exclusions, supported network and monotonic-clock namespaces,
matching backend/agent policy, and runtime limits must also be established before
dispatch. Backend and agent independently validate their loaded policy; the agent repeats
the strict live inventory immediately before connecting. Two matching snapshots reduce
an observation race but cannot make a subsequent connection atomic with topology changes.
No policy is provisioned by the application.

## Execution bounds and retained results

DNS-name and TCP IP:port authorizations are independent: resolving an approved name does
not authorize a connection to its answers. Each action requires explicit submission;
reading evidence, opening details, changing a target or returning to the workspace
does not start a diagnostic. Retained earlier output describes its submitted target,
not a newly selected target. Results in the current workspace are not durable diagnostic
history across reloads.

Both boundaries admit at most one diagnostic at a time across DNS and TCP and at most
six starts per rolling minute. The response budget is five seconds, including passive
preparation; a TCP connect receives at most three seconds and the remaining budget.
DNS results contain at most 32 address answers and report truncation. There are no
automatic retries, interface binding, DNS-to-TCP chaining or cancellation guarantees.

Execution consumes an exact, one-use, process-local admission ticket. A subsequent
explicit attempt may check the previous ticket's status, but a global idle flag or
transport timeout is not completion proof. A lost response keeps backend admission
held until the same agent proves that exact request completed or its unused ticket
expired without execution. Issued unused tickets expire at their original deadline;
they cannot execute afterward. Pending execution is never evicted. Completion metadata
is bounded to 32 tickets, is not durable diagnostic history, and contains no results.
Unknown, evicted, mismatched or failed-cleanup evidence remains fail-closed and requires
operator assessment; it is never silently reset or treated as cancellation.
