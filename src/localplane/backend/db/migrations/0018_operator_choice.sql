-- localplane:foreign-keys=off
-- Rebuild the referenced checkpoint table to store an explicitly unknown
-- relation, and the recovery leaf to permit a release without typed text.
-- No historical row changes. The runner checks foreign keys before commit.

CREATE TRIGGER operator_choices_are_spent_at_creation
BEFORE INSERT ON run_confirmations
WHEN NEW.policy = 'operator-choice/1' AND NOT (
    NEW.source = 'authenticated_request' AND NEW.method = 'acknowledge'
    AND NEW.required_method = 'acknowledge' AND NEW.typed_statement IS NULL
    AND NEW.consumed_at IS NOT NULL AND NEW.consumed_by_attempt_id IS NOT NULL
    AND EXISTS (
        SELECT 1 FROM runs r JOIN run_previews p ON r.preview_id = p.preview_id
        JOIN object_write_locks l ON l.run_id = r.run_id
        WHERE r.run_id = NEW.run_id AND r.preview_id = NEW.preview_id
          AND l.host_id = r.host_id AND l.object_id = r.object_id
          AND p.preview_digest = NEW.preview_digest AND p.digest_version = NEW.digest_version
          AND p.execution_availability = 'available' AND p.capability_declared = 1
          AND r.operation = p.operation AND r.operation IN ('network.interface.reconcile_mtu',
              'systemd.service.start', 'systemd.service.stop', 'systemd.service.restart')
          AND ((NEW.purpose = 'apply' AND r.state IN ('preview','awaiting_confirmation'))
            OR (NEW.purpose = 'self_impact_override'
                AND r.state IN ('preview','awaiting_confirmation')
                AND p.execution_eligibility = 'self_impact_override_required')
            OR (NEW.purpose = 'recovery_retry' AND r.state = 'recovery_required'))
    )
)
BEGIN
    SELECT RAISE(ABORT, 'an operator choice must belong to its own active attempt');
END;

CREATE TRIGGER operator_choices_cannot_be_substituted
BEFORE UPDATE ON run_confirmations
WHEN NEW.policy = 'operator-choice/1' AND OLD.policy <> NEW.policy
BEGIN
    SELECT RAISE(ABORT, 'a previous grant is not an operator choice');
END;

CREATE TRIGGER operator_apply_matches_attempt
BEFORE INSERT ON changes
WHEN EXISTS (
    SELECT 1 FROM run_confirmations c WHERE c.run_id = NEW.run_id
      AND c.policy = 'operator-choice/1' AND c.purpose IN ('apply','self_impact_override')
      AND c.consumed_by_attempt_id IS NOT NEW.apply_attempt_id
)
BEGIN
    SELECT RAISE(ABORT, 'an operator choice must name this apply attempt');
END;

DROP TRIGGER changes_checkpoint_belongs_to_run;
DROP TRIGGER changes_on_the_management_path_require_an_armed_guard;
DROP TRIGGER run_guards_require_the_typed_authority;

CREATE TABLE run_checkpoints_new (
    checkpoint_id TEXT NOT NULL PRIMARY KEY,
    run_id        TEXT NOT NULL UNIQUE REFERENCES runs(run_id),
    preview_id    TEXT NOT NULL REFERENCES run_previews(preview_id),
    host_id       TEXT NOT NULL REFERENCES hosts(host_id),
    object_id     TEXT NOT NULL REFERENCES objects(object_id),
    intent_id      TEXT NOT NULL REFERENCES intents(intent_id),
    intent_version INTEGER NOT NULL CHECK (intent_version >= 1),
    field         TEXT NOT NULL,
    value_type    TEXT NOT NULL CHECK (value_type IN ('boolean', 'integer')),
    before_value  INTEGER NOT NULL,
    desired_value INTEGER NOT NULL,
    observation_id TEXT NOT NULL REFERENCES observations(observation_id),
    observed_at    TEXT NOT NULL,
    protection_management_path TEXT NOT NULL CHECK (protection_management_path IN
        ('not_on_management_path', 'on_management_path', 'unknown')),
    protection_evidence_id TEXT REFERENCES management_path_observations(observation_id),
    execution_correlation TEXT NOT NULL DEFAULT '{}',
    armed_at TEXT NOT NULL,
    CHECK (before_value <> desired_value)
) STRICT;

