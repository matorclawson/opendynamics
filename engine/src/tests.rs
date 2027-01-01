use super::*;
fn fixture() -> Connection {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    store::migrate(&mut db, true).unwrap();
    db.execute_batch("INSERT INTO company VALUES ('dreamhuggers','SGD');
 INSERT INTO account VALUES ('dreamhuggers','software','6100','Software & cloud','expense'),('dreamhuggers','payables','2000','Accounts payable','liability');
 INSERT INTO document VALUES('dreamhuggers','d',printf('%064d',1),'application/pdf',5,'now');
 INSERT INTO expense_extraction VALUES('dreamhuggers','d',1,'{}','now');
 INSERT INTO expense_review VALUES('dreamhuggers','d',1,1,'local-owner','now','vendor','number','2026-01-01','EUR',9223372036854775807,'software','payables');").unwrap();
    db
}
#[test]
fn stale_retry_atomicity() {
    let mut db = fixture();
    let c = "dreamhuggers";
    assert_eq!(
        posting::post(&mut db, c, "d", 2, "x")
            .unwrap_err()
            .to_string(),
        "review changed or missing; reload and confirm again"
    );
    db.execute_batch("CREATE TEMP TRIGGER fail BEFORE INSERT ON journal_entry BEGIN SELECT raise(ABORT,'forced refusal'); END;").unwrap();
    assert_eq!(
        posting::post(&mut db, c, "d", 1, "x")
            .unwrap_err()
            .to_string(),
        "forced refusal"
    );
    for table in ["journal_line", "expense_link", "journal_entry"] {
        assert_eq!(
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    db.execute_batch("DROP TRIGGER temp.fail").unwrap();
    posting::post(&mut db, c, "d", 1, "x").unwrap();
    assert_eq!(
        posting::post(&mut db, c, "d", 1, "y")
            .unwrap_err()
            .to_string(),
        "document is already posted"
    );
    assert_eq!(
        db.query_row("SELECT debit FROM journal_line WHERE line_no=1", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap(),
        i64::MAX
    );
    store::check(&db).unwrap();
}
#[test]
fn money_bounds() {
    for c in ["SGD", "EUR", "GBP", "USD", "MXN"] {
        assert_eq!(
            posting::parse_amount("92233720368547758.07", c).unwrap(),
            i64::MAX
        );
        assert_eq!(posting::parse_amount("01.1", c).unwrap(), 110);
        for s in [
            "0",
            "1.",
            "+1",
            "1.001",
            "1e2",
            "1\n",
            "92233720368547758.08",
            "000000000000000001",
        ] {
            assert!(posting::parse_amount(s, c).is_err())
        }
    }
    assert!(posting::parse_amount("1", "JPY").is_err());
}
#[test]
fn messages() {
    let db = fixture();
    let cases: Vec<(String, String)> =
        serde_json::from_str(include_str!("../golden/refusals.json")).unwrap();
    for (sql, msg) in cases {
        db.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert_eq!(db.execute_batch(&sql).unwrap_err().to_string(), msg);
        db.execute_batch("ROLLBACK").unwrap();
    }
}
#[test]
fn unicode_schema() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE \"雪😀\" (\"ñ\" TEXT)")
        .unwrap();
    assert_eq!(
        store::fingerprint(&db).unwrap(),
        include_str!("../golden/unicode.txt").trim()
    );
}

#[test]
fn node_prefixes() {
    let expected: Vec<String> =
        serde_json::from_str(include_str!("../golden/prefixes.json")).unwrap();
    assert_eq!(store::expected().unwrap()[1..], expected);
}

#[test]
fn failed_forward_upgrade_rolls_back_ddl_and_history() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA application_id=0x4f445943; CREATE TABLE schema_migration (seq INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL) STRICT").unwrap();
    for (i, &(name, sql, sha)) in migrations::MIGRATIONS.iter().take(3).enumerate() {
        db.execute_batch(sql).unwrap();
        db.execute(
            "INSERT INTO schema_migration VALUES(?,?,?)",
            rusqlite::params![i as i64 + 1, name, sha],
        )
        .unwrap();
    }
    db.execute_batch("INSERT INTO company VALUES('a'||char(0)||'b','SGD')")
        .unwrap();
    let before = store::fingerprint(&db).unwrap();
    assert!(store::migrate(&mut db, false).is_err());
    assert!(db.is_autocommit());
    assert_eq!(store::fingerprint(&db).unwrap(), before);
    assert_eq!(
        db.query_row("SELECT count(*) FROM schema_migration", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        3
    );
}

#[test]
fn grouped_refusals_and_outer_failure() {
    use posting::LedgerCommitter;
    let mut db = fixture();
    let c = "dreamhuggers";
    db.execute_batch("CREATE TEMP TRIGGER fail BEFORE INSERT ON journal_entry WHEN NEW.id='bad' BEGIN SELECT raise(ABORT,'forced refusal'); END;").unwrap();
    let replies = db
        .commit_group(
            c,
            &[
                ("d", 1, "bad"),
                ("d", 2, "stale"),
                ("d", 1, "ok"),
                ("d", 1, "duplicate"),
            ],
        )
        .unwrap();
    assert_eq!(replies[0], Err("forced refusal".into()));
    assert!(replies[1].is_err() && replies[2].is_ok() && replies[3].is_err());
    assert_eq!(
        db.query_row("SELECT seq FROM journal_entry WHERE id='ok'", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    store::check(&db).unwrap();
    let mut db = fixture();
    db.execute_batch("CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(ref INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER late AFTER INSERT ON journal_entry BEGIN INSERT INTO child VALUES(1); END;").unwrap();
    assert!(db.commit_group(c, &[("d", 1, "fail")]).is_err());
    assert_eq!(
        db.query_row("SELECT count(*) FROM journal_line", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

// Projection prototype. Every version is immutable. Select by journal sequence
// so a later backdate cannot silently rewrite an earlier close.
#[test]
fn backdated_period_deltas() {
    use std::collections::BTreeMap;
    type Key = (&'static str, &'static str, &'static str, &'static str);
    let mut buckets: BTreeMap<Key, Vec<(u64, i128)>> = BTreeMap::new();
    let lines = [
        (1, "2026-01-01", "a", "bank", "GBP", 100i128),
        (2, "2026-02-03", "a", "bank", "GBP", 30),
        (3, "2026-02-04", "b", "bank", "USD", 1000),
        (4, "2026-03-01", "a", "bank", "GBP", -10),
        (5, "2026-01-10", "a", "bank", "GBP", -5),
    ];
    for (seq, date, company, account, currency, amount) in lines {
        let versions = buckets
            .entry((company, account, currency, &date[..7]))
            .or_default();
        let delta = versions.last().map_or(0, |x| x.1) + amount;
        versions.push((seq, delta));
    }
    assert_eq!(buckets[&("a", "bank", "GBP", "2026-02")].len(), 1);
    for date in ["2026-01-05", "2026-02-01", "2026-03-31", "2026-04-01"] {
        for watermark in 0..=5 {
            let month = &date[..7];
            let history: i128 = buckets
                .iter()
                .filter(|((c, a, u, m), _)| (*c, *a, *u) == ("a", "bank", "GBP") && *m < month)
                .filter_map(|(_, versions)| {
                    versions
                        .iter()
                        .rev()
                        .find(|x| x.0 <= watermark)
                        .map(|x| x.1)
                })
                .sum();
            let full = |tail: bool| {
                lines
                    .iter()
                    .filter(|(s, d, c, a, u, _)| {
                        *s <= watermark
                            && *d <= date
                            && (*c, *a, *u) == ("a", "bank", "GBP")
                            && (!tail || &d[..7] == month)
                    })
                    .map(|x| x.5)
                    .sum::<i128>()
            };
            assert_eq!(history + full(true), full(false));
        }
    }
}

// Laboratory only. Exercise the transaction boundary with simulated effects,
// with no credential path or authority to change an accounting database.
#[test]
fn resumable_review_drain() -> Result<()> {
    fn drain(db: &mut Connection, batch: &str, interrupt: bool) -> Result<usize> {
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut q=tx.prepare("SELECT i.id,i.observed FROM item i JOIN approval a ON a.digest=i.batch WHERE i.batch=? AND i.outcome IS NULL ORDER BY i.id LIMIT 64")?;
        let ids = q
            .query_map([batch], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(q);
        for &(id, seen) in &ids {
            tx.execute_batch("SAVEPOINT one_item")?;
            let applied = tx.execute(
                "INSERT INTO simulated SELECT ?,id FROM live WHERE id=? AND version=?",
                rusqlite::params![batch, id, seen],
            )?;
            if applied == 0 {
                tx.execute_batch("ROLLBACK TO one_item")?
            }
            let outcome = if applied == 1 { "done" } else { "drift" };
            tx.execute(
                "UPDATE item SET outcome=? WHERE batch=? AND id=?",
                rusqlite::params![outcome, batch, id],
            )?;
            tx.execute_batch("RELEASE one_item")?;
            if interrupt {
                return Err("injected stop".into());
            }
        }
        tx.commit()?;
        Ok(ids.len())
    }
    let dir = tempfile::tempdir()?;
    let p = dir.path().join("review.sqlite");
    let mut db = Connection::open(&p)?;
    db.execute_batch(
        "CREATE TABLE approval(digest TEXT PRIMARY KEY);
       CREATE TABLE item(batch TEXT,id INTEGER,observed INTEGER,outcome TEXT,PRIMARY KEY(batch,id));
       CREATE TABLE live(id INTEGER PRIMARY KEY,version INTEGER);
       CREATE TABLE simulated(batch TEXT,id INTEGER,PRIMARY KEY(batch,id));
       WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<130)
       INSERT INTO live SELECT i,1 FROM n;
       INSERT INTO item SELECT 'fixture',id,version,NULL FROM live;",
    )?;
    assert_eq!(drain(&mut db, "fixture", false)?, 0);
    db.execute_batch("INSERT INTO approval VALUES('fixture')")?;
    assert_eq!(drain(&mut db, "fixture", false)?, 64);
    db.execute_batch("UPDATE live SET version=2 WHERE id=90")?;
    assert!(drain(&mut db, "fixture", true).is_err());
    drop(db);
    let mut db = Connection::open(&p)?;
    for n in [64, 2, 0] {
        assert_eq!(drain(&mut db, "fixture", false)?, n)
    }
    assert_eq!(
        db.query_row("SELECT count(*) FROM simulated", [], |r| r.get::<_, i64>(0))?,
        129
    );
    assert_eq!(
        db.query_row("SELECT outcome FROM item WHERE id=90", [], |r| r
            .get::<_, String>(0))?,
        "drift"
    );
    Ok(())
}
