SELECT a.upstream_id, a.currency, a.vendor_key, a.revision,
           (SELECT accounting_date FROM journal_entry p WHERE p.company_id = a.company_id AND p.id = a.entry_id) AS date,
           sum(l.debit - l.credit) AS left FROM advance a
         JOIN journal_entry e ON e.company_id = a.company_id AND e.accounting_date <= ?2 AND COALESCE(e.reverses_id, e.id) IN
           (SELECT a.entry_id UNION ALL SELECT entry_id FROM advance_application WHERE company_id = a.company_id AND advance_entry_id = a.entry_id)
         JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id AND l.account_id = 'supplier-advances'
         WHERE a.company_id = ?1 AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.company_id = a.company_id AND r.reverses_id = a.entry_id AND r.accounting_date <= ?2)
         GROUP BY a.entry_id
