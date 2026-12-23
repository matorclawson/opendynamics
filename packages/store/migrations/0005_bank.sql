-- M2 slice 1: append-only bank evidence and categorization. Bank rows are NOT journal postings.
CREATE TABLE bank_import (
  company_id TEXT NOT NULL REFERENCES company(id),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  source BLOB NOT NULL CHECK (length(source) BETWEEN 1 AND 5242880),
  imported_at TEXT NOT NULL,
  PRIMARY KEY (company_id, sha256)
) STRICT;

-- One row per revision of one transaction leg (upstream id + currency).
CREATE TABLE bank_transaction (
  company_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('revolut-csv')),
  upstream_id TEXT NOT NULL CHECK (length(upstream_id) BETWEEN 1 AND 128),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency NOT GLOB '*[^A-Z]*'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  import_sha256 TEXT NOT NULL,
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  state TEXT NOT NULL CHECK (length(state) BETWEEN 1 AND 32),
  booked_date TEXT CHECK (booked_date IS NULL OR (booked_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(booked_date) IS booked_date)),
  amount INTEGER NOT NULL,
  fee INTEGER NOT NULL,
  description TEXT NOT NULL CHECK (length(description) <= 500),
  CHECK (state <> 'COMPLETED' OR booked_date IS NOT NULL),
  PRIMARY KEY (company_id, provider, upstream_id, currency, revision),
  UNIQUE (company_id, provider, upstream_id, currency, content_sha256),
  FOREIGN KEY (company_id, import_sha256) REFERENCES bank_import(company_id, sha256)
) STRICT;

CREATE TABLE bank_category (
  company_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  upstream_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  revision INTEGER NOT NULL, -- the transaction revision the owner was looking at
  account_id TEXT NOT NULL,
  decided_by TEXT NOT NULL CHECK (length(decided_by) BETWEEN 1 AND 128),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (company_id, provider, upstream_id, currency, version),
  FOREIGN KEY (company_id, provider, upstream_id, currency, revision)
    REFERENCES bank_transaction(company_id, provider, upstream_id, currency, revision),
  FOREIGN KEY (company_id, account_id) REFERENCES account(company_id, id)
) STRICT;

CREATE TRIGGER bank_import_update BEFORE UPDATE ON bank_import BEGIN SELECT RAISE(ABORT, 'bank evidence is immutable'); END;
CREATE TRIGGER bank_import_delete BEFORE DELETE ON bank_import BEGIN SELECT RAISE(ABORT, 'bank evidence is immutable'); END;
CREATE TRIGGER bank_transaction_update BEFORE UPDATE ON bank_transaction BEGIN SELECT RAISE(ABORT, 'bank evidence is immutable'); END;
CREATE TRIGGER bank_transaction_delete BEFORE DELETE ON bank_transaction BEGIN SELECT RAISE(ABORT, 'bank evidence is immutable'); END;
CREATE TRIGGER bank_category_update BEFORE UPDATE ON bank_category BEGIN SELECT RAISE(ABORT, 'bank evidence is immutable'); END;
CREATE TRIGGER bank_category_delete BEFORE DELETE ON bank_category BEGIN SELECT RAISE(ABORT, 'bank evidence is immutable'); END;

CREATE TRIGGER bank_import_no_replace BEFORE INSERT ON bank_import
WHEN EXISTS (SELECT 1 FROM bank_import WHERE company_id = NEW.company_id AND sha256 = NEW.sha256)
BEGIN SELECT RAISE(ABORT, 'bank import already exists'); END;
CREATE TRIGGER bank_transaction_next BEFORE INSERT ON bank_transaction
BEGIN
  SELECT RAISE(ABORT, 'bank revision must be next')
  WHERE NEW.revision <> COALESCE((SELECT max(revision) FROM bank_transaction WHERE company_id = NEW.company_id
    AND provider = NEW.provider AND upstream_id = NEW.upstream_id AND currency = NEW.currency), 0) + 1;
  SELECT RAISE(ABORT, 'bank revision content already exists')
  WHERE EXISTS (SELECT 1 FROM bank_transaction WHERE company_id = NEW.company_id AND provider = NEW.provider
    AND upstream_id = NEW.upstream_id AND currency = NEW.currency AND content_sha256 = NEW.content_sha256);
END;
CREATE TRIGGER bank_category_next BEFORE INSERT ON bank_category
BEGIN
  SELECT RAISE(ABORT, 'category version must be next')
  WHERE NEW.version <> COALESCE((SELECT max(version) FROM bank_category WHERE company_id = NEW.company_id
    AND provider = NEW.provider AND upstream_id = NEW.upstream_id AND currency = NEW.currency), 0) + 1;
  SELECT RAISE(ABORT, 'unknown or outdated bank transaction revision')
  WHERE NEW.revision IS NOT (SELECT max(revision) FROM bank_transaction WHERE company_id = NEW.company_id AND provider = NEW.provider
    AND upstream_id = NEW.upstream_id AND currency = NEW.currency);
  SELECT RAISE(ABORT, 'category must be an expense account')
  WHERE NOT EXISTS (SELECT 1 FROM account WHERE company_id = NEW.company_id AND id = NEW.account_id AND type = 'expense');
END;