INSERT INTO run_checkpoints_new SELECT * FROM run_checkpoints;
DROP TABLE run_checkpoints;
ALTER TABLE run_checkpoints_new RENAME TO run_checkpoints;

CREATE TRIGGER run_checkpoints_are_immutable
BEFORE UPDATE ON run_checkpoints
BEGIN
    SELECT RAISE(ABORT, 'a checkpoint is the material recovery rests on and is immutable');
END;

CREATE TRIGGER unknown_checkpoint_requires_operator_choice
BEFORE INSERT ON run_checkpoints
WHEN NEW.protection_management_path = 'unknown' AND NOT EXISTS (
    SELECT 1 FROM run_confirmations c JOIN run_previews p ON p.preview_id = c.preview_id
    WHERE c.run_id = NEW.run_id AND c.preview_id = NEW.preview_id
      AND c.purpose = 'apply' AND c.policy = 'operator-choice/1'
      AND p.operation = 'network.interface.reconcile_mtu'
      AND p.protection_management_path = 'unknown' AND p.guard_availability = 'unavailable'
)
BEGIN
    SELECT RAISE(ABORT, 'unknown path requires an explicit operator choice');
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

-- Only an explicitly unavailable guard may be absent. An arming failure
-- cannot change what was offered in the immutable preview.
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
 AND NOT EXISTS (
     SELECT 1 FROM run_confirmations c JOIN run_previews p ON p.preview_id = c.preview_id
     WHERE c.run_id = NEW.run_id AND c.preview_id = NEW.preview_id
       AND c.purpose = 'apply' AND c.policy = 'operator-choice/1'
       AND c.consumed_by_attempt_id = NEW.apply_attempt_id
       AND p.operation = NEW.operation AND p.operation = 'network.interface.reconcile_mtu'
       AND p.protection_management_path = 'on_management_path'
       AND p.guard_availability = 'unavailable' AND p.guard_reason = 'guard_capability_undeclared'
 )
BEGIN
    SELECT RAISE(ABORT,
        'a change to the object carrying the management path requires an armed connection guard');
END;

CREATE TRIGGER run_guards_require_the_typed_authority
BEFORE INSERT ON run_guards
WHEN NOT EXISTS (
    SELECT 1 FROM run_confirmations c
    WHERE c.confirmation_id = NEW.confirmation_id
      AND c.run_id = NEW.run_id
      AND c.preview_id = NEW.preview_id
      AND c.purpose = 'apply'
      AND (c.method = 'typed' OR (
          c.policy = 'operator-choice/1' AND c.source = 'authenticated_request'
          AND c.method = 'acknowledge' AND c.required_method = 'acknowledge'
          AND c.consumed_at IS NOT NULL
          AND EXISTS (
              SELECT 1 FROM run_previews p JOIN run_checkpoints k ON k.preview_id = p.preview_id
              WHERE p.preview_id = NEW.preview_id AND p.preview_digest = c.preview_digest
                AND p.operation = 'network.interface.reconcile_mtu'
                AND p.guard_availability = 'available' AND p.guard_window_s = NEW.window_s
                AND k.checkpoint_id = NEW.checkpoint_id AND k.run_id = NEW.run_id
                AND k.object_id = NEW.object_id AND k.host_id = NEW.host_id
          )
      ))
)
BEGIN
    SELECT RAISE(ABORT, 'a connection guard requires this run''s own typed or operator apply confirmation');
END;

