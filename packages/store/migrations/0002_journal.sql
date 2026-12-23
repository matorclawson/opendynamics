-- M0 slice 2: accounts and balanced, immutable journals. Single transaction currency per entry.
-- Protocol: insert lines first (their entry FK is DEFERRED), then the header; the header trigger
-- validates the complete line set. Lines for an existing header are rejected.
CREATE TABLE account (
  company_id TEXT NOT NULL REFERENCES company(id),
  id TEXT NOT NULL,
  code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 32),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  type TEXT NOT NULL CHECK (type IN ('asset','liability','equity','revenue','expense')),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, code)
) STRICT;

CREATE TABLE journal_entry (
  company_id TEXT NOT NULL REFERENCES company(id),
  id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency NOT GLOB '*[^A-Z]*'),
  accounting_date TEXT NOT NULL CHECK (accounting_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND accounting_date >= '0001-01-01' AND date(accounting_date) IS accounting_date),
  memo TEXT NOT NULL CHECK (length(memo) <= 500),
  reverses_id TEXT,
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, seq),
  UNIQUE (company_id, reverses_id),
  FOREIGN KEY (company_id, reverses_id) REFERENCES journal_entry(company_id, id)
) STRICT;

CREATE TABLE journal_line (
  company_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no BETWEEN 1 AND 1000), -- 1000-line cap, aligned to the predecessor limit; any change needs a product decision
  account_id TEXT NOT NULL,
  debit INTEGER NOT NULL CHECK (debit >= 0),
  credit INTEGER NOT NULL CHECK (credit >= 0),
  CHECK ((debit > 0) <> (credit > 0)),
  PRIMARY KEY (company_id, entry_id, line_no),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (company_id, account_id) REFERENCES account(company_id, id)
) STRICT;

CREATE TRIGGER account_update BEFORE UPDATE ON account BEGIN SELECT RAISE(ABORT, 'account is immutable'); END;
CREATE TRIGGER account_delete BEFORE DELETE ON account BEGIN SELECT RAISE(ABORT, 'account is immutable'); END;
CREATE TRIGGER journal_entry_update BEFORE UPDATE ON journal_entry BEGIN SELECT RAISE(ABORT, 'journal is immutable'); END;
CREATE TRIGGER journal_entry_delete BEFORE DELETE ON journal_entry BEGIN SELECT RAISE(ABORT, 'journal is immutable'); END;
CREATE TRIGGER journal_line_update BEFORE UPDATE ON journal_line BEGIN SELECT RAISE(ABORT, 'journal is immutable'); END;
CREATE TRIGGER journal_line_delete BEFORE DELETE ON journal_line BEGIN SELECT RAISE(ABORT, 'journal is immutable'); END;

-- No-replace on every primary/unique key (REPLACE skips delete triggers with recursive_triggers OFF).
CREATE TRIGGER account_no_replace BEFORE INSERT ON account
WHEN EXISTS (SELECT 1 FROM account WHERE company_id = NEW.company_id AND (id = NEW.id OR code = NEW.code))
BEGIN SELECT RAISE(ABORT, 'account already exists'); END;
CREATE TRIGGER journal_entry_no_replace BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id
             AND (id = NEW.id OR seq = NEW.seq OR (NEW.reverses_id IS NOT NULL AND reverses_id = NEW.reverses_id)))
BEGIN SELECT RAISE(ABORT, 'journal entry already exists'); END;
CREATE TRIGGER journal_line_no_replace BEFORE INSERT ON journal_line
WHEN EXISTS (SELECT 1 FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id AND line_no = NEW.line_no)
BEGIN SELECT RAISE(ABORT, 'journal line already exists'); END;

CREATE TRIGGER journal_line_sealed BEFORE INSERT ON journal_line
WHEN EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id)
BEGIN SELECT RAISE(ABORT, 'journal entry already posted'); END;

-- Header validation: >=2 lines, contiguous numbering, exact balance (bounded quotient/remainder
-- sums, so totals above int64 are compared correctly), next sequence, reversal shape and date.
CREATE TRIGGER journal_entry_validate BEFORE INSERT ON journal_entry
WHEN NOT EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id
                 AND (id = NEW.id OR seq = NEW.seq OR (NEW.reverses_id IS NOT NULL AND reverses_id = NEW.reverses_id)))
BEGIN
  SELECT RAISE(ABORT, 'journal needs at least two lines')
  WHERE (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) < 2;
  SELECT RAISE(ABORT, 'journal line numbers must be contiguous from 1')
  WHERE (SELECT max(line_no) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id)
      <> (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id);
  -- Exact balance without int64 overflow: split each amount into quotient/remainder by 2^32.
  -- Sums of <=1000 lines of each part fit comfortably; compare the normalized (quotient, remainder).
  SELECT RAISE(ABORT, 'journal is not balanced')
  WHERE (SELECT sum(debit / 4294967296) + sum(debit % 4294967296) / 4294967296 FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id)
     <> (SELECT sum(credit / 4294967296) + sum(credit % 4294967296) / 4294967296 FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id)
     OR (SELECT sum(debit % 4294967296) % 4294967296 FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id)
     <> (SELECT sum(credit % 4294967296) % 4294967296 FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id);
  SELECT RAISE(ABORT, 'sequence must be next in company')
  WHERE NEW.seq <> COALESCE((SELECT max(seq) FROM journal_entry WHERE company_id = NEW.company_id), 0) + 1;
  SELECT RAISE(ABORT, 'reversal target missing or currency differs')
  WHERE NEW.reverses_id IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.reverses_id AND currency = NEW.currency);
  SELECT RAISE(ABORT, 'reversal must mirror the original lines positionally with debits and credits swapped')
  WHERE NEW.reverses_id IS NOT NULL AND (
    (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id)
      <> (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.reverses_id)
    OR EXISTS (
      SELECT 1 FROM journal_line r WHERE r.company_id = NEW.company_id AND r.entry_id = NEW.id
      AND NOT EXISTS (SELECT 1 FROM journal_line o WHERE o.company_id = r.company_id AND o.entry_id = NEW.reverses_id
                      AND o.line_no = r.line_no AND o.account_id = r.account_id AND o.debit = r.credit AND o.credit = r.debit)));
  SELECT RAISE(ABORT, 'reversal cannot be dated before the original')
  WHERE NEW.reverses_id IS NOT NULL AND NEW.accounting_date <
    (SELECT accounting_date FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.reverses_id);
END;
