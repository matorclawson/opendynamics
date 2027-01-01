use crate::{Result, hash, read_db, store};
use rusqlite::{Connection, backup::Backup};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, DirBuilder, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::Path,
};

#[derive(Serialize, Deserialize)]
pub struct Manifest {
    database: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    operations: Option<String>,
    pub originals: Vec<String>,
}
fn regular(p: &Path) -> Result<()> {
    if !p.symlink_metadata()?.is_file() {
        return Err("expected a regular file".into());
    }
    Ok(())
}
fn digest(path: &Path) -> Result<String> {
    regular(path)?;
    let mut sha = <sha2::Sha256 as sha2::Digest>::new();
    std::io::copy(&mut File::open(path)?, &mut sha)?;
    Ok(format!("{:x}", sha2::Digest::finalize(sha)))
}
pub fn open_original(dir: &Path, sha: &str) -> Result<File> {
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid original digest".into());
    }
    let folder = dir.join("objects");
    if !folder.symlink_metadata()?.is_dir() {
        return Err("unsafe objects directory".into());
    }
    let p = folder.join(sha);
    regular(&p)?;
    Ok(OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(p)?)
}
pub fn original(dir: &Path, sha: &str) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    open_original(dir, sha)?
        .take(8 * 1024 * 1024 + 1)
        .read_to_end(&mut data)?;
    if data.len() > 8 * 1024 * 1024 || hash(&data) != sha {
        return Err("damaged original".into());
    }
    Ok(data)
}
fn originals(db: &Connection) -> Result<Vec<String>> {
    Ok(db
        .prepare("SELECT DISTINCT sha256 FROM document ORDER BY sha256")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}
fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}
pub fn verify(dir: &Path) -> Result<Manifest> {
    let p = dir.join("manifest.json");
    regular(&p)?;
    let m: Manifest = serde_json::from_slice(&fs::read(p)?)?;
    let ops = dir.join("operations.sqlite");
    if let Some(expected) = &m.operations {
        if digest(&ops)? != *expected {
            return Err("damaged agent receipts".into());
        }
        let op = Connection::open_with_flags(
            &ops,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        if op.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok" {
            return Err("invalid operations".into());
        }
    } else if ops.try_exists()? {
        return Err("unlisted operations".into());
    }
    let dbfile = dir.join("books.sqlite");
    if digest(&dbfile)? != m.database {
        return Err("database does not match the manifest".into());
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        if dir.join(format!("books.sqlite{suffix}")).try_exists()? {
            return Err("unexpected SQLite sidecar in backup".into());
        }
    }
    let source = read_db(dir)?;
    let mut scratch = Connection::open_in_memory()?;
    Backup::new(&source, &mut scratch)?.run_to_completion(
        256,
        std::time::Duration::from_millis(1),
        None,
    )?;
    scratch.execute_batch("PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF")?;
    store::migrate(&mut scratch, false)?;
    if originals(&source)? != m.originals {
        return Err("originals list mismatch".into());
    }
    for sha in &m.originals {
        original(dir, sha)?;
    }
    Ok(m)
}
// Only create new directories. Never clean up a caller-owned destination.
fn fill(dest: &Path, work: impl FnOnce() -> Result<()>) -> Result<()> {
    DirBuilder::new().mode(0o700).create(dest)?;
    let result = (|| {
        DirBuilder::new().mode(0o700).create(dest.join("objects"))?;
        work()?;
        File::open(dest.join("objects"))?.sync_all()?;
        File::open(dest)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(dest);
    }
    result
}
fn copy_objects(src: &Path, dest: &Path, m: &Manifest) -> Result<()> {
    for sha in &m.originals {
        write(&dest.join("objects").join(sha), &original(src, sha)?)?;
    }
    File::open(dest.join("objects"))?.sync_all()?;
    Ok(())
}
pub fn backup(src: &Path, dest: &Path) -> Result<()> {
    snapshot(src, dest, || Ok(()))
}
fn snapshot(src: &Path, dest: &Path, after_release: impl FnOnce() -> Result<()>) -> Result<()> {
    // For a managed installation, exclude the service for the snapshot.
    // The SQLite data fences below remain necessary for external writers.
    let lease_path = src.join("server-lease.sqlite");
    let lease = if lease_path.try_exists()? {
        regular(&lease_path)?;
        let lease = Connection::open_with_flags(
            lease_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        lease.busy_timeout(std::time::Duration::ZERO)?;
        lease
            .execute_batch("BEGIN EXCLUSIVE")
            .map_err(|_| "backup requires a stopped server and an available service lease")?;
        Some(lease)
    } else {
        None
    };
    let db = Connection::open_with_flags(
        src.join("books.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.execute_batch("PRAGMA trusted_schema=OFF")?;
    fill(dest, || {
        let fence = read_db(src)?;
        fence.execute_batch("BEGIN; SELECT count(*) FROM sqlite_schema")?;
        let ops = src.join("operations.sqlite");
        let present = match ops.symlink_metadata() {
            Ok(_) => {
                regular(&ops)?;
                true
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        if !present && src.join("operations.required").try_exists()? {
            return Err("missing receipt database".into());
        }
        if present {
            fence.execute(
                "ATTACH DATABASE ? AS ops",
                [ops.to_str().ok_or("invalid path")?],
            )?;
            fence.execute_batch("SELECT count(*) FROM ops.sqlite_schema")?;
            for name in ["main", "ops"] {
                if fence.query_row(&format!("PRAGMA {name}.journal_mode"), [], |r| {
                    r.get::<_, String>(0)
                })? != "delete"
                {
                    return Err("backup requires rollback journaling".into());
                }
            }
        }
        let p = dest.join("books.sqlite");
        db.execute("VACUUM INTO ?", [p.to_str().ok_or("invalid path")?])?;
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&p, fs::Permissions::from_mode(0o600))?;
        File::open(&p)?.sync_all()?;
        let copied = if present {
            regular(&ops)?;
            let op = Connection::open_with_flags(
                ops,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                    | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            let target = dest.join("operations.sqlite");
            op.execute("VACUUM INTO ?", [target.to_str().ok_or("invalid path")?])?;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o600))?;
            File::open(&target)?.sync_all()?;
            Some(target)
        } else {
            None
        };
        fence.execute_batch("COMMIT")?;
        drop(fence);
        drop(db);
        drop(lease);
        after_release()?;
        let operations = copied.as_deref().map(digest).transpose()?;
        let m = Manifest {
            operations,
            database: digest(&p)?,
            originals: originals(&read_db(dest)?)?,
        };
        copy_objects(src, dest, &m)?;
        write(&dest.join("manifest.json"), &serde_json::to_vec_pretty(&m)?)?;
        verify(dest)?;
        Ok(())
    })
}
pub fn restore(src: &Path, dest: &Path) -> Result<()> {
    let m = verify(src)?;
    // Reuse a caller-created private empty directory without ever removing it on failure.
    if dest.try_exists()? {
        use std::os::unix::fs::MetadataExt;
        let meta = dest.symlink_metadata()?;
        if !meta.is_dir()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
            || dest.read_dir()?.next().is_some()
        {
            return Err("expected private empty directory".into());
        }
        let staging = tempfile::Builder::new()
            .prefix(".restore-")
            .tempdir_in(dest)?;
        let fresh = staging.path().join("snapshot");
        restore(src, &fresh)?;
        for f in [
            "objects",
            "operations.sqlite",
            "operations.required",
            "books.sqlite",
        ] {
            if fresh.join(f).try_exists()? {
                fs::rename(fresh.join(f), dest.join(f))?;
            }
        }
        File::open(dest)?.sync_all()?;
        return Ok(());
    }
    fill(dest, || {
        copy_objects(src, dest, &m)?;
        if let Some(expected) = &m.operations {
            write(&dest.join("operations.required"), b"v1\n")?;
            let target = dest.join("operations.sqlite");
            write(&target, &fs::read(src.join("operations.sqlite"))?)?;
            if digest(&target)? != *expected {
                return Err("operations digest mismatch".into());
            }
        }
        let p = dest.join("books.sqlite");
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&p)?;
        std::io::copy(&mut File::open(src.join("books.sqlite"))?, &mut f)?;
        f.sync_all()?;
        if digest(&p)? != m.database {
            return Err("restored database hash mismatch".into());
        }
        for sha in &m.originals {
            original(dest, sha)?;
        }
        Ok(())
    })
}

#[test]
fn releases_sources_before_verification() -> Result<()> {
    let root = tempfile::tempdir()?;
    let dir = root.path();
    let mut db = Connection::open(dir.join("books.sqlite"))?;
    db.execute_batch("PRAGMA foreign_keys=ON")?;
    store::migrate(&mut db, true)?;
    for name in ["server-lease.sqlite", "operations.sqlite"] {
        Connection::open(dir.join(name))?.execute_batch("CREATE TABLE probe(id INTEGER)")?;
    }
    let dest = dir.join("copy");
    snapshot(dir, &dest, || {
        for name in ["server-lease.sqlite", "books.sqlite", "operations.sqlite"] {
            let source = Connection::open(dir.join(name))?;
            source.execute_batch("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; COMMIT")?;
        }
        assert!(!dest.join("manifest.json").exists());
        Ok(())
    })?;
    verify(&dest)?;
    Ok(())
}
