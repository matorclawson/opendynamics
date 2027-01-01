SELECT p.upstream_id, p.currency, p.revision, e.accounting_date AS date FROM opening_payment p
       JOIN journal_entry e ON e.company_id = p.company_id AND e.id = p.entry_id
       WHERE p.company_id = ? AND e.accounting_date <= ? AND NOT EXISTS (SELECT 1 FROM journal_entry u
         WHERE u.company_id = p.company_id AND u.reverses_id = p.entry_id AND u.accounting_date <= ?)
