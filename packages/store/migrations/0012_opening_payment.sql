-- Paying down the amount owed in the opening balances: one whole bank outflow, debit payables, credit bank,
-- on the booked date. There is no invoice detail behind that amount, so any number of rows may pay it, never
-- more than it on any date. ACTIVE while its entry has no reversal. Same protocol as payments: lines, row, header.
-- Not covered: splitting a bank row, fees, FX, refunds, a supplier who owes you at the opening.
CREATE TABLE opening_payment (
  company_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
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

CREATE VIEW active_opening_payment AS SELECT p.* FROM opening_payment p WHERE NOT EXISTS
  (SELECT 1 FROM journal_entry r WHERE r.company_id = p.company_id AND r.reverses_id = p.entry_id);

CREATE TRIGGER opening_payment_update BEFORE UPDATE ON opening_payment BEGIN SELECT RAISE(ABORT, 'opening payment is immutable'); END;
CREATE TRIGGER opening_payment_delete BEFORE DELETE ON opening_payment BEGIN SELECT RAISE(ABORT, 'opening payment is immutable'); END;

CREATE TRIGGER opening_payment_check BEFORE INSERT ON opening_payment
BEGIN
  SELECT RAISE(ABORT, 'opening payment already exists')
  WHERE EXISTS (SELECT 1 FROM opening_payment WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id);
  SELECT RAISE(ABORT, 'cannot attach a payment to an already posted journal')
  WHERE EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id);
  SELECT RAISE(ABORT, 'that bank row cannot be a payment; reload and choose again')
  WHERE NOT EXISTS (SELECT 1 FROM bank_transaction t WHERE t.company_id = NEW.company_id AND t.provider = NEW.provider
    AND t.upstream_id = NEW.upstream_id AND t.currency = NEW.currency AND t.revision = NEW.revision
    AND t.state = 'COMPLETED' AND t.fee = 0 AND t.amount = -NEW.amount);
  SELECT RAISE(ABORT, 'bank row is already a payment or an advance')
  WHERE EXISTS (SELECT 1 FROM active_opening_payment p WHERE p.company_id = NEW.company_id AND p.provider = NEW.provider
      AND p.upstream_id = NEW.upstream_id AND p.currency = NEW.currency)
    OR EXISTS (SELECT 1 FROM active_advance a WHERE a.company_id = NEW.company_id AND a.provider = NEW.provider
      AND a.upstream_id = NEW.upstream_id AND a.currency = NEW.currency)
    OR EXISTS (SELECT 1 FROM bank_match m WHERE m.company_id = NEW.company_id AND m.provider = NEW.provider
      AND m.upstream_id = NEW.upstream_id AND m.currency = NEW.currency
      AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id));
END;

CREATE TRIGGER bank_match_not_opening BEFORE INSERT ON bank_match
BEGIN
  SELECT RAISE(ABORT, 'bank row is already a payment or an advance')
  WHERE EXISTS (SELECT 1 FROM active_opening_payment p WHERE p.company_id = NEW.company_id AND p.provider = NEW.provider
    AND p.upstream_id = NEW.upstream_id AND p.currency = NEW.currency);
END;
CREATE TRIGGER advance_not_opening BEFORE INSERT ON advance
BEGIN
  SELECT RAISE(ABORT, 'bank row is already a payment or an advance')
  WHERE EXISTS (SELECT 1 FROM active_opening_payment p WHERE p.company_id = NEW.company_id AND p.provider = NEW.provider
    AND p.upstream_id = NEW.upstream_id AND p.currency = NEW.currency);
END;

