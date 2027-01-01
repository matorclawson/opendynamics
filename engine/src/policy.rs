// Experiments only. A candidate is never authorization to post.
use crate::Result;
use std::collections::{BTreeMap, BTreeSet};

fn sums(items: &[i64]) -> Vec<(i128, u32)> {
    let mut all = vec![(0, 0)];
    for (i, v) in items.iter().enumerate() {
        for j in 0..all.len() {
            let (s, m) = all[j];
            all.push((s + i128::from(*v), m | (1 << i)))
        }
    }
    all
}
// Caller partitions by company, currency, settlement window and processor.
fn unique(items: &[i64], target: i64) -> Result<u32> {
    if items.len() > 32 || target <= 0 || items.iter().any(|v| *v <= 0) {
        return Err("manual allocation required".into());
    }
    let mid = items.len() / 2;
    let mut right = BTreeMap::new();
    for (s, m) in sums(&items[mid..]) {
        right.entry(s).and_modify(|x| *x = None).or_insert(Some(m));
    }
    let mut found = None;
    for (s, m) in sums(&items[..mid]) {
        if let Some(mask) = right.get(&(i128::from(target) - s)) {
            let bits = mask.ok_or("ambiguous")?;
            if found.replace(m | (bits << mid)).is_some() {
                return Err("ambiguous".into());
            }
        }
    }
    found.ok_or("no match".into())
}
fn within_cap(rows: &[(&str, &str, i64)], currency: &str, cap: i128) -> bool {
    let mut keys = BTreeSet::new();
    !rows.is_empty()
        && rows
            .iter()
            .try_fold(0i128, |sum, &(id, c, a)| {
                if c != currency || a == 0 || id.is_empty() || !keys.insert(id) {
                    return None;
                }
                sum.checked_add(i128::from(a).abs())
            })
            .is_some_and(|n| n <= cap)
}
fn convert(amount: i64, p: i128, q: i128) -> Result<i128> {
    if p <= 0 || q <= 0 {
        return Err("invalid rate".into());
    }
    let v = i128::from(amount).checked_mul(p).ok_or("overflow")?;
    if v % q != 0 {
        return Err("rounding policy required".into());
    }
    Ok(v / q)
}
#[test]
fn allocation_and_exposure() {
    assert_eq!(unique(&[4, 6, 9], 10).unwrap(), 3);
    for items in [
        vec![4, 6, 10],
        vec![10, 10],
        vec![3, 10, 10],
        vec![1; 33],
        vec![0, 10],
        vec![9],
    ] {
        assert!(unique(&items, 10).is_err())
    }
    assert!(within_cap(&[("1", "GBP", 100)], "GBP", 100));
    for tail in [("2", "GBP", -1), ("1", "GBP", 1), ("2", "USD", 1)] {
        assert!(!within_cap(&[("1", "GBP", 100), tail], "GBP", 100))
    }
}
#[test]
fn settlement() {
    let accrual = convert(10000, 78, 100).unwrap();
    let paid = convert(10000, 80, 100).unwrap();
    let loss = paid - accrual;
    assert_eq!(loss, 200);
    // Commodity legs and functional values, debit positive.
    let legs = [
        ("USD", 10000, accrual),
        ("USD", -10000, -accrual),
        ("GBP", accrual, accrual),
        ("GBP", -paid, -paid),
        ("GBP", loss, loss),
    ];
    for c in ["GBP", "USD"] {
        assert_eq!(
            legs.iter().filter(|l| l.0 == c).map(|l| l.1).sum::<i128>(),
            0
        )
    }
    assert_eq!(legs.iter().map(|l| l.2).sum::<i128>(), 0);
    assert!(convert(1, 1, 3).is_err() && convert(2, i128::MAX, 1).is_err());
}
#[test]
fn infix_and_approved_alias() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE VIRTUAL TABLE ids USING fts5(compact,tokenize='trigram'); INSERT INTO ids VALUES('0091inv20268841rev2'); CREATE TABLE alias(company TEXT,descriptor TEXT,supplier TEXT,PRIMARY KEY(company,descriptor));INSERT INTO alias VALUES('a','EXAMPLE CLOUD','v1');").unwrap();
    for s in ["8841", "INV-2026-88"] {
        let compact = s.replace('-', "").to_ascii_lowercase();
        assert!(
            db.prepare("SELECT 1 FROM ids WHERE ids MATCH ?")
                .unwrap()
                .exists([compact])
                .unwrap()
        )
    }
    for c in ["a", "b"] {
        assert_eq!(
            db.prepare("SELECT 1 FROM alias WHERE company=? AND descriptor='EXAMPLE CLOUD'")
                .unwrap()
                .exists([c])
                .unwrap(),
            c == "a"
        )
    }
}
