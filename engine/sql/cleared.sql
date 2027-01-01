SELECT i.document_id FROM invoice_entry i
         JOIN journal_entry e ON e.company_id = i.company_id AND COALESCE(e.reverses_id, e.id) = i.entry_id AND e.accounting_date <= ?2
         JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'payables'
         WHERE i.company_id = ?1 GROUP BY i.document_id HAVING sum(l.credit - l.debit) = 0
