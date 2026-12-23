-- Partial candidate for predecessor two-line expenses; requires 0010.
-- Existing data must satisfy the candidate 1,000-credit cap before migration.
CREATE TRIGGER expense_reversal_family_guard BEFORE INSERT ON journal_entry
WHEN NEW.reverses_id IS NOT NULL
BEGIN
    SELECT CASE WHEN EXISTS (
        WITH RECURSIVE ancestors(id, reverses_id) AS (
            SELECT id, reverses_id FROM journal_entry WHERE company_id=NEW.company_id AND id=NEW.reverses_id
            UNION ALL
            SELECT j.id, j.reverses_id FROM journal_entry AS j JOIN ancestors AS a ON j.id=a.reverses_id
            WHERE j.company_id=NEW.company_id
        ), target AS (
            SELECT p.document_id, coalesce(p.original_document_id, p.document_id) AS invoice_id
            FROM expense_posting AS p JOIN ancestors AS a ON p.entry_id=a.id WHERE p.company_id=NEW.company_id
        )
        SELECT 1 FROM target WHERE (SELECT count(*) FROM expense_posting AS p WHERE p.company_id=NEW.company_id
                                     AND p.original_document_id=target.invoice_id) > 1000
    ) THEN RAISE(ABORT, 'invoice credit count exceeds candidate limit') END;

    SELECT CASE WHEN EXISTS (
        WITH RECURSIVE ancestors(id, reverses_id) AS (
            SELECT id, reverses_id FROM journal_entry WHERE company_id=NEW.company_id AND id=NEW.reverses_id
            UNION ALL
            SELECT j.id, j.reverses_id FROM journal_entry AS j JOIN ancestors AS a ON j.id=a.reverses_id
            WHERE j.company_id=NEW.company_id
        ), target AS (
            SELECT p.document_id, p.kind, coalesce(p.original_document_id, p.document_id) AS invoice_id, p.entry_id
            FROM expense_posting AS p JOIN ancestors AS a ON p.entry_id=a.id WHERE p.company_id=NEW.company_id
        ), roots AS (
            SELECT p.document_id, p.entry_id FROM expense_posting AS p CROSS JOIN target AS t
            WHERE p.company_id=NEW.company_id AND (p.document_id=t.invoice_id OR p.original_document_id=t.invoice_id)
        ), events(document_id, entry_id, depth, event_date) AS (
            SELECT roots.document_id, roots.entry_id, 0, j.accounting_date FROM roots
              JOIN journal_entry AS j ON j.company_id=NEW.company_id AND j.id=roots.entry_id
            UNION ALL
            SELECT events.document_id, j.id, events.depth+1, j.accounting_date FROM events
              JOIN journal_entry AS j ON j.company_id=NEW.company_id AND j.reverses_id=events.entry_id
        ), states AS (
            SELECT document_id, max(depth) AS depth, max(event_date) AS last_date FROM events GROUP BY document_id
        ), active_credit AS (
            SELECT l.amount FROM expense_posting AS p JOIN target AS t ON p.original_document_id=t.invoice_id
              JOIN states AS s ON s.document_id=p.document_id
              JOIN journal_line AS l ON l.company_id=p.company_id AND l.entry_id=p.entry_id AND l.number=1
            WHERE p.company_id=NEW.company_id AND s.depth % 2=0
        ), totals AS (
            SELECT count(*) AS n, coalesce(sum(amount / 1000000),0) AS q,
                   coalesce(sum(amount % 1000000),0) AS r FROM active_credit
        )
        SELECT 1 FROM target AS t
          JOIN states AS target_state ON target_state.document_id=t.document_id
          JOIN states AS invoice_state ON invoice_state.document_id=t.invoice_id
          JOIN expense_posting AS invoice ON invoice.company_id=NEW.company_id AND invoice.document_id=t.invoice_id
          JOIN journal_line AS original ON original.company_id=invoice.company_id AND original.entry_id=invoice.entry_id AND original.number=1
          JOIN journal_line AS target_amount ON target_amount.company_id=NEW.company_id AND target_amount.entry_id=t.entry_id AND target_amount.number=1
          CROSS JOIN totals
        WHERE NEW.accounting_date < (SELECT max(last_date) FROM states)
           OR (t.kind='invoice' AND target_state.depth % 2=0 AND totals.n>0)
           OR (t.kind='credit' AND target_state.depth % 2=1 AND (
               invoice_state.depth % 2<>0
               OR totals.q + target_amount.amount / 1000000 + (totals.r + target_amount.amount % 1000000) / 1000000 > original.amount / 1000000
               OR (totals.q + target_amount.amount / 1000000 + (totals.r + target_amount.amount % 1000000) / 1000000 = original.amount / 1000000
                   AND (totals.r + target_amount.amount % 1000000) % 1000000 > original.amount % 1000000)
           ))
    ) THEN RAISE(ABORT, 'expense reversal violates family balance or date') END;
END;
