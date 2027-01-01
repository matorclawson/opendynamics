use crate::hash;
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use reqwest::{
    Url,
    blocking::{Client, Response},
};
use ring::{
    rand::{SecureRandom, SystemRandom},
    signature::{ED25519, Ed25519KeyPair, KeyPair, UnparsedPublicKey},
};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{IsTerminal, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
pub const SPEC: &str = include_str!("../../docs/commands.json");
type R<T> = Result<T, (i32, String)>;
fn err(n: i32, msg: &str) -> (i32, String) {
    (n, msg.to_owned())
}
fn io<T>(r: std::io::Result<T>) -> R<T> {
    r.map_err(|_| err(6, "private file unavailable or already exists"))
}
fn field<'a>(v: &'a Value, k: &str) -> R<&'a str> {
    v[k].as_str()
        .ok_or_else(|| err(6, "missing or invalid field"))
}
fn origin(s: &str) -> R<()> {
    let u = Url::parse(s).map_err(|_| err(2, "invalid origin"))?;
    if u.origin().ascii_serialization() != s
        || !(u.scheme() == "https"
            || u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "[::1]")))
    {
        return Err(err(2, "use an HTTPS origin or numeric loopback"));
    }
    Ok(())
}
fn http(ca: &str) -> R<Client> {
    let mut b = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(120));
    if !ca.is_empty() {
        b = b.add_root_certificate(
            reqwest::Certificate::from_pem(ca.as_bytes()).map_err(|_| err(2, "invalid CA"))?,
        )
    }
    b.build().map_err(|_| err(5, "TLS unavailable"))
}
fn check(r: reqwest::Result<Response>) -> R<Response> {
    let r = r.map_err(|_| err(5, "connection failed"))?;
    if r.status().is_success() {
        return Ok(r);
    }
    let n = match r.status().as_u16() {
        401 | 403 => 3,
        409 => 4,
        422 => 6,
        400 | 404 | 413 | 415 => 2,
        _ => 5,
    };
    let msg = serde_json::from_reader::<_, Value>(r.take(65536))
        .ok()
        .and_then(|v| v["error"].as_str().map(String::from))
        .unwrap_or_else(|| "request refused".into());
    Err((n, msg))
}
fn value(r: Response) -> R<Value> {
    serde_json::from_reader(r.take(67108864)).map_err(|_| err(6, "malformed response"))
}
fn save(p: &Path, bytes: &[u8]) -> R<()> {
    let dir = p.parent().unwrap();
    let mut t = io(tempfile::NamedTempFile::new_in(dir))?;
    io(t.write_all(bytes))?;
    io(t.as_file().sync_all())?;
    t.persist_noclobber(p)
        .map_err(|_| err(6, "destination exists or cannot be created"))?;
    io(io(File::open(dir))?.sync_all())
}
fn secret(p: &Path) -> R<Vec<u8>> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(p)
        .map_err(|_| err(3, "profile missing or unsafe"))?;
    let m = io(file.metadata())?;
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o777 != 0o600
        || m.nlink() != 1
        || m.len() > 131072
    {
        return Err(err(3, "profile must be private and mode 0600"));
    }
    let mut data = vec![];
    io(file.read_to_end(&mut data))?;
    Ok(data)
}
fn suffix(p: &Path, s: &str) -> PathBuf {
    let mut path = p.as_os_str().to_owned();
    path.push(s);
    path.into()
}
fn confirmation() -> R<String> {
    let tty = std::io::stdin().is_terminal();
    let mut old = unsafe { std::mem::zeroed::<libc::termios>() };
    if tty {
        unsafe {
            if libc::tcgetattr(0, &mut old) != 0 {
                return Err(err(3, "terminal unavailable"));
            }
            let mut new = old;
            new.c_lflag &= !libc::ECHO;
            if libc::tcsetattr(0, libc::TCSANOW, &new) != 0 {
                return Err(err(3, "terminal unavailable"));
            }
        }
    }
    let mut s = String::new();
    let read = std::io::stdin().read_line(&mut s);
    if tty {
        unsafe {
            libc::tcsetattr(0, libc::TCSANOW, &old);
        }
    }
    io(read)?;
    Ok(s.trim().into())
}
fn pair(p: &Path, o: &Value) -> R<Value> {
    let host = field(o, "server")?;
    origin(host)?;
    let id = field(o, "id")?;
    let role = field(o, "role")?;
    let ca = match o["ca"].as_str() {
        Some(f) => io(fs::read_to_string(f))?,
        None => String::new(),
    };
    let c = http(&ca)?;
    let dir = p.parent().unwrap();
    io(fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir))?;
    let m = io(dir.symlink_metadata())?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o022 != 0 || p.exists() {
        return Err(err(3, "use a new profile under a private directory"));
    }
    let kp = suffix(p, ".key");
    let rng = SystemRandom::new();
    let der = Ed25519KeyPair::generate_pkcs8(&rng).map_err(|_| err(6, "key generation failed"))?;
    let key = Ed25519KeyPair::from_pkcs8(der.as_ref()).map_err(|_| err(6, "invalid key"))?;
    let public = key.public_key().as_ref();
    let fp = hash(public);
    let post = |step: &str, body: &Value| {
        value(check(
            c.post(format!("{host}/api/devices/pair/{step}"))
                .header("x-opendynamics", "1")
                .header("content-type", "application/json")
                .body(body.to_string())
                .send(),
        )?)
    };
    let start = post(
        "start",
        &json!({"device_id":id,"role":role,"pubkey_b64":B64.encode(public),"client_version":env!("CARGO_PKG_VERSION")}),
    )?;
    let enrollment = field(&start, "enrollment_id")?;
    if field(&start, "pubkey_fingerprint")? != fp {
        return Err(err(6, "key mismatch"));
    }
    let request = suffix(p, ".request");
    let host_fp = hash(
        &B64.decode(field(&start, "signer")?)
            .map_err(|_| err(6, "invalid server key"))?,
    );
    let challenge = json!({"host_fingerprint":host_fp,"origin":host,"role":role,"device_id":id,"request_code":field(&start,"request_code")?,"pubkey_fingerprint":fp});
    save(&request, challenge.to_string().as_bytes())?;
    eprintln!(
        "Read the private pairing request in {} and compare the fingerprint at {host}/devices/add. Enter confirmation on stdin.",
        request.display()
    );
    let code = confirmation();
    io(fs::remove_file(&request))?;
    let code = code?;
    let proof = format!("ac.zeo.opendynamics.pair.v1{enrollment}{code}{host}");
    let body = json!({"enrollment_id":enrollment,"code_2":code,"sig":B64.encode(key.sign(proof.as_bytes()).as_ref())});
    save(&kp, der.as_ref())?;
    let finish = post("finish", &body).or_else(|e| {
        if e.0 == 5 {
            post("finish", &body)
        } else {
            Err(e)
        }
    });
    let result = match finish {
        Ok(r) => r,
        Err(e) => {
            if e.0 != 5 {
                let _ = fs::remove_file(&kp);
            }
            return Err(e);
        }
    };
    let receipt = field(&result, "receipt")?;
    let decode = |s: &str| B64.decode(s).map_err(|_| err(6, "invalid receipt"));
    UnparsedPublicKey::new(&ED25519, decode(field(&start, "signer")?)?)
        .verify(receipt.as_bytes(), &decode(field(&result, "signature")?)?)
        .map_err(|_| err(6, "invalid enrollment signature"))?;
    let v: Value = serde_json::from_str(receipt).map_err(|_| err(6, "invalid receipt"))?;
    if v["origin"] != host
        || v["device_id"] != id
        || v["role"] != role
        || v["key_id"] != fp
        || v["host_fingerprint"] != host_fp
        || v["enrollment_id"] != enrollment
    {
        return Err(err(6, "enrollment mismatch"));
    }
    save(
        p,
        json!({"receipt":v,"ca":ca,"signed":result,"signer":start["signer"]})
            .to_string()
            .as_bytes(),
    )?;
    Ok(v)
}
pub fn run(args: &[String]) -> R<()> {
    let spec: Value = serde_json::from_str(SPEC).unwrap();
    let cmd = spec["commands"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| {
            c["name"]
                .as_str()
                .unwrap()
                .split(' ')
                .zip(args)
                .all(|(x, y)| x == y)
                && args.len() >= c["name"].as_str().unwrap().split(' ').count()
        })
        .ok_or_else(|| err(2, "see opendynamics discover"))?;
    let name = field(cmd, "name")?;
    let mut it = args.iter().skip(name.split(' ').count());
    let mut o = json!({});
    let mut pos = cmd["args"].as_array().unwrap().iter();
    while let Some(a) = it.next() {
        if let Some(k) = a.strip_prefix("--") {
            if !cmd["flags"].as_array().unwrap().iter().any(|v| v == k) || o.get(k).is_some() {
                return Err(err(2, "unsupported or repeated option"));
            }
            o[k] = if spec["boolean"].as_array().unwrap().iter().any(|v| v == k) {
                json!(true)
            } else {
                json!(
                    it.next()
                        .filter(|s| !s.starts_with("--"))
                        .ok_or_else(|| err(2, "missing option value"))?
                )
            };
        } else {
            let k = pos
                .next()
                .ok_or_else(|| err(2, "unexpected argument"))?
                .as_str()
                .unwrap();
            o[k] = json!(a)
        }
    }
    if pos.next().is_some()
        || cmd["required"]
            .as_array()
            .unwrap()
            .iter()
            .any(|k| o.get(k.as_str().unwrap()).is_none())
    {
        return Err(err(2, "missing arguments, see discover"));
    }
    if name == "discover" {
        print!("{SPEC}");
        return Ok(());
    }
    let p = if let Some(path) = o["profile"].as_str() {
        io(env::current_dir())?.join(path)
    } else {
        PathBuf::from(env::var("HOME").map_err(|_| err(3, "missing HOME"))?)
            .join(".config/ac.zeo/opendynamics/profile.json")
    };
    if name == "pair" {
        println!("{}", pair(&p, &o)?);
        return Ok(());
    }
    let conf: Value =
        serde_json::from_slice(&secret(&p)?).map_err(|_| err(3, "invalid profile"))?;
    let v = &conf["receipt"];
    let raw = field(&conf["signed"], "receipt")?;
    let decode = |s: &str| B64.decode(s).map_err(|_| err(6, "invalid receipt"));
    UnparsedPublicKey::new(&ED25519, decode(field(&conf, "signer")?)?)
        .verify(
            raw.as_bytes(),
            &decode(field(&conf["signed"], "signature")?)?,
        )
        .map_err(|_| err(6, "profile signature mismatch"))?;
    if serde_json::from_str::<Value>(raw).ok().as_ref() != Some(v) {
        return Err(err(6, "profile receipt mismatch"));
    }
    if v["host_fingerprint"] != hash(&decode(field(&conf, "signer")?)?) {
        return Err(err(
            6,
            "host identity missing or changed, revoke and pair again",
        ));
    }
    let host = field(v, "origin")?;
    origin(host)?;
    let kp = suffix(&p, ".key");
    let key = Ed25519KeyPair::from_pkcs8(&secret(&kp)?).map_err(|_| err(3, "invalid key"))?;
    let fp = hash(key.public_key().as_ref());
    if v["key_id"] != fp {
        return Err(err(3, "wrong key"));
    }
    let mut data = Vec::new();
    if let Some(f) = o["file"].as_str() {
        io(io(File::open(f))?.take(8388609).read_to_end(&mut data))?;
    }
    if name == "entries post" {
        io(std::io::stdin().take(65537).read_to_end(&mut data))?;
        crate::strict_json::validate(&data).map_err(|_| err(2, "invalid posting JSON"))?;
        if data.len() > 65536 {
            return Err(err(2, "JSON too large"));
        }
    }
    let out = o["out"].as_str().map(PathBuf::from);
    for k in ["profile", "out", "file", "json", "stdin-json"] {
        o.as_object_mut().unwrap().remove(k);
    }
    let mut nonce = [0u8; 24];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| err(6, "random unavailable"))?;
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| err(3, "invalid clock"))?
        .as_secs();
    let body_hash = hash(&data);
    let meta=B64.encode(json!({"body_sha256":body_hash,"command":name,"options":o,"key":fp,"nonce":B64.encode(nonce),"time":timestamp.to_string()}).to_string());
    let proof = format!(
        "ac.zeo.opendynamics.request.v1\n{host}\nPOST\n/api/agent\n{meta}\n{}",
        body_hash
    );
    let r = http(field(&conf, "ca")?)?
        .post(format!("{host}/api/agent"))
        .header("x-opendynamics", "1")
        .header("x-od-command", &meta)
        .header(
            "x-od-proof",
            B64.encode(key.sign(proof.as_bytes()).as_ref()),
        )
        .body(data)
        .send()
        .map_err(|_| err(5, "connection failed"))?;
    let status = r.status().as_u16();
    let is_pack = out.is_some() && r.status().is_success();
    let signature = if is_pack {
        Vec::new()
    } else {
        response_signature(status, r.headers())?
    };
    let pinned = decode(field(&conf, "signer")?)?;
    let verify = |digest: &str| {
        let proof = format!("ac.zeo.opendynamics.response.v1\n{meta}\n{status}\n{digest}");
        UnparsedPublicKey::new(&ED25519, &pinned)
            .verify(proof.as_bytes(), &signature)
            .map_err(|_| err(6, "server signature mismatch"))
    };
    if !r.status().is_success() {
        let mut body = Vec::new();
        io(r.take(65537).read_to_end(&mut body))?;
        verify(&hash(&body))?;
        let error = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
        return Err(err(
            match status {
                401 | 403 => 3,
                409 => 4,
                422 => 6,
                400 | 404 | 413 | 415 => 2,
                _ => 5,
            },
            error["error"].as_str().unwrap_or("request refused"),
        ));
    }
    if let Some(file) = out {
        let expected = r
            .headers()
            .get("x-content-sha256")
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| err(6, "missing digest"))?
            .to_owned();
        let size = pack_size(r.headers(), &meta, status, &expected, &pinned)?;
        if r.content_length().is_some_and(|n| n != size) {
            return Err(err(6, "conflicting pack length"));
        }
        let mut limited = r.take(size + 1);
        let path = io(env::current_dir())?.join(file);
        let dir = path.parent().unwrap();
        let mut t = io(tempfile::NamedTempFile::new_in(dir))?;
        let mut h = <sha2::Sha256 as sha2::Digest>::new();
        let mut buf = [0u8; 65536];
        loop {
            let n = limited
                .read(&mut buf)
                .map_err(|_| err(6, "incomplete pack"))?;
            if n == 0 {
                break;
            }
            io(t.write_all(&buf[..n]))?;
            sha2::Digest::update(&mut h, &buf[..n]);
        }
        if format!("{:x}", sha2::Digest::finalize(h)) != expected {
            return Err(err(6, "pack digest mismatch"));
        }
        if io(t.as_file().metadata())?.len() != size {
            return Err(err(6, "pack truncated"));
        }
        io(t.as_file().sync_all())?;
        t.persist_noclobber(path)
            .map_err(|_| err(6, "cannot create output"))?;
        println!("{}", json!({"sha256":expected}));
    } else {
        let mut bytes = Vec::new();
        io(r.take(67108865).read_to_end(&mut bytes))?;
        verify(&hash(&bytes))?;
        if o["format"] == "csv" && !args.iter().any(|a| a == "--json") {
            io(std::io::stdout().write_all(&bytes))?;
            return Ok(());
        }
        let result: Value =
            serde_json::from_slice(&bytes).map_err(|_| err(6, "malformed response"))?;
        if name == "logout" {
            io(fs::remove_file(kp))?;
            io(fs::remove_file(p))?;
        }
        println!("{result}");
    }
    Ok(())
}

