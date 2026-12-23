-- Widen the three closed operation checks together. Preserve previous rows,
-- indexes and triggers, including the independent lifecycle and MTU gates.
-- localplane:foreign-keys=off

DROP INDEX idx_runs_host_created;
DROP INDEX idx_runs_object_created;
DROP TRIGGER runs_identity_is_immutable;
DROP TRIGGER run_previews_are_immutable;
DROP TRIGGER runs_intent_belongs_to_object;
DROP TRIGGER runs_observation_belongs_to_object;
DROP TRIGGER runs_protection_evidence_belongs_to_host;
DROP INDEX idx_changes_host_created;
DROP INDEX idx_changes_object_created;
DROP TRIGGER changes_identity_is_immutable;
DROP TRIGGER changes_checkpoint_belongs_to_run;
DROP TRIGGER changes_on_the_management_path_require_an_armed_guard;
DROP TRIGGER recovery_attempts_belong_to_a_recovery_hold;
DROP TRIGGER run_confirmations_match_the_runs_preview;
DROP TRIGGER changes_require_a_consumed_confirmation;
DROP TRIGGER changes_requiring_a_self_impact_override_have_one;

CREATE TABLE run_previews_new (
    preview_id     TEXT    NOT NULL PRIMARY KEY,
    preview_digest TEXT    NOT NULL,
    digest_version INTEGER NOT NULL CHECK (digest_version >= 1),
    operation      TEXT    NOT NULL CHECK (operation IN (
        'network.interface.reconcile_mtu', 'network.profile.ipv4_static',
        'docker.container.start', 'docker.container.stop', 'docker.container.restart',
        'systemd.service.start', 'systemd.service.stop', 'systemd.service.restart'
    )),

    change_kind    TEXT    NOT NULL CHECK (change_kind IN ('field', 'action', 'profile')),
    field          TEXT,
    value_type     TEXT CHECK (value_type IS NULL OR value_type IN ('boolean', 'integer')),
    current_value  INTEGER,
    desired_value  INTEGER,
    action         TEXT,
    observed_state TEXT,
    expected_state TEXT,

    intent_id         TEXT REFERENCES intents(intent_id),
    intent_version    INTEGER CHECK (intent_version IS NULL OR intent_version >= 1),
    intent_capability TEXT,
    intent_provider   TEXT,

    observation_id   TEXT NOT NULL REFERENCES observations(observation_id),
    sweep_id         TEXT NOT NULL REFERENCES observation_sweeps(sweep_id),
    observed_at      TEXT NOT NULL,
    drift_finding_id TEXT REFERENCES findings(finding_id),

    ownership_state     TEXT NOT NULL,
    ownership_reason    TEXT NOT NULL,
    ownership_claims    TEXT NOT NULL DEFAULT '[]',
    ownership_gaps      TEXT NOT NULL DEFAULT '[]',
    provider_readings   TEXT NOT NULL DEFAULT '{}',

    protection_status TEXT NOT NULL
        CHECK (protection_status IN ('protected', 'clear', 'unknown')),
    protection_reasons    TEXT NOT NULL DEFAULT '[]',
    protection_unresolved TEXT NOT NULL DEFAULT '[]',
    protection_management_path TEXT NOT NULL
        CHECK (protection_management_path IN
               ('on_management_path', 'not_on_management_path', 'unknown')),
    protection_reason           TEXT NOT NULL,
    protection_missing_evidence TEXT NOT NULL DEFAULT '[]',
    protection_evidence_id TEXT REFERENCES management_path_observations(observation_id),
    protection_evidence_observed_at TEXT,
    protection_assessments TEXT NOT NULL DEFAULT '[]',

    authorization_assessment TEXT,
    lifecycle_context TEXT,
    self_impact TEXT,

    risk_tier    TEXT NOT NULL CHECK (risk_tier IN ('low', 'medium', 'high')),
    risk_factors TEXT NOT NULL DEFAULT '[]',

    confirmation_required     INTEGER NOT NULL CHECK (confirmation_required IN (0, 1)),
    confirmation_method       TEXT NOT NULL
        CHECK (confirmation_method IN ('none', 'acknowledge', 'typed')),
    confirmation_source       TEXT NOT NULL CHECK (confirmation_source IN ('policy', 'operation')),
    confirmation_reasons      TEXT NOT NULL DEFAULT '[]',
    confirmation_policy       TEXT NOT NULL,
    confirmation_token_issued INTEGER NOT NULL CHECK (confirmation_token_issued = 0),

    execution_availability TEXT NOT NULL
        CHECK (execution_availability IN ('available', 'unavailable', 'not_implemented')),
    execution_eligibility  TEXT NOT NULL
        CHECK (execution_eligibility IN (
            'eligible', 'guarded', 'blocked', 'self_impact_override_required', 'profile_checkpoint'
        )),
    execution_blockers     TEXT NOT NULL DEFAULT '[]',
    execution_provider     TEXT,
    required_capability    TEXT NOT NULL,
    capability_declared    INTEGER NOT NULL CHECK (capability_declared IN (0, 1)),

    guard_availability  TEXT NOT NULL DEFAULT 'unavailable'
        CHECK (guard_availability IN ('available', 'unavailable')),
    guard_reason        TEXT NOT NULL DEFAULT 'guard_not_required',
    guard_window_s      INTEGER NOT NULL DEFAULT 0 CHECK (guard_window_s >= 0),
    guard_prerequisites TEXT NOT NULL DEFAULT '[]',
    guard_unmet         TEXT NOT NULL DEFAULT '[]',
    guard_guarantee     TEXT NOT NULL DEFAULT '',
    guard_armed         INTEGER NOT NULL DEFAULT 0 CHECK (guard_armed = 0),

    recovery_mode              TEXT NOT NULL
        CHECK (recovery_mode IN ('auto', 'operator', 'none')),
    recovery_rollback_possible INTEGER NOT NULL CHECK (recovery_rollback_possible IN (0, 1)),
    recovery_armed             INTEGER NOT NULL CHECK (recovery_armed = 0),
    recovery_guarantee         TEXT NOT NULL,
    recovery_reason            TEXT NOT NULL,

    verification_capability TEXT NOT NULL,
    verification_provider   TEXT NOT NULL,
    verification_condition  TEXT NOT NULL,
    verification_executed   INTEGER NOT NULL CHECK (verification_executed = 0),
    published_at TEXT NOT NULL,

    profile_plan TEXT,

    CHECK ((operation = 'network.profile.ipv4_static') = (change_kind = 'profile')),
    CHECK ((execution_eligibility = 'profile_checkpoint') = (change_kind = 'profile')),
    CHECK (change_kind <> 'profile' OR (
        action IS NULL AND observed_state IS NULL AND expected_state IS NULL
        AND field IS NULL AND value_type IS NULL AND desired_value IS NULL
        AND current_value IS NULL AND intent_id IS NULL AND intent_version IS NULL
        AND intent_capability IS NULL AND intent_provider IS NULL AND drift_finding_id IS NULL
        AND confirmation_required = 1 AND confirmation_method = 'typed'
        AND protection_evidence_id IS NOT NULL AND protection_management_path = 'on_management_path'
        AND guard_availability = 'unavailable' AND guard_window_s = 0 AND recovery_mode = 'operator'
        AND execution_availability = 'available' AND capability_declared = 1
        AND profile_plan IS NOT NULL AND json_valid(profile_plan)
        AND json_extract(profile_plan, '$.checkpoint_seconds') IS 60
    )),
    CHECK (change_kind = 'profile' OR profile_plan IS NULL),
    CHECK (change_kind <> 'field' OR (
        field IS NOT NULL AND value_type IS NOT NULL
        AND current_value IS NOT NULL AND desired_value IS NOT NULL
        AND current_value <> desired_value
        AND (value_type <> 'boolean' OR (current_value IN (0, 1) AND desired_value IN (0, 1)))
        AND intent_id IS NOT NULL AND intent_version IS NOT NULL
        AND intent_capability IS NOT NULL AND intent_provider IS NOT NULL
        AND action IS NULL AND observed_state IS NULL AND expected_state IS NULL
    )),
    CHECK (change_kind <> 'action' OR (
        action IS NOT NULL AND observed_state IS NOT NULL AND expected_state IS NOT NULL
        AND field IS NULL AND value_type IS NULL
        AND current_value IS NULL AND desired_value IS NULL
        AND intent_id IS NULL AND intent_version IS NULL
        AND intent_capability IS NULL AND intent_provider IS NULL
        AND drift_finding_id IS NULL
    )),
    CHECK (protection_evidence_id IS NULL OR protection_evidence_observed_at IS NOT NULL),
    CHECK (execution_eligibility <> 'guarded' OR (
        guard_availability = 'available'
        AND protection_management_path = 'on_management_path'
    )),
    CHECK (guard_availability <> 'available'
           OR protection_management_path = 'on_management_path'),
    CHECK (guard_availability <> 'available' OR guard_window_s > 0),
    CHECK (
        operation NOT LIKE 'systemd.service.%'
        OR (change_kind = 'action' AND action IN ('start', 'stop', 'restart')
            AND authorization_assessment IS NOT NULL AND lifecycle_context IS NOT NULL)
    ),
    -- A preview carries the derivation exactly when its canonical form has somewhere to put
    -- it. Version 6 is where the self-impact section enters the document, so every systemd
    -- plan published under it must have one, and a plan published under an earlier form
    -- never had one and does not acquire one by being migrated past.
    CHECK (
        digest_version < 6
        OR operation NOT LIKE 'systemd.service.%'
        OR self_impact IS NOT NULL
    ),
    CHECK (
        operation LIKE 'systemd.service.%'
        OR (authorization_assessment IS NULL AND lifecycle_context IS NULL
            AND self_impact IS NULL)
    ),
    CHECK (operation <> 'systemd.service.start' OR action = 'start'),
    CHECK (operation <> 'systemd.service.stop' OR action = 'stop'),
    CHECK (operation <> 'systemd.service.restart' OR action = 'restart'),
    -- The fourth eligibility has to be earned by the plan's own stored derivation. A preview
    -- may say the override is what its execution rests on only where the document it froze
    -- says the override is possible at all — so the store refuses an eligibility its own
    -- evidence does not support, rather than trusting the code that wrote both halves.
    -- `possible` and `unresolved` derivations carry `override_eligible: false` and are
    -- refused here by the same clause that refuses a plan with no derivation at all.
    CHECK (
        execution_eligibility <> 'self_impact_override_required'
        OR (
            operation LIKE 'systemd.service.%'
            AND digest_version >= 6
            AND self_impact IS NOT NULL
            AND json_extract(self_impact, '$.override_eligible') = 1
        )
    )
) STRICT;

