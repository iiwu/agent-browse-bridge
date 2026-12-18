//! Built-in web console (src/web/server.ts): serves public/index.html and a JSON + SSE API under /api/*.
//! Auth: bearer token (or ?token= for SSE).
use crate::config::Config;
use crate::hub::Hub;
use crate::session::Sessions;
use crate::session::TaskRef;
use anyhow::Result;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_stream::wrappers::ReceiverStream;

pub struct WebDeps {
    pub cfg: Config,
    pub cfg_path: PathBuf,
    pub token: String,
    pub hub: Arc<Hub>,
    pub sessions: Arc<Sessions>,
    pub browse: Arc<crate::browse::Browse>,
    pub started_at: std::time::Instant,
    pub public_dir: PathBuf,
    pub sites: Vec<(String, String, Option<String>)>, // (site, tab, browser)
    pub updater: Arc<crate::update::Updater>,
}

pub async fn serve(deps: Arc<WebDeps>, addr: SocketAddr, log: Arc<dyn Fn(String) + Send + Sync>) -> Result<()> {
    let listener = TcpListener::bind(addr).await?;
    (log)(format!("web console listening on {addr}"));
    loop {
        let (stream, _) = listener.accept().await?;
        let d = deps.clone();
        tokio::spawn(async move {
            let _ = hyper::server::conn::http1::Builder::new().keep_alive(true).serve_connection(TokioIo::new(stream), service_fn(move |req| handle(req, d.clone()))).await;
        });
    }
}

fn authorized(deps: &WebDeps, req: &Request<Incoming>, query: &str) -> bool {
    let h = req.headers().get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
    if let Some(t) = h.strip_prefix("Bearer ") { if t == deps.token { return true; } }
    for kv in query.split('&') { if let Some((k, v)) = kv.split_once('=') { if k == "token" && v == deps.token { return true; } } }
    false
}

fn json_resp(status: StatusCode, v: Value) -> Response<Full<Bytes>> {
    Response::builder().status(status).header("content-type", "application/json; charset=utf-8").body(Full::new(Bytes::from(v.to_string()))).unwrap()
}
fn err_resp(status: StatusCode, msg: &str) -> Response<Full<Bytes>> { json_resp(status, json!({ "error": msg })) }
fn text_resp(status: StatusCode, ctype: &str, body: String) -> Response<Full<Bytes>> {
    Response::builder().status(status).header("content-type", ctype).body(Full::new(Bytes::from(body))).unwrap()
}

async fn read_body(req: Request<Incoming>) -> Vec<u8> {
    req.into_body().collect().await.map(|c| c.to_bytes().to_vec()).unwrap_or_default()
}

type Boxed = http_body_util::combinators::BoxBody<Bytes, Infallible>;

async fn handle(req: Request<Incoming>, deps: Arc<WebDeps>) -> Result<Response<Boxed>, Infallible> {
    match handle_inner(req, deps).await {
        Ok(r) => Ok(r),
        Err(e) => Ok(err_resp(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).map(|b| b.boxed())),
    }
}

