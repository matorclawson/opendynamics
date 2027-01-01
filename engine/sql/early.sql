SELECT m.document_id, m.upstream_id FROM bank_match m
             JOIN journal_entry p ON p.company_id = m.company_id AND p.id = m.entry_id
             JOIN expense_link k ON k.company_id = m.company_id AND k.document_id = m.document_id
             JOIN journal_entry i ON i.company_id = k.company_id AND i.id = k.entry_id
             WHERE m.company_id = ? AND p.accounting_date < i.accounting_date AND p.accounting_date <= ?
               AND NOT EXISTS (SELECT 1 FROM journal_entry u WHERE u.company_id = m.company_id AND u.reverses_id = m.entry_id AND u.accounting_date <= ?)
