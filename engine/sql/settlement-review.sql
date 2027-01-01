-- Include every unused latest leg in scope. Filter unsupported states in
-- the review so the operator can see them, including undated rows.
SELECT b.upstream_id,b.revision,b.content_sha256,b.import_sha256,b.amount,b.fee,
       b.booked_date,b.state,b.description,
       EXISTS(SELECT 1 FROM bank_row_use u WHERE u.company_id=b.company_id
          AND u.provider=b.provider AND u.upstream_id=b.upstream_id AND u.currency=b.currency)
FROM bank_transaction b
WHERE b.company_id=?1 AND b.currency=?2 AND b.provider='revolut-csv'
AND b.revision=(SELECT max(t.revision) FROM bank_transaction t
  WHERE t.company_id=b.company_id AND t.provider=b.provider
    AND t.currency=b.currency AND t.upstream_id=b.upstream_id)
AND NOT EXISTS(SELECT 1 FROM bank_row_use u WHERE u.company_id=b.company_id
  AND u.provider=b.provider AND u.currency=b.currency AND u.upstream_id=b.upstream_id
  AND NOT EXISTS(SELECT 1 FROM journal_entry r WHERE r.company_id=u.company_id AND r.reverses_id=u.entry_id))
ORDER BY b.import_sha256,b.upstream_id
