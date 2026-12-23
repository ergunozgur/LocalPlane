# One-service restart

## Before planning

Sign in to the console directly over backend TLS from a non-local browser.
Use **Network → Observe network**, then **System → Observe units**. Open the
loaded service’s **Lifecycle** tab and choose **Observe management path**.
This asks the backend to compare the accepted connection with current interface
and route evidence. No peer or target is entered. Opening the tab only reads
stored evidence; observing does not plan or change a service.

Check the reported endpoints, interface, time and gaps. A loopback or proxy
connection cannot stand in for the operator. If inventory is missing or stale,
observe the network again; if the route disagrees, investigate it rather than
assuming the service is safe. Observe again from this browser after changing
connections. A recorded observation may still be unresolved.

Choose **Plan restart** for a **new** Run and inspect its protection, risk,
confirmation and validity in Composer. To prevent duplicate requests, the
current Lifecycle view disables Plan after creating a Run. For another plan,
record a new management path observation or leave and reopen Lifecycle, then
choose Plan explicitly. Observation is not permission or a prerequisite for
requesting a preview. Earlier Runs remain in **Operations → Runs and changes →
Runs**; observing again never changes a published preview.

Do not reuse a stale preview. Check the target, downtime and interruption
warnings, then choose the named Apply action once on that exact Run.
[Operator decisions](operator-decision-api.md) explain which ordinary policy
findings are advisory and which technical requirements still apply.
If the response is lost, inspect the retained Runs before requesting another
plan or action. In Composer choose **Inspect Change outcome and verification**
for a resulting Change, or open **Operations → Runs and changes → Changes**.
Dispatch alone is not success and there is no general rollback.

## Optional administrator policy

Default installation grants no lifecycle authority. The following is an
**independent OS grant** to processes in one trusted system unit, not a feature
flag. It is not installed by the release. Anyone able to run code in that unit
could request this restart outside LocalPlane. The shared service account is
not isolation against compromise, process injection or abuse of the Agent
socket. Use only a dedicated locked account, trusted root-controlled code,
units, drop-ins and configuration, and an independently reviewed, unprivileged,
non-critical target. Review aliases, dependencies, activation, executable and
configuration ownership, and indirect effects first. Never choose a control
path, privileged workload or anything writable by the service account.

Prerequisites:

* The unmodified [installation](installation.md) units `localplane-agent.service`
  and `localplane-backend.service` running as `localplane` with
  `NoNewPrivileges=yes`. Confirm the exact installed release, MainPIDs and
  cgroups. No other grants, retained authorizations or competing rules for
  this account. Audit both `/etc` and vendor polkit rules in evaluation order.
* Linux pidfds, systemd with `org.freedesktop.systemd1.manage-units` and trusted
  `unit` and `verb` action details, a system bus supplying `ProcessFD`, and
  polkit with trustworthy pidfd-backed `subject.system_unit` and boolean
  `subject.no_new_privileges`. These are **subject attributes**, not action
  details. Never substitute a username alone, command line, PID string or
  caller-supplied unit identity.
* For the read-only administrator check: trusted matching source files
  [scripts/check_restart_policy.py](../scripts/check_restart_policy.py) and
  [packaging/restart.rules.example](../packaging/restart.rules.example),
  `/usr/bin/python3` with PyGObject/Gio, `busctl`, `systemctl`, procfs and
  the ordinary system bus. Use a clean administrator environment with no bus
  overrides. Use the root of the verified, root-owned release as the working
  directory. Both files ship as inert data. Never edit the immutable release;
  make any site-specific changes only in a separate administrator-owned copy.

Some Ubuntu 24.04 systems with dbus-daemon 1.14 lack `ProcessFD`. A separately
administered option on compatible ARM64 systems is the distribution’s signed,
updated `dbus-broker` package (35-2ubuntu0.1 with polkit 124 and systemd 255
has provided the required attributes). A bus change affects the **whole OS**:
review package provenance, dependencies, security support, recovery access and
downtime separately. Do not hot-switch the bus. If approved by the host
administrator, use their normal signed package procedure and reboot before
testing. Inspect `systemctl status dbus.service` and the running bus processes;
package names and versions are not capability checks. Leave unsupported hosts
without this rule.

### Check, enable, remove

Examples below use the literal canonical name `example-worker.service`.
Replace it in both the copied rule and commands with the same reviewed simple
service name. Never use a pattern. Verify `systemctl show` reports that exact
`Id`, not an alias. Keep the console authenticated and operators out of Apply.

1. As administrator, run the following. At the prompt choose **Observe units**
   in System so the checker can inspect a live bus connection of the real Agent.

   ```sh
   /usr/bin/python3 -I scripts/check_restart_policy.py baseline example-worker.service
   ```

   Require a verified ProcessFD and no authorized result. A challenge is not
   authorization. Failure, timeout, disappearing caller or missing attributes
   mean stop; a missed inventory connection can be checked with another
   observation, never by trying a restart.
2. Review a private, root-owned copy of `packaging/restart.rules.example`.
   Change only the literal target. The rule denies **other manage-units
   requests by this account**, including the backend. It cannot revoke an
   earlier grant. Only after explicit approval, install the reviewed copy as
   root:root mode 0644 at `/etc/polkit-1/rules.d/10-localplane-restart.rules`.
   Do not overwrite another rule. Check polkit’s journal for successful reload.
3. Immediately run the same check with `enabled` instead of `baseline`,
   again observing units when prompted. Require only the Agent restart to be
   authorized, both by MainPID pidfd and by the actual live system-bus name.
   The same-UID backend pidfd, start, stop, reload and both control-unit
   restarts must be denied without challenge. **Remove the rule on any
   mismatch or error.** Repeat after changes to the deployment or OS.
4. To revoke, remove only that administrator-installed file, verify reload,
   and repeat `baseline`. If authorization remains, stop using the control
   and investigate competing policy. Removing a rule does not cancel jobs.

The checker calls polkit with hypothetical action details and interaction
disabled. It does not submit a systemd job, establish that a target exists,
prove how systemd will populate the details, or change any product guard.
Only systemd’s decision at actual dispatch is authoritative.
