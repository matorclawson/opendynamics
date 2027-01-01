use crate::{Result, backup, hash, zip::Archive};
use rusqlite::{Connection, Row};
use serde::Serialize;
use std::io::{BufWriter, Seek, Write};
type Csv = BufWriter<std::fs::File>;
fn csv(dir: &Path, header: &str) -> Result<Csv> {
    let mut spool = BufWriter::new(tempfile::tempfile_in(dir)?);
    spool.write_all(header.as_bytes())?;
    Ok(spool)
}
fn reader(mut csv: Csv) -> Result<std::fs::File> {
    csv.flush()?;
    let mut file = csv.into_inner()?;
    file.rewind()?;
    Ok(file)
}
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::Path,
};
type Totals = BTreeMap<(String, String), i128>;
fn money(x: i128) -> String {
    let a = x.unsigned_abs();
    format!("{}{}.{:02}", if x < 0 { "-" } else { "" }, a / 100, a % 100)
}
fn row(file: &mut impl Write, values: &[&str], amount: Option<usize>) -> Result<()> {
    let mut out = String::new();
    for (i, s) in values.iter().enumerate() {
        if i != 0 {
            out.push(',')
        }
        out.push('"');
        if Some(i) != amount && s.starts_with(['=', '+', '-', '@', '\t', '\r']) {
            out.push('\'')
        }
        out.push_str(&s.replace('"', "\"\""));
        out.push('"');
    }
    out.push_str("\r\n");
    file.write_all(out.as_bytes())?;
    Ok(())
}
fn text(r: &Row, i: usize) -> rusqlite::Result<String> {
    r.get(i)
}
fn num(r: &Row, i: usize) -> rusqlite::Result<i128> {
    Ok(r.get::<_, i64>(i)? as i128)
}
#[derive(Default)]
struct Account {
    name: String,
    kind: String,
    net: i128,
    opening: i128,
}
#[derive(Serialize)]
struct FileInfo {
    name: String,
    bytes: usize,
    sha256: String,
}
#[derive(Serialize)]
struct Manifest<'a> {
    from: &'a str,
    to: &'a str,
    files: Vec<FileInfo>,
}
fn valid(db: &Connection, d: &str) -> Result<bool> {
    Ok(d.len() == 10 && db.query_row("SELECT date(?1) IS ?1", [d], |r| r.get::<_, bool>(0))?)
}
pub fn build(db: &Connection, dir: &Path, from: &str, to: &str) -> Result<std::fs::File> {
    if !valid(db, from)? || !valid(db, to)? || from > to || to < "0001-01-01" {
        return Err("invalid period".into());
    }
    let company = "dreamhuggers";
    let readme = include_str!("pack-readme.txt")
        .replace("${from}", from)
        .replace("${to}", to)
        .replace("\r\n", "\n")
        .replace('\n', "\r\n");
    let mut archive = Archive::new(dir)?;
    let mut manifest = Manifest {
        from,
        to,
        files: vec![],
    };
    let mut add = |name: &str, data: &[u8]| -> Result<()> {
        archive.add(name, data)?;
        manifest.files.push(FileInfo {
            name: name.into(),
            bytes: data.len(),
            sha256: hash(data),
        });
        Ok(())
    };
    add("README.txt", readme.as_bytes())?;
    let mut accounts = BTreeMap::new();
    let mut costs = Totals::new();
    let mut needed = HashSet::new();
    let mut emit = |name: &str,
                    header: &str,
                    write: &mut dyn FnMut(&mut BufWriter<&mut dyn Write>) -> Result<()>|
     -> Result<()> {
        let (bytes, sha256) = archive.write_entry(name, |entry| {
            let mut out = BufWriter::with_capacity(65536, entry);
            out.write_all(header.as_bytes())?;
            write(&mut out)?;
            out.flush()?;
            Ok(())
        })?;
        manifest.files.push(FileInfo {
            name: name.into(),
            bytes,
            sha256,
        });
        Ok(())
    };
    emit(
        "ledger.csv",
        "date,seq,entry,currency,account_code,account_name,debit,credit,vendor_key,invoice_number_key,original_sha256\r\n",
        &mut |ledger| {
            let mut query = db.prepare(include_str!("../sql/ledger.sql"))?;
            let mut rows = query.query([company, "0001-01-01", to])?;
            while let Some(r) = rows.next()? {
                let date = text(r, 0)?;
                let currency = text(r, 3)?;
                let code = text(r, 4)?;
                let a = accounts
                    .entry((currency.clone(), code.clone()))
                    .or_insert(Account {
                        name: text(r, 5)?,
                        kind: text(r, 6)?,
                        ..Default::default()
                    });
                let (dr, cr) = (num(r, 7)?, num(r, 8)?);
                if date.as_str() >= from {
                    let seq = num(r, 1)?.to_string();
                    let id = text(r, 2)?;
                    let sha = r.get::<_, Option<String>>(11)?.unwrap_or_default();
                    row(
                        ledger,
                        &[
                            &date,
                            &seq,
                            &id,
                            &currency,
                            &code,
                            &a.name,
                            &money(dr),
                            &money(cr),
                            &r.get::<_, Option<String>>(9)?.unwrap_or_default(),
                            &r.get::<_, Option<String>>(10)?.unwrap_or_default(),
                            &sha,
                        ],
                        None,
                    )?;
                    if !sha.is_empty() {
                        needed.insert(sha);
                    }
                    if a.kind == "expense" {
                        *costs
                            .entry((currency, format!("{code} {}", a.name)))
                            .or_default() += dr - cr
                    }
                } else {
                    a.opening += dr - cr;
                }
                a.net += dr - cr;
            }
            Ok(())
        },
    )?;
    emit(
        "trial-balance.csv",
        "currency,account_code,account_name,net_debit_as_of_end\r\n",
        &mut |trial| {
            for ((currency, code), a) in &accounts {
                row(trial, &[currency, code, &a.name, &money(a.net)], Some(3))?
            }
            Ok(())
        },
    )?;
    emit(
        "balance-sheet.csv",
        "currency,section,account_code,account_name,amount_as_of_end\r\n",
        &mut |sheet| {
            let mut groups: BTreeMap<&str, Vec<(&str, &Account)>> = BTreeMap::new();
            for ((currency, code), a) in &accounts {
                groups.entry(currency).or_default().push((code, a));
            }
            for (c, group) in groups {
                let mut rhs = 0;
                for kind in ["asset", "liability", "equity"] {
                    let mut total = 0;
                    for &(code, a) in &group {
                        if a.kind == kind {
                            let value = if kind == "asset" { a.net } else { -a.net };
                            total += value;
                            row(sheet, &[c, kind, code, &a.name, &money(value)], Some(4))?;
                        }
                    }
                    if kind == "asset" {
                        row(sheet, &[c, "total_assets", "", "", &money(total)], Some(4))?
                    } else {
                        rhs += total
                    }
                }
                let result: i128 = group
                    .iter()
                    .filter(|(_, a)| matches!(a.kind.as_str(), "expense" | "revenue"))
                    .map(|(_, a)| -a.net)
                    .sum();
                row(
                    sheet,
                    &[c, "equity", "", "Result to date", &money(result)],
                    Some(4),
                )?;
                row(
                    sheet,
                    &[
                        c,
                        "total_liabilities_and_equity",
                        "",
                        "",
                        &money(rhs + result),
                    ],
                    Some(4),
                )?;
            }
            Ok(())
        },
    )?;
    // Merge the period-only cursor with every bucket, including dormant accounts.
    emit(
        "general-ledger.csv",
        "currency,account_code,account_name,date,seq,entry,debit,credit,net_debit_balance\r\n",
        &mut |general| {
            let mut q = db.prepare(include_str!("../sql/general.sql"))?;
            let mut rows = q.query([company, from, to])?;
            let mut next = rows.next()?;
            for ((currency, code), a) in &accounts {
                let mut running = a.opening;
                row(
                    general,
                    &[
                        currency,
                        code,
                        &a.name,
                        from,
                        "",
                        "Brought forward",
                        "",
                        "",
                        &money(running),
                    ],
                    Some(8),
                )?;
                while let Some(r) = next {
                    if r.get_ref(0)?.as_str()? != currency || r.get_ref(1)?.as_str()? != code {
                        break;
                    }
                    let (dr, cr) = (num(r, 5)?, num(r, 6)?);
                    running += dr - cr;
                    row(
                        general,
                        &[
                            currency,
                            code,
                            &a.name,
                            &text(r, 2)?,
                            &num(r, 3)?.to_string(),
                            &text(r, 4)?,
                            &money(dr),
                            &money(cr),
                            &money(running),
                        ],
                        Some(8),
                    )?;
                    next = rows.next()?;
                }
                if running != a.net {
                    return Err("general ledger total mismatch".into());
                }
            }
            if next.is_some() {
                return Err("unexpected account in export".into());
            }
            Ok(())
        },
    )?;
    // Reconciliation produces issues before its final expense totals are known.
    let (issues, outflows, docs) = reconcile(dir, db, company, from, to)?;
    emit(
        "expense-report.csv",
        "source,currency,category,total\r\n",
        &mut |expense| {
            for (source, totals) in [("ledger", &costs), ("bank_outflow", &outflows)] {
                for ((c, label), net) in totals {
                    row(expense, &[source, c, label, &money(*net)], Some(3))?
                }
            }
            Ok(())
        },
    )?;
    let (bytes, sha256) = archive.stream("unresolved.csv", reader(issues)?)?;
    manifest.files.push(FileInfo {
        name: "unresolved.csv".into(),
        bytes,
        sha256,
    });
    for (sha, media) in docs {
        if !needed.remove(&sha) {
            continue;
        }
        let ext = match media.as_str() {
            "application/pdf" => "pdf",
            "image/jpeg" => "jpg",
            "image/png" => "png",
            _ => return Err("invalid media type".into()),
        };
        let name = format!("originals/{sha}.{ext}");
        let (bytes, sha256) = archive.stream(&name, backup::open_original(dir, &sha)?)?;
        if sha256 != sha || bytes > 8388608 {
            return Err("damaged original".into());
        }
        manifest.files.push(FileInfo {
            name,
            bytes,
            sha256,
        });
    }
    if !needed.is_empty() {
        return Err("missing original".into());
    }
    let mut json = serde_json::to_vec_pretty(&manifest)?;
    json.push(b'\n');
    archive.add("manifest.json", &json)?;
    archive.finish()
}
type Key = (String, String);
struct Use {
    key: Key,
    revision: i64,
    date: String,
    remaining: Option<(String, i128)>,
}
struct Bank {
    rev: i64,
    detail: String,
    inside: bool,
}
fn reconcile(
    dir: &Path,
    db: &Connection,
    c: &str,
    from: &str,
    to: &str,
) -> Result<(Csv, Totals, Vec<Key>)> {
    let mut issues = csv(dir, "kind,reference,detail\r\n")?;
    let mut issue =
        |kind: &str, id: &str, detail: &str| row(&mut issues, &[kind, id, detail], None);
    let mut paid = HashSet::new();
    let mut uses = vec![];
    for (index, sql) in [
        include_str!("../sql/matches.sql"),
        include_str!("../sql/opening.sql"),
        include_str!("../sql/advances.sql"),
    ]
    .iter()
    .enumerate()
    {
        let mut q = db.prepare(sql)?;
        let mut rows = if index == 2 {
            q.query([c, to])?
        } else {
            q.query([c, to, to])?
        };
        while let Some(r) = rows.next()? {
            if index == 0 {
                paid.insert(text(r, 0)?);
            }
            let i = usize::from(index == 0);
            let j = if index == 1 { 2 } else { 3 };
            uses.push(Use {
                key: (text(r, i)?, text(r, i + 1)?),
                revision: r.get(j)?,
                date: text(r, j + 1)?,
                remaining: if index == 2 {
                    Some((text(r, 2)?, num(r, 5)?))
                } else {
                    None
                },
            });
        }
    }
    let open = db
        .prepare(include_str!("../sql/open.sql"))?
        .query_map([c, to, to], |r| text(r, 0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let cleared = db
        .prepare(include_str!("../sql/cleared.sql"))?
        .query_map([c, to], |r| text(r, 0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let mut docs = vec![];
    let mut unpaid = vec![];
    let mut q=db.prepare("SELECT id,sha256,media_type,NOT EXISTS(SELECT 1 FROM expense_link WHERE company_id=?1 AND document_id=d.id) AND NOT EXISTS(SELECT 1 FROM active_credit_note WHERE company_id=?1 AND document_id=d.id) FROM document d WHERE company_id=?1 ORDER BY sha256")?;
    let mut rows = q.query([c])?;
    while let Some(r) = rows.next()? {
        let id = text(r, 0)?;
        let sha = text(r, 1)?;
        if r.get::<_, bool>(3)? {
            issue("document_not_posted", &id, &sha)?
        }
        if open.contains(&id) && !paid.contains(&id) && !cleared.contains(&id) {
            unpaid.push((id, sha.clone()))
        }
        docs.push((sha, text(r, 2)?));
    }
    for (id, sha) in unpaid {
        issue("invoice_without_payment", &id, &sha)?
    }
    let mut q = db.prepare(include_str!("../sql/early.sql"))?;
    let mut rows = q.query([c, to, to])?;
    while let Some(r) = rows.next()? {
        issue("payment_before_invoice", &text(r, 0)?, &text(r, 1)?)?
    }
    let used: HashSet<_> = uses.iter().map(|u| &u.key).collect();
    let names = db
        .prepare("SELECT id,code||' '||name FROM account WHERE company_id=?")?
        .query_map([c], |r| Ok((text(r, 0)?, text(r, 1)?)))?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let inside = |d: &str| from <= d && d <= to;
    let mut outflows = Totals::new();
    let mut bank = HashMap::new();
    // The frozen schema stored an unreported fee as zero. Inspect the
    // original once per import, retaining explicit zero digests.
    let mut inspected = HashSet::new();
    let mut explicit = HashSet::new();
    let mut q = db.prepare(include_str!("../sql/bank.sql"))?;
    let mut rows = q.query([c])?;
    while let Some(r) = rows.next()? {
        let key = (text(r, 0)?, text(r, 1)?);
        let state = text(r, 2)?;
        let date: Option<String> = r.get(3)?;
        let amount = num(r, 4)?;
        let category: Option<String> = r.get(8)?;
        if state == "COMPLETED" && date.as_deref().is_some_and(inside) && amount < 0 {
            let label = match &category {
                Some(id) => names.get(id).ok_or("unknown category")?.clone(),
                None => "Uncategorized".into(),
            };
            *outflows.entry((key.1.clone(), label)).or_default() -= amount;
        }
        let fee = num(r, 5)?;
        let mut fee_text = money(fee);
        if fee == 0 {
            let import = text(r, 10)?;
            if inspected.insert(import.clone()) {
                let raw: Vec<u8> = db.query_row(
                    "SELECT source FROM bank_import WHERE company_id=? AND sha256=?",
                    [c, &import],
                    |x| x.get(0),
                )?;
                if hash(&raw) != import {
                    return Err("damaged source CSV".into());
                }
                for leg in crate::revolut::parse(&raw)? {
                    if leg.fee == Some(0) {
                        explicit.insert((import.clone(), leg.digest));
                    }
                }
            }
            if !explicit.contains(&(import, text(r, 11)?)) {
                fee_text = "unreported".into()
            }
        }
        let detail = format!(
            "{} {state} {} {} fee {} category {}",
            date.as_deref().unwrap_or("undated"),
            key.1,
            money(amount),
            fee_text,
            category.as_deref().unwrap_or("none")
        );
        let relevant = date.as_deref().is_none_or(inside);
        if used.contains(&key) {
            bank.insert(
                key,
                Bank {
                    rev: r.get(7)?,
                    detail,
                    inside: relevant,
                },
            );
        } else if relevant {
            issue("bank_unreconciled", &key.0, &detail)?
        }
    }
    for u in &uses {
        let t = bank.get(&u.key).ok_or("missing bank row")?;
        if u.revision != t.rev && (t.inside || inside(&u.date)) {
            issue(
                if u.remaining.is_some() {
                    "bank_changed_after_advance"
                } else {
                    "bank_changed_after_match"
                },
                &u.key.0,
                &t.detail,
            )?
        }
    }
    for u in uses {
        if let Some((vendor, left)) = u.remaining
            && left > 0
        {
            issue(
                "advance_unapplied",
                &u.key.0,
                &format!("{vendor} {} {}", u.key.1, money(left)),
            )?
        }
    }
    Ok((issues, outflows, docs))
}