INSERT INTO run_previews_new SELECT *, NULL FROM run_previews;
DROP TABLE run_previews;
ALTER TABLE run_previews_new RENAME TO run_previews;


CREATE TABLE runs_new (
    run_id      TEXT NOT NULL PRIMARY KEY,
    host_id     TEXT NOT NULL REFERENCES hosts(host_id),
    object_id   TEXT NOT NULL REFERENCES objects(object_id),
    operation   TEXT NOT NULL CHECK (operation IN (
        'network.interface.reconcile_mtu', 'network.profile.ipv4_static',
        'docker.container.start', 'docker.container.stop', 'docker.container.restart',
        'systemd.service.start', 'systemd.service.stop', 'systemd.service.restart'
    )),
    state       TEXT NOT NULL CHECK (state IN (
        'preview', 'awaiting_confirmation', 'arming', 'applying', 'verifying', 'guarded',
        'succeeded', 'failed', 'rolling_back', 'rollback_verifying', 'rolled_back',
        'recovery_required', 'cancelled'
    )),
    preview_id  TEXT NOT NULL UNIQUE REFERENCES run_previews(preview_id),
    host_effect TEXT NOT NULL DEFAULT 'none'
        CHECK (host_effect IN ('none', 'written', 'write_unknown')),
    created_at TEXT NOT NULL,
    cancelled_at TEXT,
    finished_at TEXT,
    CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL)),
    CHECK (host_effect = 'none' OR state IN (
        'applying', 'verifying', 'guarded', 'succeeded', 'rolling_back',
        'rollback_verifying', 'rolled_back', 'recovery_required'
    )),
    CHECK (state <> 'succeeded' OR host_effect = 'written'),
    CHECK (state <> 'guarded' OR host_effect = 'written'),
    CHECK (state <> 'failed' OR host_effect = 'none'),
    CHECK (state <> 'rolled_back' OR host_effect IN ('written', 'write_unknown')),
    CHECK (state <> 'recovery_required' OR host_effect IN ('written', 'write_unknown'))
) STRICT;

