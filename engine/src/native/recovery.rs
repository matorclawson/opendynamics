// Contract harness only. The local command and the browser use separate handles.
use super::*;
use crate::hash;
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use std::time::{SystemTime, UNIX_EPOCH};
pub(super) fn millis() -> Result<i64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}
pub(super) fn open(path: &Path) -> Result<Connection> {
    let m = fs::symlink_metadata(path)?;
    if !m.is_file()
        || m.nlink() != 1
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
    {
        return Err("unsafe database".into());
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL")?;
    Ok(db)
}
pub(super) fn handle(login: &mut Login, path: &str, v: &Value, port: u16) -> Result<Value> {
    let dir = login.dir.clone().ok_or("fixture")?;
    if !login.current() || login.store["credentials"].as_array().unwrap().is_empty() {
        return Err("missing passkey".into());
    }
    let file = dir.join("recovery.sqlite");
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&file)
        .map(|_| ())
        .or_else(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                Ok(())
            } else {
                Err(e)
            }
        })?;
    let mut db = open(&file)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = millis()?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS request (challenge TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, until INTEGER NOT NULL, who TEXT NOT NULL, token_hash TEXT) STRICT")?;
    tx.execute("DELETE FROM request WHERE until<=?", [now])?;
    let len = v.as_object().ok_or("object")?.len();
    if path.ends_with("-start") && len == 0 {
        let challenge = random::<6>()
            .iter()
            .map(|x| format!("{x:02x}"))
            .collect::<String>();
        let secret = B64.encode(random::<32>());
        tx.execute(
            "INSERT INTO request VALUES(?,?,?,'127.0.0.1',NULL)",
            params![challenge, hash(secret.as_bytes()), now + 600000],
        )?;
        tx.execute_batch("DELETE FROM request WHERE who='127.0.0.1' AND rowid NOT IN (SELECT rowid FROM request WHERE who='127.0.0.1' ORDER BY rowid DESC LIMIT 3);DELETE FROM request WHERE rowid NOT IN (SELECT rowid FROM request ORDER BY rowid DESC LIMIT 100)")?;
        tx.commit()?;
        return Ok(json!({"challenge":challenge,"secret":secret,"minutes":10}));
    }
    let field = |k: &str| v[k].as_str().ok_or("invalid field");
    let secret = hash(field("secret")?.as_bytes());
    let token = hash(field("token")?.trim().to_ascii_lowercase().as_bytes());
    if !tx
        .prepare("SELECT 1 FROM request WHERE secret_hash=? AND token_hash=?")?
        .exists([&secret, &token])?
    {
        return Err("not confirmed".into());
    }
    // Separate purpose and binding from sign-in. Confirmation remains single use in SQLite.
    let purpose = format!("ac.zeo.opendynamics/recovery/localhost/v1/{secret}/{token}");
    if path.ends_with("-options") && len == 2 {
        tx.commit()?;
        return Ok(
            json!({"challenge":login.issue_for(purpose.as_bytes()),"rpId":"localhost","userId":login.store["userId"]}),
        );
    }
    if path != "/api/auth/recover" || len != 7 {
        return Err("invalid request".into());
    }
    let client = B64.decode(field("clientDataJSON")?)?;
    strict_json::validate(&client)?;
    let c: Value = serde_json::from_slice(&client)?;
    if login
        .expiry_for(
            c["challenge"].as_str().ok_or("challenge")?,
            purpose.as_bytes(),
        )
        .is_none()
        || c["origin"] != format!("http://localhost:{port}")
        || c["type"] != "webauthn.create"
        || c.get("crossOrigin").is_some_and(|x| x != false)
    {
        return Err("bad ceremony".into());
    }
    let data = B64.decode(field("authenticatorData")?)?;
    let name = field("name")?.trim();
    if data.len() < 56
        || data[0..32] != Sha256::digest(b"localhost")[..]
        || data[32] != 0x45
        || 55 + u16::from_be_bytes(data[53..55].try_into()?) as usize != data.len()
        || B64.encode(&data[55..]) != field("id")?
        || point(v).is_none()
        || name.is_empty()
        || name.len() > 64
        || name.chars().any(char::is_control)
    {
        return Err("unsupported software credential".into());
    }
    let added: String = tx.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })?;
    let mut next = login.store.clone();
    if next.get("history").is_none() {
        next["history"] = json!([]);
    }
    let history = next["history"].as_array_mut().ok_or("history")?;
    history.push(json!({"at":added,"event":"sign-in recovered from the machine","by":"","passkey":v["id"],"name":name}));
    history.drain(..history.len().saturating_sub(500));
    next["offline"] = json!([]);
    next["credentials"] = json!([{"id":v["id"],"publicKey":v["publicKey"],"counter":u32::from_be_bytes(data[33..37].try_into()?),"added":added,"name":name}]);
    let raw = serde_json::to_vec(&next)?;
    validate_target(&raw)?;
    if !login.current() {
        return Err("passkeys changed".into());
    }
    tx.execute_batch(INTENT)?;
    tx.execute(
        "INSERT INTO recovery_intent VALUES(1,?,?,?)",
        params![hash(&login.original), hash(&raw), raw],
    )?;
    tx.execute("DELETE FROM request", [])?;
    failpoint("before");
    // After a commit attempt, even an I/O error has an uncertain outcome.
    // Refuse all traffic until startup reconciliation succeeds.
    if tx.commit().is_err() {
        std::process::exit(74)
    }
    failpoint("intent");
    if resume(login).is_err() {
        std::process::exit(74)
    }
    let token = login
        .grant(field("id")?, &login.issue(), 60000, 0)
        .ok_or("session")?;
    Ok(json!({"token":token}))
}
const INTENT: &str = "CREATE TABLE IF NOT EXISTS recovery_intent(id INTEGER PRIMARY KEY CHECK(id=1),prior TEXT NOT NULL,target TEXT NOT NULL,payload BLOB NOT NULL) STRICT";
fn failpoint(stage: &str) {
    // Available only in the disposable native contract binary.
    if std::env::var("OD_TEST_RECOVERY_CRASH").as_deref() == Ok(stage) {
        std::process::abort()
    }
}
fn validate_target(raw: &[u8]) -> Result<()> {
    strict_json::validate(raw)?;
    let v: Value = serde_json::from_slice(raw)?;
    let creds = v["credentials"].as_array().ok_or("credentials")?;
    if creds.len() != 1 || point(&creds[0]).is_none() || v["offline"] != json!([]) {
        return Err("invalid intent".into());
    }
    Ok(())
}
pub(super) fn resume(login: &mut Login) -> Result<()> {
    use rusqlite::OptionalExtension;
    let dir = login.dir.clone().ok_or("no data")?;
    let path = dir.join("recovery.sqlite");
    if !path.try_exists()? {
        return Ok(());
    }
    let mut db = open(&path)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(INTENT)?;
    let pending: Option<(String, String, Vec<u8>)> = tx
        .query_row(
            "SELECT prior,target,payload FROM recovery_intent WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((prior, target, raw)) = pending else {
        tx.commit()?;
        return Ok(());
    };
    validate_target(&raw)?;
    let current = hash(&login.original);
    if hash(&raw) != target || (current != prior && current != target) || !login.current() {
        return Err("conflicting credential recovery".into());
    }
    let next: Value = serde_json::from_slice(&raw)?;
    if serde_json::to_vec(&next)? != raw || next["userId"] != login.store["userId"] {
        return Err("inconsistent intent".into());
    }

    let devices = dir.join("devices.sqlite");
    if devices.try_exists()? {
        open(&devices)?.execute("UPDATE devices SET status='revoked'", [])?;
    }
    failpoint("revoked");
    if current != target {
        login.save(next)?;
    }
    fs::File::open(&dir)?.sync_all()?;
    failpoint("replaced");
    let mut fresh = Login::new(Some(dir));
    fresh.load()?;
    *login = fresh;
    tx.execute("DELETE FROM recovery_intent WHERE id=1", [])?;
    tx.commit()?;
    Ok(())
}