CREATE TRIGGER journal_entry_opening_payment_shape BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM opening_payment WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'payment journal does not match the bank row')
  WHERE NEW.reverses_id IS NOT NULL
     OR (SELECT count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id) <> 2
     OR NOT EXISTS (SELECT 1 FROM opening_payment p
       JOIN bank_transaction t ON t.company_id = p.company_id AND t.provider = p.provider AND t.upstream_id = p.upstream_id
         AND t.currency = p.currency AND t.revision = p.revision
       JOIN journal_line d ON d.company_id = p.company_id AND d.entry_id = p.entry_id AND d.line_no = 1
       JOIN journal_line c ON c.company_id = p.company_id AND c.entry_id = p.entry_id AND c.line_no = 2
       WHERE p.company_id = NEW.company_id AND p.entry_id = NEW.id AND NEW.currency = p.currency AND NEW.accounting_date = t.booked_date
         AND t.revision = (SELECT max(revision) FROM bank_transaction x WHERE x.company_id = t.company_id
              AND x.provider = t.provider AND x.upstream_id = t.upstream_id AND x.currency = t.currency)
         AND d.account_id = 'payables' AND d.debit = p.amount AND c.account_id = 'bank' AND c.credit = p.amount);
END;

-- Read by date: after a payment, no day may show more paid than the opening amount owed. Payments undone
-- later still count on the days before their undo.
CREATE TRIGGER journal_entry_opening_payment_limit AFTER INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM opening_payment WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'that is more than is still owed from the opening balances')
  WHERE EXISTS (
    SELECT 1 FROM opening_payment x
    JOIN journal_entry day ON day.company_id = x.company_id AND (day.id = x.entry_id OR day.reverses_id = x.entry_id)
    WHERE x.company_id = NEW.company_id AND x.currency = NEW.currency AND day.accounting_date >= NEW.accounting_date
      AND (SELECT sum(l.debit - l.credit) FROM opening_payment p
           JOIN journal_entry e ON e.company_id = p.company_id AND (e.id = p.entry_id OR e.reverses_id = p.entry_id)
           JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'payables'
           WHERE p.company_id = x.company_id AND p.currency = x.currency AND e.accounting_date <= day.accounting_date)
        > (SELECT COALESCE(sum(l.credit - l.debit), 0) FROM opening_balance o
           JOIN journal_line l ON l.company_id = o.company_id AND l.entry_id = o.entry_id AND l.account_id = 'payables'
           WHERE o.company_id = x.company_id AND o.currency = x.currency
             AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = o.company_id AND r.reverses_id = o.entry_id)));
END;

CREATE TRIGGER journal_entry_opening_paid BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'payments have been made against these opening balances; undo them first')
  WHERE EXISTS (SELECT 1 FROM opening_balance o JOIN active_opening_payment p ON p.company_id = o.company_id AND p.currency = o.currency
    WHERE o.company_id = NEW.company_id AND o.entry_id = NEW.reverses_id);
  SELECT RAISE(ABORT, 'a payment reversal cannot itself be reversed')
  WHERE EXISTS (SELECT 1 FROM journal_entry u JOIN opening_payment p ON p.company_id = u.company_id AND p.entry_id = u.reverses_id
    WHERE u.company_id = NEW.company_id AND u.id = NEW.reverses_id);
END;

-- One bank row, one use on any day, now counting payments of the opening amount.
DROP TRIGGER journal_entry_row_reuse;
DROP VIEW bank_row_use;
CREATE VIEW bank_row_use AS
  SELECT company_id, entry_id, provider, upstream_id, currency, 'advance' AS kind FROM advance
  UNION ALL SELECT company_id, entry_id, provider, upstream_id, currency, 'payment' FROM bank_match
  UNION ALL SELECT company_id, entry_id, provider, upstream_id, currency, 'opening' FROM opening_payment;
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
      AND (n.kind <> 'payment' OR o.kind <> 'payment'));
END;

-- The new row obeys the one-unposted-row rule of 0009.
DROP VIEW unposted_evidence;
CREATE VIEW unposted_evidence AS
  SELECT company_id FROM expense_link x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM bank_match x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM credit_note x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM advance x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM advance_application x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id)
  UNION ALL SELECT company_id FROM opening_payment x WHERE NOT EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = x.company_id AND e.id = x.entry_id);
CREATE TRIGGER opening_payment_one_at_a_time BEFORE INSERT ON opening_payment
WHEN EXISTS (SELECT 1 FROM unposted_evidence WHERE company_id = NEW.company_id)
BEGIN SELECT RAISE(ABORT, 'another invoice, payment or credit note has no posted journal yet'); END;