INSERT INTO runs_new SELECT * FROM runs;
DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;


CREATE TABLE changes_new (
    change_id     TEXT NOT NULL PRIMARY KEY,
    run_id        TEXT NOT NULL UNIQUE REFERENCES runs(run_id),
    preview_id    TEXT NOT NULL REFERENCES run_previews(preview_id),
    checkpoint_id TEXT REFERENCES run_checkpoints(checkpoint_id),
    host_id       TEXT NOT NULL REFERENCES hosts(host_id),
    object_id     TEXT NOT NULL REFERENCES objects(object_id),
    operation     TEXT NOT NULL CHECK (operation IN (
        'network.interface.reconcile_mtu', 'network.profile.ipv4_static',
        'docker.container.start', 'docker.container.stop', 'docker.container.restart',
        'systemd.service.start', 'systemd.service.stop', 'systemd.service.restart'
    )),

    change_kind   TEXT NOT NULL CHECK (change_kind IN ('field', 'action', 'profile')),

    field         TEXT,
    value_type    TEXT CHECK (value_type IS NULL OR value_type IN ('boolean', 'integer')),
    before_value  INTEGER,
    desired_value INTEGER,

    action         TEXT,
    observed_state TEXT,
    expected_state TEXT,

    -- The stable material the executor used to reach this target, and the evidence a
    -- verification is judged against. Opaque to the engine on purpose: what identifies a
    -- target is the concrete operation's business.
    execution_correlation TEXT NOT NULL DEFAULT '{}',

    -- The write-boundary time: when LocalPlane stopped deciding and started acting.
    created_at TEXT NOT NULL,

    apply_attempt_id  TEXT NOT NULL UNIQUE,
    dispatch_began_at TEXT,
    mutation_outcome  TEXT
        CHECK (mutation_outcome IS NULL
               OR mutation_outcome IN ('not_written', 'written', 'write_unknown')),
    mutation_reason   TEXT,
    mutation_provider TEXT,
    mutation_method   TEXT,
    mutation_detail   TEXT NOT NULL DEFAULT '{}',
    settled_at        TEXT,

    host_effect TEXT NOT NULL DEFAULT 'none'
        CHECK (host_effect IN ('none', 'written', 'write_unknown')),

    verification_outcome TEXT NOT NULL DEFAULT 'not_attempted' CHECK (verification_outcome IN (
        'not_attempted', 'verified', 'mismatch', 'value_unreadable',
        'observation_unavailable', 'source_incompatible', 'target_absent'
    )),
    verification_observation_id TEXT REFERENCES observations(observation_id),
    verification_observed_value INTEGER,
    verification_observed_state TEXT,
    verification_reason TEXT,

    rollback_required   INTEGER NOT NULL DEFAULT 0 CHECK (rollback_required IN (0, 1)),
    rollback_attempt_id TEXT UNIQUE,
    rollback_dispatch_began_at TEXT,
    rollback_outcome    TEXT
        CHECK (rollback_outcome IS NULL
               OR rollback_outcome IN ('not_written', 'written', 'write_unknown')),
    rollback_reason     TEXT,
    rollback_detail     TEXT NOT NULL DEFAULT '{}',
    rollback_verification_outcome TEXT NOT NULL DEFAULT 'not_attempted'
        CHECK (rollback_verification_outcome IN (
            'not_attempted', 'verified', 'mismatch', 'value_unreadable',
            'observation_unavailable', 'source_incompatible', 'target_absent'
        )),
    rollback_verification_observation_id TEXT REFERENCES observations(observation_id),
    rollback_verification_observed_value INTEGER,

    result TEXT NOT NULL DEFAULT 'in_flight' CHECK (result IN (
        'in_flight', 'succeeded', 'failed', 'rolled_back', 'recovery_required'
    )),
    recovery_reason TEXT,
    finished_at     TEXT,

    -- A field change is what it always was, and it still carries the checkpoint that would
    -- restore it.

    CHECK ((operation = 'network.profile.ipv4_static') = (change_kind = 'profile')),
    CHECK (change_kind <> 'profile' OR (
        action IS NULL AND observed_state IS NULL AND expected_state IS NULL
        AND field IS NULL AND value_type IS NULL AND desired_value IS NULL
        AND before_value IS NULL AND checkpoint_id IS NULL
        AND verification_observed_value IS NULL AND rollback_verification_observed_value IS NULL
    )),
    CHECK (change_kind <> 'field' OR (
        field IS NOT NULL AND value_type IS NOT NULL
        AND before_value IS NOT NULL AND desired_value IS NOT NULL
        AND before_value <> desired_value
        AND checkpoint_id IS NOT NULL
        AND action IS NULL AND observed_state IS NULL AND expected_state IS NULL
        AND verification_observed_state IS NULL
    )),
    -- An action has no checkpoint, no rollback, and no ending that claims one.
    CHECK (change_kind <> 'action' OR (
        action IS NOT NULL AND observed_state IS NOT NULL AND expected_state IS NOT NULL
        AND field IS NULL AND value_type IS NULL
        AND before_value IS NULL AND desired_value IS NULL
        AND checkpoint_id IS NULL
        AND verification_observed_value IS NULL
        AND rollback_required = 0
        AND rollback_attempt_id IS NULL AND rollback_dispatch_began_at IS NULL
        AND rollback_outcome IS NULL AND rollback_reason IS NULL
        AND rollback_verification_outcome = 'not_attempted'
        AND rollback_verification_observation_id IS NULL
        AND rollback_verification_observed_value IS NULL
        AND result <> 'rolled_back'
    )),

    CHECK (
        mutation_outcome IS NULL
        OR mutation_outcome = 'not_written'
        OR dispatch_began_at IS NOT NULL
    ),

    CHECK (
        (mutation_outcome IS NULL AND host_effect = 'none')
        OR (mutation_outcome = 'not_written' AND host_effect = 'none')
        OR (mutation_outcome = 'written' AND host_effect = 'written')
        OR (mutation_outcome = 'write_unknown' AND host_effect = 'write_unknown')
    ),

    CHECK (result <> 'failed' OR (mutation_outcome = 'not_written' AND host_effect = 'none')),
    CHECK (result <> 'succeeded'
           OR (mutation_outcome = 'written' AND verification_outcome = 'verified')),
    CHECK (result <> 'rolled_back' OR rollback_verification_outcome = 'verified'),
    CHECK (result <> 'recovery_required' OR recovery_reason IS NOT NULL),

    CHECK (change_kind = 'profile' OR verification_outcome <> 'verified' OR verification_observation_id IS NOT NULL),
    CHECK (change_kind = 'profile' OR rollback_verification_outcome <> 'verified'
           OR rollback_verification_observation_id IS NOT NULL)
) STRICT
;