fn response_signature(status: u16, headers: &reqwest::header::HeaderMap) -> R<Vec<u8>> {
    let mut values = headers.get_all("x-od-response").iter();
    let Some(header) = values.next() else {
        return if matches!(status, 502..=504) {
            Err(err(5, "unsigned gateway failure; outcome unknown"))
        } else {
            Err(err(6, "missing server signature"))
        };
    };
    if values.next().is_some() {
        return Err(err(6, "ambiguous server signature"));
    }
    B64.decode(header.as_bytes())
        .ok()
        .filter(|s| s.len() == 64)
        .ok_or_else(|| err(6, "invalid server signature"))
}
#[test]
fn unsigned_gateway_is_the_only_transport_exception() {
    let mut headers = reqwest::header::HeaderMap::new();
    for status in [502, 503, 504] {
        assert_eq!(response_signature(status, &headers).unwrap_err().0, 5)
    }
    for status in [200, 201, 301, 401, 403, 409, 429, 500] {
        assert_eq!(response_signature(status, &headers).unwrap_err().0, 6)
    }
    headers.append("x-od-response", "bad".parse().unwrap());
    assert_eq!(response_signature(502, &headers).unwrap_err().0, 6);
    headers.insert("x-od-response", B64.encode([0; 64]).parse().unwrap());
    headers.append("x-od-response", B64.encode([1; 64]).parse().unwrap());
    assert_eq!(response_signature(503, &headers).unwrap_err().0, 6);
}

