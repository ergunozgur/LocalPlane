# Browser decisions for interface intent, Apply and recovery

## Operator guide

- **Network → Observe network → interface → Intent and drift**: **Adopt interface**
  records the displayed MTU and admin state. Enter a different MTU and **Save revised
  intent**, or **Adopt runtime** to replace all controlled values with the displayed
  observation. **Release interface** retires only the displayed version and closes
  its findings. History remains. None of these edits changes the host or its profiles.
- **Plan MTU** previews a difference without applying it. Check the two values,
  manager and connection before choosing **Apply MTU** once or cancelling. Another
  manager can undo the runtime change, but does not prevent recording intent.
- **Network → interface → Configure**: [static Ethernet IPv4](connectivity.md#apply-and-keep-static-ipv4)
  uses a separate device checkpoint. Save the new-address Run link before
  applying. Reconnect and review the exact Change before Keep.
- **System → service → Lifecycle**: plan start, stop or restart on a loaded
  service. Open the Run, check the named action, related units and possible
  interruption, then choose **Apply** once. The service manager decides
  permission at dispatch. Restart needs evidence of a new invocation.
  No inverse operation, timed rollback or Keep is provided for services.
- **Operations → Runs / Changes**: reopen the same ID after disconnecting.
  Check dispatch, verification and the guard separately. A published ordinary
  policy can say blocked or typed even when the interactive decision is available.
  It does not mean someone typed the name. A session is not proof of a named
  operator or physical click.
- **MTU rollback**: a checkpoint supports attempted rollback on failed verification.
  An offered connection guard must arm before writing. Use **Keep** separately
  on the proven changed path to prevent reversal, or let the holder act.
  A late request may collect reversal instead. No offered guard means no
  disconnect timer or Keep. Do not rely on reconnecting; arrange alternate
  access. Only readback can verify restoration.
- If MTU Apply closed with an outstanding guard, use **Network → Observe network**
  and reopen the record. A successful full observation can collect an exact
  fired/disarmed receipt. It cannot disarm, clear a recovery hold, or conclude
  a live Run. Stored reads and elapsed time never clear a lock. If the holder
  stays unreachable or cannot supply that receipt, refresh cannot settle it;
  startup reconciliation can check the holder again, not guarantee recovery.
  Even a missing guard after a timeout can mean the arm request is still in
  progress. There is no console override for that uncertainty.
- **MTU or service Change → Recovery**: inspect the hold. Assess checks the original goal;
  Retry checks it again and may reissue the action. **MTU Retry has no
  automatic rollback or Keep**, even if a new Apply would be guarded. The
  console needs a matching physical interface, index and permanent MAC for
  these provider actions; Assess also needs a separate proven path.
  **Release hold** is a separate decision to unlock, not repair. A missing
  interface need not prevent release; service recovery requires fresh idle
  job evidence and completion of prior handlers.

These are not controls for Docker, profile activation, interface admin state,
arbitrary commands or unattended clients. A missing executor, stale preview,
changed target, active write or uncertain prior dispatch can prevent action.

## Apply and Keep an Ethernet IPv4 Change

Use the [device-bound console setup](connectivity.md#apply-and-keep-static-ipv4).
All four routes require a live browser session, not a Bearer token. POSTs
require an exact same-origin `Origin`, JSON, no query parameters and no
confirmation grant. No command, device path, timeout or alternate probe is accepted.
The Run ID is not a credential. LocalPlane has one operator authority, not
named users: another signed-in session can Keep after a fresh review on the
required path. A review token cannot move between sessions.

1. POST the same `ProfileDraft` used for comparison to
   `/api/v1/network/interfaces/{object_id}/connectivity/profile/plan`.
   This publishes a Run and performs no network mutation.
2. GET `/api/v1/runs/{run_id}/profile-status` for the exact preview, requested
   settings, state, Change ID, deadline and current session's review token.
   A token does not establish a valid route or a live lease.
3. POST `/api/v1/runs/{run_id}/profile-apply` with `preview_id`,
   `expected_preview_digest` (the returned `preview_digest`), `review_token`
   and boolean `accept_outcomes: true`. This spends an operator decision on
   that attempt, not a simulated typed confirmation.
4. After reconnect, GET the same status, then only by deliberate decision
   POST `/api/v1/runs/{run_id}/profile-keep` with the same four fields from
   **this new review** plus the exact `change_id`. The server refreshes
   inventory and the return route and checks this request's socket, the
   receipts, both settings layers and the original checkpoint before Keep.
   On any response loss read status and the linked Change. Never replay.

## Review an interrupted NetworkManager IPv4 Change

In **Operations → Changes**, open the original Change. `apply_write_unknown`
means the save was not confirmed. `apply_interrupted_after_write` preserves
a known write, not proof of the final settings. `profile_unproven` records a
failed verification; `guard_unreachable` can mean a verified Apply was left
without Keep. A Keep refused before dispatch can still allow reviewed
release. If checkpoint destruction might have been sent, Apply receipts
cannot settle it. An uncertain dispatch or missing evidence can leave a
permanent write lock. Use independent access to examine and, if necessary,
repair networking; there is no forced console unlock. **Check IPv4 settings** compares
the prior and requested configuration against both current layers. A new
active connection on the original device is not a new write target. DHCP
configuration does not establish a lease, live route, DNS answer or access.
Check those separately. A device checkpoint can still reverse a change.

**Release hold** records one decision and allows later changes to proceed.
It never changes networking or declares the old attempt successful. Even if
the two layers disagree, the choice is yours once the target is proven, the
prior writer can no longer dispatch, all its profile calls are acknowledged
and no checkpoint remains. In Operations open the original Change and choose
**Check IPv4 settings**. Returning to the tab refreshes the record, not the
inspection. Compare the layers again before deciding. A different saved
profile can take effect on the next activation even if access works now.

Normal startup settles interrupted Changes and provides read-only inspection.
It needs the same SQLite store, inventory and connectivity identity, local
agent instance, host boot, network namespace, system bus and NetworkManager
owner. Startup neither installs a writer nor sends a recovery request.
The [private writer](connectivity.md) uses a separate receiver for each
`Update2` and `Reapply`. `writer_stopped` requires a durable receipt for
each dispatch in this Run, including the end of its Apply scope. A late
receipt can enable a **new** inspection; it never releases a hold. If a
reply was lost, a receiver died before recording it or the original writer
predates these receipts, completion remains unknown. Neither recovered
settings nor elapsed time can substitute. A restart invalidates old reviews.

1. Exchange the master Bearer once at `POST /api/v1/session`. Use only the
   returned browser cookie thereafter. `GET /api/v1/changes/{change_id}` gives
   `recovery.reason` and `recovery.revision`. Reads never inspect the provider.
2. `POST /api/v1/changes/{change_id}/recovery/profile-inspect` with the exact
   same-origin `Origin`, `Content-Type: application/json`, one decimal
   `If-Recovery-Revision` and `{"expected_recovery_reason":"apply_write_unknown"}`
   (substitute the actual reason). No query parameters or confirmation header.
   The reply includes `prior`, `requested`, `saved`, `applied` (method, address,
   gateway, metric, manual_dns, dns), `prior_at`, `observed_at`, separate decimal
   `saved_version` and `applied_version`, `active`, `checkpoint` (present,
   absent or unknown), `classification` (restored, requested, diverged or
   unverified) and `blockers`. A blocked review has no usable `review_token`.
3. Only on the operator's decision, POST to the sibling `profile-release`
   with the same headers and reason, adding `"accept_outcomes":true` and
   `"review_token":"…"` from that session's unexpired review. The server
   samples again and returns the Change. After refusal or response loss,
   **read the Change; never replay**. Look for `recovery.state: resolved`,
   its release attempt and matching `recovery_resolved` and
   `recovery_hold_released` events. The original result and reason persist.

## Session API

These `POST` routes under `/api/v1` require an active browser session, an accepted
Origin and an `application/json` body. Bearer authentication is not accepted. The
session identifies no named person. Only send a decision on a deliberate operator
action after showing the exact target, likely effects and available recovery. Do
not send it from background work, on page load or as a fallback for another route.

| Route | JSON fields | Response |
| --- | --- | --- |
| `/network/interfaces/{object_id}/operator-intent` | `kind`, `accept_outcomes: true`, preconditions below | Transition or revision |
| `/runs/{run_id}/operator-apply` | `preview_id`, `expected_preview_digest`, `accept_outcomes: true` | Run |
| `/changes/{change_id}/recovery/operator-retry` | `expected_recovery_reason`, `accept_outcomes: true` | Change |
| `/changes/{change_id}/recovery/operator-release` | `expected_recovery_reason`, `accept_outcomes: true`, optional `note` (up to 2,000 characters) | Change |

For `adopt`, send the reviewed `observation_id` and `expected_next_version`
(latest history version plus one, initially 1). For `revise`, `adopt_runtime`
and `release`, supply the active `expected_intent_id` and `expected_version`.
Both revisions also require `observation_id`; only `revise` takes `fields`
(`mtu` integer 68–65536 and/or `admin_up` boolean). Recording new values
requires current Linux inventory and a stable device identity and index. After
an uncertain reply, check intent history before deciding again. Ordinary
adoption and revision still enforce ownership restrictions.

For Apply use the reviewed Run's `preview.preview_id` and `preview.preview_digest`. Both
recovery decisions require `If-Recovery-Revision` from `recovery.revision` and the
exact `recovery.reason`. A revision of zero is valid. Do not send a target,
command, actor, risk list, typed statement or grant. A decision is not reusable.
The ordinary confirmation, apply and recovery routes keep their own contracts.

- **Apply** requests the published MTU reconciliation or systemd service start,
  stop or restart. A changed MTU can interrupt connectivity and another manager
  can change it back. Show the recorded checkpoint and guard availability; a
  guard can reverse the write unless separately kept. A service action can
  interrupt dependants or access and has no general automatic rollback.
- **Retry** checks whether the original goal is already met and may write again
  toward it without a new guard. Rollback instead aims to restore the previous value.
- **Release** clears only the reviewed hold. It neither writes to the host nor
  proves the goal, safety or restoration. The original Change result remains.

For interactive Apply, ownership and management-path warnings on MTU, or
management-path and agent protection warnings on services, can be accepted
without proving the path safe. An unavailable capability, unknown or changed
target, stale decision or concurrent write is not permission to proceed. Inspect
`detail` for request validation errors (422) or `error.code` for an engine refusal.
Refresh the relevant record. **Never automatically
resubmit a lost response.** Read `GET /runs/{run_id}` or `GET /changes/{change_id}`
and distinguish dispatch, verification, guard state and recovery.

The immutable preview and legacy recovery requirement describe the original
policy. Read the actual grant and attempt history for what was accepted. A new
`operator-choice/1` grant records `acknowledge`, not a typed statement. Existing
grants retain their original evidence.
