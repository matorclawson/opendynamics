-- journal_entry_advance_balances from 0010 re-read the whole journal for every later day, so one posting
-- slowed with the square of the history. Same rules, checked only on the days an advance or invoice moves:
-- between two movements a balance cannot change, and the new entry is itself a movement.
CREATE INDEX advance_application_by_advance ON advance_application (company_id, advance_entry_id);
CREATE INDEX advance_application_by_invoice ON advance_application (company_id, invoice_document_id);
CREATE INDEX bank_match_by_invoice ON bank_match (company_id, document_id);
CREATE INDEX credit_note_by_invoice ON credit_note (company_id, invoice_document_id);

CREATE VIEW advance_member AS
  SELECT company_id, entry_id AS advance_entry_id, entry_id FROM advance
  UNION ALL SELECT company_id, advance_entry_id, entry_id FROM advance_application;

-- The members of an advance or invoice, and their reversals, with the day each takes effect.
CREATE VIEW advance_movement AS
  SELECT m.company_id, m.advance_entry_id, e.id AS entry_id, e.accounting_date
    FROM advance_member m JOIN journal_entry e ON e.company_id = m.company_id AND e.id = m.entry_id
  UNION ALL SELECT m.company_id, m.advance_entry_id, r.id, r.accounting_date
    FROM advance_member m JOIN journal_entry r ON r.company_id = m.company_id AND r.reverses_id = m.entry_id;
CREATE VIEW invoice_movement AS
  SELECT i.company_id, i.document_id, e.id AS entry_id, e.accounting_date
    FROM invoice_entry i JOIN journal_entry e ON e.company_id = i.company_id AND e.id = i.entry_id
  UNION ALL SELECT i.company_id, i.document_id, r.id, r.accounting_date
    FROM invoice_entry i JOIN journal_entry r ON r.company_id = i.company_id AND r.reverses_id = i.entry_id;

DROP TRIGGER journal_entry_advance_balances;
CREATE TRIGGER journal_entry_advance_balances AFTER INSERT ON journal_entry
BEGIN
  SELECT RAISE(ABORT, 'more of the advance would be used than was paid on some date')
  WHERE EXISTS (
    SELECT 1 FROM advance_movement day
    WHERE day.company_id = NEW.company_id
      AND day.advance_entry_id IN (SELECT advance_entry_id FROM advance_member
        WHERE company_id = NEW.company_id AND entry_id = COALESCE(NEW.reverses_id, NEW.id))
      AND day.accounting_date >= NEW.accounting_date
      AND (SELECT COALESCE(sum(l.debit - l.credit), 0) FROM advance_movement m
           JOIN journal_line l ON l.company_id = m.company_id AND l.entry_id = m.entry_id AND l.account_id = 'supplier-advances'
           WHERE m.company_id = day.company_id AND m.advance_entry_id = day.advance_entry_id AND m.accounting_date <= day.accounting_date) < 0);
  SELECT RAISE(ABORT, 'on some date the invoice would be over-settled, or shown as paid while money is still owed')
  WHERE EXISTS (
    SELECT 1 FROM (
      SELECT day.company_id, day.document_id, day.accounting_date AS at,
        (SELECT COALESCE(sum(l.credit - l.debit), 0) FROM invoice_movement m
         JOIN journal_line l ON l.company_id = m.company_id AND l.entry_id = m.entry_id AND l.account_id = 'payables'
         WHERE m.company_id = day.company_id AND m.document_id = day.document_id AND m.accounting_date <= day.accounting_date) AS owed
      FROM invoice_movement day
      WHERE day.company_id = NEW.company_id
        AND day.document_id IN (SELECT document_id FROM invoice_entry
          WHERE company_id = NEW.company_id AND entry_id = COALESCE(NEW.reverses_id, NEW.id))
        AND day.accounting_date >= NEW.accounting_date
        AND EXISTS (SELECT 1 FROM advance_application p WHERE p.company_id = day.company_id AND p.invoice_document_id = day.document_id)
    ) s
    WHERE s.owed < 0 OR (s.owed <> 0 AND EXISTS (SELECT 1 FROM bank_match m
      JOIN journal_entry paid ON paid.company_id = m.company_id AND paid.id = m.entry_id
      WHERE m.company_id = s.company_id AND m.document_id = s.document_id AND paid.accounting_date <= s.at
        AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = m.company_id AND r.reverses_id = m.entry_id AND r.accounting_date <= s.at))));
END;