INSERT INTO changes_new SELECT * FROM changes;
DROP TABLE changes;
ALTER TABLE changes_new RENAME TO changes;

CREATE INDEX idx_runs_host_created ON runs(host_id, created_at DESC);

CREATE INDEX idx_runs_object_created ON runs(object_id, created_at DESC);

CREATE TRIGGER runs_identity_is_immutable
BEFORE UPDATE OF run_id, host_id, object_id, operation, preview_id, created_at
ON runs
BEGIN
    SELECT RAISE(ABORT, 'a run''s operation, target and published plan are immutable');
END;

CREATE TRIGGER run_previews_are_immutable
BEFORE UPDATE ON run_previews
BEGIN
    SELECT RAISE(ABORT, 'a published preview is immutable; plan again instead of rewriting');
END;

CREATE TRIGGER runs_intent_belongs_to_object
BEFORE INSERT ON runs
WHEN EXISTS (
    SELECT 1 FROM run_previews p
    WHERE p.preview_id = NEW.preview_id AND p.intent_id IS NOT NULL
)
AND NOT EXISTS (
    SELECT 1 FROM run_previews p
    JOIN intents i ON i.intent_id = p.intent_id
    WHERE p.preview_id = NEW.preview_id AND i.object_id = NEW.object_id
)
BEGIN
    SELECT RAISE(ABORT, 'the preview''s intent must be retained for this run''s object');
