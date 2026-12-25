-- Money paid to a supplier ahead of the invoice, and its later use against invoices.
-- advance: one whole bank row, one supplier: debit supplier advances, credit bank, on the booked date.
-- advance_application: debit payables, credit supplier advances, against an invoice of that supplier and
-- currency. Both are ACTIVE while their entry has no reversal. Same protocol as payments: lines, row, header.
-- Instead of rules about which date may follow which, journal_entry_advance_balances checks every day.
-- Not covered: splitting a bank row, refunds, FX, a credit note on an invoice that has an application.
CREATE TABLE advance (
  company_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  vendor_key TEXT NOT NULL CHECK (length(vendor_key) BETWEEN 1 AND 200 AND instr(vendor_key, char(0)) = 0),
  provider TEXT NOT NULL,
  upstream_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  revision INTEGER NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  decided_by TEXT NOT NULL CHECK (length(decided_by) BETWEEN 1 AND 128),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (company_id, entry_id),
  FOREIGN KEY (company_id, provider, upstream_id, currency, revision)
    REFERENCES bank_transaction(company_id, provider, upstream_id, currency, revision),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE advance_application (
  company_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  advance_entry_id TEXT NOT NULL,
  invoice_document_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  decided_by TEXT NOT NULL CHECK (length(decided_by) BETWEEN 1 AND 128),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (company_id, entry_id),
  FOREIGN KEY (company_id, advance_entry_id) REFERENCES advance(company_id, entry_id),
  FOREIGN KEY (company_id, invoice_document_id) REFERENCES expense_link(company_id, document_id),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE VIEW active_advance AS SELECT a.* FROM advance a WHERE NOT EXISTS
  (SELECT 1 FROM journal_entry r WHERE r.company_id = a.company_id AND r.reverses_id = a.entry_id);
CREATE VIEW active_application AS SELECT a.* FROM advance_application a WHERE NOT EXISTS
  (SELECT 1 FROM journal_entry r WHERE r.company_id = a.company_id AND r.reverses_id = a.entry_id);

CREATE TRIGGER advance_update BEFORE UPDATE ON advance BEGIN SELECT RAISE(ABORT, 'advance is immutable'); END;
CREATE TRIGGER advance_delete BEFORE DELETE ON advance BEGIN SELECT RAISE(ABORT, 'advance is immutable'); END;
CREATE TRIGGER advance_application_update BEFORE UPDATE ON advance_application BEGIN SELECT RAISE(ABORT, 'advance application is immutable'); END;
CREATE TRIGGER advance_application_delete BEFORE DELETE ON advance_application BEGIN SELECT RAISE(ABORT, 'advance application is immutable'); END;

CREATE TRIGGER advance_check BEFORE INSERT ON advance
BEGIN
  SELECT RAISE(ABORT, 'advance already exists')
  WHERE EXISTS (SELECT 1 FROM advance WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id);
  SELECT RAISE(ABORT, 'cannot attach an advance to an already posted journal')
  WHERE EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id);
  SELECT RAISE(ABORT, 'that bank row cannot be an advance; reload and choose again')
  WHERE NOT EXISTS (SELECT 1 FROM bank_transaction t WHERE t.company_id = NEW.company_id AND t.provider = NEW.provider
    AND t.upstream_id = NEW.upstream_id AND t.currency = NEW.currency AND t.revision = NEW.revision
    AND t.revision = (SELECT max(revision) FROM bank_transaction x WHERE x.company_id = t.company_id AND x.provider = t.provider
      AND x.upstream_id = t.upstream_id AND x.currency = t.currency)
    AND t.state = 'COMPLETED' AND t.fee = 0 AND t.amount = -NEW.amount);
  SELECT RAISE(ABORT, 'bank row is already a payment or an advance')
  WHERE EXISTS (SELECT 1 FROM active_advance a WHERE a.company_id = NEW.company_id AND a.provider = NEW.provider
      AND a.upstream_id = NEW.upstream_id AND a.currency = NEW.currency)
    OR EXISTS (SELECT 1 FROM bank_match m WHERE m.company_id = NEW.company_id AND m.provider = NEW.provider
      AND m.upstream_id = NEW.upstream_id AND m.currency = NEW.currency
      AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id));
END;

CREATE TRIGGER bank_match_not_advanced BEFORE INSERT ON bank_match
BEGIN
  SELECT RAISE(ABORT, 'bank row is already a payment or an advance')
  WHERE EXISTS (SELECT 1 FROM active_advance a WHERE a.company_id = NEW.company_id AND a.provider = NEW.provider
    AND a.upstream_id = NEW.upstream_id AND a.currency = NEW.currency);
END;

