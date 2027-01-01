// Preserve the original cell spelling when computing the Node revision identity.
use crate::{Result, hash};
#[cfg(feature = "native-contract")]
use rusqlite::{Connection, params};
use std::collections::BTreeSet;
pub struct Leg {
    pub id: String,
    pub currency: String,
    pub amount: i64,
    pub fee: Option<i64>,
    pub digest: String,
    pub state: String,
    pub date: Option<String>,
    pub description: String,
}
fn money(s: &str) -> Result<i64> {
    let unsigned = s.strip_prefix('-').unwrap_or(s);
    let (whole, part) = unsigned.split_once('.').unwrap_or((unsigned, "00"));
    if !(1..=17).contains(&whole.len())
        || !(1..=2).contains(&part.len())
        || !whole
            .bytes()
            .chain(part.bytes())
            .all(|c| c.is_ascii_digit())
    {
        return Err("invalid bank decimal".into());
    }
    let n: i64 = format!("{whole}{part:0<2}").parse()?;
    Ok(if s.starts_with('-') { -n } else { n })
}
fn rows(data: &str) -> Result<Vec<Vec<String>>> {
    let mut iter = data.chars().peekable();
    let (mut result, mut row, mut cell) = (vec![], vec![], String::new());
    let (mut quoted, mut closed) = (false, false);
    while let Some(c) = iter.next() {
        if c == '\0' {
            return Err("NUL in CSV".into());
        }
        if quoted {
            if c != '"' {
                cell.push(c)
            } else if iter.peek() == Some(&'"') {
                iter.next();
                cell.push('"')
            } else {
                quoted = false;
                closed = true
            }
            continue;
        }
        match c {
            '"' if cell.is_empty() && !closed => quoted = true,
            ',' | '\r' | '\n' => {
                if c == '\r' && iter.next() != Some('\n') {
                    return Err("invalid CSV CR".into());
                }
                row.push(std::mem::take(&mut cell));
                closed = false;
                if row.len() > 1024 {
                    return Err("too many columns".into());
                }
                if c != ',' {
                    result.push(std::mem::take(&mut row));
                    if result.len() > 5001 {
                        return Err("too many rows".into());
                    }
                }
            }
            _ if closed || c == '"' => return Err("malformed CSV quotes".into()),
            _ => cell.push(c),
        }
    }
    if quoted {
        return Err("unfinished CSV field".into());
    }
    if closed || !row.is_empty() || !cell.is_empty() {
        row.push(cell);
        result.push(row)
    }
    Ok(result)
}
pub fn parse(raw: &[u8]) -> Result<Vec<Leg>> {
    if raw.len() > 5242880 {
        return Err("CSV too large".into());
    }
    let records = rows(std::str::from_utf8(raw)?.trim_start_matches('\u{feff}'))?;
    if !(2..=5001).contains(&records.len()) {
        return Err("invalid CSV row count".into());
    }
    let header = &records[0];
    if header.iter().collect::<BTreeSet<_>>().len() != header.len() {
        return Err("duplicate column".into());
    }
    let mut keys = BTreeSet::new();
    let mut legs = vec![];
    for row in &records[1..] {
        if row.len() != header.len() {
            return Err("incorrect column count".into());
        }
        let get = |name: &str| {
            header
                .iter()
                .position(|s| s == name)
                .map(|i| row[i].as_str())
                .ok_or("missing required column")
        };
        let id = get("ID")?;
        let currency = get("Payment currency")?;
        let state = get("State")?;
        if !(1..=128).contains(&id.encode_utf16().count())
            || !matches!(currency, "GBP" | "EUR" | "MXN" | "USD" | "SGD")
            || !(1..=32).contains(&state.len())
            || !state.bytes().all(|c| c.is_ascii_uppercase() || c == b'_')
            || !keys.insert((id, currency))
        {
            return Err("invalid or duplicate bank leg".into());
        }
        let completion = get("Date completed (UTC)")?;
        let date = if completion.is_empty() && state != "COMPLETED" {
            None
        } else {
            let day = completion.get(..10).ok_or("invalid date")?;
            if !day.bytes().enumerate().all(|(i, b)| {
                if i == 4 || i == 7 {
                    b == b'-'
                } else {
                    b.is_ascii_digit()
                }
            }) {
                return Err("invalid date".into());
            }
            if completion.len() > 10 {
                let t = &completion[10..];
                if !t.starts_with(['T', ' ']) {
                    return Err("invalid time".into());
                }
                let t = t[1..].strip_suffix('Z').unwrap_or(&t[1..]);
                let (clock, fraction) = t.split_once('.').unwrap_or((t, "0"));
                if !matches!(clock.len(), 5 | 8)
                    || !clock.bytes().enumerate().all(|(i, b)| {
                        if i == 2 || i == 5 {
                            b == b':'
                        } else {
                            b.is_ascii_digit()
                        }
                    })
                    || fraction.is_empty()
                    || !fraction.bytes().all(|b| b.is_ascii_digit())
                    || (clock.len() == 5 && t.contains('.'))
                {
                    return Err("invalid time".into());
                }
            }
            Some(day.to_owned())
        };
        let mut pairs: Vec<_> = header.iter().zip(row).collect();
        pairs.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
        let fee = match get("Fee")? {
            "" => None,
            s => Some(money(s)?),
        };
        legs.push(Leg {
            id: id.into(),
            currency: currency.into(),
            state: state.into(),
            date,
            fee,
            amount: money(get("Amount")?)?,
            digest: hash(&serde_json::to_vec(&pairs)?),
            description: String::from_utf16(
                &get("Description")?
                    .encode_utf16()
                    .take(500)
                    .collect::<Vec<_>>(),
            )?,
        });
    }
    Ok(legs)
}
#[cfg(feature = "native-contract")]
pub fn import(db: &Connection, raw: &[u8]) -> Result<serde_json::Value> {
    let legs = parse(raw)?;
    let source = hash(raw);
    let mut added = 0;
    if legs
        .iter()
        .any(|l| l.fee.is_none() && !matches!(l.state.as_str(), "PENDING" | "REVERTED"))
    {
        return Err("unreported Fee".into());
    }
    db.execute("INSERT INTO bank_import SELECT 'dreamhuggers',?1,?2,strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE NOT EXISTS(SELECT 1 FROM bank_import WHERE company_id='dreamhuggers' AND sha256=?1)",params![source,raw])?;
    for leg in &legs {
        let (last,seen):(i64,Option<i64>)=db.query_row("SELECT coalesce(max(revision),0), max(CASE WHEN content_sha256=?3 THEN revision END) FROM bank_transaction WHERE company_id='dreamhuggers' AND provider='revolut-csv' AND upstream_id=?1 AND currency=?2",params![leg.id,leg.currency,leg.digest],|r|Ok((r.get(0)?,r.get(1)?)))?;
        if seen == Some(last) {
            continue;
        }
        if seen.is_some() {
            return Err("stale bank revision".into());
        }
        if let Some(day) = &leg.date
            && !db.query_row("SELECT date(?1) IS ?1", [day], |r| r.get::<_, bool>(0))?
        {
            return Err("invalid date".into());
        }
        db.execute(
            "INSERT INTO bank_transaction VALUES('dreamhuggers','revolut-csv',?,?,?,?,?,?,?,?,?,?)",
            params![
                leg.id,
                leg.currency,
                last.checked_add(1).ok_or("revision overflow")?,
                source,
                leg.digest,
                leg.state,
                leg.date,
                leg.amount,
                leg.fee.unwrap_or(0),
                leg.description
            ],
        )?;
        added += 1;
    }
    Ok(serde_json::json!({"added":added,"unchanged":legs.len()-added}))
}
