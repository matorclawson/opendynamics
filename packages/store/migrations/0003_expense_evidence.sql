-- M0 slice 3: append-only extraction and review evidence, atomically linked to an INVOICE journal.
-- Credits are deliberately not admitted: they need the credit-family limit, which is a later slice.
-- Protocol (one transaction): journal lines, then expense_link, then the journal header. The link's
-- journal FK is DEFERRED; the header trigger checks the lines against the reviewed values.

CREATE TABLE expense_extraction (
  company_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  result TEXT NOT NULL CHECK (length(CAST(result AS BLOB)) <= 1048576 AND json_valid(result) AND json_type(result) = 'object'),
  extracted_at TEXT NOT NULL CHECK (length(extracted_at) BETWEEN 1 AND 40),
  PRIMARY KEY (company_id, document_id, version),
  FOREIGN KEY (company_id, document_id) REFERENCES document(company_id, id)
) STRICT;

-- Typed columns, not a JSON payload, so a review has exactly one reading.
CREATE TABLE expense_review (
  company_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  extraction_version INTEGER NOT NULL,
  reviewer TEXT NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 128),
  reviewed_at TEXT NOT NULL CHECK (length(reviewed_at) BETWEEN 1 AND 40),
  vendor_key TEXT NOT NULL CHECK (length(vendor_key) BETWEEN 1 AND 200),
  number_key TEXT NOT NULL CHECK (length(number_key) BETWEEN 1 AND 200),
  accounting_date TEXT NOT NULL CHECK (accounting_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND accounting_date >= '0001-01-01' AND date(accounting_date) IS accounting_date),
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency NOT GLOB '*[^A-Z]*'),
  amount INTEGER NOT NULL CHECK (amount > 0),
  expense_account_id TEXT NOT NULL,
  counter_account_id TEXT NOT NULL,
  PRIMARY KEY (company_id, document_id, version),
  FOREIGN KEY (company_id, document_id, extraction_version) REFERENCES expense_extraction(company_id, document_id, version),
  FOREIGN KEY (company_id, expense_account_id) REFERENCES account(company_id, id),
  FOREIGN KEY (company_id, counter_account_id) REFERENCES account(company_id, id)
) STRICT;

