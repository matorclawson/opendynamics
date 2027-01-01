// Isolated device contract for pre-enrolled synthetic devices and initialized books.
use super::net::{Request, Response, Status, field, file_reply, json_reply};
use super::*;
use crate::{
    hash,
    workers::{Admission, Job, Scope, pool},
};
use base64::engine::general_purpose::STANDARD as STD;
use recovery::{millis, open};
use ring::signature::{Ed25519KeyPair, KeyPair};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior::Immediate, params};
use std::{
    io::Seek,
    sync::{Arc, RwLock, mpsc},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot};
const COMPANY: &str = "dreamhuggers";
struct Command {
    nonce: String,
    _budget: Option<OwnedSemaphorePermit>,
    key: String,
    actor: String,
    role: String,
    name: String,
    opts: Value,
    body: Vec<u8>,
    request: String,
    digest: String,
    time: i64,
}
fn version(db: &Connection, dir: &Path) -> Result<String> {
    let epoch = String::from_utf8(private_read(&dir.join("activity-epoch"))?)?;
    let mut q = db.prepare(
        "SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )?;
    let mut count = 0i64;
    for row in q.query_map([], |r| r.get::<_, String>(0))? {
        let name = row?.replace('"', "\"\"");
        count = count
            .checked_add(db.query_row(
                &format!("SELECT count(*) FROM main.\"{name}\""),
                [],
                |r| r.get(0),
            )?)
            .ok_or("overflow")?;
    }
    Ok(format!("{epoch}.{count}"))
}
fn positive(v: &Value) -> Result<i64> {
    if let Some(n) = v.as_i64().filter(|n| (1..=9007199254740991).contains(n)) {
        return Ok(n);
    }
    let s = v.as_str().ok_or("use decimal strings")?;
    let n = s.parse::<i64>()?;
    if n <= 0 || n.to_string() != s {
        return Err("invalid integer".into());
    }
    Ok(n)
}
fn post(db: &Connection, body: &[u8]) -> Result<Value> {
    strict_json::validate(body)?;
    let v: Value = serde_json::from_slice(body)?;
    if v.as_object().is_none_or(|o| o.len() != 4) {
        return Err("invalid posting".into());
    }
    let doc = v["document_id"].as_str().ok_or("document")?;
    let seen = positive(&v["review_version"])?;
    let amount = positive(&v["amount_minor"])?;
    if !db.prepare("SELECT 1 FROM expense_review WHERE company_id=? AND document_id=? AND version=? AND amount=? AND currency=?")?.exists(params![COMPANY,doc,seen,amount,v["currency"].as_str().ok_or("currency")?])?{return Err("confirmation mismatch".into())}
    let mut bytes = random::<16>();
    bytes[6] = bytes[6] & 15 | 64;
    bytes[8] = bytes[8] & 63 | 128;
    let s = format!("{:032x}", u128::from_be_bytes(bytes));
    let entry = format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    );
    crate::posting::apply(db, COMPANY, doc, seen, &entry)?;
    Ok(json!({"entryId":entry}))
}
type Identity = (u64, u64);
fn identity(path: &Path) -> Result<Identity> {
    let m = fs::symlink_metadata(path)?;
    if !m.is_file() || m.nlink() != 1 || m.uid() != unsafe { libc::geteuid() } {
        return Err("unsafe database".into());
    }
    Ok((m.dev(), m.ino()))
}
fn identities(dir: &Path) -> Result<[Identity; 3]> {
    if private_read(&dir.join("operations.required"))? != b"v1\n" {
        return Err("marker missing".into());
    }
    Ok([
        identity(&dir.join("books.sqlite"))?,
        identity(&dir.join("operations.sqlite"))?,
        identity(&dir.join("devices.sqlite"))?,
    ])
}
fn apply(db: &mut Connection, dir: &Path, ids: [Identity; 3], c: &Command) -> Result<u16> {
    let tx = db.transaction_with_behavior(Immediate)?;
    if identities(dir)? != ids {
        return Ok(503);
    }
    for name in ["main", "operations", "auth"] {
        if tx.query_row(&format!("PRAGMA {name}.journal_mode"), [], |r| {
            r.get::<_, String>(0)
        })? != "delete"
            || tx.query_row(&format!("PRAGMA {name}.synchronous"), [], |r| {
                r.get::<_, i64>(0)
            })? != 2
        {
            return Ok(503);
        }
    }
    let active = tx.prepare("SELECT 1 FROM auth.devices WHERE key_id=? AND device_id=? AND status='active' AND role=?")?.exists([&c.key,&c.actor,&c.role])?;
    if millis()?.abs_diff(c.time) > 60000 || !active {
        return Ok(403);
    }
    crate::store::check(&tx)?;
    if let Some(prior) = tx
        .query_row(
            "SELECT hash FROM operations.receipt WHERE device_key=? AND request=?",
            [&c.key, &c.request],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(if prior == c.digest { 200 } else { 409 });
    }
    if c.opts["expected-version"] != version(&tx, dir)? {
        return Ok(409);
    }
    let result = if c.name == "bank import" {
        crate::revolut::import(&tx, &c.body)
    } else {
        post(&tx, &c.body)
    };
    let result = match result {
        Ok(x) => x,
        Err(e) if e.downcast_ref::<rusqlite::Error>().is_some() => return Err(e),
        Err(e) if e.to_string() == "unreported Fee" => return Ok(422),
        Err(_) => return Ok(409),
    };
    let reply = json!({"device_id":c.actor,"request_id":c.request,"command":c.name,"book_version":version(&tx,dir)?,"result":result});
    tx.execute("INSERT INTO operations.receipt VALUES(?,?,?,?,?,'',?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![c.actor,c.key,c.request,c.name,c.digest,reply.to_string()])?;
    tx.execute(
        "INSERT INTO operations.outbox(device_key,request,hash) VALUES(?,?,?)",
        params![c.key, c.request, c.digest],
    )?;
    tx.commit()?;
    Ok(200)
}
fn authorize(
    dir: &Path,
    port: u16,
    meta: &str,
    proof: &str,
    body: Vec<u8>,
) -> Result<(Ed25519KeyPair, Command)> {
    let bytes = STD.decode(meta)?;
    if bytes.len() > 8192 {
        return Err("metadata size".into());
    }
    strict_json::validate(&bytes)?;
    let m: Value = serde_json::from_slice(&bytes)?;
    let get = |k: &str| m[k].as_str().ok_or("string");
    let key = get("key")?.to_owned();
    let name = get("command")?.to_owned();
    let time = get("time")?;
    let nonce = get("nonce")?;
    let sha = hash(&body);
    if m.as_object().ok_or("object")?.len() != 6
        || get("body_sha256")? != sha
        || time.len() != 10
        || !time.bytes().all(|b| b.is_ascii_digit())
        || STD.decode(nonce)?.len() != 24
    {
        return Err("metadata".into());
    }
    let time = time.parse::<i64>()? * 1000;
    let opts = m["options"].clone();
    let map = opts.as_object().ok_or("options")?;
    let allowed: &[&str] = match name.as_str() {
        "reports pack" if body.is_empty() && map.len() == 2 => &["from", "to"],
        "entries post" if map.contains_key("expected-version") => {
            &["expected-version", "request-id"]
        }
        "bank import"
            if map.contains_key("expected-version")
                && opts.get("account").is_none_or(|v| v == "1000") =>
        {
            &["expected-version", "request-id", "account"]
        }
        _ => return Err("unsupported command".into()),
    };
    if map.iter().any(|(k, v)| {
        !allowed.contains(&k.as_str()) || v.as_str().is_none_or(|s| s.is_empty() || s.len() > 1024)
    }) {
        return Err("options".into());
    }
    let signer = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&private_read(
        &dir.join("host_identity.ed25519"),
    )?)
    .map_err(|_| "host key")?;
    let mut devices = open(&dir.join("devices.sqlite"))?;
    let tx = devices.transaction()?;
    let now = millis()?;
    if now.abs_diff(time) > 60000
        || !tx
            .prepare("SELECT 1 FROM host_identity WHERE id=1 AND fingerprint=?")?
            .exists([hash(signer.public_key().as_ref())])?
    {
        return Err("host or time".into());
    }
    let (actor, role, pubkey): (String, String, String) = tx.query_row(
        "SELECT device_id,role,pub FROM devices WHERE key_id=? AND status='active'",
        [&key],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let pubkey = STD.decode(pubkey)?;
    let signed = format!(
        "ac.zeo.opendynamics.request.v1\nhttp://127.0.0.1:{port}\nPOST\n/api/agent\n{meta}\n{sha}"
    );
    signature::UnparsedPublicKey::new(&signature::ED25519, &pubkey)
        .verify(signed.as_bytes(), &STD.decode(proof)?)
        .map_err(|_| "signature")?;
    let permitted = match role.as_str() {
        "bookkeeper" | "admin" => true,
        "intake" => name != "entries post",
        "reader" => name == "reports pack",
        _ => false,
    };
    if !permitted || hash(&pubkey) != key {
        return Err("device refused".into());
    }
    tx.commit()?;
    let digest = hash(&serde_json::to_vec(&json!([
        COMPANY, key, name, opts, sha
    ]))?);
    let request = opts["request-id"].as_str().unwrap_or(&digest).to_owned();
    Ok((
        signer,
        Command {
            nonce: nonce.to_owned(),
            _budget: None,
            key,
            actor,
            role,
            name,
            opts,
            body,
            request,
            digest,
            time,
        },
    ))
}
// Group durable nonce reservations without holding a reactor or writer thread.
// A reply is sent only after the entire group has committed.
struct Claim {
    key: String,
    role: String,
    actor: String,
    nonce: String,
    time: i64,
    ack: oneshot::Sender<u16>,
}
fn reserve(db: &mut Connection, batch: &[Claim]) -> Result<Vec<u16>> {
    let tx = db.transaction_with_behavior(Immediate)?;
    let now = millis()?;
    tx.execute("DELETE FROM nonce WHERE expires<=?", [now])?;
    let mut codes = Vec::with_capacity(batch.len());
    for c in batch {
        let active=tx.prepare_cached("SELECT 1 FROM devices WHERE key_id=? AND role=? AND device_id=? AND status='active'")?.exists([&c.key,&c.role,&c.actor])?;
        if now.abs_diff(c.time) > 60000 || !active {
            codes.push(403);
            continue;
        }
        let n = tx.execute(
            "INSERT INTO nonce VALUES(?,?,?) ON CONFLICT(key_id,nonce) DO NOTHING",
            params![c.key, c.nonce, now + 125000],
        )?;
        if n == 0 {
            codes.push(403);
            continue;
        }
        tx.execute(
            "UPDATE devices SET last_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE key_id=?",
            [&c.key],
        )?;
        codes.push(200)
    }
    tx.commit()?;
    Ok(codes)
}
fn nonce_actor(mut db: Connection) -> mpsc::SyncSender<Claim> {
    let (tx, rx) = mpsc::sync_channel::<Claim>(160);
    std::thread::spawn(move || {
        while let Ok(first) = rx.recv() {
            let mut batch = vec![first];
            let end = Instant::now() + std::time::Duration::from_millis(2);
            while batch.len() < 64 {
                let Some(left) = end.checked_duration_since(Instant::now()) else {
                    break;
                };
                let Ok(item) = rx.recv_timeout(left) else {
                    break;
                };
                batch.push(item);
            }
            let codes = reserve(&mut db, &batch).unwrap_or_else(|_| vec![503; batch.len()]);
            for (c, code) in batch.into_iter().zip(codes) {
                let _ = c.ack.send(code);
            }
        }
    });
    tx
}
pub(super) struct Dispatch {
    claims: mpsc::SyncSender<Claim>,
    staging: Arc<Semaphore>,
    streams: Arc<Semaphore>,
    dir: PathBuf,
    port: u16,
    ids: [Identity; 3],
    queue: mpsc::SyncSender<Job>,
    admission: Admission,
}
impl Dispatch {
    async fn write(&self, c: Command, deadline: Instant) -> Status<(u16, String)> {
        let scope = Scope {
            company: COMPANY.into(),
            device: c.key.clone(),
            request: c.request.clone(),
        };
        let dir = self.dir.clone();
        let ids = self.ids;
        let actor = c.key.clone();
        let request = c.request.clone();
        let digest = c.digest.clone();
        let code = match self.admission.submit(
            &self.queue,
            scope,
            Sha256::digest(digest.as_bytes()).into(),
            deadline,
            move |db| apply(db, &dir, ids, &c).unwrap_or(503),
        ) {
            Ok(t) => t.wait().await.ok_or(503u16)?,
            Err(s) => s,
        };
        if code != 200 {
            return Ok((code, json!({"error":"command refused"}).to_string()));
        }
        let dir = self.dir.clone();
        tokio::task::spawn_blocking(move || -> Status<_> {
            if identities(&dir).ok() != Some(ids) {
                return Err(503);
            }
            let db = open(&dir.join("operations.sqlite")).map_err(|_| 503u16)?;
            let reply = db
                .query_row(
                    "SELECT reply FROM receipt WHERE device_key=? AND request=? AND hash=?",
                    params![actor, request, digest],
                    |r| r.get(0),
                )
                .map_err(|_| 503u16)?;
            Ok((200, reply))
        })
        .await
        .map_err(|_| 503u16)?
    }
    pub(super) async fn run(
        self: &Arc<Self>,
        r: Request,
        deadline: Instant,
        login: Arc<RwLock<Login>>,
        memory: Option<OwnedSemaphorePermit>,
    ) -> Status<Response> {
        let meta = field(&r, "x-od-command").ok_or(403u16)?.to_owned();
        let proof = field(&r, "x-od-proof").ok_or(403u16)?.to_owned();
        let state = self.clone();
        let (key, c, meta) = tokio::task::spawn_blocking(move || -> Status<_> {
            let guard = login.read().map_err(|_| 503u16)?;
            if !guard.current()
                || guard.store["credentials"].as_array().unwrap().is_empty()
                || identities(&state.dir).ok() != Some(state.ids)
            {
                return Err(403);
            }
            drop(guard);
            let (key, mut c) = authorize(&state.dir, state.port, &meta, &proof, r.into_body())
                .map_err(|_| 403u16)?;
            c._budget = memory;
            Ok((key, c, meta))
        })
        .await
        .map_err(|_| 503u16)??;
        let pack = c.name == "reports pack";
        let slots = if pack {
            Some((
                self.staging
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| 503u16)?,
                self.streams
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| 503u16)?,
            ))
        } else {
            None
        };
        let (ack, rx) = oneshot::channel();
        self.claims
            .try_send(Claim {
                key: c.key.clone(),
                actor: c.actor.clone(),
                role: c.role.clone(),
                nonce: c.nonce.clone(),
                time: c.time,
                ack,
            })
            .map_err(|_| 503u16)?;
        let code = rx.await.map_err(|_| 503u16)?;
        if code != 200 {
            return Err(code);
        }
        if let Some((staging, stream)) = slots {
            let state = self.clone();
            let (f, n, digest) = tokio::task::spawn_blocking(move || {
                let _staging = staging;
                state.stage(&c).map_err(|_| 503u16)
            })
            .await
            .map_err(|_| 503u16)??;
            let sig = key.sign(
                format!("ac.zeo.opendynamics.pack.v2\n{meta}\n200\n{n}\n{digest}").as_bytes(),
            );
            let mut res = file_reply(f, n, stream);
            for (k, v) in [
                ("x-content-sha256", digest),
                ("x-od-response-bytes", n.to_string()),
                ("x-od-response", format!("v2.{}", STD.encode(sig))),
            ] {
                res.headers_mut().insert(k, v.parse().unwrap());
            }
            return Ok(res);
        }
        let (code, out) = self
            .write(c, deadline)
            .await
            .unwrap_or_else(|_| (503, json!({"error":"check receipt"}).to_string()));
        let sig = key.sign(
            format!(
                "ac.zeo.opendynamics.response.v1\n{meta}\n{code}\n{}",
                hash(out.as_bytes())
            )
            .as_bytes(),
        );
        let mut res = json_reply(code, out);
        res.headers_mut()
            .insert("x-od-response", STD.encode(sig).parse().unwrap());
        Ok(res)
    }
    fn stage(&self, c: &Command) -> Result<(fs::File, u64, String)> {
        let mut db = crate::read_db(&self.dir)?;
        let tx = db.transaction()?;
        crate::store::check(&tx)?;
        let mut f = crate::pack::build(
            &tx,
            &self.dir,
            c.opts["from"].as_str().unwrap(),
            c.opts["to"].as_str().unwrap(),
        )?;
        tx.commit()?;
        f.rewind()?;
        let mut h = Sha256::new();
        let n = std::io::copy(&mut f, &mut h)?;
        f.rewind()?;
        let digest = format!("{:x}", h.finalize());
        Ok((f, n, digest))
    }
}
pub(super) fn start(dir: PathBuf, port: u16) -> Result<Arc<Dispatch>> {
    let ids = identities(&dir)?;
    let db = open(&dir.join("books.sqlite"))?;
    for (file, alias) in [
        ("operations.sqlite", "operations"),
        ("devices.sqlite", "auth"),
    ] {
        db.execute(
            &format!("ATTACH DATABASE ? AS {alias}"),
            [dir.join(file).to_str().ok_or("path")?],
        )?;
        db.execute_batch(&format!("PRAGMA {alias}.synchronous=FULL"))?;
    }
    if identities(&dir)? != ids {
        return Err("changed databases".into());
    }
    let (queue, _) = pool(vec![db], 128);
    Ok(Arc::new(Dispatch {
        claims: nonce_actor(open(&dir.join("devices.sqlite"))?),
        staging: Arc::new(Semaphore::new(4)),
        streams: Arc::new(Semaphore::new(16)),
        dir,
        port,
        ids,
        queue,
        admission: Admission::default(),
    }))
}