END;

CREATE TRIGGER runs_observation_belongs_to_object
BEFORE INSERT ON runs
WHEN NOT EXISTS (
    SELECT 1 FROM run_previews p
    JOIN observations o ON o.observation_id = p.observation_id
    WHERE p.preview_id = NEW.preview_id AND o.object_id = NEW.object_id
)
BEGIN
    SELECT RAISE(ABORT, 'the preview''s observation must be of this run''s object');
END;

CREATE TRIGGER runs_protection_evidence_belongs_to_host
BEFORE INSERT ON runs
WHEN EXISTS (
    SELECT 1 FROM run_previews p
    JOIN management_path_observations m ON m.observation_id = p.protection_evidence_id
    WHERE p.preview_id = NEW.preview_id AND m.host_id <> NEW.host_id
)
BEGIN
    SELECT RAISE(ABORT, 'the preview''s management-path evidence must be of this run''s host');
END;

CREATE INDEX idx_changes_host_created ON changes(host_id, created_at DESC);

CREATE INDEX idx_changes_object_created ON changes(object_id, created_at DESC);

CREATE TRIGGER changes_identity_is_immutable
BEFORE UPDATE OF change_id, run_id, preview_id, checkpoint_id, host_id, object_id,
                 operation, change_kind, field, value_type, before_value, desired_value,
                 action, observed_state, expected_state, execution_correlation, created_at,
                 apply_attempt_id
