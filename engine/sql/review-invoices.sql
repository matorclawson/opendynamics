-- Deliberately conservative. No netting credits, advances or past payments.
SELECT l.document_id,l.review_version,d.sha256,r.amount,r.accounting_date,
       date(r.accounting_date,?5),l.entry_id,
       EXISTS(SELECT 1 FROM credit_note x WHERE x.company_id=l.company_id AND x.invoice_document_id=l.document_id)
       OR EXISTS(SELECT 1 FROM advance_application x WHERE x.company_id=l.company_id AND x.invoice_document_id=l.document_id)
       OR EXISTS(SELECT 1 FROM bank_match x WHERE x.company_id=l.company_id AND x.document_id=l.document_id)
FROM expense_link l
JOIN expense_review r ON r.company_id=l.company_id AND r.document_id=l.document_id AND r.version=l.review_version
JOIN document d ON d.company_id=l.company_id AND d.id=l.document_id
WHERE l.company_id=?1 AND r.currency=?2 AND r.vendor_key=?3 AND r.expense_account_id=?4
AND NOT EXISTS(SELECT 1 FROM journal_entry rev WHERE rev.company_id=l.company_id AND rev.reverses_id=l.entry_id)
ORDER BY r.accounting_date,l.document_id
