OpenDynamics accountant pack, ${from} to ${to}

Working records only, not a tax return. No GST treatment, no SGD conversion. Opening balances are included only if entered.
Completeness is only relative to what was added to this register.
Ledger expenses and bank outflows overlap: do not add them.
balance-sheet.csv is per currency as of the period end, from ledger entries only: its bank figure is not a statement balance. No year has been closed, so Result to date covers every entry so far.
general-ledger.csv lists each account's balance brought forward to the period start and every line in the period, with a running balance (debits positive).
Reconciliation is only the one-to-one payment matches you confirmed; plus payments against the opening amount owed; no fees, FX, partial payments of an invoice or statement balance check. A category is not a match: unresolved.csv lists unpaid invoices (those cleared by credit notes or advances are left out; unused supplier advances are listed; amounts credited after payment are on account 1200) and matched status as of the period end, unmatched bank rows dated in this period or undated, and matched rows that changed since. Other rows dated outside the period are not listed. Unposted documents, bank row versions and categories are as they are today.
manifest.json lists the SHA-256 of every other file.