CREATE TABLE expense_link (
  company_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  review_version INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  vendor_key TEXT NOT NULL,
  number_key TEXT NOT NULL,
  PRIMARY KEY (company_id, document_id),
  UNIQUE (company_id, entry_id),
  UNIQUE (company_id, vendor_key, number_key),
  FOREIGN KEY (company_id, document_id, review_version) REFERENCES expense_review(company_id, document_id, version),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TRIGGER expense_extraction_update BEFORE UPDATE ON expense_extraction BEGIN SELECT RAISE(ABORT, 'expense evidence is immutable'); END;
CREATE TRIGGER expense_extraction_delete BEFORE DELETE ON expense_extraction BEGIN SELECT RAISE(ABORT, 'expense evidence is immutable'); END;
CREATE TRIGGER expense_review_update BEFORE UPDATE ON expense_review BEGIN SELECT RAISE(ABORT, 'expense evidence is immutable'); END;
CREATE TRIGGER expense_review_delete BEFORE DELETE ON expense_review BEGIN SELECT RAISE(ABORT, 'expense evidence is immutable'); END;
CREATE TRIGGER expense_link_update BEFORE UPDATE ON expense_link BEGIN SELECT RAISE(ABORT, 'expense evidence is immutable'); END;
CREATE TRIGGER expense_link_delete BEFORE DELETE ON expense_link BEGIN SELECT RAISE(ABORT, 'expense evidence is immutable'); END;

-- Versions are contiguous and append-only. "next version" also rejects every PK conflict, so
-- REPLACE/IGNORE cannot reach SQLite's conflict handling.
CREATE TRIGGER expense_extraction_next BEFORE INSERT ON expense_extraction
BEGIN
  SELECT RAISE(ABORT, 'extraction version must be next')
  WHERE NEW.version <> COALESCE((SELECT max(version) FROM expense_extraction WHERE company_id = NEW.company_id AND document_id = NEW.document_id), 0) + 1;
  SELECT RAISE(ABORT, 'document already posted')
  WHERE EXISTS (SELECT 1 FROM expense_link WHERE company_id = NEW.company_id AND document_id = NEW.document_id);
  SELECT RAISE(ABORT, 'extraction JSON contains duplicate object keys')
  WHERE EXISTS (SELECT 1 FROM json_tree(NEW.result) WHERE typeof(key) = 'text' GROUP BY parent, key HAVING count(*) > 1);
END;

CREATE TRIGGER expense_review_next BEFORE INSERT ON expense_review
BEGIN
  SELECT RAISE(ABORT, 'review version must be next')
  WHERE NEW.version <> COALESCE((SELECT max(version) FROM expense_review WHERE company_id = NEW.company_id AND document_id = NEW.document_id), 0) + 1;
  SELECT RAISE(ABORT, 'document already posted')
  WHERE EXISTS (SELECT 1 FROM expense_link WHERE company_id = NEW.company_id AND document_id = NEW.document_id);
  SELECT RAISE(ABORT, 'review must use the latest extraction')
  WHERE NEW.extraction_version IS NOT (SELECT max(version) FROM expense_extraction WHERE company_id = NEW.company_id AND document_id = NEW.document_id);
  SELECT RAISE(ABORT, 'review accounts must be an expense account and a distinct liability or asset account')
  WHERE NOT EXISTS (SELECT 1 FROM account WHERE company_id = NEW.company_id AND id = NEW.expense_account_id AND type = 'expense')
     OR NOT EXISTS (SELECT 1 FROM account WHERE company_id = NEW.company_id AND id = NEW.counter_account_id AND type IN ('liability','asset'));
END;

CREATE TRIGGER expense_link_check BEFORE INSERT ON expense_link
BEGIN
  SELECT RAISE(ABORT, 'expense link already exists')
  WHERE EXISTS (SELECT 1 FROM expense_link WHERE company_id = NEW.company_id AND (
    document_id = NEW.document_id OR entry_id = NEW.entry_id OR (vendor_key = NEW.vendor_key AND number_key = NEW.number_key)));
  SELECT RAISE(ABORT, 'cannot link evidence to an already posted journal')
  WHERE EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id);
  SELECT RAISE(ABORT, 'link must use the latest review of the latest extraction')
  WHERE NOT EXISTS (
    SELECT 1 FROM expense_review r WHERE r.company_id = NEW.company_id AND r.document_id = NEW.document_id
      AND r.version = NEW.review_version
      AND r.version = (SELECT max(version) FROM expense_review WHERE company_id = r.company_id AND document_id = r.document_id)
      AND r.extraction_version = (SELECT max(version) FROM expense_extraction WHERE company_id = r.company_id AND document_id = r.document_id)
      AND r.vendor_key = NEW.vendor_key AND r.number_key = NEW.number_key);
END;

-- Invoice shape: line 1 debits the expense account, line 2 credits the counter account.
-- The review is still the latest here because reviews/extractions are refused once a link exists.
CREATE TRIGGER journal_entry_expense_binding BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM expense_link WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'expense journal does not match the reviewed values')
  WHERE NEW.reverses_id IS NOT NULL
     OR (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> 2
     OR NOT EXISTS (
       SELECT 1 FROM expense_link k
       JOIN expense_review r ON r.company_id = k.company_id AND r.document_id = k.document_id AND r.version = k.review_version
       JOIN journal_line d ON d.company_id = k.company_id AND d.entry_id = k.entry_id AND d.line_no = 1
       JOIN journal_line c ON c.company_id = k.company_id AND c.entry_id = k.entry_id AND c.line_no = 2
       WHERE k.company_id = NEW.company_id AND k.entry_id = NEW.id
         AND r.currency = NEW.currency AND r.accounting_date = NEW.accounting_date
         AND d.account_id = r.expense_account_id AND d.debit = r.amount
         AND c.account_id = r.counter_account_id AND c.credit = r.amount);
END;