-- Preserve the recovery table's phase, outcome and non-mutation checks.
-- Move only the statement requirement to an insert trigger below. Resolutions
-- are born settled, and cannot be updated or reached by changing a retry's kind.
CREATE TABLE change_recovery_attempts_new (
    attempt_id TEXT NOT NULL PRIMARY KEY,
    change_id  TEXT NOT NULL REFERENCES changes(change_id),
    run_id     TEXT NOT NULL REFERENCES runs(run_id),
    host_id    TEXT NOT NULL REFERENCES hosts(host_id),
    object_id  TEXT NOT NULL REFERENCES objects(object_id),
    sequence   INTEGER NOT NULL CHECK (sequence >= 1),
    kind       TEXT NOT NULL CHECK (kind IN ('retry', 'resolve')),
    started_at TEXT NOT NULL,
    protection_management_path TEXT NOT NULL CHECK (
        protection_management_path IN
            ('on_management_path', 'not_on_management_path', 'unknown')
    ),
    protection_evidence_id TEXT REFERENCES management_path_observations(observation_id),
    evidence_outcome TEXT NOT NULL DEFAULT 'not_attempted' CHECK (evidence_outcome IN (
        'not_attempted', 'verified', 'mismatch', 'value_unreadable',
        'observation_unavailable', 'source_incompatible', 'target_absent'
    )),
    evidence_observation_id TEXT REFERENCES observations(observation_id),
    evidence_observed_value INTEGER,
    evidence_observed_state TEXT,
    evidence_reason         TEXT,
    confirmation_id       TEXT REFERENCES run_confirmations(confirmation_id),
    execution_correlation TEXT,
    mutation_attempt_id   TEXT UNIQUE,
    dispatch_began_at     TEXT,
    mutation_outcome      TEXT CHECK (
        mutation_outcome IS NULL
        OR mutation_outcome IN ('not_written', 'written', 'write_unknown')
    ),
    mutation_reason   TEXT,
    mutation_provider TEXT,
    mutation_method   TEXT,
    mutation_detail   TEXT NOT NULL DEFAULT '{}',
    host_effect TEXT NOT NULL DEFAULT 'none'
        CHECK (host_effect IN ('none', 'written', 'write_unknown')),
    verification_outcome TEXT NOT NULL DEFAULT 'not_attempted' CHECK (verification_outcome IN (
        'not_attempted', 'verified', 'mismatch', 'value_unreadable',
        'observation_unavailable', 'source_incompatible', 'target_absent'
    )),
    verification_observation_id TEXT REFERENCES observations(observation_id),
    verification_observed_value INTEGER,
    verification_observed_state TEXT,
    verification_reason         TEXT,
    outcome TEXT NOT NULL DEFAULT 'in_flight' CHECK (outcome IN (
        'in_flight', 'proven', 'verified', 'not_written', 'write_unknown',
        'not_proven', 'refused', 'interrupted', 'resolved'
    )),
    refusal_code  TEXT,
    releases_hold INTEGER NOT NULL DEFAULT 0 CHECK (releases_hold IN (0, 1)),
    finished_at   TEXT,
    operator_statement TEXT,
    note               TEXT,
    UNIQUE (change_id, sequence),
    CHECK (kind <> 'resolve' OR (
        confirmation_id IS NULL
        AND execution_correlation IS NULL
        AND mutation_attempt_id IS NULL
        AND dispatch_began_at IS NULL
        AND mutation_outcome IS NULL
        AND mutation_reason IS NULL
        AND mutation_provider IS NULL
        AND mutation_method IS NULL
        AND host_effect = 'none'
        AND verification_outcome = 'not_attempted'
        AND verification_observation_id IS NULL
        AND verification_observed_value IS NULL
        AND verification_observed_state IS NULL
        AND outcome IN ('resolved')
    )),
    CHECK (kind <> 'retry' OR (operator_statement IS NULL AND note IS NULL)),
    CHECK (outcome <> 'resolved' OR kind = 'resolve'),
    CHECK ((mutation_attempt_id IS NULL) = (confirmation_id IS NULL)),
    CHECK ((mutation_attempt_id IS NULL) = (dispatch_began_at IS NULL)),
    CHECK ((mutation_attempt_id IS NULL) = (execution_correlation IS NULL)),
    CHECK (mutation_outcome IS NULL OR mutation_attempt_id IS NOT NULL),
    CHECK (verification_outcome = 'not_attempted' OR mutation_outcome IS NOT NULL),
    CHECK (
        (mutation_outcome IS NULL AND host_effect = 'none')
        OR (mutation_outcome = 'not_written' AND host_effect = 'none')
        OR (mutation_outcome = 'written' AND host_effect = 'written')
        OR (mutation_outcome = 'write_unknown' AND host_effect = 'write_unknown')
    ),
    CHECK (outcome <> 'proven' OR (
        evidence_outcome = 'verified' AND evidence_observation_id IS NOT NULL
        AND mutation_outcome IS NULL AND host_effect = 'none'
    )),
    CHECK (outcome <> 'verified' OR (
        mutation_outcome = 'written'
        AND verification_outcome = 'verified' AND verification_observation_id IS NOT NULL
    )),
    CHECK (outcome <> 'not_written' OR mutation_outcome = 'not_written'),
    CHECK (outcome <> 'write_unknown' OR mutation_outcome = 'write_unknown'),
    CHECK (outcome <> 'not_proven' OR (
        mutation_outcome = 'written'
        AND verification_outcome <> 'not_attempted'
        AND verification_outcome <> 'verified'
    )),
    CHECK (outcome <> 'refused' OR (
        mutation_attempt_id IS NULL
        AND mutation_outcome IS NULL AND host_effect = 'none' AND refusal_code IS NOT NULL
    )),
    CHECK (releases_hold = (
        CASE WHEN outcome IN ('proven', 'verified', 'resolved') THEN 1 ELSE 0 END
    )),
    CHECK ((outcome = 'in_flight') = (finished_at IS NULL))
) STRICT;

