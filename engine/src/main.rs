mod backup;
mod client;
mod host;
mod migrations;
#[cfg(feature = "native-contract")]
mod native;
mod pack;
mod preview;
mod revolut;
mod settlements;
mod store;
mod strict_json;
mod zip;
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};
use std::path::Path;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn read_db(dir: &Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        dir.join("books.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON")?;
    Ok(db)
}
fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    #[cfg(feature = "native-contract")]
    if args == ["server"] && std::env::var_os("OD_TEST_NATIVE").is_some() {
        return native::serve();
    }
    if args.first().is_some_and(|s| s == "preview") {
        if args.len() == 4 && args[1] == "settlements" && args[3] == "--stdin-json" {
            return settlements::run(Path::new(&args[2]));
        }
        if args.len() == 3 && args[2] == "--stdin-json" && preview::run(&args[1]).is_ok() {
            return Ok(());
        }
        eprintln!("invalid preview input or arguments");
        std::process::exit(2)
    }
    if matches!(
        args.first().map(String::as_str),
        Some("server" | "upgrade" | "auth" | "migrate-paths" | "reset-passkeys")
    ) {
        return host::run(&args);
    }
    if args.first().is_some_and(|s| s == "backup")
        && std::env::var_os("OPENDYNAMICS_DATA").is_none()
    {
        return host::run(&args);
    }
    if !matches!(
        args.first().map(String::as_str),
        Some("backup" | "restore" | "verify" | "pack" | "check" | "migrate-copy")
    ) {
        if let Err((code, error)) = client::run(&args) {
            eprintln!("{}", serde_json::json!({"exit":code,"error":error}));
            std::process::exit(code)
        }
        return Ok(());
    }
    let usage = "offline build: check DIR | migrate-copy FILE | pack DIR FROM TO | backup DIR | verify DIR | restore DIR NEW_DIR";
    match args.as_slice() {
        [cmd, path] if cmd == "migrate-copy" => {
            let mut db = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF")?;
            println!("{}", store::migrate(&mut db, true)?);
        }
        [cmd, path] if cmd == "check" => {
            let mut db = read_db(Path::new(path))?;
            let tx = db.transaction()?;
            println!("{}", store::check(&tx)?);
        }
        [cmd, path, from, to] if cmd == "pack" => {
            let dir = Path::new(path);
            let mut db = read_db(dir)?;
            let tx = db.transaction()?;
            store::check(&tx)?;
            let mut bytes = pack::build(&tx, dir, from, to)?;
            tx.commit()?;
            std::io::copy(&mut bytes, &mut std::io::stdout().lock())?;
        }
        [cmd, path] if cmd == "verify" => {
            let manifest = backup::verify(Path::new(path))?;
            println!("OK: database and {} originals", manifest.originals.len());
        }
        [cmd, path] if cmd == "backup" => {
            let source =
                std::env::var_os("OPENDYNAMICS_DATA").ok_or("set OPENDYNAMICS_DATA explicitly")?;
            backup::backup(Path::new(&source), Path::new(path))?;
        }
        [cmd, path, dest] if cmd == "restore" => {
            backup::restore(Path::new(path), Path::new(dest))?;
        }
        _ => return Err(usage.into()),
    }
    Ok(())
}

#[cfg(test)]
mod policy;
#[cfg(any(test, feature = "native-contract"))]
mod posting;
#[cfg(test)]
mod tests;

#[cfg(any(test, feature = "native-contract"))]
mod workers;