CREATE TRIGGER advance_application_check BEFORE INSERT ON advance_application
BEGIN
  SELECT RAISE(ABORT, 'advance application already exists')
  WHERE EXISTS (SELECT 1 FROM advance_application WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id);
  SELECT RAISE(ABORT, 'cannot attach an application to an already posted journal')
  WHERE EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id);
  SELECT RAISE(ABORT, 'the advance and the invoice must be live, payable, and of the same supplier and currency')
  WHERE NOT EXISTS (SELECT 1 FROM active_advance a
    JOIN expense_link k ON k.company_id = a.company_id AND k.document_id = NEW.invoice_document_id AND k.vendor_key = a.vendor_key
    JOIN expense_review v ON v.company_id = k.company_id AND v.document_id = k.document_id AND v.version = k.review_version
    WHERE a.company_id = NEW.company_id AND a.entry_id = NEW.advance_entry_id AND v.currency = a.currency AND v.counter_account_id = 'payables'
      AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = k.company_id AND r.reverses_id = k.entry_id));
END;

CREATE TRIGGER credit_note_no_application BEFORE INSERT ON credit_note
BEGIN
  SELECT RAISE(ABORT, 'an advance is applied to this invoice; reverse the application first')
  WHERE EXISTS (SELECT 1 FROM active_application a WHERE a.company_id = NEW.company_id AND a.invoice_document_id = NEW.invoice_document_id);
END;

CREATE TRIGGER journal_entry_advance_shape BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM advance WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'advance journal does not match the bank row')
  WHERE NEW.reverses_id IS NOT NULL
     OR (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> 2
     OR NOT EXISTS (SELECT 1 FROM advance a
       JOIN bank_transaction t ON t.company_id = a.company_id AND t.provider = a.provider AND t.upstream_id = a.upstream_id
         AND t.currency = a.currency AND t.revision = a.revision
       JOIN journal_line d ON d.company_id = a.company_id AND d.entry_id = a.entry_id AND d.line_no = 1
       JOIN journal_line c ON c.company_id = a.company_id AND c.entry_id = a.entry_id AND c.line_no = 2
       WHERE a.company_id = NEW.company_id AND a.entry_id = NEW.id AND NEW.currency = a.currency AND NEW.accounting_date = t.booked_date
         -- the row may have been re-imported between the advance row and this header
         AND t.revision = (SELECT max(revision) FROM bank_transaction x WHERE x.company_id = t.company_id
              AND x.provider = t.provider AND x.upstream_id = t.upstream_id AND x.currency = t.currency)
         AND t.state = 'COMPLETED' AND t.fee = 0 AND t.amount = -a.amount
         AND d.account_id = 'supplier-advances' AND d.debit = a.amount AND c.account_id = 'bank' AND c.credit = a.amount);
END;

CREATE TRIGGER journal_entry_application_shape BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM advance_application WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'application journal does not match the advance')
  WHERE NEW.reverses_id IS NOT NULL
     OR (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> 2
     OR NOT EXISTS (SELECT 1 FROM advance_application p
       JOIN advance a ON a.company_id = p.company_id AND a.entry_id = p.advance_entry_id
       JOIN journal_line d ON d.company_id = p.company_id AND d.entry_id = p.entry_id AND d.line_no = 1
       JOIN journal_line c ON c.company_id = p.company_id AND c.entry_id = p.entry_id AND c.line_no = 2
       WHERE p.company_id = NEW.company_id AND p.entry_id = NEW.id AND NEW.currency = a.currency
         AND d.account_id = 'payables' AND d.debit = p.amount AND c.account_id = 'supplier-advances' AND c.credit = p.amount);
END;

CREATE TRIGGER journal_entry_advance_no_undo_of_undo BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a reversal of an advance or application cannot itself be reversed')
  WHERE EXISTS (SELECT 1 FROM journal_entry u WHERE u.company_id = NEW.company_id AND u.id = NEW.reverses_id AND u.reverses_id IS NOT NULL
    AND (EXISTS (SELECT 1 FROM advance a WHERE a.company_id = u.company_id AND a.entry_id = u.reverses_id)
      OR EXISTS (SELECT 1 FROM advance_application p WHERE p.company_id = u.company_id AND p.entry_id = u.reverses_id)));
END;

CREATE VIEW bank_row_use AS
  SELECT company_id, entry_id, provider, upstream_id, currency, 'advance' AS kind FROM advance
  UNION ALL SELECT company_id, entry_id, provider, upstream_id, currency, 'payment' FROM bank_match;

-- One bank row, one use on any day: a later use is not dated before an earlier one was undone.
CREATE TRIGGER journal_entry_row_reuse BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'this bank row was still in use on that date')
  WHERE EXISTS (
    SELECT 1 FROM bank_row_use n
    JOIN bank_row_use o
      ON o.company_id = n.company_id AND o.provider = n.provider AND o.upstream_id = n.upstream_id AND o.currency = n.currency AND o.entry_id <> n.entry_id
    JOIN journal_entry u ON u.company_id = o.company_id AND u.reverses_id = o.entry_id
    -- payment after payment is 0006's rule
    WHERE n.company_id = NEW.company_id AND n.entry_id = NEW.id AND u.accounting_date > NEW.accounting_date
      AND (n.kind = 'advance' OR o.kind = 'advance'));
