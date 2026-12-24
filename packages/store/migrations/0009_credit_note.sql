-- Supplier credit note against one posted invoice, in its vendor and currency.
-- Protocol (one transaction): journal lines (debit payables or supplier credits, credit the invoice's
-- expense account), credit_note, then the header. ACTIVE while its entry has no reversal.
-- `relieves` is payables while the invoice is unpaid. Once it is paid there is nothing left to relieve,
-- so the credit is a claim on the supplier (supplier-credits).
-- Active credits never exceed the invoice. A payment then covers the invoice less its payables credits,
-- and is dated on or after every one of them: an earlier day would show it paid while still owing, or
-- (after a credit was reversed on a later day) overpaid while the credit stood.
-- Not covered: using or refunding a claim, partial payments, advances, FX.
CREATE TABLE credit_note (
  company_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  invoice_document_id TEXT NOT NULL,
  vendor_key TEXT NOT NULL,
  -- Printable ASCII in canonical form, so that the database compares numbers exactly as the service does.
  -- length() and GLOB stop at a NUL byte, so it is refused by name (byte lengths differ in UTF-16 books).
  number_key TEXT NOT NULL CHECK (length(number_key) BETWEEN 1 AND 200 AND number_key NOT GLOB '*[^ -~]*'
    AND instr(number_key, char(0)) = 0
    AND number_key = lower(number_key) AND number_key = trim(number_key) AND instr(number_key, '  ') = 0),
  amount INTEGER NOT NULL CHECK (amount > 0),
  relieves TEXT NOT NULL CHECK (relieves IN ('payables','supplier-credits')),
  decided_by TEXT NOT NULL CHECK (length(decided_by) BETWEEN 1 AND 128),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (company_id, entry_id),
  FOREIGN KEY (company_id, document_id) REFERENCES document(company_id, id),
  FOREIGN KEY (company_id, invoice_document_id) REFERENCES expense_link(company_id, document_id),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE VIEW active_credit_note AS
  SELECT n.* FROM credit_note n WHERE NOT EXISTS
    (SELECT 1 FROM journal_entry r WHERE r.company_id = n.company_id AND r.reverses_id = n.entry_id);

CREATE TRIGGER credit_note_update BEFORE UPDATE ON credit_note BEGIN SELECT RAISE(ABORT, 'credit note is immutable'); END;
CREATE TRIGGER credit_note_delete BEFORE DELETE ON credit_note BEGIN SELECT RAISE(ABORT, 'credit note is immutable'); END;

CREATE TRIGGER credit_note_check BEFORE INSERT ON credit_note
BEGIN
  SELECT RAISE(ABORT, 'credit note already exists')
  WHERE EXISTS (SELECT 1 FROM credit_note WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id);
  SELECT RAISE(ABORT, 'cannot attach a credit note to an already posted journal')
  WHERE EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id);
  SELECT RAISE(ABORT, 'this document is already posted as an invoice')
  WHERE EXISTS (SELECT 1 FROM expense_link WHERE company_id = NEW.company_id AND document_id = NEW.document_id);
  SELECT RAISE(ABORT, 'this document or credit note number is already in use')
  WHERE EXISTS (SELECT 1 FROM active_credit_note WHERE company_id = NEW.company_id
    AND (document_id = NEW.document_id OR (vendor_key = NEW.vendor_key AND number_key = NEW.number_key)));
  SELECT RAISE(ABORT, 'credit note does not match the vendor of a live invoice')
  WHERE NOT EXISTS (SELECT 1 FROM expense_link k WHERE k.company_id = NEW.company_id AND k.document_id = NEW.invoice_document_id
    AND k.vendor_key = NEW.vendor_key
    AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = k.company_id AND r.reverses_id = k.entry_id));
  SELECT RAISE(ABORT, 'only an invoice that was posted to accounts payable can be credited')
  WHERE NOT EXISTS (SELECT 1 FROM expense_link k JOIN expense_review v
    ON v.company_id = k.company_id AND v.document_id = k.document_id AND v.version = k.review_version
    WHERE k.company_id = NEW.company_id AND k.document_id = NEW.invoice_document_id AND v.counter_account_id = 'payables');
  SELECT RAISE(ABORT, 'credits would exceed the invoice')
  WHERE NEW.amount > (SELECT v.amount FROM expense_link k JOIN expense_review v
        ON v.company_id = k.company_id AND v.document_id = k.document_id AND v.version = k.review_version
        WHERE k.company_id = NEW.company_id AND k.document_id = NEW.invoice_document_id)
      - COALESCE((SELECT sum(amount) FROM active_credit_note WHERE company_id = NEW.company_id AND invoice_document_id = NEW.invoice_document_id), 0);
  SELECT RAISE(ABORT, 'credit note relieves the wrong account for the payment state')
  WHERE (NEW.relieves = 'supplier-credits') <> EXISTS (SELECT 1 FROM bank_match m WHERE m.company_id = NEW.company_id
    AND m.document_id = NEW.invoice_document_id
    AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id));
END;