ON changes
BEGIN
    SELECT RAISE(ABORT, 'what a change was about is immutable; only what became of it moves');
END;

CREATE TRIGGER changes_checkpoint_belongs_to_run
BEFORE INSERT ON changes
WHEN NEW.checkpoint_id IS NOT NULL
 AND NOT EXISTS (
     SELECT 1 FROM run_checkpoints k
     WHERE k.checkpoint_id = NEW.checkpoint_id AND k.run_id = NEW.run_id
 )
BEGIN
    SELECT RAISE(ABORT, 'a change''s checkpoint must be the one armed for its own run');
END;

CREATE TRIGGER changes_on_the_management_path_require_an_armed_guard
BEFORE INSERT ON changes
WHEN NEW.checkpoint_id IS NOT NULL
 AND EXISTS (
     SELECT 1 FROM run_checkpoints k
     WHERE k.checkpoint_id = NEW.checkpoint_id
       AND k.protection_management_path = 'on_management_path'
 )
 AND NOT EXISTS (
     SELECT 1 FROM run_guards g
     WHERE g.run_id = NEW.run_id
       AND g.checkpoint_id = NEW.checkpoint_id
       AND g.armed_at IS NOT NULL
       AND g.settled_at IS NULL
 )
BEGIN
    SELECT RAISE(ABORT,
        'a change to the object carrying the management path requires an armed connection guard');
END;

CREATE TRIGGER recovery_attempts_belong_to_a_recovery_hold
BEFORE INSERT ON change_recovery_attempts
WHEN NOT EXISTS (
    SELECT 1 FROM changes c
    WHERE c.change_id = NEW.change_id
      AND c.run_id = NEW.run_id
      AND c.host_id = NEW.host_id
      AND c.object_id = NEW.object_id
      AND c.result = 'recovery_required'
)
BEGIN
    SELECT RAISE(ABORT, 'a recovery attempt belongs to its own change, which must have ended in recovery_required');
END;

CREATE TRIGGER run_confirmations_match_the_runs_preview
BEFORE INSERT ON run_confirmations
WHEN NOT EXISTS (
    SELECT 1 FROM runs r WHERE r.run_id = NEW.run_id AND r.preview_id = NEW.preview_id
)
BEGIN
    SELECT RAISE(ABORT, 'a confirmation must name the preview its own run published');
