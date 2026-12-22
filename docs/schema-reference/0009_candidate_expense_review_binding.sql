-- Candidate for predecessor two-line expenses only; requires 0008.
-- Review JSON in the preserved service uses integer minor units.
CREATE TRIGGER expense_journal_matches_review BEFORE INSERT ON journal_entry
WHEN EXISTS (SELECT 1 FROM expense_post_intent WHERE company_id=NEW.company_id AND entry_id=NEW.id)
 AND NOT EXISTS (
    SELECT 1 FROM expense_post_intent AS i
    JOIN expense_review AS r ON r.company_id=i.company_id AND r.document_id=i.document_id AND r.version=i.version
    JOIN journal_line AS l1 ON l1.company_id=NEW.company_id AND l1.entry_id=NEW.id AND l1.number=1
    JOIN journal_line AS l2 ON l2.company_id=NEW.company_id AND l2.entry_id=NEW.id AND l2.number=2
    JOIN account AS expense ON expense.company_id=l1.company_id AND expense.id=CASE i.kind WHEN 'invoice' THEN l1.account_id ELSE l2.account_id END
    JOIN account AS counter ON counter.company_id=l1.company_id AND counter.id=CASE i.kind WHEN 'invoice' THEN l2.account_id ELSE l1.account_id END
    WHERE i.company_id=NEW.company_id AND i.entry_id=NEW.id
      AND NEW.reverses_id IS NULL
      AND (SELECT count(*) FROM journal_line WHERE company_id=NEW.company_id AND entry_id=NEW.id)=2
      AND json_type(r.payload, '$.extraction_version')='integer'
      AND json_extract(r.payload, '$.extraction_version') IS r.extraction_version
      AND json_extract(r.payload, '$.kind') IS i.kind
      AND json_extract(r.payload, '$.accounting_date') IS NEW.accounting_date
      AND json_extract(r.payload, '$.currency') IS NEW.currency
      AND json_type(r.payload, '$.scale')='integer'
      AND json_extract(r.payload, '$.scale') IS NEW.scale
      AND json_extract(r.payload, '$.valuation_note') IS NEW.valuation_note
      AND typeof(json_extract(r.payload, '$.total'))='integer'
      AND json_extract(r.payload, '$.total') > 0
      AND (json_type(r.payload, '$.base_total') IS NULL OR json_type(r.payload, '$.base_total')='null'
           OR typeof(json_extract(r.payload, '$.base_total'))='integer')
      AND (NEW.currency=NEW.base_currency OR typeof(json_extract(r.payload, '$.base_total'))='integer')
      AND l1.amount IS json_extract(r.payload, '$.total') AND l2.amount IS l1.amount
      AND l1.base_amount IS coalesce(json_extract(r.payload, '$.base_total'), json_extract(r.payload, '$.total'))
      AND l2.base_amount IS l1.base_amount
      AND l1.side='debit'
      AND l2.side='credit'
      AND expense.id IS json_extract(r.payload, '$.expense_account') AND expense.type='expense'
      AND counter.id IS json_extract(r.payload, '$.counter_account') AND counter.type IN ('asset', 'liability')
      AND expense.id<>counter.id
 )
BEGIN SELECT RAISE(ABORT, 'expense journal does not match reviewed posting'); END;
