-- Partial candidate for predecessor two-line expenses; requires 0008 and 0009.
-- This checks NEW credits only. It does not guard later journal reversals.
CREATE TRIGGER expense_credit_limit BEFORE INSERT ON expense_posting
WHEN NEW.kind='credit'
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM expense_posting AS p
        JOIN journal_entry AS inv ON inv.company_id=p.company_id AND inv.id=p.entry_id
        JOIN journal_line AS i1 ON i1.company_id=inv.company_id AND i1.entry_id=inv.id AND i1.number=1
        JOIN journal_line AS i2 ON i2.company_id=inv.company_id AND i2.entry_id=inv.id AND i2.number=2
        JOIN journal_entry AS cr ON cr.company_id=NEW.company_id AND cr.id=NEW.entry_id
        JOIN journal_line AS c1 ON c1.company_id=cr.company_id AND c1.entry_id=cr.id AND c1.number=1
        JOIN journal_line AS c2 ON c2.company_id=cr.company_id AND c2.entry_id=cr.id AND c2.number=2
        WHERE p.company_id=NEW.company_id AND p.document_id=NEW.original_document_id AND p.kind='invoice'
          AND p.vendor_key=NEW.vendor_key AND inv.currency=cr.currency AND inv.scale=cr.scale
          AND i1.account_id=c2.account_id AND i2.account_id=c1.account_id
    ) THEN RAISE(ABORT, 'credit must match original invoice') END;

    -- Bound aggregate arithmetic explicitly; a production policy must review this cap.
    SELECT CASE WHEN (SELECT count(*) FROM expense_posting WHERE company_id=NEW.company_id
                      AND original_document_id=NEW.original_document_id) >= 1000
        THEN RAISE(ABORT, 'invoice credit count exceeds candidate limit') END;

    SELECT CASE WHEN EXISTS (
        WITH RECURSIVE roots AS (
            SELECT document_id, entry_id FROM expense_posting WHERE company_id=NEW.company_id
              AND (document_id=NEW.original_document_id OR original_document_id=NEW.original_document_id)
        ), events(document_id, entry_id, depth, event_date) AS (
            SELECT roots.document_id, roots.entry_id, 0, j.accounting_date FROM roots
              JOIN journal_entry AS j ON j.company_id=NEW.company_id AND j.id=roots.entry_id
            UNION ALL
            SELECT events.document_id, j.id, events.depth+1, j.accounting_date FROM events
              JOIN journal_entry AS j ON j.company_id=NEW.company_id AND j.reverses_id=events.entry_id
        ), states AS (
            SELECT document_id, max(depth) AS depth, max(event_date) AS last_date FROM events GROUP BY document_id
        ), active_credit AS (
            SELECT l.amount FROM expense_posting AS p
              JOIN states AS s ON s.document_id=p.document_id
              JOIN journal_line AS l ON l.company_id=p.company_id AND l.entry_id=p.entry_id AND l.number=1
            WHERE p.company_id=NEW.company_id AND p.original_document_id=NEW.original_document_id AND s.depth % 2 = 0
        ), totals AS (
            SELECT coalesce(sum(amount / 1000000), 0) AS q, coalesce(sum(amount % 1000000), 0) AS r FROM active_credit
        )
        SELECT 1 FROM expense_posting AS inv
          JOIN journal_line AS original ON original.company_id=inv.company_id AND original.entry_id=inv.entry_id AND original.number=1
          JOIN journal_entry AS credit ON credit.company_id=NEW.company_id AND credit.id=NEW.entry_id
          JOIN journal_line AS amount ON amount.company_id=credit.company_id AND amount.entry_id=credit.id AND amount.number=1
          JOIN states AS invoice_state ON invoice_state.document_id=inv.document_id
          CROSS JOIN totals
        WHERE inv.company_id=NEW.company_id AND inv.document_id=NEW.original_document_id AND (
            invoice_state.depth % 2 <> 0
            OR credit.accounting_date < (SELECT max(last_date) FROM states)
            OR totals.q + amount.amount / 1000000 + (totals.r + amount.amount % 1000000) / 1000000 > original.amount / 1000000
            OR (totals.q + amount.amount / 1000000 + (totals.r + amount.amount % 1000000) / 1000000 = original.amount / 1000000
                AND (totals.r + amount.amount % 1000000) % 1000000 > original.amount % 1000000)
        )
    ) THEN RAISE(ABORT, 'credit exceeds active invoice balance or is backdated') END;
END;