END;

-- The books are read by date. After any entry touching an advance, or an invoice that ever had one applied,
-- every day from the entry's date on must show: nothing negative, and nothing owed on a paid invoice.
CREATE VIEW invoice_entry AS
  SELECT company_id, document_id, entry_id, 'invoice' AS kind FROM expense_link
  UNION ALL SELECT company_id, document_id, entry_id, 'payment' FROM bank_match
  UNION ALL SELECT company_id, invoice_document_id, entry_id, 'credit' FROM credit_note
  UNION ALL SELECT company_id, invoice_document_id, entry_id, 'application' FROM advance_application;

CREATE TRIGGER journal_entry_advance_balances AFTER INSERT ON journal_entry
BEGIN
  SELECT RAISE(ABORT, 'more of the advance would be used than was paid on some date')
  WHERE EXISTS (
    SELECT 1 FROM advance a
    JOIN journal_entry day ON day.company_id = a.company_id AND day.accounting_date >= NEW.accounting_date
    WHERE a.company_id = NEW.company_id
      AND (a.entry_id = COALESCE(NEW.reverses_id, NEW.id) OR a.entry_id IN
        (SELECT advance_entry_id FROM advance_application WHERE company_id = NEW.company_id AND entry_id = COALESCE(NEW.reverses_id, NEW.id)))
      AND (SELECT COALESCE(sum(l.debit - l.credit), 0) FROM journal_entry e
           JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'supplier-advances'
           WHERE e.company_id = a.company_id AND e.accounting_date <= day.accounting_date AND COALESCE(e.reverses_id, e.id) IN
             (SELECT a.entry_id UNION ALL SELECT entry_id FROM advance_application WHERE company_id = a.company_id AND advance_entry_id = a.entry_id)) < 0);
  SELECT RAISE(ABORT, 'on some date the invoice would be over-settled, or shown as paid while money is still owed')
  WHERE EXISTS (
    SELECT 1 FROM (
      SELECT i.company_id, i.document_id, day.accounting_date AS at,
        (SELECT COALESCE(sum(l.credit - l.debit), 0) FROM journal_entry e
         JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'payables'
         WHERE e.company_id = i.company_id AND e.accounting_date <= day.accounting_date AND COALESCE(e.reverses_id, e.id) IN
           (SELECT entry_id FROM invoice_entry WHERE company_id = i.company_id AND document_id = i.document_id)) AS owed
      FROM invoice_entry i
      JOIN journal_entry day ON day.company_id = i.company_id AND day.accounting_date >= NEW.accounting_date
      WHERE i.company_id = NEW.company_id AND i.entry_id = COALESCE(NEW.reverses_id, NEW.id)
        AND EXISTS (SELECT 1 FROM advance_application p WHERE p.company_id = i.company_id AND p.invoice_document_id = i.document_id)
    ) s
    WHERE s.owed < 0 OR (s.owed <> 0 AND EXISTS (SELECT 1 FROM bank_match m
      JOIN journal_entry paid ON paid.company_id = m.company_id AND paid.id = m.entry_id
      WHERE m.company_id = s.company_id AND m.document_id = s.document_id AND paid.accounting_date <= s.at
        AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id AND r.accounting_date <= s.at))));
END;

-- The new rows obey the one-unposted-row rule of 0009.
DROP VIEW unposted_evidence;
CREATE VIEW unposted_evidence AS
  SELECT company_id FROM expense_link x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM bank_match x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM credit_note x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM advance x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM advance_application x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id);
CREATE TRIGGER advance_one_at_a_time BEFORE INSERT ON advance
WHEN EXISTS (SELECT 1 FROM unposted_evidence WHERE company_id = NEW.company_id)
BEGIN SELECT RAISE(ABORT, 'another invoice, payment or credit note has no posted journal yet'); END;
CREATE TRIGGER advance_application_one_at_a_time BEFORE INSERT ON advance_application
WHEN EXISTS (SELECT 1 FROM unposted_evidence WHERE company_id = NEW.company_id)
BEGIN SELECT RAISE(ABORT, 'another invoice, payment or credit note has no posted journal yet'); END;

-- A payment covers the invoice less its payables credits and applied advances.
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
              WHERE n.company_id = m.company_id AND n.invoice_document_id = m.document_id AND n.relieves = 'payables'), 0)
              - COALESCE((SELECT sum(p.amount) FROM active_application p
              WHERE p.company_id = m.company_id AND p.invoice_document_id = m.document_id), 0))
         AND t.currency = v.currency AND NEW.currency = v.currency AND NEW.accounting_date = t.booked_date
         AND d.account_id = v.counter_account_id AND d.debit = -t.amount
         AND c.account_id = m.bank_account_id AND c.credit = -t.amount);
END;
