// Isolated loopback HTTP candidate. Only disposable marked fixture directories.
use crate::{Result, strict_json};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
    signature,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashMap, VecDeque},
    env, fs,
    io::Read,
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Instant,
};
mod net;
use net::{Request, field};

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0; N];
    SystemRandom::new().fill(&mut b).expect("OS random");
    b
}
mod agent;
mod recovery;
type Token = [u8; 32];
#[derive(Default)]
struct Bucket {
    recent: VecDeque<u64>,
    tokens: VecDeque<Token>,
}
fn private_read(path: &Path) -> Result<Vec<u8>> {
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    if !m.is_file()
        || m.nlink() != 1
        || m.mode() & 0o777 != 0o600
        || m.uid() != unsafe { libc::geteuid() }
    {
        return Err("unsafe fixture file".into());
    }
    let mut bytes = vec![];
    f.take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err("file too large".into());
    }
    Ok(bytes)
}
fn point(c: &Value) -> Option<Vec<u8>> {
    let der = B64.decode(c["publicKey"].as_str()?).ok()?;
    if der.len() != 91
        || der[..27]
            != [
                0x30, 0x59, 0x30, 0x13, 6, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1, 6, 8, 0x2a, 0x86,
                0x48, 0xce, 0x3d, 3, 1, 7, 3, 0x42, 0, 4,
            ]
    {
        return None;
    }
    Some(der[26..].to_vec())
}
struct Login {
    start: Instant,
    key: aead::LessSafeKey,
    spent: HashMap<String, u64>,
    expires: BinaryHeap<Reverse<(u64, String)>>,
    sessions: HashMap<Token, (String, u64)>,
    buckets: HashMap<String, Bucket>,
    dir: Option<PathBuf>,
    store: Value,
    original: Vec<u8>,
}
const PURPOSE: &[u8] = b"ac.zeo.opendynamics/login/localhost/v1";
impl Login {
    fn new(dir: Option<PathBuf>) -> Self {
        let key = aead::UnboundKey::new(&aead::CHACHA20_POLY1305, &random::<32>()).unwrap();
        Self {
            start: Instant::now(),
            key: aead::LessSafeKey::new(key),
            spent: HashMap::new(),
            sessions: HashMap::new(),
            expires: BinaryHeap::new(),
            buckets: HashMap::new(),
            dir,
            store: json!({"credentials":[]}),
            original: vec![],
        }
    }
    fn load(&mut self) -> Result<()> {
        let path = self.dir.as_ref().unwrap().join("passkeys.json");
        if fs::symlink_metadata(&path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
            return Ok(());
        }
        let raw = private_read(&path)?;
        strict_json::validate(&raw)?;
        let data: Value = serde_json::from_slice(&raw)?;
        data["userId"].as_str().ok_or("missing user")?;
        let mut ids = std::collections::HashSet::new();
        for c in data["credentials"]
            .as_array()
            .ok_or("missing credentials")?
        {
            let id = c["id"].as_str().ok_or("missing id")?;
            if B64.decode(id)?.is_empty()
                || !ids.insert(id)
                || point(c).is_none()
                || !c["name"].is_string()
                || !c["added"].is_string()
                || c["counter"].as_u64().is_none_or(|x| x > u32::MAX as u64)
            {
                return Err("unsupported credential".into());
            }
        }
        self.store = data;
        self.original = raw;
        Ok(())
    }
    fn current(&self) -> bool {
        self.dir.as_ref().is_some_and(|dir| {
            private_read(&dir.join("passkeys.json")).is_ok_and(|x| x == self.original)
        })
    }
    fn save(&mut self, new: Value) -> Result<()> {
        let dir = self.dir.as_ref().unwrap();
        let raw = serde_json::to_vec(&new)?;
        strict_json::validate(&raw)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        tmp.write_all(&raw)?;
        tmp.as_file().sync_all()?;
        if !self.current() {
            return Err("credential file changed".into());
        }
        tmp.persist(dir.join("passkeys.json"))?;
        fs::File::open(dir)?.sync_all()?;
        self.original = raw;
        self.store = new;
        Ok(())
    }
    fn now(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }
    fn valid(&mut self, t: &Token) -> bool {
        let Some((id, end)) = self.sessions.get(t) else {
            return false;
        };
        if *end <= self.now() || !self.current() {
            return false;
        }
        let b = self.buckets.get_mut(id).unwrap();
        b.tokens.retain(|x| x != t);
        b.tokens.push_back(*t);
        true
    }
    fn grant(&mut self, id: &str, challenge: &str, end: u64, now: u64) -> Option<String> {
        while self.expires.peek().is_some_and(|Reverse((e, _))| *e <= now) {
            let Reverse((_, c)) = self.expires.pop()?;
            self.spent.remove(&c);
        }
        if end <= now || self.spent.contains_key(challenge) {
            return None;
        }
        let b = self.buckets.entry(id.into()).or_default();
        while b.recent.front().is_some_and(|t| *t + 60000 <= now) {
            b.recent.pop_front();
        }
        if b.recent.len() >= 10 {
            return None;
        }
        b.recent.push_back(now);
        self.spent.insert(challenge.into(), end);
        self.expires.push(Reverse((end, challenge.into())));
        b.tokens
            .retain(|x| self.sessions.get(x).is_some_and(|(_, e)| *e > now));
        if b.tokens.len() >= 16 {
            self.sessions.remove(&b.tokens.pop_front()?);
        }
        let token = B64.encode(random::<32>());
        let digest = Sha256::digest(token.as_bytes()).into();
        self.sessions.insert(digest, (id.into(), now + 43200000));
        b.tokens.push_back(digest);
        Some(token)
    }
    fn issue(&self) -> String {
        self.issue_for(PURPOSE)
    }
    fn issue_for(&self, purpose: &[u8]) -> String {
        let nonce = random::<12>();
        let mut data = (self.start.elapsed().as_millis() as u64 + 60000)
            .to_be_bytes()
            .to_vec();
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(purpose),
                &mut data,
            )
            .unwrap();
        B64.encode([nonce.as_slice(), &data].concat())
    }
    fn expiry(&self, challenge: &str) -> Option<u64> {
        self.expiry_for(challenge, PURPOSE)
    }
    fn expiry_for(&self, challenge: &str, purpose: &[u8]) -> Option<u64> {
        let mut blob = B64.decode(challenge).ok()?;
        if blob.len() != 36 || B64.encode(&blob) != challenge {
            return None;
        }
        let (n, body) = blob.split_at_mut(12);
        let data = self
            .key
            .open_in_place(
                aead::Nonce::try_assume_unique_for_key(n).ok()?,
                aead::Aad::from(purpose),
                body,
            )
            .ok()?;
        let end = u64::from_be_bytes(data.try_into().ok()?);
        (end > self.start.elapsed().as_millis() as u64).then_some(end)
    }
    fn verify(&mut self, v: &Value, port: u16) -> Option<String> {
        let id = v["id"].as_str()?;
        let idx = self.store["credentials"]
            .as_array()?
            .iter()
            .position(|c| c["id"] == id)?;
        let credential = &self.store["credentials"][idx];
        let pubkey = point(credential)?;
        let prev = credential["counter"].as_u64()?;
        let bytes = |k: &str| B64.decode(v[k].as_str()?).ok();
        let client = bytes("clientDataJSON")?;
        strict_json::validate(&client).ok()?;
        let c: Value = serde_json::from_slice(&client).ok()?;
        if c["origin"] != format!("http://localhost:{port}")
            || c["type"] != "webauthn.get"
            || c.get("crossOrigin").is_some_and(|x| x != false)
        {
            return None;
        }
        let challenge = c["challenge"].as_str()?;
        let end = self.expiry(challenge)?;
        let mut data = bytes("authenticatorData")?;

        if data.len() != 37 || data[..32] != Sha256::digest(b"localhost")[..] || data[32] != 5 {
            return None;
        }
        let counter = u32::from_be_bytes(data[33..].try_into().ok()?) as u64;
        if (counter > 0 || prev > 0) && counter <= prev {
            return None;
        }
        data.extend_from_slice(&Sha256::digest(&client));
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_ASN1, pubkey)
            .verify(&data, &bytes("signature")?)
            .ok()?;
        if !self.current() {
            return None;
        }
        let token = self.grant(id, challenge, end, self.now())?;
        if counter != 0 {
            let mut next = self.store.clone();
            next["credentials"][idx]["counter"] = json!(counter);
            if self.save(next).is_err() {
                self.sessions
                    .remove(&Token::from(Sha256::digest(token.as_bytes())));
                return None;
            }
        }
        Some(token)
    }
}
fn route(req: &mut Request, port: u16, originals: bool, login: &mut Login) -> (u16, Value) {
    let fail = |s, e: &str| (s, json!({"error":e}));
    let path = req.uri().path().to_owned();
    let method = req.method().as_str().to_owned();
    if !["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|h| field(req, "Host") == Some(format!("{h}:{port}").as_str()))
    {
        return fail(403, "unexpected host");
    }
    if originals {
        if method == "GET"
            && path.strip_prefix("/documents/").is_some_and(|p| {
                p.len() == 36 && p.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'|b'-'))
            })
        {
            return fail(401, "sign in first");
        }
        return fail(404, "not found");
    }
    let session = field(req, "Authorization")
        .and_then(|h| h.strip_prefix("Bearer "))
        .map(|token| <[u8; 32]>::from(Sha256::digest(token.as_bytes())));
    let valid = session.as_ref().is_some_and(|t| login.valid(t));
    let credentials = login.store["credentials"].as_array().unwrap();
    if method == "GET" && path == "/api/auth" {
        return (
            200,
            json!({"enrolled":!credentials.is_empty(),"signedIn":valid,"oidc":false}),
        );
    }
    if method == "POST" {
        if field(req, "X-OpenDynamics") != Some("1")
            || req.headers().contains_key("Origin")
                && field(req, "Origin")
                    != Some(format!("http://{}", field(req, "Host").unwrap()).as_str())
        {
            return fail(403, "cross-site request refused");
        }
        match path.as_str() {
            "/api/agent" => return fail(401, "signed request required"),
            "/api/devices/pair/start" | "/api/devices/pair/finish" => {
                return fail(429, "pairing unavailable");
            }
            "/api/auth/sign-out" if !valid => return fail(401, "sign in first"),
            "/api/auth/recover-start"
            | "/api/auth/recover-options"
            | "/api/auth/recover"
            | "/api/auth/sign-in-options"
            | "/api/auth/sign-in"
            | "/api/auth/sign-out" => {
                if !field(req, "Content-Type")
                    .is_some_and(|h| h.eq_ignore_ascii_case("application/json"))
                {
                    return fail(415, "content-type must be application/json");
                }
                let b = std::mem::take(req.body_mut());
                if b.len() > 65536 {
                    return fail(413, "request body too large");
                }
                if strict_json::validate(&b).is_err() {
                    return fail(400, "invalid JSON");
                }
                let Ok(v) = serde_json::from_slice::<Value>(&b) else {
                    return fail(400, "invalid JSON");
                };
                let Some(obj) = v.as_object() else {
                    return fail(400, "body must be an object");
                };
                if path.starts_with("/api/auth/recover") {
                    return recovery::handle(login, &path, &v, port)
                        .map(|v| (200, v))
                        .unwrap_or_else(|_| fail(403, "recovery refused"));
                }
                if path.ends_with("sign-out") {
                    if !obj.is_empty() {
                        return fail(400, "expected fields: ");
                    }
                    login.sessions.remove(&session.unwrap());
                    return (200, json!({}));
                }
                if path.ends_with("options") {
                    if !obj.is_empty() {
                        return fail(400, "expected fields: ");
                    }
                    return (
                        200,
                        json!({"challenge":login.issue(),"rpId":"localhost","credentials":credentials.iter().map(|c|&c["id"]).collect::<Vec<_>>()}),
                    );
                }
                if obj.len() != 4
                    || !["id", "authenticatorData", "clientDataJSON", "signature"]
                        .iter()
                        .all(|k| obj.contains_key(*k))
                {
                    return fail(
                        400,
                        "expected fields: signature, id, clientDataJSON, authenticatorData",
                    );
                }
                return match login.verify(&v, port) {
                    Some(token) => (200, json!({"token":token})),
                    None => fail(403, "assertion refused"),
                };
            }
            _ => {}
        }
    }
    if !matches!(method.as_str(), "GET" | "POST") || valid {
        return fail(404, "not found");
    }
    fail(401, "sign in first")
}
pub fn serve() -> Result<()> {
    let app: u16 = env::var("OPENDYNAMICS_PORT")?.parse()?;
    let preview: u16 = env::var("OPENDYNAMICS_PREVIEW_PORT")?.parse()?;
    let dir = PathBuf::from(env::var("OPENDYNAMICS_DATA")?);
    let m = fs::symlink_metadata(&dir)?;
    if !m.is_dir()
        || m.mode() & 0o077 != 0
        || m.uid() != unsafe { libc::geteuid() }
        || private_read(&dir.join(".native-fixture"))? != b"disposable"
    {
        return Err("fixture required".into());
    }
    // Stable inode, held for the entire service lifetime, including boot replay.
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("passkeys.json.lock"))?;
    let info = lock.metadata()?;
    if !info.is_file() || info.nlink() != 1 || info.uid() != m.uid() || info.mode() & 0o777 != 0o600
    {
        return Err("unsafe lease".into());
    }
    lock.try_lock()?;
    let mut login = Login::new(Some(dir));
    login.load()?;
    recovery::resume(&mut login)?;
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(24)
        .enable_all()
        .build()?
        .block_on(net::run(app, preview, login))
}
#[test]
fn login_tickets_are_process_bound() {
    let mut login = Login::new(None);
    let ticket = login.issue();
    assert!(login.expiry(&ticket).is_some());
    assert!(Login::new(None).expiry(&ticket).is_none());
    login.start -= std::time::Duration::from_secs(61);
    assert!(login.expiry(&ticket).is_none());
    assert!(login.spent.is_empty());
}

