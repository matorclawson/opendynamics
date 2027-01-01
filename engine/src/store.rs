use crate::{Result, hash, migrations::MIGRATIONS};
use rusqlite::{Connection, TransactionBehavior, params};
use std::fmt::Write;
const META: &str = "CREATE TABLE schema_migration (seq INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL) STRICT";
const ID: i64 = 0x4f445943;
pub fn fingerprint(db: &Connection) -> Result<String> {
    let mut q=db.prepare(r"SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\_%' ESCAPE '\' AND sql IS NOT NULL ORDER BY type COLLATE BINARY,name COLLATE BINARY")?;
    let rows = q
        .query_map([], |r| {
            Ok([r.get::<_, String>(0)?, r.get(1)?, r.get(2)?, r.get(3)?])
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut encoded = String::new();
    for c in serde_json::to_string(&rows)?.encode_utf16() {
        if c >= 127 {
            write!(encoded, "\\u{c:04x}")?
        } else {
            encoded.push(c as u8 as char)
        }
    }
    Ok(hash(encoded.as_bytes()))
}
pub(crate) fn expected() -> Result<Vec<String>> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(META)?;
    let mut fingerprints = vec![fingerprint(&db)?];
    for &(name, sql, sha) in MIGRATIONS {
        if hash(sql.as_bytes()) != sha {
            return Err(format!("changed migration {name}").into());
        }
        db.execute_batch(sql)?;
        fingerprints.push(fingerprint(&db)?);
    }
    Ok(fingerprints)
}
fn number(db: &Connection, query: &str) -> Result<i64> {
    Ok(db.query_row(query, [], |r| r.get(0))?)
}
fn prefix(db: &Connection, initialize: bool) -> Result<usize> {
    let id = number(db, "PRAGMA application_id")?;
    if id == 0 && initialize {
        if number(db, "SELECT count(*) FROM sqlite_schema")? != 0 {
            return Err("refusing to migrate an unrecognized non-empty database".into());
        }
        db.pragma_update(None, "application_id", ID)?;
        db.execute_batch(META)?;
    } else if id != ID {
        return Err("database application_id is not OpenDynamics".into());
    }
    if number(
        db,
        "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name='schema_migration'",
    )? != 1
    {
        return Err("identified database is missing migration metadata".into());
    }
    let mut stmt = db.prepare("SELECT seq,name,sha256 FROM schema_migration ORDER BY seq")?;
    let mut rows = stmt.query([])?;
    let mut n = 0;
    while let Some(r) = rows.next()? {
        let Some(&(name, _, sha)) = MIGRATIONS.get(n) else {
            return Err("database has migrations unknown to this build".into());
        };
        let seq: i64 = r.get(0)?;
        let applied: String = r.get(1)?;
        if seq != n as i64 + 1 {
            return Err(format!(
                "migration history ordinal mismatch: seq {seq}, expected {}",
                n + 1
            )
            .into());
        }
        if name != applied {
            return Err(format!(
                "migration history mismatch at {n}: applied {applied}, expected {name}"
            )
            .into());
        }
        if sha != r.get::<_, String>(2)? {
            return Err(format!("migration {name} changed after being applied").into());
        }
        n += 1
    }
    if !initialize && n == 0 {
        return Err("empty migration history".into());
    }
    Ok(n)
}
fn integrity(db: &Connection) -> Result<()> {
    if db.prepare("PRAGMA foreign_key_check")?.exists([])? {
        return Err("foreign_key_check failed".into());
    }
    let checks = db
        .prepare("PRAGMA integrity_check")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if checks != ["ok"] {
        return Err("integrity_check failed".into());
    }
    Ok(())
}
pub fn check(db: &Connection) -> Result<String> {
    let n = prefix(db, false)?;
    if n != MIGRATIONS.len() {
        return Err("requires current schema".into());
    }
    let actual = fingerprint(db)?;
    if actual != expected()?[n] {
        return Err("actual schema does not match the recorded migration history".into());
    }
    integrity(db)?;
    Ok(actual)
}
pub fn migrate(db: &mut Connection, initialize: bool) -> Result<String> {
    let expected = expected()?;
    if number(db, "PRAGMA foreign_keys")? != 1 {
        return Err("foreign_keys must be ON for the supplied connection".into());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let n = prefix(&tx, initialize)?;
    if fingerprint(&tx)? != expected[n] {
        return Err("actual schema does not match the recorded migration history".into());
    }
    for (i, &(name, sql, sha)) in MIGRATIONS.iter().enumerate().skip(n) {
        tx.execute_batch(sql)?;
        tx.execute(
            "INSERT INTO schema_migration VALUES (?,?,?)",
            params![i as i64 + 1, name, sha],
        )?;
    }
    let current = fingerprint(&tx)?;
    if current != expected[MIGRATIONS.len()] {
        return Err("post-migration schema does not match expected fingerprint".into());
    }
    integrity(&tx)?;
    tx.commit()?;
    Ok(current)
}