async fn handle_inner(req: Request<Incoming>, deps: Arc<WebDeps>) -> Result<Response<Boxed>, anyhow::Error> {
    fn jresp(s: StatusCode, v: Value) -> Response<Boxed> { json_resp(s, v).map(|b| b.boxed()) }
    fn eresp(s: StatusCode, m: &str) -> Response<Boxed> { err_resp(s, m).map(|b| b.boxed()) }
    fn tresp(s: StatusCode, c: &str, b: String) -> Response<Boxed> { text_resp(s, c, b).map(|x| x.boxed()) }
    // (body uses j/e/t so every branch yields the same boxed body type)
    let (parts, body) = req.into_parts();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().unwrap_or("").to_string();
    let method = parts.method.clone();
    let req = Request::from_parts(parts.clone(), body);
    let q: HashMap<String, String> = query.split('&').filter_map(|kv| kv.split_once('=').map(|(k, v)| (k.to_string(), urldecode(v)))).collect();

    // Public: health, the page itself (the token lives in the URL fragment and is checked by the page script).
    if method == Method::GET && path == "/api/health" {
        return Ok(jresp(StatusCode::OK, json!({ "ok": true, "uptimeSec": deps.started_at.elapsed().as_secs() })));
    }
    if method == Method::GET && path == "/api/health/browser" {
        let st = deps.browse.status().await;
        let ok = st.get("connected").and_then(|c| c.as_bool()).unwrap_or(false) || st.get("extension").and_then(|e| e.get("browserConnected")).and_then(|b| b.as_bool()).unwrap_or(false);
        return Ok(jresp(if ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE }, json!({ "ok": ok })));
    }
    if (method == Method::GET || method == Method::HEAD) && (path == "/" || path == "/index.html" || path == "/favicon.ico") {
        match std::fs::read(deps.public_dir.join("index.html")) {
            Ok(html) => return Ok(tresp(StatusCode::OK, "text/html; charset=utf-8", String::from_utf8_lossy(&html).into_owned())),
            Err(_) => return Ok(eresp(StatusCode::NOT_FOUND, "index.html missing")),
        }
    }
    if !authorized(&deps, &req, &query) {
        return Ok(eresp(StatusCode::UNAUTHORIZED, "unauthorized"));
    }

    if method == Method::GET && path == "/api/events" {
        return Ok(sse(deps));
    }
    if method == Method::GET && path == "/api/status" {
        return Ok(jresp(StatusCode::OK, status(&deps).await));
    }
    if method == Method::GET && path == "/api/version" {
        // Force a fresh check (the console's "check for updates" button).
        let u = deps.updater.clone();
        let _ = u.check().await;
        return Ok(jresp(StatusCode::OK, u.snapshot()));
    }
    if method == Method::POST && path == "/api/update" {
        // Download the latest release and hand it to the supervisor, which swaps it in and restarts the hub.
        return Ok(match deps.updater.install().await {
            Ok(v) => jresp(StatusCode::OK, json!({ "ok": true, "installing": v, "note": "supervisor restarts the hub into the new version" })),
            Err(e) => eresp(StatusCode::BAD_GATEWAY, &e.to_string()),
        });
    }
    if method == Method::GET && path == "/api/tasks" {
        if q.get("cached").map(|v| v == "1").unwrap_or(false) {
            return Ok(jresp(StatusCode::OK, serde_json::to_value(deps.sessions.cached_lists()).unwrap_or(Value::Null)));
        }
        let refresh = q.get("refresh").map(|v| v == "1").unwrap_or(false);
        if let Some(site) = q.get("site") {
            if !deps.hub.sites().iter().any(|s| s == site) { return Ok(eresp(StatusCode::BAD_REQUEST, "unknown site")); }
            return Ok(jresp(StatusCode::OK, serde_json::to_value(deps.sessions.task_list(site, refresh).await).unwrap_or(Value::Null)));
        }
        return Ok(jresp(StatusCode::OK, serde_json::to_value(deps.sessions.task_lists(refresh).await).unwrap_or(Value::Null)));
    }
    if method == Method::GET && path == "/api/history" {
        let ck = q.get("chatKey").cloned().unwrap_or_default();
        let mut items: Vec<Value> = deps.hub.bus.inbounds.lock().iter().filter(|e| e["chatKey"] == ck.as_str()).cloned().collect();
        items.extend(deps.hub.bus.replies.lock().iter().filter(|e| e["chatKey"] == ck.as_str()).cloned());
        items.sort_by_key(|e| e["ts"].as_i64().unwrap_or(0));
        return Ok(jresp(StatusCode::OK, json!({ "items": items })));
    }
    if method == Method::GET && path == "/api/config" {
        let cfg = std::fs::read_to_string(&deps.cfg_path).unwrap_or_default();
        let mut v: Value = serde_yaml::from_str(&cfg).unwrap_or(Value::Null);
        mask_secrets(&mut v);
        return Ok(jresp(StatusCode::OK, json!({ "path": deps.cfg_path, "config": v })));
    }
    if method == Method::PUT && path == "/api/config" {
        let body = read_body(req).await;
        let Ok(v) = serde_json::from_slice::<Value>(&body) else { return Ok(eresp(StatusCode::BAD_REQUEST, "bad json")) };
        let yaml = serde_yaml::to_string(&v).unwrap_or_default();
        if let Err(e) = std::fs::write(&deps.cfg_path, yaml) { return Ok(eresp(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string())); }
        return Ok(jresp(StatusCode::OK, json!({ "ok": true, "path": deps.cfg_path })));
    }
    if method == Method::POST && path == "/api/channels/reload" {
        return Ok(jresp(StatusCode::OK, json!({ "channels": [] , "note": "IM channels are not part of the Rust hub yet" })));
    }
    if method == Method::POST && path == "/api/tabs/close" {
        let body = read_body(req).await;
        let Ok(v) = serde_json::from_slice::<Value>(&body) else { return Ok(eresp(StatusCode::BAD_REQUEST, "bad json")) };
        let Some(tab) = v["tab"].as_i64() else { return Ok(eresp(StatusCode::BAD_REQUEST, "tab must be a numeric tab id")) };
        if tab <= 0 || deps.sites.iter().any(|(_, t, _)| t == &tab.to_string()) { return Ok(eresp(StatusCode::BAD_REQUEST, "refusing to close")); }
        let r = deps.browse.call("tabs", json!({"action":"close","tab":tab}), 15_000).await;
        return Ok(match r { Ok(_) => jresp(StatusCode::OK, json!({"ok":true})), Err(e) => eresp(StatusCode::BAD_GATEWAY, &e.to_string()) });
    }

    // ---- session API ----
    if method == Method::POST && path.starts_with("/api/session/") {
        let body = read_body(req).await;
        let v: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let r: TaskRef = serde_json::from_value(v.clone()).unwrap_or_default();
        if r.site.is_empty() || r.name.is_empty() { return Ok(eresp(StatusCode::BAD_REQUEST, "site and name are required")); }
        let op = path.trim_start_matches("/api/session/").to_string();
        let result: anyhow::Result<Value> = match op.as_str() {
            "open" => deps.sessions.open(&r).await.map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
            "read" => deps.sessions.read(&r).await.map(|v| serde_json::to_value(v).unwrap_or(Value::Null)),
            "older" => deps.sessions.older(&r).await,
            "send" => {
                let text = v.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string();
                let files: Vec<String> = v.get("files").and_then(|f| f.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
                deps.hub.bus.log("info", format!("web/web:{}:{} -> {}:{}: {}", r.site, r.name, r.site, r.name, text.chars().take(80).collect::<String>()));
                let d = deps.clone(); let rr = r.clone();
                tokio::spawn(async move { let _ = d.sessions.send(&rr, &text, files).await; });
                Ok(json!({"ok": true}))
            }
            "decide" => {
                let mid = v.get("messageId").and_then(|m| m.as_str()).unwrap_or("").to_string();
                let opt = v.get("option").and_then(|m| m.as_str()).unwrap_or("").to_string();
                if mid.is_empty() || opt.is_empty() { return Ok(eresp(StatusCode::BAD_REQUEST, "site, name, messageId, option are required")); }
                deps.sessions.decide(&r, &mid, &opt).await.map(|_| json!({"ok":true}))
            }
            "rename" | "archive" | "delete" | "unarchive" => {
                let res = match op.as_str() {
                    "rename" => { let n = v.get("newName").and_then(|m| m.as_str()).unwrap_or("").to_string(); if n.trim().is_empty() { return Ok(eresp(StatusCode::BAD_REQUEST, "newName is required")); } deps.sessions.rename(&r, n.trim()).await }
                    "archive" => deps.sessions.archive(&r).await,
                    "unarchive" => deps.sessions.unarchive(&r).await,
                    _ => deps.sessions.remove(&r).await,
                };
                res.map(|_| json!({"ok":true}))
            }
            _ => Ok(Value::Null),
        };
        return Ok(match result { Ok(v) if !v.is_null() => jresp(StatusCode::OK, v), Ok(_) => eresp(StatusCode::NOT_FOUND, "unknown session op"), Err(e) => eresp(StatusCode::BAD_GATEWAY, &e.to_string()) });
    }
    if method == Method::POST && path == "/api/ask" {
        let body = read_body(req).await;
        let v: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let r = TaskRef { site: v["site"].as_str().unwrap_or("").into(), name: v["task"].as_str().unwrap_or("").into(), url: v["url"].as_str().map(String::from), full: None };
        let text = v["text"].as_str().unwrap_or("");
        let timeout = v["timeoutMs"].as_u64();
        let _ = timeout;
        if r.site.is_empty() || r.name.is_empty() || text.is_empty() { return Ok(eresp(StatusCode::BAD_REQUEST, "site, task, text are required")); }
        return Ok(match deps.sessions.ask(&r.into(), text, vec![], timeout).await { Ok(v) => jresp(StatusCode::OK, v), Err(e) => eresp(StatusCode::BAD_REQUEST, &e.to_string()) });
    }
    if method == Method::GET && path == "/api/attachment" {
        let r = TaskRef { site: q.get("site").cloned().unwrap_or_default(), name: q.get("name").cloned().unwrap_or_default(), url: None, full: None };
        let file = q.get("file").cloned().unwrap_or_default();
        if r.site.is_empty() || r.name.is_empty() || file.is_empty() { return Ok(eresp(StatusCode::BAD_REQUEST, "site, name, file are required")); }
        return Ok(match deps.sessions.download(&r.into(), &file).await {
            Ok(f) => { let bytes = std::fs::read(&f.path).unwrap_or_default(); let _ = std::fs::remove_file(&f.path); tresp(StatusCode::OK, &f.mime, String::from_utf8_lossy(&bytes).into_owned()) }
            Err(e) => eresp(StatusCode::BAD_GATEWAY, &e.to_string()),
        });
    }
    if path == "/mcp" || path == "/api/simulate" {
        return Ok(eresp(StatusCode::NOT_IMPLEMENTED, "not ported yet"));
    }
    Ok(eresp(StatusCode::NOT_FOUND, "not found"))
}


