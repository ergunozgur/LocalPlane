-- Admit a spent-in-place browser decision for Apply only. Do not change
-- the ordinary typed policy or make it a grant for another attempt.
DROP TRIGGER operator_choices_are_spent_at_creation;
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
          AND r.operation = p.operation AND (
            (r.operation = 'network.profile.ipv4_static' AND p.change_kind = 'profile'
             AND l.field = 'network.profile' AND NEW.purpose = 'apply' AND r.state = 'preview')
            OR (r.operation IN ('network.interface.reconcile_mtu',
              'systemd.service.start', 'systemd.service.stop', 'systemd.service.restart')
              AND ((NEW.purpose = 'apply' AND r.state IN ('preview','awaiting_confirmation'))
                OR (NEW.purpose = 'self_impact_override'
                    AND r.state IN ('preview','awaiting_confirmation')
                    AND p.execution_eligibility = 'self_impact_override_required')
                OR (NEW.purpose = 'recovery_retry' AND r.state = 'recovery_required')))
          )
    )
)
BEGIN
    SELECT RAISE(ABORT, 'an operator choice must belong to its own active attempt');
END;

DROP TRIGGER profile_change_requires_checkpoint;
CREATE TRIGGER profile_change_requires_checkpoint
BEFORE INSERT ON changes
WHEN NEW.change_kind = 'profile' AND NOT EXISTS (
    SELECT 1 FROM runs r JOIN run_previews p ON p.preview_id = r.preview_id
    JOIN run_confirmations c ON c.run_id = r.run_id
    JOIN run_events e ON e.run_id = r.run_id
    WHERE r.run_id = NEW.run_id AND r.preview_id = NEW.preview_id
      AND r.host_id = NEW.host_id AND r.object_id = NEW.object_id
      AND r.operation = NEW.operation AND p.operation = NEW.operation
      AND c.purpose = 'apply' AND c.consumed_at IS NOT NULL
      AND (c.method = 'typed' OR (c.policy = 'operator-choice/1' AND c.method = 'acknowledge'
           AND c.source = 'authenticated_request' AND c.consumed_by_attempt_id = NEW.apply_attempt_id))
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
