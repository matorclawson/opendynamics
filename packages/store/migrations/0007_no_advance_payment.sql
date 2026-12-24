-- Matching settles an existing invoice. A payment booked before the invoice date would debit payables
-- with nothing to settle and understate other payables at a period end; advances need their own workflow.
CREATE TRIGGER journal_entry_match_after_invoice BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM bank_match WHERE company_id = NEW.company_id AND entry_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'payment cannot be dated before the invoice')
  WHERE EXISTS (SELECT 1 FROM bank_match m
    JOIN expense_link k ON k.company_id = m.company_id AND k.document_id = m.document_id
    JOIN journal_entry i ON i.company_id = k.company_id AND i.id = k.entry_id
    WHERE m.company_id = NEW.company_id AND m.entry_id = NEW.id AND NEW.accounting_date < i.accounting_date);
END;
