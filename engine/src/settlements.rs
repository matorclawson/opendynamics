// Evidence-backed review only. No mutations or execution authority.
use crate::{Result, backup, hash, read_db, store};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
    path::Path,
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    company: String,
    currency: String,
    vendor_key: String,
    descriptor: String,
    expense_account_id: String,
    revision: u64,
    #[serde(default = "default_lag")]
    max_settlement_lag_days: u8,
    max_bps: u16,
    max_fee_minor: i64,
    gross_cap_minor: i64,
}
fn default_lag() -> u8 {
    60
}
struct Invoice {
    doc: String,
    review: i64,
    sha: String,
    from: String,
    to: Option<String>,
    entry: String,
    complex: bool,
}

pub fn run(dir: &Path) -> Result<()> {
    let mut bytes = Vec::new();
    std::io::stdin().take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err("rule too large".into());
    }
    crate::strict_json::validate(&bytes)?;
    let rule: Rule = serde_json::from_slice(&bytes).map_err(|_| "invalid settlement rule")?;
    let mut db = read_db(dir)?;
    let tx = db.transaction()?;
    store::check(&tx)?;
    let mut output = std::io::BufWriter::new(std::io::stdout().lock());
    use std::io::Write;
    let manifest = prepare(tx, dir, &rule, &mut output)?;
    let digest = hash(&serde_json::to_vec(&manifest)?);
    writeln!(
        output,
        "{}",
        json!({"type":"summary","preview_only":true,"digest":digest,"manifest":manifest})
    )?;
    output.flush()?;
    Ok(())
}