INSERT INTO change_recovery_attempts_new SELECT * FROM change_recovery_attempts;
DROP TABLE change_recovery_attempts;
ALTER TABLE change_recovery_attempts_new RENAME TO change_recovery_attempts;

CREATE TRIGGER operator_retry_requires_active_attempt
BEFORE INSERT ON run_confirmations
WHEN NEW.policy = 'operator-choice/1' AND NEW.purpose = 'recovery_retry'
 AND NOT EXISTS (SELECT 1 FROM change_recovery_attempts a
                 WHERE a.run_id = NEW.run_id AND a.outcome = 'in_flight')
BEGIN
    SELECT RAISE(ABORT, 'an operator retry requires an active recovery attempt');
END;

CREATE TRIGGER recovery_release_requires_statement_or_decision
BEFORE INSERT ON change_recovery_attempts
WHEN NEW.kind = 'resolve' AND NEW.operator_statement IS NULL AND NOT EXISTS (
    SELECT 1 FROM run_events e JOIN changes c ON c.change_id = e.change_id
    WHERE e.run_id = NEW.run_id AND e.change_id = NEW.change_id
      AND c.operation IN ('network.interface.reconcile_mtu', 'systemd.service.start',
                          'systemd.service.stop', 'systemd.service.restart')
      AND e.event = 'recovery_resolved' AND e.occurred_at = NEW.started_at
      AND json_extract(e.detail, '$.attempt_id') = NEW.attempt_id
      AND json_extract(e.detail, '$.recovery_reason') = c.recovery_reason
      AND json_extract(e.detail, '$.policy') = 'operator-choice/1'
      AND json_extract(e.detail, '$.source') = 'authenticated_request'
      AND json_extract(e.detail, '$.method') = 'acknowledge'
      AND json_extract(e.detail, '$.reviewed_revision') = (
          SELECT coalesce(max(previous.sequence), 0) FROM run_events previous
          WHERE previous.run_id = NEW.run_id AND previous.sequence < e.sequence
            AND previous.event GLOB 'recovery_*')
)
BEGIN
    SELECT RAISE(ABORT, 'release requires the operator statement or the exact reviewed decision');
END;

CREATE INDEX idx_recovery_attempts_change
    ON change_recovery_attempts (change_id, sequence);

CREATE UNIQUE INDEX one_recovery_attempt_in_flight_per_change
    ON change_recovery_attempts (change_id) WHERE outcome = 'in_flight';

CREATE UNIQUE INDEX one_release_per_recovery_hold
    ON change_recovery_attempts (change_id) WHERE releases_hold = 1;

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

CREATE TRIGGER recovery_attempts_cite_their_own_evidence_on_insert
BEFORE INSERT ON change_recovery_attempts
WHEN (NEW.evidence_observation_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM observations o WHERE o.observation_id = NEW.evidence_observation_id
          AND o.object_id = NEW.object_id AND o.host_id = NEW.host_id))
  OR (NEW.verification_observation_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM observations o WHERE o.observation_id = NEW.verification_observation_id
          AND o.object_id = NEW.object_id AND o.host_id = NEW.host_id))
  OR (NEW.protection_evidence_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM management_path_observations m
        WHERE m.observation_id = NEW.protection_evidence_id AND m.host_id = NEW.host_id))
