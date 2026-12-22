-- Candidate for the predecessor reference only; not a production migration.
CREATE TABLE audit_outbox (
    company_id TEXT NOT NULL REFERENCES company(id),
    event_id TEXT NOT NULL CHECK (length(trim(event_id)) > 0),
    aggregate_id TEXT NOT NULL CHECK (length(trim(aggregate_id)) > 0),
    aggregate_sequence INTEGER NOT NULL CHECK (aggregate_sequence > 0),
    event_type TEXT NOT NULL CHECK (length(trim(event_type)) > 0),
    payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
    payload_ref TEXT NOT NULL CHECK (length(trim(payload_ref)) > 0),
    created_at TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL),
    stream_state TEXT NOT NULL DEFAULT 'pending' CHECK (stream_state IN ('pending', 'delivered')),
    stream_receipt TEXT,
    CHECK ((stream_state = 'pending' AND stream_receipt IS NULL)
        OR (stream_state = 'delivered' AND stream_receipt IS NOT NULL AND length(trim(stream_receipt)) > 0)),
    PRIMARY KEY (company_id, event_id),
    UNIQUE (company_id, aggregate_id, aggregate_sequence)
) STRICT;

CREATE TRIGGER audit_outbox_insert_guard BEFORE INSERT ON audit_outbox
WHEN NEW.stream_state <> 'pending' OR NEW.stream_receipt IS NOT NULL OR EXISTS (
    SELECT 1 FROM audit_outbox WHERE company_id = NEW.company_id AND (
        event_id = NEW.event_id OR (aggregate_id = NEW.aggregate_id AND aggregate_sequence = NEW.aggregate_sequence)
    )
)
BEGIN SELECT RAISE(ABORT, 'outbox event exists or is not pending'); END;

CREATE TRIGGER audit_outbox_update_guard BEFORE UPDATE ON audit_outbox
WHEN NEW.company_id IS NOT OLD.company_id OR NEW.event_id IS NOT OLD.event_id
    OR NEW.aggregate_id IS NOT OLD.aggregate_id OR NEW.aggregate_sequence IS NOT OLD.aggregate_sequence
    OR NEW.event_type IS NOT OLD.event_type OR NEW.payload_hash IS NOT OLD.payload_hash
    OR NEW.payload_ref IS NOT OLD.payload_ref OR NEW.created_at IS NOT OLD.created_at
    OR OLD.stream_state <> 'pending' OR NEW.stream_state <> 'delivered'
    OR NEW.stream_receipt IS NULL OR length(trim(NEW.stream_receipt)) = 0
BEGIN SELECT RAISE(ABORT, 'outbox payload is immutable or transition is invalid'); END;

CREATE TRIGGER audit_outbox_no_delete BEFORE DELETE ON audit_outbox
BEGIN SELECT RAISE(ABORT, 'outbox history is immutable'); END;
