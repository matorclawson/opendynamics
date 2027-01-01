SELECT e.accounting_date AS date, e.seq, e.id AS entry, e.currency, a.code, a.name, a.type, l.debit, l.credit,
         COALESCE(k.vendor_key, n.vendor_key, v.vendor_key) AS vendor, COALESCE(k.number_key, n.number_key) AS number, d.sha256
       FROM journal_entry e
       JOIN journal_line l ON l.company_id = e.company_id AND l.entry_id = e.id
       JOIN account a ON a.company_id = l.company_id AND a.id = l.account_id
       LEFT JOIN expense_link k ON k.company_id = e.company_id AND k.document_id = COALESCE(
         (SELECT x.document_id FROM expense_link x WHERE x.company_id = e.company_id AND x.entry_id = COALESCE(e.reverses_id, e.id)),
         (SELECT m.document_id FROM bank_match m WHERE m.company_id = e.company_id AND m.entry_id = COALESCE(e.reverses_id, e.id)),
         (SELECT p.invoice_document_id FROM advance_application p WHERE p.company_id = e.company_id AND p.entry_id = COALESCE(e.reverses_id, e.id)))
       LEFT JOIN advance v ON v.company_id = e.company_id AND v.entry_id = COALESCE(e.reverses_id, e.id)
       LEFT JOIN credit_note n ON n.company_id = e.company_id AND n.entry_id = COALESCE(e.reverses_id, e.id)
       LEFT JOIN document d ON d.company_id = e.company_id AND d.id = COALESCE(k.document_id, n.document_id)
       WHERE e.company_id = ? AND e.accounting_date BETWEEN ? AND ?
       ORDER BY e.accounting_date, e.seq, l.line_no