fn pack_size(
    headers: &reqwest::header::HeaderMap,
    meta: &str,
    status: u16,
    digest: &str,
    pinned: &[u8],
) -> R<u64> {
    let unique = |name: &'static str| -> R<&str> {
        let mut values = headers.get_all(name).iter();
        let v = values
            .next()
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| err(6, "missing signed pack metadata"))?;
        if values.next().is_some() {
            return Err(err(6, "ambiguous pack metadata"));
        }
        Ok(v)
    };
    if unique("x-content-sha256")? != digest {
        return Err(err(6, "conflicting digest"));
    }
    let raw = unique("x-od-response-bytes")?;
    let size = raw
        .parse::<u64>()
        .ok()
        .filter(|n| (22..=0x60000000 + 16777216).contains(n) && n.to_string() == raw)
        .ok_or_else(|| err(6, "invalid pack length"))?;
    let signature = B64
        .decode(
            unique("x-od-response")?
                .strip_prefix("v2.")
                .ok_or_else(|| err(6, "expected pack v2"))?,
        )
        .map_err(|_| err(6, "invalid pack signature"))?;
    let proof = format!("ac.zeo.opendynamics.pack.v2\n{meta}\n{status}\n{size}\n{digest}");
    UnparsedPublicKey::new(&ED25519, pinned)
        .verify(proof.as_bytes(), &signature)
        .map_err(|_| err(6, "invalid signed length"))?;
    Ok(size)
}