END;

CREATE TRIGGER changes_require_a_consumed_confirmation
BEFORE INSERT ON changes
WHEN NOT EXISTS (
    SELECT 1 FROM run_confirmations c
    WHERE c.run_id = NEW.run_id AND c.preview_id = NEW.preview_id
      AND c.purpose = 'apply'
      AND c.consumed_at IS NOT NULL
)
BEGIN
    SELECT RAISE(ABORT, 'a change requires a consumed confirmation for its run and plan');
END;

CREATE TRIGGER changes_requiring_a_self_impact_override_have_one
BEFORE INSERT ON changes
WHEN EXISTS (
    SELECT 1 FROM run_previews p
    WHERE p.preview_id = NEW.preview_id
      AND p.execution_eligibility = 'self_impact_override_required'
)
AND NOT EXISTS (
    SELECT 1 FROM run_confirmations c
    WHERE c.run_id = NEW.run_id AND c.preview_id = NEW.preview_id
      AND c.purpose = 'self_impact_override'
      AND c.consumed_at IS NOT NULL
)
BEGIN
    SELECT RAISE(ABORT,
        'a change whose plan rests on a self-impact override requires that override consumed');
END;

-- A profile checkpoint is a provider lease, not an integer field. The immutable
-- preview holds both layers' common baseline and the entire proposed delta.
-- The append-only guard event holds the exact lease copied onto the Change.
CREATE TRIGGER profile_change_requires_checkpoint
BEFORE INSERT ON changes
WHEN NEW.change_kind = 'profile' AND NOT EXISTS (
    SELECT 1 FROM runs r JOIN run_previews p ON p.preview_id = r.preview_id
    JOIN run_confirmations c ON c.run_id = r.run_id
    JOIN run_events e ON e.run_id = r.run_id
    WHERE r.run_id = NEW.run_id AND r.preview_id = NEW.preview_id
      AND r.host_id = NEW.host_id AND r.object_id = NEW.object_id
      AND r.operation = NEW.operation AND p.operation = NEW.operation
      AND c.purpose = 'apply' AND c.method = 'typed' AND c.consumed_at IS NOT NULL
      AND c.preview_digest = p.preview_digest AND e.event = 'guard_armed'
      AND e.detail = NEW.execution_correlation
      AND json_extract(e.detail, '$.seconds') = json_extract(p.profile_plan, '$.checkpoint_seconds')
      AND json_extract(e.detail, '$.device') = json_extract(p.profile_plan, '$.target.device')
      AND json_extract(e.detail, '$.owner') = json_extract(p.profile_plan, '$.target.owner')
      AND json_extract(e.detail, '$.checkpoint') GLOB '/org/freedesktop/NetworkManager/Checkpoint/[1-9]*'
      AND julianday(json_extract(e.detail, '$.created')) <= julianday(NEW.created_at)
      AND julianday(json_extract(e.detail, '$.expires')) > julianday(NEW.created_at)
      AND EXISTS (SELECT 1 FROM object_write_locks l WHERE l.run_id = r.run_id
                  AND l.host_id = r.host_id AND l.object_id = r.object_id AND l.field = 'network.profile')
      AND NEW.result = 'in_flight' AND NEW.mutation_outcome IS NULL
      AND NEW.verification_outcome = 'not_attempted'
      AND NEW.rollback_verification_outcome = 'not_attempted'
)
BEGIN
    SELECT RAISE(ABORT, 'profile change requires its own confirmed checkpoint');
END;

