// Only socket framing, admission and small responses run on reactor threads.
use super::*;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::{
    convert::Infallible,
    sync::{Arc, RwLock},
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    net::TcpListener,
    sync::{OwnedSemaphorePermit, Semaphore},
    time::timeout,
};
pub(super) type Request = hyper::Request<Vec<u8>>;
pub(super) type Response = hyper::Response<UnsyncBoxBody<Bytes, std::io::Error>>;
pub(super) type Status<T> = std::result::Result<T, u16>;
pub(super) fn field<'a>(r: &'a Request, k: &str) -> Option<&'a str> {
    let mut values = r.headers().get_all(k).iter();
    let s = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(s)
}
pub(super) fn json_reply(status: u16, value: String) -> Response {
    let body = Full::new(Bytes::from(value))
        .map_err(|never| match never {})
        .boxed_unsync();
    let mut r = hyper::Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(body)
        .unwrap();
    if status == 503 {
        r.headers_mut().insert("retry-after", "2".parse().unwrap());
    }
    r
}
pub(super) fn file_reply(file: fs::File, len: u64, permit: OwnedSemaphorePermit) -> Response {
    // One chunk at a time, with backpressure. No SQLite or staging permit here.
    let chunks = futures_util::stream::try_unfold(
        (tokio::fs::File::from_std(file), permit),
        |(mut file, permit)| async move {
            let mut buf = vec![0; 65536];
            let n = file.read(&mut buf).await?;
            if n == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            buf.truncate(n);
            Ok(Some((Frame::data(Bytes::from(buf)), (file, permit))))
        },
    );
    hyper::Response::builder()
        .header("content-type", "application/zip")
        .header("content-length", len)
        .body(StreamBody::new(chunks).boxed_unsync())
        .unwrap()
}
struct State {
    app: u16,
    login: Arc<RwLock<Login>>,
    dispatch: Option<Arc<agent::Dispatch>>,
    auth: Arc<Semaphore>,
    ingress: Arc<Semaphore>,
    large: Arc<Semaphore>,
}
async fn handle(req: hyper::Request<Incoming>, port: u16, state: Arc<State>) -> Status<Response> {
    let originals = port != state.app;
    let (parts, stream) = req.into_parts();
    let mut req = Request::from_parts(parts, vec![]);
    if req.uri().authority().is_some()
        || !["127.0.0.1", "localhost", "[::1]"]
            .iter()
            .any(|h| field(&req, "host") == Some(format!("{h}:{port}").as_str()))
    {
        return Ok(json_reply(
            403,
            json!({"error":"unexpected host"}).to_string(),
        ));
    }
    if req.method() == "GET" && req.uri().path() == "/health" {
        return Ok(json_reply(200,json!({"status":"ok","version":format!("v{}",serde_json::from_str::<Value>(include_str!("../../../apps/api/package.json")).unwrap()["version"].as_str().unwrap())}).to_string()));
    }
    let agent = !originals
        && req.method() == "POST"
        && req.uri() == "/api/agent"
        && field(&req, "x-opendynamics") == Some("1")
        && !req.headers().contains_key("origin")
        && field(&req, "x-od-command").is_some()
        && field(&req, "x-od-proof").is_some()
        && state.dispatch.is_some();
    let deadline = Instant::now() + Duration::from_secs(15);
    let _slot = if agent { &state.ingress } else { &state.auth }
        .clone()
        .try_acquire_owned()
        .map_err(|_| 503u16)?;
    let large = agent
        && req
            .headers()
            .get("content-length")
            .and_then(|h| h.to_str().ok()?.parse::<usize>().ok())
            .is_none_or(|n| n > 65536);
    let _memory = if large {
        Some(
            state
                .large
                .clone()
                .try_acquire_owned()
                .map_err(|_| 503u16)?,
        )
    } else {
        None
    };
    if req.method() == "POST" {
        let limit = if large { 5242880 } else { 65536 };
        match timeout(
            Duration::from_secs(10),
            Limited::new(stream, limit).collect(),
        )
        .await
        {
            Err(_) => return Err(408),
            Ok(Err(_)) => {
                return Ok(json_reply(
                    413,
                    json!({"error":"request body too large"}).to_string(),
                ));
            }
            Ok(Ok(body)) => *req.body_mut() = body.to_bytes().to_vec(),
        }
    }
    if agent {
        return state
            .dispatch
            .as_ref()
            .unwrap()
            .run(req, deadline, state.login.clone(), _memory)
            .await;
    }
    tokio::task::spawn_blocking(move || {
        let _keep = _slot;
        let mut login = state.login.write().map_err(|_| 503u16)?;
        let (code, v) = route(&mut req, port, originals, &mut login);
        Ok(json_reply(code, v.to_string()))
    })
    .await
    .map_err(|_| 503u16)?
}
async fn listen(listener: TcpListener, port: u16, state: Arc<State>) -> std::io::Result<()> {
    let sockets = Arc::new(Semaphore::new(320));
    let csp = if port != state.app {
        format!(
            "default-src 'self'; frame-ancestors http://127.0.0.1:{} http://localhost:{}; base-uri 'none'; form-action 'none'",
            state.app, state.app
        )
    } else {
        "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'".into()
    };
    loop {
        let (sock, _) = listener.accept().await?;
        let Ok(permit) = sockets.clone().try_acquire_owned() else {
            continue;
        };
        let state = state.clone();
        let csp = csp.clone();
        tokio::spawn(async move {
            let _hold = permit;
            let svc = service_fn(move |req| {
                let state = state.clone();
                let csp = csp.clone();
                async move {
                    let mut res = handle(req, port, state).await.unwrap_or_else(|code| {
                        json_reply(code, json!({"error":"request refused"}).to_string())
                    });
                    for (k, v) in [
                        ("cache-control", "no-store"),
                        ("x-content-type-options", "nosniff"),
                        ("referrer-policy", "no-referrer"),
                        ("content-security-policy", &csp),
                    ] {
                        res.headers_mut().insert(k, v.parse().unwrap());
                    }
                    Ok::<_, Infallible>(res)
                }
            });
            let conn = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(5))
                .max_buf_size(32768)
                .keep_alive(false)
                .serve_connection(TokioIo::new(sock), svc);
            let _ = timeout(Duration::from_secs(120), conn).await;
        });
    }
}
pub(super) async fn run(app: u16, preview: u16, login: Login) -> Result<()> {
    let dir = login.dir.clone().unwrap();
    let dispatch = if dir.join("operations.required").try_exists()? {
        Some(agent::start(dir, app)?)
    } else {
        None
    };
    let state = Arc::new(State {
        app,
        login: Arc::new(RwLock::new(login)),
        dispatch,
        auth: Arc::new(Semaphore::new(16)),
        ingress: Arc::new(Semaphore::new(160)),
        large: Arc::new(Semaphore::new(8)),
    });
    let main = TcpListener::bind(("127.0.0.1", app)).await?;
    let files = TcpListener::bind(("127.0.0.1", preview)).await?;
    futures_util::future::try_join(
        listen(main, app, state.clone()),
        listen(files, preview, state),
    )
    .await?;
    Ok(())
}