BEGIN
    SELECT RAISE(ABORT, 'a recovery attempt may only cite evidence about its own object and host');
END;

CREATE TRIGGER recovery_attempts_cite_their_own_evidence_on_update
BEFORE UPDATE ON change_recovery_attempts
WHEN (NEW.evidence_observation_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM observations o WHERE o.observation_id = NEW.evidence_observation_id
          AND o.object_id = NEW.object_id AND o.host_id = NEW.host_id))
  OR (NEW.verification_observation_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM observations o WHERE o.observation_id = NEW.verification_observation_id
          AND o.object_id = NEW.object_id AND o.host_id = NEW.host_id))
BEGIN
    SELECT RAISE(ABORT, 'a recovery attempt may only cite evidence about its own object and host');
END;

CREATE TRIGGER recovery_mutation_names_the_authority_spent_on_it_on_insert
BEFORE INSERT ON change_recovery_attempts
WHEN NEW.mutation_attempt_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM run_confirmations c
    WHERE c.confirmation_id = NEW.confirmation_id
      AND c.run_id = NEW.run_id
      AND c.purpose = 'recovery_retry'
      AND c.consumed_at IS NOT NULL
      AND c.consumed_by_attempt_id = NEW.mutation_attempt_id
)
BEGIN
    SELECT RAISE(ABORT,
        'a recovery mutation must name the consumed recovery confirmation spent on it');
END;

CREATE TRIGGER recovery_mutation_names_the_authority_spent_on_it_on_update
BEFORE UPDATE ON change_recovery_attempts
WHEN NEW.mutation_attempt_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM run_confirmations c
    WHERE c.confirmation_id = NEW.confirmation_id
      AND c.run_id = NEW.run_id
      AND c.purpose = 'recovery_retry'
      AND c.consumed_at IS NOT NULL
      AND c.consumed_by_attempt_id = NEW.mutation_attempt_id
)
BEGIN
    SELECT RAISE(ABORT,
        'a recovery mutation must name the consumed recovery confirmation spent on it');
END;

CREATE TRIGGER recovery_attempts_identity_is_immutable
BEFORE UPDATE ON change_recovery_attempts
WHEN OLD.change_id <> NEW.change_id
  OR OLD.run_id <> NEW.run_id
  OR OLD.host_id <> NEW.host_id
  OR OLD.object_id <> NEW.object_id
  OR OLD.sequence <> NEW.sequence
  OR OLD.kind <> NEW.kind
  OR OLD.started_at <> NEW.started_at
  OR OLD.protection_management_path <> NEW.protection_management_path
  OR OLD.protection_evidence_id IS NOT NEW.protection_evidence_id
BEGIN
    SELECT RAISE(ABORT, 'what a recovery attempt was about is immutable');
END;

CREATE TRIGGER recovery_attempts_settle_once
BEFORE UPDATE ON change_recovery_attempts
WHEN OLD.outcome <> 'in_flight'
BEGIN
    SELECT RAISE(ABORT, 'a settled recovery attempt is what happened and does not move');
END;

CREATE TRIGGER recovery_attempts_are_not_deleted
BEFORE DELETE ON change_recovery_attempts
BEGIN
    SELECT RAISE(ABORT, 'recovery history is append-only; attempts are not removed');
END;

CREATE TRIGGER recovery_release_requires_the_hold_on_insert
BEFORE INSERT ON change_recovery_attempts
WHEN NEW.releases_hold = 1 AND NOT EXISTS (
    SELECT 1 FROM object_write_locks l
    WHERE l.run_id = NEW.run_id AND l.object_id = NEW.object_id
)
BEGIN
    SELECT RAISE(ABORT, 'only the run holding this object may release it');
END;

CREATE TRIGGER recovery_release_requires_the_hold_on_update
BEFORE UPDATE ON change_recovery_attempts
WHEN NEW.releases_hold = 1 AND OLD.releases_hold = 0 AND NOT EXISTS (
    SELECT 1 FROM object_write_locks l
    WHERE l.run_id = NEW.run_id AND l.object_id = NEW.object_id
)
BEGIN
    SELECT RAISE(ABORT, 'only the run holding this object may release it');
END;
