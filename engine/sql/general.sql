SELECT e.currency,a.code,e.accounting_date,e.seq,e.id,l.debit,l.credit
FROM journal_entry e
JOIN journal_line l ON l.company_id=e.company_id AND l.entry_id=e.id
JOIN account a ON a.company_id=l.company_id AND a.id=l.account_id
WHERE e.company_id=? AND e.accounting_date BETWEEN ? AND ?
ORDER BY e.currency COLLATE BINARY,a.code COLLATE BINARY,e.accounting_date,e.seq,l.line_no