#[test]
fn nonce_batch_rolls_back_and_rechecks_roles() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE devices(key_id TEXT PRIMARY KEY,device_id TEXT,role TEXT,status TEXT,last_seen_at TEXT);
        INSERT INTO devices VALUES('a','seat','reader','active',NULL);
        CREATE TABLE nonce(key_id TEXT,nonce TEXT,expires INTEGER,PRIMARY KEY(key_id,nonce));")?;
    let now = millis()?;
    let claim = |nonce: &str| Claim {
        key: "a".into(),
        role: "reader".into(),
        actor: "seat".into(),
        time: now,
        nonce: nonce.into(),
        ack: oneshot::channel().0,
    };
    let group = [claim("one"), claim("one"), claim("two")];
    db.execute_batch("CREATE TRIGGER fault BEFORE INSERT ON nonce WHEN new.nonce='two' BEGIN SELECT RAISE(ABORT,'fault'); END;")?;
    assert!(reserve(&mut db, &group).is_err());
    assert!(!db.prepare("SELECT 1 FROM nonce")?.exists([])?);
    db.execute_batch("DROP TRIGGER fault")?;
    assert_eq!(reserve(&mut db, &group)?, [200, 403, 200]);
    assert_eq!(reserve(&mut db, &group)?, [403, 403, 403]);
    db.execute_batch("UPDATE devices SET role='admin'")?;
    assert_eq!(reserve(&mut db, &[claim("three")])?, [403]);
    Ok(())
}
