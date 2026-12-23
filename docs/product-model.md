# Product model

[Back to the repository overview](../README.md)

LocalPlane models operational truth as related claims with explicit evidence. A single
"status" field cannot answer who owns an object, whether LocalPlane manages it, whether it
is healthy, whether it has drifted, or whether changing it is safe.

## Objects and identity

An object is a resource LocalPlane can identify and observe. Current object kinds are Linux
network interfaces, Docker containers, and loaded systemd units.

Identity is grounded in the authoritative source for each kind: host identity plus the
kernel interface identity, Docker's container ID, or systemd's canonical `Unit.Id`. Names,
PIDs, timestamps, D-Bus paths, and visual grouping are evidence or presentation, not
substitutes for identity.

## Independent state axes

| Axis | Question |
| --- | --- |
| Management | Is the object observe-only, observed, or explicitly managed by LocalPlane? |
| Ownership | Which provider created it, and which provider configures it now? |
| Protection | What could changing it put at risk? |
| Reconciliation | Does retained intent match the newest readable controlled fields? |
| Health | What condition does current evidence support? |
| Freshness | Is the observation current enough for the claim being made? |

These axes do not collapse into one another. A managed object can be unhealthy; an observed
object can be healthy; an externally configured object can be unprotected; an in-sync object
can still be down.

## Observation, evidence, and unknown

An observation records what a provider reported at a point in time. Evidence records the
source, scope, completeness, and gaps behind the claim. Provenance describes relations such
as `created_by` and `configured_by`; it is never inferred from a resource name alone.

`unknown` is an answer, not an error value. It is used when evidence is missing, partial,
stale, changing, ambiguous, or unsupported. In particular:

- an unread controlled value is not drift;
- absent provider evidence is not proof of no owner;
- an unresolved management path is not proof that an object is safe to change;
- an unavailable optional property is not given a fabricated default.

## Management and intent

Discovery does not automatically make an object managed. Management has three values:

- `observe_only` — LocalPlane can report the object but does not offer adoption;
- `observed` — LocalPlane observes it and may offer an explicit management transition;
- `managed` — LocalPlane is answerable for a declared, field-scoped intent.

Adoption and release are explicit transitions. Revising intent is a different operation: it
replaces one immutable intent version with another without touching the host. Declaring the
observed runtime correct is also an intent revision, not a successful reconciliation.

Current retained intent and reconciliation apply to eligible network-interface fields. A
Docker container remains provider-owned; LocalPlane acts through Docker's lifecycle API
without claiming configuration ownership of the container.

## Findings

A state is a current interpretation. A finding is a durable claim that deserves operator
attention and carries a lifecycle: when it was first established, when it was last seen, and
how it was resolved. Current findings cover drift and ownership conflicts. Missing evidence
does not automatically become an incident.

## Runs, plans, and Changes

```mermaid
stateDiagram-v2
    [*] --> RunCreated
    RunCreated --> PreviewPublished: plan
    PreviewPublished --> Cancelled: cancel before execution
    PreviewPublished --> Preparing: eligible Apply with confirmation
    Preparing --> FailedBeforeChange: preparation fails
    Preparing --> ChangeCreated: enter write path
    ChangeCreated --> Failed: confirmed not written
    ChangeCreated --> Succeeded: verified without a guard
    ChangeCreated --> Guarded: verified but Keep pending
    Guarded --> Succeeded: Keep verified
    Guarded --> RolledBack: restoration proved
    Guarded --> RecoveryRequired: settlement uncertain
    ChangeCreated --> RolledBack: restoration proved
    ChangeCreated --> RecoveryRequired: unresolved outcome
```

The diagram summarizes outcomes, not every API state or transition. A **Run** is a
request to plan one closed typed operation. Its preview is immutable and
content-addressed. Planning may be useful even when execution is blocked because it explains
the evidence, risk, confirmation, and missing proof. An ordinary confirmation and a
[browser decision](operator-decision-api.md) have different requirements. Not every
operation offers Keep or rollback.

A **Change** is created when Apply enters the path on which the planned write may
occur. Preparation can fail earlier: even without a Change, an uncertain profile
checkpoint can leave a lock. A recovery retry records an attempt on the original
Change rather than creating another one. The Change alone does not prove a write:

- `not_written` — LocalPlane can prove no provider write was accepted;
- `written` — the provider accepted the mutation;
- `write_unknown` — a write may have happened, but the dispatch outcome cannot be proved.

Verification is another independent result. A provider acknowledgement is not success;
fresh evidence must prove the operation's declared end state.

## Field changes, actions and profiles

The Change Engine supports three plan shapes:

- a **field change** moves one controlled value toward retained intent and may have a
  checkpoint, rollback, or connection guard;
- an **action** asks Docker or systemd for a typed lifecycle transition and states
  the required end state;
- a **profile** binds a NetworkManager target, saved and applied versions, prior and
  requested IPv4 settings, expiry and a 60-second device checkpoint. Only the
  [opt-in Ethernet DHCP-to-static workflow](connectivity.md#apply-and-keep-static-ipv4)
  can apply it. A draft comparison is not a Run.

Actions are not forced into a fake before/after field model. A container or service restart,
for example, needs evidence of a new execution, not merely evidence that the object is still
running.

Saving a profile and applying it to the device are separate writes. Even matching
readbacks leave the Change guarded until Keep succeeds on a fresh connection to
the new address. Timer expiry is not proof of rollback. A device can return to
DHCP while static settings remain on disk. Inspect the same Run and Change after
a lost response; there is no generic profile Retry.

## Relationships and topology

Relationships are published only when supported by provider evidence or deterministic joins
over authoritative identifiers. Current examples include interface/address/route evidence,
Docker container/network relations, systemd requirements and activation relations, and
LocalPlane containment. Unobserved, external, or unresolved targets retain those meanings;
the model does not invent placeholder objects to make a graph look complete.
