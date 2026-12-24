-- M3 slice 1: owner-confirmed, one-to-one payment of a posted invoice by one bank leg.
-- Protocol (one transaction): journal lines (debit payables, credit bank), bank_match, then the header.
-- A match is ACTIVE while its payment entry has no reversal. Undo = reverse the payment entry.
-- The ledger is read by accounting date, so an undo takes effect on ITS date: a later payment of the same
-- row or invoice, or a reversal of the invoice, may not be dated before it.
-- Not covered: partial or combined payments, fees, FX, refunds.
CREATE TABLE bank_match (
  company_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  upstream_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  revision INTEGER NOT NULL,
  bank_account_id TEXT NOT NULL,
  decided_by TEXT NOT NULL CHECK (length(decided_by) BETWEEN 1 AND 128),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (company_id, entry_id),
  FOREIGN KEY (company_id, document_id) REFERENCES expense_link(company_id, document_id),
  FOREIGN KEY (company_id, provider, upstream_id, currency, revision)
    REFERENCES bank_transaction(company_id, provider, upstream_id, currency, revision),
  FOREIGN KEY (company_id, bank_account_id) REFERENCES account(company_id, id),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TRIGGER bank_match_update BEFORE UPDATE ON bank_match BEGIN SELECT RAISE(ABORT, 'bank match is immutable'); END;
CREATE TRIGGER bank_match_delete BEFORE DELETE ON bank_match BEGIN SELECT RAISE(ABORT, 'bank match is immutable'); END;

CREATE TRIGGER bank_match_check BEFORE INSERT ON bank_match
BEGIN
  SELECT RAISE(ABORT, 'bank match already exists')
  WHERE EXISTS (SELECT 1 FROM bank_match WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id);
  SELECT RAISE(ABORT, 'cannot attach a match to an already posted journal')
  WHERE EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id);
  SELECT RAISE(ABORT, 'invoice or bank row is already matched')
  WHERE EXISTS (SELECT 1 FROM bank_match m WHERE m.company_id = NEW.company_id
    AND (m.document_id = NEW.document_id OR (m.provider = NEW.provider AND m.upstream_id = NEW.upstream_id AND m.currency = NEW.currency))
    AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id));
  SELECT RAISE(ABORT, 'invoice is reversed')
  WHERE EXISTS (SELECT 1 FROM expense_link k JOIN journal_entry r ON r.company_id = k.company_id AND r.reverses_id = k.entry_id
    WHERE k.company_id = NEW.company_id AND k.document_id = NEW.document_id);
END;

CREATE TRIGGER journal_entry_match_binding BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM bank_match WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'payment journal does not match the bank row and invoice')
  WHERE NEW.reverses_id IS NOT NULL
     OR (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> 2
     OR NOT EXISTS (
       SELECT 1 FROM bank_match m
       JOIN bank_transaction t ON t.company_id = m.company_id AND t.provider = m.provider AND t.upstream_id = m.upstream_id
         AND t.currency = m.currency AND t.revision = m.revision
       JOIN expense_link k ON k.company_id = m.company_id AND k.document_id = m.document_id
       JOIN expense_review v ON v.company_id = k.company_id AND v.document_id = k.document_id AND v.version = k.review_version
       JOIN account a ON a.company_id = m.company_id AND a.id = m.bank_account_id AND a.type = 'asset'
       JOIN journal_line d ON d.company_id = m.company_id AND d.entry_id = m.entry_id AND d.line_no = 1
       JOIN journal_line c ON c.company_id = m.company_id AND c.entry_id = m.entry_id AND c.line_no = 2
       WHERE m.company_id = NEW.company_id AND m.entry_id = NEW.id
         AND t.revision = (SELECT max(revision) FROM bank_transaction x WHERE x.company_id = t.company_id
              AND x.provider = t.provider AND x.upstream_id = t.upstream_id AND x.currency = t.currency)
         AND t.state = 'COMPLETED' AND t.fee = 0 AND t.amount = -v.amount
         AND t.currency = v.currency AND NEW.currency = v.currency AND NEW.accounting_date = t.booked_date
         AND d.account_id = v.counter_account_id AND d.debit = v.amount
         AND c.account_id = m.bank_account_id AND c.credit = v.amount);
END;

CREATE TRIGGER journal_entry_match_order BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM bank_match WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'payment would be dated before an earlier payment of this row or invoice was undone')
  WHERE EXISTS (SELECT 1 FROM bank_match n
    JOIN bank_match m ON m.company_id = n.company_id AND m.entry_id <> n.entry_id AND (m.document_id = n.document_id
      OR (m.provider = n.provider AND m.upstream_id = n.upstream_id AND m.currency = n.currency))
    JOIN journal_entry u ON u.company_id = m.company_id AND u.reverses_id = m.entry_id
    WHERE n.company_id = NEW.company_id AND n.entry_id = NEW.id AND u.accounting_date > NEW.accounting_date);
END;

-- A paid invoice cannot be reversed until its payment is reversed, nor dated before that reversal.
CREATE TRIGGER journal_entry_paid_invoice BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'invoice has a payment; undo the payment first')
  WHERE EXISTS (SELECT 1 FROM expense_link k JOIN bank_match m ON m.company_id = k.company_id AND m.document_id = k.document_id
    WHERE k.company_id = NEW.company_id AND k.entry_id = NEW.reverses_id
      AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id));
  SELECT RAISE(ABORT, 'invoice reversal cannot be dated before its payment was undone')
  WHERE EXISTS (SELECT 1 FROM expense_link k JOIN bank_match m ON m.company_id = k.company_id AND m.document_id = k.document_id
    JOIN journal_entry u ON u.company_id = m.company_id AND u.reverses_id = m.entry_id
    WHERE k.company_id = NEW.company_id AND k.entry_id = NEW.reverses_id AND u.accounting_date > NEW.accounting_date);
END;

-- Reversing an undo would pay the invoice again with no active match on record. Re-match instead.
CREATE TRIGGER journal_entry_no_undo_of_undo BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a payment reversal cannot itself be reversed')
  WHERE EXISTS (SELECT 1 FROM journal_entry u JOIN bank_match m ON m.company_id = u.company_id AND m.entry_id = u.reverses_id
    WHERE u.company_id = NEW.company_id AND u.id = NEW.reverses_id);
END;