fn prepare(
    db: rusqlite::Transaction,
    dir: &Path,
    r: &Rule,
    output: &mut impl std::io::Write,
) -> Result<Value> {
    if r.max_settlement_lag_days > 60
        || r.revision > 9007199254740991
        || r.revision == 0
        || r.descriptor.trim().is_empty()
        || r.vendor_key.trim().is_empty()
        || r.max_bps > 10000
        || r.max_fee_minor > 9007199254740991
        || r.gross_cap_minor > 9007199254740991
        || r.max_fee_minor < 0
        || r.gross_cap_minor < 0
        || !matches!(r.currency.as_str(), "USD" | "EUR" | "GBP" | "MXN" | "SGD")
        || !db
            .prepare("SELECT 1 FROM account WHERE company_id=? AND id=? AND type='expense'")?
            .exists([&r.company, &r.expense_account_id])?
    {
        return Err("invalid rule or expense account".into());
    }
    let seq: i64 = db.query_row(
        "SELECT coalesce(max(seq),0) FROM journal_entry WHERE company_id=?",
        [&r.company],
        |row| row.get(0),
    )?;
    let mut invoices: BTreeMap<i128, Vec<Invoice>> = BTreeMap::new();
    let mut q = db.prepare(include_str!("../sql/review-invoices.sql"))?;
    let mut list = q.query([
        &r.company,
        &r.currency,
        &r.vendor_key,
        &r.expense_account_id,
        &format!("+{} days", r.max_settlement_lag_days),
    ])?;
    while let Some(row) = list.next()? {
        invoices
            .entry(i128::from(row.get::<_, i64>(3)?))
            .or_default()
            .push(Invoice {
                doc: row.get(0)?,
                review: row.get(1)?,
                sha: row.get(2)?,
                from: row.get(4)?,
                to: row.get(5)?,
                entry: row.get(6)?,
                complex: row.get(7)?,
            });
    }
    drop(list);
    drop(q);
    let mut originals = BTreeSet::new();
    let mut imports = BTreeSet::new();
    let mut evidence = BTreeMap::new();
    // Range deltas count every eligible edge, including legs with multiple choices.
    let mut edges: BTreeMap<_, _> = invoices
        .iter()
        .map(|(&amount, group)| (amount, vec![0i64; group.len() + 1]))
        .collect();
    // Degree information arrives after the last leg. Keep rows off heap until then.
    use std::io::{BufRead, Seek, Write};
    let mut spool = std::io::BufWriter::new(tempfile::tempfile()?);
    let mut total = 0usize;
    let mut q = db.prepare(include_str!("../sql/settlement-review.sql"))?;
    let mut list = q.query([&r.company, &r.currency])?;
    let mut source =
        db.prepare("SELECT source FROM bank_import WHERE company_id=? AND sha256=?")?;
    while let Some(row) = list.next()? {
        let id: String = row.get(0)?;
        let import: String = row.get(3)?;
        if imports.insert(import.clone()) {
            evidence.clear();
            let raw: Vec<u8> = source.query_row([&r.company, &import], |x| x.get(0))?;
            if hash(&raw) != import {
                return Err("damaged source CSV".into());
            }
            for leg in crate::revolut::parse(&raw)? {
                evidence.insert((import.clone(), leg.digest.clone()), leg);
            }
        }
        let amount = i128::from(row.get::<_, i64>(4)?);
        let fee = i128::from(row.get::<_, i64>(5)?);
        let date: Option<String> = row.get(6)?;
        let state: String = row.get(7)?;
        let descriptor: String = row.get(8)?;
        let content: String = row.get(2)?;
        let leg = evidence
            .remove(&(import.clone(), content))
            .ok_or("missing original bank leg")?;
        let raw_fee = leg.fee;
        if leg.id != id
            || leg.state != state
            || leg.date != date
            || leg.description != descriptor
            || leg.currency != r.currency
            || amount != i128::from(leg.amount)
            || fee != i128::from(raw_fee.unwrap_or(0))
        {
            return Err("bank source mismatch".into());
        }
        let mut item = json!({"type":"item","bank_id":id,"revision":row.get::<_,i64>(1)?.to_string(),"content_sha256":row.get::<_,String>(2)?,"import_sha256":import,"amount_minor":amount.to_string(),"fee_minor":raw_fee.map(|n|n.to_string()),"date":date,"state":state,"descriptor":descriptor});
        let principal = -amount - fee;
        let reason = if raw_fee.is_none() {
            "unreported fee"
        } else if state != "COMPLETED" || date.is_none() || amount >= 0 || fee < 0 || principal <= 0
        {
            "unsupported leg"
        } else if descriptor != r.descriptor {
            "outside descriptor"
        } else if row.get::<_, bool>(9)? {
            "prior bank use"
        } else if fee > i128::from(r.max_fee_minor)
            || fee * 10000 > principal * i128::from(r.max_bps)
        {
            "fee cap"
        } else if let Some(group) = invoices.get(&principal) {
            // Both endpoints increase in issue-date order for a fixed lag.
            let day = date.as_deref().unwrap();
            let start = group.partition_point(|inv| inv.to.as_deref().is_some_and(|end| end < day));
            let end = group.partition_point(|inv| inv.from.as_str() <= day);
            if end > start {
                let delta = edges.get_mut(&principal).unwrap();
                delta[start] += 1;
                delta[end] -= 1;
            }
            if end <= start {
                "outside invoice window"
            } else if end - start != 1 {
                "ambiguous invoice window"
            } else {
                let inv = &group[start];
                if inv.complex {
                    "prior settlement history"
                } else if day < inv.from.as_str() || inv.to.as_deref().is_none_or(|end| day > end) {
                    "outside invoice window"
                } else {
                    if originals.insert(inv.sha.clone()) {
                        backup::original(dir, &inv.sha)?;
                    }
                    item["invoice"] = json!({"document_id":inv.doc,"review_version":inv.review.to_string(),"entry":inv.entry,"sha256":inv.sha,"principal_minor":principal.to_string()});

                    "review"
                }
            }
        } else {
            "no exact invoice"
        };
        item["decision"] = json!(reason);
        serde_json::to_writer(&mut spool, &item)?;
        spool.write_all(b"\n")?;
        total += 1;
    }
    drop(list);
    drop(q);
    drop(source);
    db.commit()?;
    let mut counts = BTreeMap::new();
    for (amount, group) in &invoices {
        let mut degree = 0;
        for (invoice, delta) in group.iter().zip(&edges[amount]) {
            degree += delta;
            counts.insert(invoice.doc.as_str(), degree);
        }
    }
    let mut gross = 0i128;
    let mut matched = 0;
    use sha2::Digest;
    let mut all = sha2::Sha256::new();

    spool.flush()?;
    let mut file = spool.into_inner()?;
    file.rewind()?;
    for line in std::io::BufReader::new(file).lines() {
        let mut item: Value = serde_json::from_str(&line?)?;
        if let Some(id) = item["invoice"]["document_id"].as_str() {
            if counts[id] > 1 {
                item["decision"] = json!("invoice claimed by multiple legs")
            } else {
                gross = gross
                    .checked_add(item["fee_minor"].as_str().ok_or("missing fee")?.parse()?)
                    .ok_or("fee overflow")?;
                matched += 1
            }
        }
        let mut bytes = serde_json::to_vec(&item)?;
        bytes.push(b'\n');
        all.update(&bytes);
        output.write_all(&bytes)?;
    }
    let full_rows_sha256 = format!("{:x}", all.finalize());
    Ok(
        json!({"total_rows":total,"full_rows_sha256":full_rows_sha256,"verified_csvs":imports.len(),"verified_originals":originals.len(),"schema":"ac.zeo.opendynamics.settlement-review/v4","convention":"negative gross debit, positive included fee","rule":r,"ledger_sequence":seq.to_string(),"review_candidates":matched,"exceptions":total-matched,"candidate_fees_minor":gross.to_string(),"within_gross_cap":gross<=i128::from(r.gross_cap_minor),"authorized":false}),
    )
}
