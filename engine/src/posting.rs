// Shared posting kernel. Authorization and receipts belong to the caller.
use crate::Result;
#[cfg(test)]
use rusqlite::TransactionBehavior;
use rusqlite::{Connection, OptionalExtension, params};

#[cfg(test)]
pub fn parse_amount(text: &str, currency: &str) -> Result<i64> {
    if !matches!(currency, "SGD" | "EUR" | "GBP" | "USD" | "MXN") {
        return Err("unsupported currency".into());
    }
    let (major, minor) = text.split_once('.').unwrap_or((text, "00"));
    if !(1..=17).contains(&major.len())
        || !(1..=2).contains(&minor.len())
        || !major
            .bytes()
            .chain(minor.bytes())
            .all(|n| n.is_ascii_digit())
    {
        return Err("amount must be a plain decimal with at most 2 places".into());
    }
    let value = major.parse::<i128>()? * 100
        + minor.parse::<i128>()? * if minor.len() == 1 { 10 } else { 1 };
    if value == 0 || value > i128::from(i64::MAX) {
        return Err("amount out of range".into());
    }
    Ok(value as i64)
}
#[cfg(test)]
pub fn post(db: &mut Connection, company: &str, doc: &str, seen: i64, entry: &str) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    apply(&tx, company, doc, seen, entry)?;
    tx.commit()?;
    Ok(())
}
pub(crate) fn apply(
    tx: &Connection,
    company: &str,
    doc: &str,
    seen: i64,
    entry: &str,
) -> Result<()> {
    if !tx.query_row("PRAGMA foreign_keys", [], |r| r.get::<_, bool>(0))? {
        return Err("foreign keys disabled".into());
    }
    for (sql, msg) in [
        (
            "SELECT NOT EXISTS(SELECT 1 FROM document WHERE company_id=? AND id=?)",
            "document not found",
        ),
        (
            "SELECT EXISTS(SELECT 1 FROM expense_link WHERE company_id=? AND document_id=?)",
            "document is already posted",
        ),
        (
            "SELECT EXISTS(SELECT 1 FROM active_credit_note WHERE company_id=? AND document_id=?)",
            "document is a credit note",
        ),
    ] {
        if tx.query_row(sql, [company, doc], |r| r.get::<_, bool>(0))? {
            return Err(msg.into());
        }
    }
    let review=tx.query_row("SELECT version,vendor_key,number_key,accounting_date,currency,amount,expense_account_id,counter_account_id FROM expense_review WHERE company_id=? AND document_id=? ORDER BY version DESC LIMIT 1",[company,doc],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,i64>(5)?,r.get::<_,String>(6)?,r.get::<_,String>(7)?))).optional()?;
    let (_, vendor, number, date, currency, amount, debit, credit) = review
        .filter(|v| v.0 == seen)
        .ok_or("review changed or missing; reload and confirm again")?;
    if tx
        .prepare("SELECT 1 FROM expense_link WHERE company_id=? AND vendor_key=? AND number_key=?")?
        .exists([company, &vendor, &number])?
    {
        return Err(
            "this vendor invoice number has already been posted; a correction needs a new number"
                .into(),
        );
    }
    let used: Option<String> = tx.query_row(
        "SELECT max(r.accounting_date) FROM credit_note o
 JOIN journal_entry e ON e.company_id=o.company_id AND e.id=o.entry_id
 JOIN journal_entry r ON r.company_id=o.company_id AND r.reverses_id=o.entry_id
 WHERE o.company_id=? AND r.accounting_date>e.accounting_date AND o.document_id=?",
        [company, doc],
        |r| r.get(0),
    )?;
    if let Some(end) = used
        && date < end
    {
        return Err(format!("this document counted as a credit note until {end}; the invoice cannot be dated before that").into());
    }
    tx.execute(
        "INSERT INTO journal_line VALUES (?,?,1,?,?,0)",
        params![company, entry, debit, amount],
    )?;
    tx.execute(
        "INSERT INTO journal_line VALUES (?,?,2,?,0,?)",
        params![company, entry, credit, amount],
    )?;
    tx.execute(
        "INSERT INTO expense_link VALUES (?,?,?,?,?,?)",
        params![company, doc, seen, entry, vendor, number],
    )?;
    tx.execute("INSERT INTO journal_entry SELECT ?1,?2,coalesce(max(seq),0)+1,?3,?4,'expense invoice',NULL FROM journal_entry WHERE company_id=?1",[company,entry,&currency,&date])?;
    Ok(())
}

#[cfg(test)]
pub trait LedgerCommitter {
    fn commit_group(
        &mut self,
        company: &str,
        commands: &[(&str, i64, &str)],
    ) -> Result<Vec<std::result::Result<(), String>>>;
}
#[cfg(test)]
impl LedgerCommitter for Connection {
    fn commit_group(
        &mut self,
        company: &str,
        commands: &[(&str, i64, &str)],
    ) -> Result<Vec<std::result::Result<(), String>>> {
        if !(1..=64).contains(&commands.len()) {
            return Err("group size outside 1..64".into());
        }
        let tx = self.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut outcomes = Vec::new();
        for &(doc, seen, id) in commands {
            tx.execute_batch("SAVEPOINT item")?;
            match apply(&tx, company, doc, seen, id) {
                Ok(()) => outcomes.push(Ok(())),
                Err(e) => {
                    if let Some(sql) = e.downcast_ref::<rusqlite::Error>() {
                        if sql.sqlite_error_code() != Some(rusqlite::ErrorCode::ConstraintViolation)
                        {
                            return Err(e);
                        }
                    }
                    tx.execute_batch("ROLLBACK TO item")?;
                    outcomes.push(Err(e.to_string()));
                }
            }
            tx.execute_batch("RELEASE item")?;
        }
        tx.commit()?;
        Ok(outcomes)
    }
}
