SELECT t.upstream_id, t.currency, t.state, t.booked_date, t.amount, t.fee, t.description,
         t.revision,
         (SELECT c.account_id FROM bank_category c WHERE c.company_id = t.company_id AND c.provider = t.provider
            AND c.upstream_id = t.upstream_id AND c.currency = t.currency AND c.revision = t.revision ORDER BY c.version DESC LIMIT 1) AS category,
         (SELECT c.account_id FROM bank_category c WHERE c.company_id = t.company_id AND c.provider = t.provider
            AND c.upstream_id = t.upstream_id AND c.currency = t.currency ORDER BY c.version DESC LIMIT 1) AS previous,t.import_sha256,t.content_sha256
       FROM bank_transaction t WHERE t.company_id = ? AND t.revision = (SELECT max(revision) FROM bank_transaction x
         WHERE x.company_id = t.company_id AND x.provider = t.provider AND x.upstream_id = t.upstream_id AND x.currency = t.currency)
       ORDER BY t.booked_date DESC, t.upstream_id, t.currency