#[test]
fn separate_quota_lru_and_replay() {
    let mut l = Login::new(None);
    for i in 0..10 {
        assert!(l.grant("a", &i.to_string(), 60000, 0).is_some());
    }
    assert!(l.grant("a", "x", 61000, 1000).is_none());
    assert!(l.grant("b", "1", 60000, 1).is_none());
    let b = l.grant("b", "x", 61000, 1000).unwrap();
    let oldest = l.buckets["a"].tokens[0];
    for i in 10..17 {
        assert!(l.grant("a", &i.to_string(), 120000, 60000).is_some());
    }
    assert_eq!(l.sessions.len(), 17);
    assert!(!l.sessions.contains_key(&oldest));
    assert!(
        l.sessions
            .contains_key(&Token::from(Sha256::digest(b.as_bytes())))
    );
    assert_eq!(l.spent.len(), 8);
    assert!(l.grant("a", "x", 61000, 60000).is_none());
}
#[test]
fn recent_use_preserves_session_and_changed_store_denies_it() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("passkeys.json");
    let mut login = Login::new(Some(dir.path().into()));
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    f.write_all(b"{}")?;
    login.original = b"{}".to_vec();
    for i in 0..16 {
        let now = (i / 8) * 60000;
        login
            .grant("key", &i.to_string(), now + 60000, now)
            .unwrap();
    }
    let first = login.buckets["key"].tokens[0];
    let second = login.buckets["key"].tokens[1];
    assert!(login.valid(&first));
    login.grant("key", "last", 120000, 60000).unwrap();
    assert!(login.valid(&first));
    assert!(!login.valid(&second));
    fs::write(path, b"damaged")?;
    assert!(!login.valid(&first));
    Ok(())
}