CREATE TRIGGER journal_entry_credit_shape BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM credit_note WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'credit note journal does not match the note and its invoice')
  WHERE NEW.reverses_id IS NOT NULL
     OR (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> 2
     OR NOT EXISTS (
       SELECT 1 FROM credit_note n
       JOIN expense_link k ON k.company_id = n.company_id AND k.document_id = n.invoice_document_id
       JOIN expense_review v ON v.company_id = k.company_id AND v.document_id = k.document_id AND v.version = k.review_version
       JOIN journal_line d ON d.company_id = n.company_id AND d.entry_id = n.entry_id AND d.line_no = 1
       JOIN journal_line c ON c.company_id = n.company_id AND c.entry_id = n.entry_id AND c.line_no = 2
       WHERE n.company_id = NEW.company_id AND n.entry_id = NEW.id AND NEW.currency = v.currency
         AND d.account_id = n.relieves AND d.debit = n.amount AND c.account_id = v.expense_account_id AND c.credit = n.amount);
  -- The books are read by date, so no earlier day may show more credit than the invoice or a negative balance.
  SELECT RAISE(ABORT, 'credit note is dated before something it depends on')
  WHERE EXISTS (SELECT 1 FROM credit_note n
    WHERE n.company_id = NEW.company_id AND n.entry_id = NEW.id AND NEW.accounting_date < (
      SELECT max(d) FROM (
        SELECT e.accounting_date AS d FROM expense_link k JOIN journal_entry e ON e.company_id = k.company_id AND e.id = k.entry_id
          WHERE k.company_id = n.company_id AND k.document_id = n.invoice_document_id
        UNION ALL SELECT r.accounting_date FROM credit_note o JOIN journal_entry r ON r.company_id = o.company_id AND r.reverses_id = o.entry_id
          WHERE o.company_id = n.company_id AND o.invoice_document_id = n.invoice_document_id
        UNION ALL SELECT u.accounting_date FROM bank_match m JOIN journal_entry u ON u.company_id = m.company_id AND u.reverses_id = m.entry_id
          WHERE m.company_id = n.company_id AND m.document_id = n.invoice_document_id AND n.relieves = 'payables'
        UNION ALL SELECT p.accounting_date FROM bank_match m JOIN journal_entry p ON p.company_id = m.company_id AND p.id = m.entry_id
          WHERE m.company_id = n.company_id AND m.document_id = n.invoice_document_id AND n.relieves = 'supplier-credits'
            AND NOT EXISTS (SELECT 1 FROM journal_entry u WHERE u.company_id = m.company_id AND u.reverses_id = m.entry_id))));
END;

CREATE TRIGGER journal_entry_credit_reversal BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'invoice has a payment; undo the payment first')
  WHERE EXISTS (SELECT 1 FROM credit_note n JOIN bank_match m ON m.company_id = n.company_id AND m.document_id = n.invoice_document_id
    WHERE n.company_id = NEW.company_id AND n.entry_id = NEW.reverses_id AND n.relieves = 'payables'
      AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id));
  -- an undone payment still counted until its undo date, and may have relied on this credit
  SELECT RAISE(ABORT, 'credit note cannot be reversed before the payment was undone')
  WHERE EXISTS (SELECT 1 FROM credit_note n JOIN bank_match m ON m.company_id = n.company_id AND m.document_id = n.invoice_document_id
    JOIN journal_entry u ON u.company_id = m.company_id AND u.reverses_id = m.entry_id
    WHERE n.company_id = NEW.company_id AND n.entry_id = NEW.reverses_id AND n.relieves = 'payables'
      AND u.accounting_date > NEW.accounting_date);
  SELECT RAISE(ABORT, 'a credit note reversal cannot itself be reversed')
  WHERE EXISTS (SELECT 1 FROM journal_entry u JOIN credit_note n ON n.company_id = u.company_id AND n.entry_id = u.reverses_id
    WHERE u.company_id = NEW.company_id AND u.id = NEW.reverses_id);
END;

-- What a credit note depends on cannot be undone from under it, nor dated before it stopped depending.
CREATE TRIGGER journal_entry_credited_invoice BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'invoice has a credit note; reverse the credit note first')
  WHERE EXISTS (SELECT 1 FROM expense_link k JOIN active_credit_note n ON n.company_id = k.company_id AND n.invoice_document_id = k.document_id
    WHERE k.company_id = NEW.company_id AND k.entry_id = NEW.reverses_id);
  SELECT RAISE(ABORT, 'invoice reversal cannot be dated before its credit note was reversed')
  WHERE EXISTS (SELECT 1 FROM expense_link k JOIN credit_note n ON n.company_id = k.company_id AND n.invoice_document_id = k.document_id
    JOIN journal_entry r ON r.company_id = n.company_id AND r.reverses_id = n.entry_id
    WHERE k.company_id = NEW.company_id AND k.entry_id = NEW.reverses_id AND r.accounting_date > NEW.accounting_date);
  SELECT RAISE(ABORT, 'a credit note depends on this payment; reverse the credit note first')
  WHERE EXISTS (SELECT 1 FROM bank_match m JOIN active_credit_note n ON n.company_id = m.company_id AND n.invoice_document_id = m.document_id
    WHERE m.company_id = NEW.company_id AND m.entry_id = NEW.reverses_id AND n.relieves = 'supplier-credits');
  SELECT RAISE(ABORT, 'payment cannot be undone before its credit note was reversed')
  WHERE EXISTS (SELECT 1 FROM bank_match m JOIN credit_note n ON n.company_id = m.company_id AND n.invoice_document_id = m.document_id
    JOIN journal_entry r ON r.company_id = n.company_id AND r.reverses_id = n.entry_id
    WHERE m.company_id = NEW.company_id AND m.entry_id = NEW.reverses_id AND n.relieves = 'supplier-credits'
      AND r.accounting_date > NEW.accounting_date);