fn urldecode(s: &str) -> String {
    let b = s.as_bytes(); let mut out = Vec::new(); let mut i = 0;
    while i < b.len() {
        match b[i] { b'%' if i + 2 < b.len() => { if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) { out.push(v); i += 3; continue } out.push(b'%'); i += 1 } b'+' => { out.push(b' '); i += 1 } c => { out.push(c); i += 1 } }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn mask_secrets(v: &mut Value) {
    const KEYS: &[&str] = &["appSecret", "clientSecret", "relayToken", "token"];
    fn walk(v: &mut Value) {
        match v {
            Value::Object(m) => { for (k, x) in m.iter_mut() { if KEYS.contains(&k.as_str()) { if let Some(s) = x.as_str() { if !s.is_empty() { *x = Value::String(format!("********{}", &s[s.len().saturating_sub(4)..])); } } } else { walk(x) } } }
            Value::Array(a) => a.iter_mut().for_each(walk),
            _ => {}
        }
    }
    walk(v);
}

async fn status(deps: &WebDeps) -> Value {
    let relay = deps.browse.status().await;
    let current = deps.sessions.current().await;
    let activities = deps.sessions.activities().await;
    let blocked: Value = activities.iter().map(|(k, v)| (k.clone(), json!(v.blocked.clone().unwrap_or_default()))).collect::<serde_json::Map<String, Value>>().into();
    let caps: Value = deps.hub.sites().iter().map(|s| { let c = deps.hub.adapter(s).map(|a| a.caps()).unwrap_or_default(); (s.clone(), json!({"rename": c.rename, "archive": c.archive, "unarchive": c.unarchive, "del": c.del})) }).collect::<serde_json::Map<String, Value>>().into();
    let sites: Vec<Value> = deps.sites.iter().map(|(s, t, b)| json!({"site": s, "tab": t, "browser": b})).collect();
    json!({
        "uptimeSec": deps.started_at.elapsed().as_secs(),
        "version": deps.updater.snapshot(),
        "relay": relay,
        "channels": [],
        "tabs": null,
        "bindings": [],
        "seenChats": [],
        "defaultTask": deps.cfg.default_task.as_ref().map(|d| json!({"site": d.site, "name": d.name})).unwrap_or(json!({"site":"hark","name":"Main chat"})),
        "tracker": {"pollMs": deps.hub.tracker.poll_ms, "quietPolls": deps.hub.tracker.quiet_polls, "timeoutMs": deps.hub.tracker.timeout_ms},
        "current": current,
        "activity": activities,
        "blocked": blocked,
        "caps": caps,
        "sites": sites,
        "configPath": deps.cfg_path,
        "notify": null,
        "counts": {"logs": deps.hub.bus.logs.lock().len(), "traces": deps.hub.bus.traces.lock().len(), "inbound": deps.hub.bus.inbounds.lock().len(), "replies": deps.hub.bus.replies.lock().len()},
    })
}

fn sse(deps: Arc<WebDeps>) -> Response<Boxed> {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<hyper::body::Frame<Bytes>, Infallible>>(64);
    let mut sub = deps.hub.bus.subscribe();
    tokio::spawn(async move {
        let frame = |event: &str, data: &Value| -> Result<hyper::body::Frame<Bytes>, Infallible> { Ok(hyper::body::Frame::data(Bytes::from(format!("event: {event}\ndata: {data}\n\n")))) };
        // Replay the recent tail, then mark live: the console raises notices only for events after "live".
        let tail = |b: &Mutex<Vec<Value>>, n: usize| -> Vec<Value> { b.lock().iter().rev().take(n).rev().cloned().collect() };
        let (logs, traces, inbounds, replies) = (tail(&deps.hub.bus.logs, 100), tail(&deps.hub.bus.traces, 100), tail(&deps.hub.bus.inbounds, 50), tail(&deps.hub.bus.replies, 50));
        for e in logs { if tx.send(frame("log", &e)).await.is_err() { return; } }
        for e in traces { if tx.send(frame("trace", &e)).await.is_err() { return; } }
        for e in inbounds { if tx.send(frame("inbound", &e)).await.is_err() { return; } }
        for e in replies { if tx.send(frame("reply", &e)).await.is_err() { return; } }
        if tx.send(Ok(hyper::body::Frame::data(Bytes::from_static(b"event: live\ndata: {}\n\n")))).await.is_err() { return; }
        let mut ping = tokio::time::interval(std::time::Duration::from_secs(20));
        loop {
            tokio::select! {
                Ok((kind, e)) = sub.recv() => {
                    let ev = match kind { "log" => "log", "trace" => "trace", "inbound" => "inbound", _ => "reply" };
                    if tx.send(frame(ev, &e)).await.is_err() { return; }
                }
                _ = ping.tick() => { if tx.send(Ok(hyper::body::Frame::data(Bytes::from_static(b": ping\n\n")))).await.is_err() { return; } }
            }
        }
    });
    let stream = ReceiverStream::new(rx);
    let body: Boxed = http_body_util::combinators::BoxBody::new(http_body_util::StreamBody::new(stream));
    Response::builder().status(StatusCode::OK).header("content-type", "text/event-stream").header("cache-control", "no-store").header("connection", "keep-alive").body(body).unwrap()
}
