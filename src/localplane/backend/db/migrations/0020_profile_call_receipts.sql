-- A provider reply and the end of its writer's dispatch scope are not
-- a Change outcome. Either can arrive after startup settled a crash.
CREATE TABLE profile_call_receipts (
    dispatch_id TEXT PRIMARY KEY REFERENCES run_events(event_id),
    method TEXT NOT NULL CHECK (method IN ('Update2', 'Reapply')),
    binding_digest TEXT NOT NULL CHECK (length(binding_digest) = 64),
    caller TEXT NOT NULL,
    serial INTEGER NOT NULL CHECK (serial BETWEEN 1 AND 4294967295),
    observed_at TEXT NOT NULL,
    UNIQUE (binding_digest, caller, serial)
) STRICT;

CREATE TRIGGER profile_call_receipts_immutable BEFORE UPDATE ON profile_call_receipts
BEGIN
    SELECT RAISE(ABORT, 'profile call receipts are immutable');
END;
CREATE TRIGGER profile_call_receipts_retained BEFORE DELETE ON profile_call_receipts
BEGIN
    SELECT RAISE(ABORT, 'profile call receipts are retained');
END;
