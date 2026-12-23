-- Candidate for the predecessor reference only; not a production migration.
-- Apply after 0001_books.sql with foreign_keys enabled on every connection.
CREATE TABLE period_lock (
    company_id TEXT NOT NULL REFERENCES company(id),
    period_start TEXT NOT NULL CHECK (
        length(period_start) = 10 AND substr(period_start, 1, 4) <> '0000'
        AND date(period_start, '+0 days') IS period_start
    ),
    period_end TEXT NOT NULL CHECK (
        length(period_end) = 10 AND substr(period_end, 1, 4) <> '0000'
        AND date(period_end, '+0 days') IS period_end
    ),
    policy_version TEXT NOT NULL CHECK (length(trim(policy_version)) > 0),
    locked_at TEXT NOT NULL CHECK (julianday(locked_at) IS NOT NULL),
    actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    CHECK (period_start <= period_end),
    PRIMARY KEY (company_id, period_start, period_end)
) STRICT;

-- Reject overlap, including equal endpoints and REPLACE on an identical key.
CREATE TRIGGER period_lock_no_overlap BEFORE INSERT ON period_lock
WHEN EXISTS (SELECT 1 FROM period_lock WHERE company_id = NEW.company_id
             AND period_start <= NEW.period_end AND period_end >= NEW.period_start)
BEGIN SELECT RAISE(ABORT, 'accounting periods overlap'); END;

CREATE TRIGGER period_lock_no_update BEFORE UPDATE ON period_lock
BEGIN SELECT RAISE(ABORT, 'period lock history is immutable'); END;
CREATE TRIGGER period_lock_no_delete BEFORE DELETE ON period_lock
BEGIN SELECT RAISE(ABORT, 'period lock history is immutable'); END;

-- Reversals are journal entries too; their own accounting date is checked.
CREATE TRIGGER journal_entry_period_lock BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM period_lock WHERE company_id = NEW.company_id
             AND NEW.accounting_date BETWEEN period_start AND period_end)
BEGIN SELECT RAISE(ABORT, 'accounting period is locked'); END;
