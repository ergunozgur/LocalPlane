-- A profile decision is neither a typed statement nor authority for a retry.
-- Keep the existing scalar alternatives and require the specific profile
-- evidence and outstanding lock for the new, click-only resolution.
DROP TRIGGER recovery_release_requires_statement_or_decision;
CREATE TRIGGER recovery_release_requires_statement_or_decision
BEFORE INSERT ON change_recovery_attempts
WHEN NEW.kind = 'resolve' AND NEW.operator_statement IS NULL AND NOT EXISTS (
    SELECT 1 FROM run_events e JOIN changes c ON c.change_id = e.change_id
    WHERE e.run_id = NEW.run_id AND e.change_id = NEW.change_id
      AND (c.operation IN ('network.interface.reconcile_mtu', 'systemd.service.start',
                           'systemd.service.stop', 'systemd.service.restart')
           OR (c.operation = 'network.profile.ipv4_static' AND c.change_kind = 'profile'
               AND json_extract(e.detail, '$.profile.checkpoint') = 'absent'
               AND json_extract(e.detail, '$.profile.writer_stopped') = 1
               AND json_extract(e.detail, '$.profile.change_id') = c.change_id
               AND json_extract(e.detail, '$.profile.preview_id') = c.preview_id
               AND json_extract(e.detail, '$.profile.observed_at') IS NOT NULL
               AND EXISTS (SELECT 1 FROM object_write_locks l
                           WHERE l.run_id = c.run_id AND l.host_id = c.host_id
                             AND l.object_id = c.object_id AND l.field = 'network.profile')))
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
