SELECT k.document_id FROM expense_link k JOIN journal_entry e ON e.company_id = k.company_id AND e.id = k.entry_id
       WHERE k.company_id = ? AND e.accounting_date <= ? AND NOT EXISTS (SELECT 1 FROM journal_entry r
         WHERE r.company_id = k.company_id AND r.reverses_id = k.entry_id AND r.accounting_date <= ?)
