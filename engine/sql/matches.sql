SELECT m.document_id, m.upstream_id, m.currency, m.revision, e.accounting_date AS date FROM bank_match m
       JOIN journal_entry e ON e.company_id = m.company_id AND e.id = m.entry_id
       WHERE m.company_id = ? AND e.accounting_date <= ? AND NOT EXISTS (SELECT 1 FROM journal_entry u
         WHERE u.company_id = m.company_id AND u.reverses_id = m.entry_id AND u.accounting_date <= ?)