END;

CREATE TRIGGER expense_link_not_a_credit_note BEFORE INSERT ON expense_link
BEGIN
  SELECT RAISE(ABORT, 'this document is a credit note')
  WHERE EXISTS (SELECT 1 FROM active_credit_note WHERE company_id = NEW.company_id AND document_id = NEW.document_id);
END;

-- A payment now covers the invoice less its payables credits.
DROP TRIGGER journal_entry_match_binding;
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
         AND t.state = 'COMPLETED' AND t.fee = 0 AND t.amount = -(v.amount - COALESCE((SELECT sum(n.amount) FROM active_credit_note n
              WHERE n.company_id = m.company_id AND n.invoice_document_id = m.document_id AND n.relieves = 'payables'), 0))
         AND t.currency = v.currency AND NEW.currency = v.currency AND NEW.accounting_date = t.booked_date
         AND d.account_id = v.counter_account_id AND d.debit = -t.amount
         AND c.account_id = m.bank_account_id AND c.credit = -t.amount);
END;

CREATE TRIGGER journal_entry_match_after_credit BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM bank_match WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'payment is dated before a credit note it has to account for')
  WHERE EXISTS (SELECT 1 FROM bank_match m
    JOIN credit_note n ON n.company_id = m.company_id AND n.invoice_document_id = m.document_id AND n.relieves = 'payables'
    JOIN journal_entry e ON e.company_id = n.company_id AND e.id = n.entry_id
    LEFT JOIN journal_entry r ON r.company_id = n.company_id AND r.reverses_id = n.entry_id
    WHERE m.company_id = NEW.company_id AND m.entry_id = NEW.id
      -- a credit reversed on its own date was never in effect at the end of any day
      AND ((r.id IS NULL AND NEW.accounting_date < e.accounting_date)
        OR (r.accounting_date > e.accounting_date AND NEW.accounting_date < r.accounting_date)));
END;

-- One piece of evidence, or one supplier credit note number, counts once on any day. A reversed credit
-- still counted until its reversal date, so whatever uses either again is dated on or after that day.
CREATE TRIGGER journal_entry_evidence_reuse BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'this document or credit note number still counted on that date')
  WHERE EXISTS (SELECT 1 FROM credit_note o
    JOIN journal_entry e ON e.company_id = o.company_id AND e.id = o.entry_id
    JOIN journal_entry r ON r.company_id = o.company_id AND r.reverses_id = o.entry_id
    WHERE o.company_id = NEW.company_id AND r.accounting_date > e.accounting_date AND NEW.accounting_date < r.accounting_date
      AND (EXISTS (SELECT 1 FROM credit_note n WHERE n.company_id = NEW.company_id AND n.entry_id = NEW.id
              AND (n.document_id = o.document_id OR (n.vendor_key = o.vendor_key AND n.number_key = o.number_key)))
        OR EXISTS (SELECT 1 FROM expense_link k WHERE k.company_id = NEW.company_id AND k.entry_id = NEW.id AND k.document_id = o.document_id)));
END;

-- Every check above reads posted journals. A row whose journal is not posted yet (the deferred foreign key
-- allows that inside a transaction) would be invisible to them, so only one such row may exist at a time:
-- write it, post its journal, then write the next.
CREATE VIEW unposted_evidence AS
  SELECT company_id FROM expense_link x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM bank_match x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM credit_note x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id);
CREATE TRIGGER expense_link_one_at_a_time BEFORE INSERT ON expense_link
WHEN EXISTS (SELECT 1 FROM unposted_evidence WHERE company_id = NEW.company_id)
BEGIN SELECT RAISE(ABORT, 'another invoice, payment or credit note has no posted journal yet'); END;
CREATE TRIGGER bank_match_one_at_a_time BEFORE INSERT ON bank_match
WHEN EXISTS (SELECT 1 FROM unposted_evidence WHERE company_id = NEW.company_id)
BEGIN SELECT RAISE(ABORT, 'another invoice, payment or credit note has no posted journal yet'); END;
CREATE TRIGGER credit_note_one_at_a_time BEFORE INSERT ON credit_note
WHEN EXISTS (SELECT 1 FROM unposted_evidence WHERE company_id = NEW.company_id)
BEGIN SELECT RAISE(ABORT, 'another invoice, payment or credit note has no posted journal yet'); END;