-- Profile verification uses fresh, two-layer transcript evidence, never a
-- scalar observation borrowed from inventory. Keep also needs release proof.
CREATE TRIGGER profile_outcome_requires_evidence
BEFORE UPDATE ON changes
WHEN OLD.change_kind = 'profile' AND (
    OLD.result <> 'in_flight' OR
    (NEW.verification_outcome = 'verified' AND NOT EXISTS (
        SELECT 1 FROM run_events e JOIN run_previews p ON p.preview_id = NEW.preview_id
        JOIN run_events d ON d.change_id = e.change_id AND d.run_id = e.run_id
        WHERE e.change_id = NEW.change_id AND e.run_id = NEW.run_id
        AND e.event = 'verification_result' AND json_extract(e.detail, '$.verified') = 1
        AND d.event = 'mutation_dispatched' AND json_extract(d.detail, '$.stage') = 'reapply'
        AND d.sequence < e.sequence AND NEW.mutation_outcome = 'written'
        AND json_extract(e.detail, '$.reading.target') = json_extract(d.detail, '$.expected.target')
        AND json_extract(e.detail, '$.reading.saved') = json_extract(e.detail, '$.reading.applied')
        AND json_extract(e.detail, '$.reading.saved') = json_extract(d.detail, '$.expected.saved')
        -- Positive uint64 counters: json_extract rounds beyond INT64_MAX.
        -- Compare the original decimal tokens by digit count, then lexically.
        AND json_type(e.detail, '$.reading.revision') = 'integer'
        AND (e.detail -> '$.reading.revision') = (d.detail -> '$.expected.revision')
        AND json_type(e.detail, '$.reading.generation') = 'integer'
        AND json_type(d.detail, '$.expected.generation') = 'integer'
        AND (length(e.detail -> '$.reading.generation'), e.detail -> '$.reading.generation')
          > (length(d.detail -> '$.expected.generation'), d.detail -> '$.expected.generation')
        AND json_extract(e.detail, '$.reading.target.uuid') = json_extract(p.profile_plan, '$.target.uuid')
        AND json_extract(e.detail, '$.reading.checkpoint') = NEW.execution_correlation
        AND json_extract(e.detail, '$.reading.saved') = json_extract(p.profile_plan, '$.after')
    )) OR
    (NEW.rollback_verification_outcome = 'verified' AND NOT EXISTS (
        SELECT 1 FROM run_events e JOIN run_previews p ON p.preview_id = NEW.preview_id
        JOIN run_events d ON d.change_id = e.change_id AND d.run_id = e.run_id
        JOIN run_events a ON a.change_id = e.change_id AND a.run_id = e.run_id
        WHERE e.change_id = NEW.change_id AND e.run_id = NEW.run_id
        AND e.event = 'rollback_verification_result' AND json_extract(e.detail, '$.verified') = 1
        AND NEW.rollback_dispatch_began_at IS NOT NULL AND NEW.rollback_outcome = 'written'
        AND d.event = 'rollback_mutation_dispatched' AND a.event = 'rollback_mutation_result'
        AND d.sequence < a.sequence AND a.sequence < e.sequence
        AND json_extract(a.detail, '$.device_result') = 0
        AND json_extract(e.detail, '$.reading.target.uuid') = json_extract(p.profile_plan, '$.target.uuid')
        AND json_extract(e.detail, '$.reading.saved') = json_extract(e.detail, '$.reading.applied')
        AND json_extract(e.detail, '$.reading.saved') = json_extract(p.profile_plan, '$.before')
        AND json_type(e.detail, '$.reading.checkpoint') = 'null'
    )) OR
    (NEW.result = 'succeeded' AND NOT EXISTS (
        SELECT 1 FROM run_events s JOIN run_events k ON k.change_id = s.change_id
        JOIN management_path_observations m ON m.observation_id = json_extract(k.detail, '$.evidence_id')
        WHERE s.change_id = NEW.change_id AND s.run_id = NEW.run_id AND k.run_id = NEW.run_id
        AND s.event = 'guard_settled'
        AND k.event = 'guard_connection_proved' AND k.sequence < s.sequence AND m.host_id = NEW.host_id
        AND json_extract(s.detail, '$.reading.saved') = json_extract(s.detail, '$.reading.applied')
        AND json_extract(s.detail, '$.reading.saved') = json_extract(k.detail, '$.reading.saved')
        AND json_type(s.detail, '$.reading.checkpoint') = 'null'
        AND json_extract(s.detail, '$.kept') = 1
    ))
)
BEGIN
    SELECT RAISE(ABORT, 'profile outcome requires durable verification');
END;
