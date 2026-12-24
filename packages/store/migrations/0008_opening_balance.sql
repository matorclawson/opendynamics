-- Opening balances: one journal entry per currency, dated the day the books start in that currency,
-- holding the balances as at the END of that day. Everything else in that currency is dated later.
-- Protocol (one transaction): journal lines, opening_balance, then the header.
-- ACTIVE while the entry has no reversal. A correction reverses it on the SAME date and enters a new one,
-- so no period ever shows both.
-- Not covered: invoice-level detail behind an opening payable, which therefore cannot be matched.
CREATE TABLE opening_balance (
  company_id TEXT NOT NULL REFERENCES company(id),
  entry_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency NOT GLOB '*[^A-Z]*'),
  decided_by TEXT NOT NULL CHECK (length(decided_by) BETWEEN 1 AND 128),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (company_id, entry_id),
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entry(company_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TRIGGER opening_balance_update BEFORE UPDATE ON opening_balance BEGIN SELECT RAISE(ABORT, 'opening balance is immutable'); END;
CREATE TRIGGER opening_balance_delete BEFORE DELETE ON opening_balance BEGIN SELECT RAISE(ABORT, 'opening balance is immutable'); END;

CREATE TRIGGER opening_balance_check BEFORE INSERT ON opening_balance
BEGIN
  SELECT RAISE(ABORT, 'opening balance already exists')
  WHERE EXISTS (SELECT 1 FROM opening_balance WHERE company_id = NEW.company_id AND entry_id = NEW.entry_id);
  SELECT RAISE(ABORT, 'cannot turn a posted journal into an opening balance')
  WHERE EXISTS (SELECT 1 FROM journal_entry WHERE company_id = NEW.company_id AND id = NEW.entry_id);
  SELECT RAISE(ABORT, 'this currency already has opening balances; reverse them first')
  WHERE EXISTS (SELECT 1 FROM opening_balance o WHERE o.company_id = NEW.company_id AND o.currency = NEW.currency
    AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = o.company_id AND r.reverses_id = o.entry_id));
END;

CREATE TRIGGER journal_entry_opening_shape BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM opening_balance WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'opening balance journal is not of the declared shape')
  WHERE NEW.reverses_id IS NOT NULL
     OR NEW.currency <> (SELECT currency FROM opening_balance WHERE company_id = NEW.company_id AND entry_id = NEW.id)
     OR EXISTS (SELECT 1 FROM journal_line l JOIN account a ON a.company_id = l.company_id AND a.id = l.account_id
                WHERE l.company_id = NEW.company_id AND l.entry_id = NEW.id AND a.type NOT IN ('asset','liability','equity'))
     OR (SELECT count(DISTINCT account_id) <> count(*) FROM journal_line WHERE company_id = NEW.company_id AND entry_id = NEW.id);
  SELECT RAISE(ABORT, 'entries already exist on or before this date in this currency')
  WHERE EXISTS (SELECT 1 FROM journal_entry e WHERE e.company_id = NEW.company_id AND e.currency = NEW.currency
    AND e.accounting_date <= NEW.accounting_date
    AND NOT EXISTS (SELECT 1 FROM opening_balance o WHERE o.company_id = e.company_id AND o.entry_id IN (e.id, e.reverses_id)));
END;

-- Nothing but the opening entry itself (and its same-day reversal) may be dated on or before it.
CREATE TRIGGER journal_entry_after_opening BEFORE INSERT ON journal_entry
WHEN NOT EXISTS (SELECT 1 FROM opening_balance WHERE company_id = NEW.company_id AND entry_id IN (NEW.id, NEW.reverses_id))
BEGIN
  SELECT RAISE(ABORT, 'the date is on or before the opening balance date for this currency')
  WHERE EXISTS (SELECT 1 FROM opening_balance o JOIN journal_entry e ON e.company_id = o.company_id AND e.id = o.entry_id
    WHERE o.company_id = NEW.company_id AND o.currency = NEW.currency AND e.accounting_date >= NEW.accounting_date
      AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = o.company_id AND r.reverses_id = o.entry_id));
END;

CREATE TRIGGER journal_entry_opening_reversal BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'an opening balance is reversed on its own date')
  WHERE EXISTS (SELECT 1 FROM opening_balance o JOIN journal_entry e ON e.company_id = o.company_id AND e.id = o.entry_id
    WHERE o.company_id = NEW.company_id AND o.entry_id = NEW.reverses_id AND e.accounting_date <> NEW.accounting_date);
  SELECT RAISE(ABORT, 'an opening balance reversal cannot itself be reversed')
  WHERE EXISTS (SELECT 1 FROM journal_entry u JOIN opening_balance o ON o.company_id = u.company_id AND o.entry_id = u.reverses_id
    WHERE u.company_id = NEW.company_id AND u.id = NEW.reverses_id);
END;

-- The bank account was named for the missing feature. Accounts are otherwise immutable.
DROP TRIGGER account_update;
UPDATE account SET name = 'Bank' WHERE id = 'bank' AND name = 'Bank (no opening balance)';
CREATE TRIGGER account_update BEFORE UPDATE ON account BEGIN SELECT RAISE(ABORT, 'account is immutable'); END;
