// Only invoked on throwaway synthetic books. Store no amounts, names or originals.
use dostoevsky_memory as mem;
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::path::Path;
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().collect();
    let db = Connection::open_with_flags(&args[1], OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let dir = Path::new(&args[2]);
    let mut stmt = db.prepare(
        "SELECT seq,id,reverses_id FROM journal_entry WHERE company_id='dreamhuggers' ORDER BY seq",
    )?;
    let mut rows = stmt.query([])?;
    let mut expected = vec![];
    while let Some(row) = rows.next()? {
        let seq = u64::try_from(row.get::<_, i64>(0)?)?;
        let bytes = serde_json::to_vec(&(
            seq,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))?;
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let id = format!("od/journal/{seq}/v1/{hash}");
        expected.push((id, hash, bytes, seq));
    }
    assert!(expected.len() > 2);
    let mut snapshots = vec![];
    for (path, count) in [
        (dir, 2),
        (dir, expected.len()),
        (dir, expected.len()),
        (&dir.with_extension("rebuilt"), expected.len()),
    ] {
        let node = mem::open(path)?;
        for (id, hash, bytes, seq) in expected.iter().take(count) {
            mem::PreparedPut::from_bytes(id, hash, bytes, *seq, "books/journal")?.publish(&node)?;
        }
        node.close()?;
        drop(node);
        let node = mem::open_existing(path)?.ok_or("missing store")?;
        assert_eq!(mem::ids(&node, "od/journal")?.len(), count);
        for (id, _, bytes, seq) in expected.iter().take(count) {
            assert_eq!(
                &mem::get(&node, &format!("{id}/{seq}"))?
                    .ok_or("missing event")?
                    .1,
                bytes
            );
        }
        snapshots.push(mem::snapshot(&node)?);
        node.close()?;
    }
    assert_eq!(snapshots[1], snapshots[2]);
    assert_eq!(snapshots[1], snapshots[3]);
    println!(
        "Dostoevsky {} journal headers: prefix, reopen, repeat, rebuild passed",
        expected.len()
    );
    Ok(())
}
