-- Candidate for the predecessor reference only; not a production migration.
CREATE TABLE bank_transaction_revision (
    company_id TEXT NOT NULL REFERENCES company(id),
    provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
    environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
    upstream_id TEXT NOT NULL CHECK (length(trim(upstream_id)) > 0),
    revision_hash TEXT NOT NULL CHECK (length(revision_hash) = 64 AND revision_hash NOT GLOB '*[^0-9a-f]*'),
    raw_payload_ref TEXT NOT NULL CHECK (length(trim(raw_payload_ref)) > 0),
    state TEXT NOT NULL CHECK (length(trim(state)) > 0),
    provider_created_at TEXT CHECK (provider_created_at IS NULL OR julianday(provider_created_at) IS NOT NULL),
    provider_updated_at TEXT CHECK (provider_updated_at IS NULL OR julianday(provider_updated_at) IS NOT NULL),
    observed_at TEXT NOT NULL CHECK (julianday(observed_at) IS NOT NULL),
    leg_count INTEGER NOT NULL CHECK (leg_count BETWEEN 0 AND 10000),
    PRIMARY KEY (company_id, provider, environment, upstream_id, revision_hash)
) STRICT;

CREATE TABLE bank_leg (
    company_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    environment TEXT NOT NULL,
    upstream_id TEXT NOT NULL,
    revision_hash TEXT NOT NULL,
    leg_id TEXT NOT NULL CHECK (length(trim(leg_id)) > 0),
    account_ref TEXT NOT NULL CHECK (length(trim(account_ref)) > 0),
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL CHECK (currency GLOB '[A-Z][A-Z][A-Z]'),
    scale INTEGER NOT NULL CHECK (scale BETWEEN 0 AND 9),
    booked_at TEXT CHECK (booked_at IS NULL OR julianday(booked_at) IS NOT NULL),
    value_at TEXT CHECK (value_at IS NULL OR julianday(value_at) IS NOT NULL),
    leg_type TEXT NOT NULL CHECK (length(trim(leg_type)) > 0),
    PRIMARY KEY (company_id, provider, environment, upstream_id, revision_hash, leg_id),
    FOREIGN KEY (company_id, provider, environment, upstream_id, revision_hash)
        REFERENCES bank_transaction_revision(company_id, provider, environment, upstream_id, revision_hash)
        DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TRIGGER bank_revision_no_replace BEFORE INSERT ON bank_transaction_revision
WHEN EXISTS (SELECT 1 FROM bank_transaction_revision WHERE company_id=NEW.company_id AND provider=NEW.provider
             AND environment=NEW.environment AND upstream_id=NEW.upstream_id AND revision_hash=NEW.revision_hash)
BEGIN SELECT RAISE(ABORT, 'bank revision already exists'); END;
CREATE TRIGGER bank_revision_seal BEFORE INSERT ON bank_transaction_revision
WHEN NEW.leg_count <> (SELECT count(*) FROM bank_leg WHERE company_id=NEW.company_id
    AND provider=NEW.provider AND environment=NEW.environment AND upstream_id=NEW.upstream_id
    AND revision_hash=NEW.revision_hash)
BEGIN SELECT RAISE(ABORT, 'bank revision leg count mismatch'); END;
CREATE TRIGGER bank_revision_no_update BEFORE UPDATE ON bank_transaction_revision
BEGIN SELECT RAISE(ABORT, 'bank revision is immutable'); END;
CREATE TRIGGER bank_revision_no_delete BEFORE DELETE ON bank_transaction_revision
BEGIN SELECT RAISE(ABORT, 'bank revision is immutable'); END;
CREATE TRIGGER bank_leg_no_replace BEFORE INSERT ON bank_leg
WHEN EXISTS (SELECT 1 FROM bank_transaction_revision WHERE company_id=NEW.company_id AND provider=NEW.provider
             AND environment=NEW.environment AND upstream_id=NEW.upstream_id AND revision_hash=NEW.revision_hash)
    OR EXISTS (SELECT 1 FROM bank_leg WHERE company_id=NEW.company_id AND provider=NEW.provider
             AND environment=NEW.environment AND upstream_id=NEW.upstream_id
             AND revision_hash=NEW.revision_hash AND leg_id=NEW.leg_id)
BEGIN SELECT RAISE(ABORT, 'bank leg already exists'); END;
CREATE TRIGGER bank_leg_no_update BEFORE UPDATE ON bank_leg
BEGIN SELECT RAISE(ABORT, 'bank leg is immutable'); END;
CREATE TRIGGER bank_leg_no_delete BEFORE DELETE ON bank_leg
BEGIN SELECT RAISE(ABORT, 'bank leg is immutable'); END;
