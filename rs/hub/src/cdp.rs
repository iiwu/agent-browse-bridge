//! CDP driver: hub talks Chrome DevTools Protocol directly to a dedicated Edge profile started with
//! `--remote-debugging-port`, skipping the Browse relay + extension. Same primitive surface as `Browse`
//! (see driver.rs); page adapters and their JS are unchanged.
//!
//! Transport notes:
//! - Plain `ws://127.0.0.1` only, so the WebSocket client below is a minimal RFC 6455 implementation
//!   (handshake, masked client frames, fragmentation, ping/pong). No new dependency: CI builds with
//!   `--locked` and the hub is a single exe; a TLS-capable ws stack would be dead weight here.
//! - One CDP session (WebSocket) per tab target, one call at a time per tab (same chain discipline as
//!   the relay path); different tabs run truly in parallel.
//! - Never passes `--enable-automation`: `navigator.webdriver` stays false, the page sees a normal Edge.
//! - The debugging port is unauthenticated by design; that is why this drives a DEDICATED profile
//!   (muse/hark login only), never the daily one.
use crate::browse::{is_ref, BrowseError, TabOpts};
use crate::config::CdpCfg;
use crate::types::SiteId;
use anyhow::{anyhow, Result};
use base64::Engine;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Mutex as AsyncMutex;

pub struct Cdp {
    cfg: CdpCfg,
    http: reqwest::Client,
    /// tab id -> CDP target id (the dedicated browser's page targets we claimed).
    targets: Arc<Mutex<HashMap<String, String>>>,
    tab_opts: Arc<Mutex<HashMap<String, TabOpts>>>,
    sessions: Arc<Mutex<HashMap<String, Arc<AsyncMutex<Option<Arc<Session>>>>>>>,
    tab_chains: Arc<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
    /// Snapshot refs (e1, e2, …) from the last snapshot per tab -> backendDOMNodeId, for click/press/fill by ref.
    refs: Arc<Mutex<HashMap<String, HashMap<String, i64>>>>,
    last_call: Arc<Mutex<HashMap<String, Instant>>>,
    status_cache: Arc<Mutex<Option<(Instant, Value)>>>,
    launching: Arc<AsyncMutex<()>>,
    /// Serializes target claiming so two tabs on one host cannot claim the same page target.
    claim_lock: Arc<AsyncMutex<()>>,
    pub on_call: Option<Arc<dyn Fn(&str, u64, bool, Option<&str>) + Send + Sync>>,
    pub log: Arc<dyn Fn(String) + Send + Sync>,
    /// Page-change events from the injected MutationObserver: (tab id, kind). Set by main once the
    /// tab->site map and the event bus exist; absent = events dropped (polling still covers everything).
    on_page_event: Arc<Mutex<Option<Arc<dyn Fn(&str, &str) + Send + Sync>>>>,
    /// tab id -> event channel state ("live" / "degraded: …"), surfaced in status for the diagnostics pane.
    event_state: Arc<Mutex<HashMap<String, String>>>,
    /// tab id -> last emitted event, hub-side coalescing on top of the page-side throttle.
    last_event: Arc<Mutex<HashMap<String, Instant>>>,
}

/// One CDP session: a background reader task owns the socket's read half and dispatches responses to
/// pending calls by id and protocol events (Runtime.bindingCalled from the page observer, navigation)
/// to the page-event callback. Calls therefore never swallow events while waiting for a response —
/// the old read-until-my-id loop discarded exactly the frames event push needs.
struct Session {
    write: Arc<AsyncMutex<tokio::net::tcp::OwnedWriteHalf>>,
    next_id: std::sync::atomic::AtomicU64,
    pending: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<std::result::Result<Value, String>>>>>,
    alive: Arc<std::sync::atomic::AtomicBool>,
}

impl Session {
    async fn call(&self, method: &str, params: &Value, timeout_ms: u64) -> Result<Value> {
        if !self.alive.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(anyhow!("{}", BrowseError::msg(method, "connection closed: session dead").classify()));
        }
        let id = self.next_id.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.lock().insert(id, tx);
        let req = cdp_request(id, method, params).to_string();
        let sent = async {
            let frame = encode_frame(0x1, req.as_bytes(), rand::random::<[u8; 4]>());
            let mut w = self.write.lock().await;
            w.write_all(&frame).await
        }.await;
        if let Err(e) = sent {
            self.pending.lock().remove(&id);
            self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
            return Err(anyhow!("{}", BrowseError::msg(method, format!("connection closed: {e}")).classify()));
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(Ok(v))) => parse_cdp_response(&v, method),
            Ok(Ok(Err(e))) => Err(anyhow!("{}", BrowseError::msg(method, format!("connection closed: {e}")).classify())),
            Ok(Err(_)) => Err(anyhow!("{}", BrowseError::msg(method, "connection closed: reader gone").classify())),
            Err(_) => {
                self.pending.lock().remove(&id);
                Err(anyhow!("{}", BrowseError::msg(method, format!("timed out after {timeout_ms} ms waiting for page")).classify()))
            }
        }
    }
}

/// Binding name the injected observer calls; payload is a JSON string {kind}.
pub const PAGE_EVENT_BINDING: &str = "__agentBridgePageEvent";

/// Observer injected into every managed page (current document + addScriptToEvaluateOnNewDocument).
/// Fingerprint-gated: a mutation only notifies when the last message (id + text length + count) or the
/// busy/awaiting markers actually changed, so composer typing, clocks and hover churn stay silent.
/// Trailing-throttled to one event per 200 ms. Read-only; no agent quota.
pub const OBSERVER_JS: &str = r#"(() => {
  if (window.__abPageObserver) return 'already';
  const fp = () => {
    const items = document.querySelectorAll('[data-message-item], [data-bubble-id], [data-testid="message-bubble"]');
    const last = items[items.length - 1];
    const msg = items.length + '|' + (last ? (last.getAttribute('data-message-id') || last.getAttribute('data-bubble-id') || '') + '|' + (last.textContent || '').length : '');
    const stop = [...document.querySelectorAll('button')].some((b) => /^(stop|cancel)/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
    const typing = !!document.querySelector('[data-testid="hatch-chat-typing-indicator"], [data-pel-impression^="status_"], [data-testid="run-narration"], [data-testid="live-run-pill"]');
    const read = [...document.querySelectorAll('[data-testid="message-bubble"] [role="status"]')].some((e) => /^(\.\.\.|…)?\s*read$/i.test((e.textContent || '').replace(/\s+/g, ' ').trim()));
    const ask = !!document.querySelector('[data-entry-kind="ask"], [data-entry-kind="window"]');
    return { msg, act: [stop, typing, read, ask, location.pathname].join('|') };
  };
  let cur = fp(), timer = 0;
  const fire = () => {
    timer = 0;
    const next = fp();
    const kind = next.msg !== cur.msg ? 'transcript' : next.act !== cur.act ? 'activity' : '';
    cur = next;
    if (kind && typeof window.__agentBridgePageEvent === 'function') {
      try { window.__agentBridgePageEvent(JSON.stringify({ kind })); } catch (e) {}
    }
  };
  const obs = new MutationObserver(() => { if (!timer) timer = setTimeout(fire, 200); });
  const start = () => { if (document.documentElement) obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true }); };
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
  window.__abPageObserver = obs;
  return 'installed';
})()"#;

/// Parse a binding payload into its event kind; anything malformed is dropped, never an error.
pub fn parse_page_event(payload: &str) -> Option<&'static str> {
    let v: Value = serde_json::from_str(payload).ok()?;
    match v.get("kind").and_then(|k| k.as_str()) {
        Some("transcript") => Some("transcript"),
        Some("activity") => Some("activity"),
        _ => None,
    }
}

/// Hub-side coalescing: at most one emitted event per tab per 150 ms (navigation always passes).
pub fn should_emit(last: Option<Instant>, now: Instant, kind: &str) -> bool {
    kind == "navigated" || last.map(|t| now.duration_since(t) >= Duration::from_millis(150)).unwrap_or(true)
}

impl Cdp {
    pub fn new(cfg: CdpCfg, log: Arc<dyn Fn(String) + Send + Sync>, trace: Option<Arc<dyn Fn(&str, u64, bool, Option<&str>) + Send + Sync>>) -> Self {
        Cdp {
            cfg,
            http: reqwest::Client::builder().timeout(Duration::from_secs(15)).build().unwrap_or_default(),
            targets: Arc::default(),
            tab_opts: Arc::default(),
            sessions: Arc::default(),
            tab_chains: Arc::default(),
            refs: Arc::default(),
            last_call: Arc::default(),
            status_cache: Arc::default(),
            launching: Arc::default(),
            claim_lock: Arc::default(),
            on_call: trace,
            log,
            on_page_event: Arc::default(),
            event_state: Arc::default(),
            last_event: Arc::default(),
        }
    }

    fn base(&self) -> String { format!("http://127.0.0.1:{}", self.cfg.port) }
    fn chain(&self, tab: &str) -> Arc<AsyncMutex<()>> {
        self.tab_chains.lock().entry(tab.to_string()).or_insert_with(|| Arc::new(AsyncMutex::new(()))).clone()
    }
    pub fn last_call(&self, tab: &str) -> Option<Instant> { self.last_call.lock().get(tab).copied() }
    pub fn tabs_for_site(&self, site: &SiteId) -> Option<TabOpts> { self.tab_opts.lock().get(site).cloned() }

    fn trace(&self, tool: &str, t0: Instant, r: &Result<Value>) {
        if let Some(f) = &self.on_call {
            match r { Ok(_) => f(tool, t0.elapsed().as_millis() as u64, true, None), Err(e) => f(tool, t0.elapsed().as_millis() as u64, false, Some(&e.to_string())) }
        }
    }

    // ---- browser lifecycle -------------------------------------------------

    async fn version(&self) -> Result<Value> {
        let v: Value = self.http.get(format!("{}/json/version", self.base())).send().await
            .map_err(|e| anyhow!("{}", BrowseError::msg("cdp", format!("connection refused: {e}")).classify()))?
            .json().await.map_err(|e| anyhow!("cdp /json/version: {e}"))?;
        Ok(v)
    }

    /// Resolve once the debugging port answers; launch the dedicated browser first when configured.
    /// Concurrent callers share one launch attempt.
    async fn ensure_browser(&self) -> Result<()> {
        if self.version().await.is_ok() { return Ok(()); }
        if !self.cfg.auto_launch {
            return Err(anyhow!("cdp: 127.0.0.1:{} 无响应，且 cdp.autoLaunch=false；请手动以 --remote-debugging-port={} 启动专用 Edge profile", self.cfg.port, self.cfg.port));
        }
        let _g = self.launching.lock().await;
        if self.version().await.is_ok() { return Ok(()); }
        self.launch().await
    }

    fn exe_path(&self) -> Option<String> {
        if let Some(p) = &self.cfg.exe_path { return Some(p.clone()); }
        // Default Edge install locations on Windows.
        for p in [
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
            "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ] {
            if std::path::Path::new(p).exists() { return Some(p.to_string()); }
        }
        None
    }

    fn profile_dir(&self) -> String {
        if let Some(p) = &self.cfg.profile_dir { return p.clone(); }
        let local = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| std::env::temp_dir().to_string_lossy().into_owned());
        // Legacy flat config keeps the original dir (login survives); named profiles get their own.
        if self.cfg.legacy_default_dir { format!("{local}\\agent-bridge\\edge-cdp-profile") }
        else { format!("{local}\\agent-bridge\\edge-cdp-profile-{}", self.cfg.name) }
    }
    pub fn profile_name(&self) -> &str { &self.cfg.name }

    pub fn set_page_event_handler(&self, f: Arc<dyn Fn(&str, &str) + Send + Sync>) {
        *self.on_page_event.lock() = Some(f);
    }


    async fn launch(&self) -> Result<()> {
        let exe = self.exe_path().ok_or_else(|| anyhow!("cdp: 找不到 msedge.exe，请在 config.yaml 的 cdp.exePath 指定"))?;
        let profile = self.profile_dir();
        let _ = std::fs::create_dir_all(&profile);
        (self.log)(format!("cdp[{}]: 启动专用 Edge（profile {profile}，调试端口 {}）…", self.cfg.name, self.cfg.port));
        let mut cmd = std::process::Command::new(&exe);
        cmd.args([
            format!("--remote-debugging-port={}", self.cfg.port),
            format!("--user-data-dir={profile}"),
            "--no-first-run".to_string(),
            "--no-default-browser-check".to_string(),
            // Keep the managed pages from being discarded/frozen while idle (the heartbeat's job, done by policy).
            "--disable-features=IntensiveWakeUpThrottling".to_string(),
        ]);
        if self.cfg.start_minimized { cmd.arg("--start-minimized"); }
        cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0000_0008); // DETACHED_PROCESS: hub restarts must not take the browser down
        }
        cmd.spawn().map_err(|e| anyhow!("cdp: 启动 Edge 失败: {e}"))?;
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(40) {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if self.version().await.is_ok() {
                (self.log)(format!("cdp: Edge 调试端口已就绪（{}s）", t0.elapsed().as_secs()));
                return Ok(());
            }
        }
        Err(anyhow!("cdp: Edge 启动后调试端口 {} 40s 内无响应（profile 目录可能被另一个 Edge 实例占用）", self.cfg.port))
    }

    // ---- targets -----------------------------------------------------------

    async fn list_targets(&self) -> Result<Vec<Value>> {
        self.ensure_browser().await?;
        let v: Value = self.http.get(format!("{}/json/list", self.base())).send().await
            .map_err(|e| anyhow!("{}", BrowseError::msg("cdp", format!("connection refused: {e}")).classify()))?
            .json().await.map_err(|e| anyhow!("cdp /json/list: {e}"))?;
        Ok(v.as_array().cloned().unwrap_or_default())
    }

    fn host_of(url: &str) -> String {
        url.split("://").nth(1).unwrap_or(url).split('/').next().unwrap_or("").to_ascii_lowercase()
    }

    /// The CDP target id for a hub tab id, claiming/creating a page target when needed (ensure_tab's opts
    /// must have been recorded first, which every adapter path does via ensure_ready).
    async fn target_for(&self, tab: &str) -> Result<String> {
        // Claim check-and-insert must be atomic across tabs (multi-account same host): without this,
        // two concurrent first-opens can both find the same unclaimed page and claim it.
        let _claim = self.claim_lock.lock().await;
        self.target_for_locked(tab).await
    }

    async fn target_for_locked(&self, tab: &str) -> Result<String> {
        let list = self.list_targets().await?;
        let pages: Vec<&Value> = list.iter().filter(|t| t.get("type").and_then(|x| x.as_str()) == Some("page")).collect();
        if let Some(id) = self.targets.lock().get(tab).cloned() {
            if pages.iter().any(|t| t.get("id").and_then(|x| x.as_str()) == Some(id.as_str())) { return Ok(id); }
            self.targets.lock().remove(tab);
            self.drop_session(tab);
        }
        let opts = self.tab_opts.lock().get(tab).cloned();
        let claimed: Vec<String> = self.targets.lock().values().cloned().collect();
        // Reuse an unclaimed page already on the site's host (browser restart, hub restart): the login
        // session and the open conversation survive instead of piling up fresh tabs.
        if let Some(o) = &opts {
            let host = Self::host_of(&o.url);
            if let Some(t) = pages.iter().find(|t| {
                let id = t.get("id").and_then(|x| x.as_str()).unwrap_or("");
                !claimed.iter().any(|c| c == id) && Self::host_of(t.get("url").and_then(|x| x.as_str()).unwrap_or("")) == host
            }) {
                let id = t.get("id").and_then(|x| x.as_str()).unwrap_or_default().to_string();
                self.targets.lock().insert(tab.to_string(), id.clone());
                return Ok(id);
            }
        }
        let url = opts.map(|o| o.url).unwrap_or_else(|| "about:blank".into());
        let id = self.new_target(&url).await?;
        self.targets.lock().insert(tab.to_string(), id.clone());
        Ok(id)
    }

    async fn new_target(&self, url: &str) -> Result<String> {
        self.ensure_browser().await?;
        // Chromium >= 111 requires PUT for /json/new.
        let v: Value = self.http.put(format!("{}/json/new?{}", self.base(), urlencoding(url))).send().await
            .map_err(|e| anyhow!("cdp /json/new: {e}"))?
            .json().await.map_err(|e| anyhow!("cdp /json/new: {e}"))?;
        v.get("id").and_then(|x| x.as_str()).map(String::from).ok_or_else(|| anyhow!("cdp /json/new: no target id in {v}"))
    }

    async fn close_target(&self, target_id: &str) {
        let _ = self.http.get(format!("{}/json/close/{target_id}", self.base())).send().await;
    }

    fn drop_session(&self, tab: &str) {
        if let Some(s) = self.sessions.lock().get(tab).cloned() {
            if let Ok(mut g) = s.try_lock() {
                if let Some(sess) = g.take() {
                    sess.alive.store(false, std::sync::atomic::Ordering::SeqCst);
                    // Shut the write half down so TCP FINs and the reader task sees EOF and exits.
                    // Without this the reader (holding the write half for pongs) blocks on recv
                    // forever and every drop leaks a WebSocket + task.
                    let w = sess.write.clone();
                    tokio::spawn(async move {
                        if let Ok(mut h) = w.try_lock() { let _ = h.shutdown().await; }
                        else { let mut h = w.lock().await; let _ = h.shutdown().await; }
                    });
                }
            }
        }
        self.event_state.lock().remove(tab);
    }

    // ---- CDP rpc -----------------------------------------------------------

    /// One CDP request/response on the tab's session; reconnects once on a dead socket (browser restart,
    /// target recreated). Caller holds the tab chain.
    async fn rpc(&self, tab: &str, method: &str, params: Value, timeout_ms: u64) -> Result<Value> {
        let mut last_err: Option<anyhow::Error> = None;
        for attempt in 0..2 {
            match self.rpc_once(tab, method, &params, timeout_ms).await {
                Ok(v) => return Ok(v),
                Err(e) => {
                    // Only a dead socket earns a reconnect. A page exception / protocol error /
                    // timeout says nothing about the transport; dropping the session for those
                    // forced a full re-handshake (and leaked the old socket) per script error.
                    let dead = is_dead_error(&e.to_string());
                    if dead { self.drop_session(tab); }
                    if attempt == 0 && dead { last_err = Some(e); continue; }
                    return Err(e);
                }
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow!("cdp {method} failed")))
    }

    async fn rpc_once(&self, tab: &str, method: &str, params: &Value, timeout_ms: u64) -> Result<Value> {
        let slot = self.sessions.lock().entry(tab.to_string()).or_insert_with(|| Arc::new(AsyncMutex::new(None))).clone();
        let session = {
            let mut guard = slot.lock().await;
            let live = guard.as_ref().filter(|sess| sess.alive.load(std::sync::atomic::Ordering::SeqCst)).cloned();
            match live {
                Some(sess) => sess,
                None => {
                    // Only a fresh session pays the /json/list round trips; a live session goes straight to
                    // the socket (a dead one errors and rpc() reconnects through here).
                    let target_id = self.target_for(tab).await?;
                    let list = self.list_targets().await?;
                    let ws_url = list.iter().find(|t| t.get("id").and_then(|x| x.as_str()) == Some(target_id.as_str()))
                        .and_then(|t| t.get("webSocketDebuggerUrl")).and_then(|x| x.as_str()).map(String::from)
                        .ok_or_else(|| anyhow!("{}", BrowseError::msg(method, "target closed (no webSocketDebuggerUrl)").classify()))?;
                    let (read, write, buf) = Ws::connect(&ws_url).await?;
                    let sess = Arc::new(Session {
                        write: Arc::new(AsyncMutex::new(write)),
                        next_id: std::sync::atomic::AtomicU64::new(1),
                        pending: Arc::default(),
                        alive: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                    });
                    self.spawn_reader(tab.to_string(), sess.alive.clone(), sess.pending.clone(), sess.write.clone(), read, buf);
                    // Domains the primitives rely on; enabling is idempotent and cheap.
                    for d in ["Page.enable", "Runtime.enable", "DOM.enable", "Accessibility.enable"] {
                        let _ = sess.call(d, &json!({}), 10_000).await;
                    }
                    // Page-change events: binding + observer on this document and every future one.
                    // Failure degrades to polling only — logged once per state change, never fatal.
                    let state = match self.install_page_events(&sess).await {
                        Ok(()) => "live".to_string(),
                        Err(e) => format!("degraded: {e}"),
                    };
                    let prev = self.event_state.lock().insert(tab.to_string(), state.clone());
                    if prev.as_deref() != Some(state.as_str()) {
                        (self.log)(format!("cdp[{}] page events for {tab}: {state}", self.cfg.name));
                    }
                    *guard = Some(sess.clone());
                    sess
                }
            }
        };
        session.call(method, params, timeout_ms).await
    }

    async fn install_page_events(&self, sess: &Session) -> Result<()> {
        sess.call("Runtime.addBinding", &json!({ "name": PAGE_EVENT_BINDING }), 10_000).await?;
        sess.call("Page.addScriptToEvaluateOnNewDocument", &json!({ "source": OBSERVER_JS }), 10_000).await?;
        let r = sess.call("Runtime.evaluate", &json!({ "expression": OBSERVER_JS, "returnByValue": true }), 10_000).await?;
        eval_value(&r)?;
        Ok(())
    }

    /// Background socket reader: responses -> pending calls, binding/navigation events -> callback.
    /// On exit every pending call fails as connection-closed and the session is marked dead so the
    /// next rpc reconnects (and re-injects the observer) instead of writing into a corpse.
    fn spawn_reader(&self, tab: String, alive: Arc<std::sync::atomic::AtomicBool>, pending: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<std::result::Result<Value, String>>>>>, write: Arc<AsyncMutex<tokio::net::tcp::OwnedWriteHalf>>, mut read: tokio::net::tcp::OwnedReadHalf, mut buf: Vec<u8>) {
        // The reader captures only the shared pieces it needs (alive/pending/write for pongs), never
        // Arc<Session> or Cdp: holding the session would keep the write half alive as long as the
        // reader blocks on recv, so drop_session could never FIN the socket (the leak in review #1).
        let on_event = self.on_page_event.clone();
        let last_event = self.last_event.clone();
        tokio::spawn(async move {
            let mut assembled: Vec<u8> = Vec::new();
            let emit = |kind: &str| {
                let now = Instant::now();
                {
                    let mut last = last_event.lock();
                    if !should_emit(last.get(&tab).copied(), now, kind) { return; }
                    last.insert(tab.clone(), now);
                }
                if let Some(f) = on_event.lock().clone() { f(&tab, kind); }
            };
            'outer: loop {
                let (fin, opcode, payload) = match recv_frame(&mut read, &mut buf).await {
                    Ok(x) => x,
                    Err(_) => break,
                };
                match opcode {
                    0x9 => { // ping -> pong
                        let frame = encode_frame(0xA, &payload, rand::random::<[u8; 4]>());
                        let mut w = write.lock().await;
                        if w.write_all(&frame).await.is_err() { break; }
                    }
                    0x8 => break,
                    0x1 | 0x2 | 0x0 => {
                        assembled.extend_from_slice(&payload);
                        if !fin { continue 'outer; }
                        let msg = String::from_utf8_lossy(&assembled).into_owned();
                        assembled.clear();
                        let Ok(v) = serde_json::from_str::<Value>(&msg) else { continue };
                        if let Some(id) = v.get("id").and_then(|x| x.as_u64()) {
                            if let Some(tx) = pending.lock().remove(&id) { let _ = tx.send(Ok(v)); }
                            continue;
                        }
                        match v.get("method").and_then(|m| m.as_str()) {
                            Some("Runtime.bindingCalled") => {
                                let name = v.pointer("/params/name").and_then(|x| x.as_str()).unwrap_or("");
                                let payload = v.pointer("/params/payload").and_then(|x| x.as_str()).unwrap_or("");
                                if name == PAGE_EVENT_BINDING {
                                    if let Some(kind) = parse_page_event(payload) { emit(kind); }
                                }
                            }
                            Some("Page.frameNavigated") => {
                                // Main frame only; the observer re-installs itself via
                                // addScriptToEvaluateOnNewDocument, this just prompts a re-read.
                                if v.pointer("/params/frame/parentId").is_none() { emit("navigated"); }
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
            alive.store(false, std::sync::atomic::Ordering::SeqCst);
            let drained: Vec<_> = pending.lock().drain().collect();
            for (_, tx) in drained { let _ = tx.send(Err("websocket closed by browser".into())); }
            // Release our write-half share so the socket fully closes even if the session slot
            // still references it (next rpc sees alive=false and reconnects).
            { let mut w = write.lock().await; let _ = w.shutdown().await; }
        });
    }

    /// eval with the tab chain already held.
    async fn eval_locked(&self, tab: &str, expression: &str) -> Result<Value> {
        let r = self.rpc(tab, "Runtime.evaluate", json!({
            "expression": expression, "returnByValue": true, "awaitPromise": true, "timeout": 110_000,
        }), 120_000).await?;
        eval_value(&r)
    }

    // ---- primitives (same surface as Browse) -------------------------------

    pub async fn call(&self, name: &str, args: Value, timeout_ms: u64) -> Result<Value> {
        let t0 = Instant::now();
        let tab = args.get("tab").and_then(|t| t.as_str()).unwrap_or("").to_string();
        if !tab.is_empty() { self.last_call.lock().insert(tab.clone(), Instant::now()); }
        let r = match name {
            "eval" => {
                let expr = args.get("expression").and_then(|x| x.as_str()).unwrap_or("");
                let chain = self.chain(&tab);
                let _p = chain.lock().await;
                // wait_composer reads either a bare string or {value}; eval() already unwraps.
                match tokio::time::timeout(Duration::from_millis(timeout_ms.max(1_000)), self.eval_locked(&tab, expr)).await {
                    Ok(r) => r,
                    Err(_) => Err(anyhow!("{}", BrowseError::msg(name, format!("timed out after {timeout_ms} ms waiting for page")).classify())),
                }
            }
            "snapshot" => self.snapshot(&tab).await.map(Value::String),
            "status" => Ok(self.status().await),
            "tabs" => self.call_tabs(&args).await,
            other => Err(anyhow!("cdp: tool {other} not supported by the CDP driver")),
        };
        self.trace(name, t0, &r);
        r
    }

    async fn call_tabs(&self, args: &Value) -> Result<Value> {
        match args.get("action").and_then(|a| a.as_str()).unwrap_or("list") {
            "list" => {
                let list = self.list_targets().await?;
                let tabs: Vec<Value> = list.iter().filter(|t| t.get("type").and_then(|x| x.as_str()) == Some("page"))
                    .map(|t| json!({"id": t.get("id"), "url": t.get("url"), "title": t.get("title")})).collect();
                Ok(json!({"tabs": tabs}))
            }
            "close" => {
                // The console passes a numeric relay tab id; under CDP that is a target id string, and a
                // numeric one simply matches nothing (managed tabs are refused upstream anyway).
                if let Some(id) = args.get("tab").and_then(|t| t.as_str()) {
                    self.close_target(id).await;
                    self.targets.lock().retain(|_, v| v != id);
                }
                Ok(json!({"ok": true}))
            }
            other => Err(anyhow!("cdp: tabs action {other} not supported")),
        }
    }

    pub async fn ensure_tab(&self, opts: TabOpts) -> Result<Value> {
        self.tab_opts.lock().insert(opts.id.clone(), opts.clone());
        let id = self.target_for(&opts.id).await?;
        Ok(json!({"ok": true, "id": opts.id, "target": id}))
    }

    pub async fn reopen(&self, opts: TabOpts) -> Result<()> {
        self.tab_opts.lock().insert(opts.id.clone(), opts.clone());
        let old = self.targets.lock().remove(&opts.id);
        if let Some(id) = old {
            self.drop_session(&opts.id);
            self.close_target(&id).await;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        let id = self.new_target(&opts.url).await?;
        self.targets.lock().insert(opts.id.clone(), id);
        Ok(())
    }

    /// Close unclaimed page targets on the same host (leftovers of earlier runs). The dedicated profile
    /// holds only managed sites, so unlike the relay path there is no user tab to protect; claimed
    /// targets and other hosts are never touched. `browser`/`group` are relay concepts, ignored here.
    pub async fn prune_duplicates(&self, keep_tab: &str, _browser: Option<&str>, host: &str, _group: &str) -> Result<usize> {
        let list = self.list_targets().await?;
        let keep = self.targets.lock().get(keep_tab).cloned();
        let claimed: Vec<String> = self.targets.lock().values().cloned().collect();
        let mut closed = 0usize;
        for t in &list {
            if t.get("type").and_then(|x| x.as_str()) != Some("page") { continue; }
            let id = t.get("id").and_then(|x| x.as_str()).unwrap_or("");
            let same_host = Self::host_of(t.get("url").and_then(|x| x.as_str()).unwrap_or("")) == host;
            if same_host && Some(id) != keep.as_deref() && !claimed.iter().any(|c| c == id) {
                self.close_target(id).await;
                closed += 1;
            }
        }
        Ok(closed)
    }

    pub async fn eval(&self, tab: &str, expression: &str) -> Result<Value> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let r = self.eval_locked(tab, expression).await;
        self.trace("eval", t0, &r);
        r
    }

    pub async fn ping(&self, tab: &str) -> Result<Value> {
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let expr = "document.readyState + ':' + (!!document.querySelector('[data-hatch-composer-root] textarea, [data-testid=\"chat-input\"], textarea, [contenteditable=\"true\"]')) + ':' + location.href";
        match tokio::time::timeout(Duration::from_millis(8_000), self.eval_locked(tab, expr)).await {
            Ok(r) => r,
            Err(_) => Err(anyhow!("{}", BrowseError::msg("eval", "timed out after 8000 ms waiting for page").classify())),
        }
    }

    pub async fn navigate(&self, tab: &str, url: &str) -> Result<Value> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let r = self.rpc(tab, "Page.navigate", json!({"url": url}), 120_000).await
            .and_then(|v| match v.get("errorText").and_then(|e| e.as_str()) {
                Some(e) if !e.is_empty() => Err(anyhow!("navigate {url}: {e}")),
                _ => Ok(v),
            });
        match &r { Ok(v) => eprintln!("navigate -> {}: {}", &url[..url.len().min(50)], v), Err(e) => eprintln!("navigate -> {}: ERR {e}", &url[..url.len().min(50)]) }
        self.trace("navigate", t0, &r);
        r
    }

    pub async fn reload(&self, tab: &str) -> Result<Value> {
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        self.rpc(tab, "Page.reload", json!({}), 120_000).await
    }

    /// Accessibility outline in the relay snapshot's text format (`- role "name" [ref=eN]`, indented by
    /// depth) so ref_of/ref_of_re and every `.contains("- button \"…\"")` check keep working unchanged.
    /// Refs resolve through the backendDOMNodeId map recorded here.
    pub async fn snapshot(&self, tab: &str) -> Result<String> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let r = self.rpc(tab, "Accessibility.getFullAXTree", json!({}), 120_000).await;
        let out = r.map(|v| {
            let nodes = v.get("nodes").and_then(|n| n.as_array()).cloned().unwrap_or_default();
            let (text, refs) = ax_outline(&nodes, 2000);
            self.refs.lock().insert(tab.to_string(), refs.into_iter().collect());
            text
        });
        self.trace("snapshot", t0, &out.as_ref().map(|t| Value::String(t.clone())).map_err(|e| anyhow!("{e}")));
        out
    }

    fn ref_backend(&self, tab: &str, ref_: &str) -> Result<i64> {
        self.refs.lock().get(tab).and_then(|m| m.get(ref_).copied())
            .ok_or_else(|| anyhow!("cdp: ref {ref_} not in the last snapshot of {tab} (take a fresh snapshot)"))
    }

    /// Click by snapshot ref (real mouse events at the node's box centre, DOM click as fallback) or by
    /// CSS selector (eval click, like the adapters' own button clicks).
    pub async fn click(&self, tab: &str, target: &str) -> Result<Value> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let r = if is_ref(target) {
            self.click_backend(tab, self.ref_backend(tab, target)?).await
        } else {
            let js = format!("(() => {{ const el = document.querySelector({}); if (!el) return 'not-found'; el.scrollIntoView({{block:'center'}}); el.click(); return 'ok'; }})()", json!(target));
            match self.eval_locked(tab, &js).await {
                Ok(v) if v.as_str() == Some("ok") => Ok(json!({"ok": true})),
                Ok(_) => Err(anyhow!("cdp click: selector {target} not found")),
                Err(e) => Err(e),
            }
        };
        self.trace("click", t0, &r);
        r
    }

    async fn click_backend(&self, tab: &str, backend: i64) -> Result<Value> {
        // getBoxModel returns viewport coordinates: an off-screen row (sidebar below the fold)
        // yields out-of-viewport points and dispatchMouseEvent clicks empty space while still
        // reporting ok. Scroll first (like the relay click), then verify the point is on-screen.
        let _ = self.rpc(tab, "DOM.scrollIntoViewIfNeeded", json!({"backendNodeId": backend}), 30_000).await;
        if let Ok(m) = self.rpc(tab, "DOM.getBoxModel", json!({"backendNodeId": backend}), 30_000).await {
            if let Some(c) = m.pointer("/model/content").and_then(|x| x.as_array()) {
                if c.len() == 8 {
                    let x = (c[0].as_f64().unwrap_or(0.0) + c[4].as_f64().unwrap_or(0.0)) / 2.0;
                    let y = (c[1].as_f64().unwrap_or(0.0) + c[5].as_f64().unwrap_or(0.0)) / 2.0;
                    let vp = self.eval_locked(tab, "JSON.stringify({w: innerWidth, h: innerHeight})").await
                        .ok().and_then(|v| v.as_str().and_then(|t| serde_json::from_str::<Value>(t).ok()));
                    let (vw, vh) = (vp.as_ref().and_then(|v| v["w"].as_f64()).unwrap_or(f64::MAX),
                                    vp.as_ref().and_then(|v| v["h"].as_f64()).unwrap_or(f64::MAX));
                    if click_point_on_screen(x, y, vw, vh) {
                        for ty in ["mousePressed", "mouseReleased"] {
                            self.rpc(tab, "Input.dispatchMouseEvent", json!({"type": ty, "x": x, "y": y, "button": "left", "clickCount": 1}), 30_000).await?;
                        }
                        return Ok(json!({"ok": true}));
                    }
                    // Still off-screen after scrolling: fall through to the DOM click instead of
                    // dispatching a mouse event into empty space and claiming success.
                }
            }
        }
        // No box (hidden/zero-size): resolve and DOM-click instead.
        let obj = self.rpc(tab, "DOM.resolveNode", json!({"backendNodeId": backend}), 30_000).await?;
        let oid = obj.pointer("/object/objectId").and_then(|x| x.as_str()).ok_or_else(|| anyhow!("cdp click: cannot resolve node"))?.to_string();
        self.rpc(tab, "Runtime.callFunctionOn", json!({"objectId": oid, "functionDeclaration": "function() { this.scrollIntoView({block:'center'}); this.click(); }"}), 30_000).await?;
        Ok(json!({"ok": true}))
    }

    /// Focus the target (ref or selector), then dispatch the key as real input events.
    pub async fn press(&self, tab: &str, target: &str, key: &str) -> Result<Value> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let r = async {
            if is_ref(target) {
                let backend = self.ref_backend(tab, target)?;
                let _ = self.rpc(tab, "DOM.focus", json!({"backendNodeId": backend}), 30_000).await;
            } else if target != "body" {
                let js = format!("(() => {{ const el = document.querySelector({}); if (el) el.focus(); return !!el; }})()", json!(target));
                let _ = self.eval_locked(tab, &js).await;
            }
            self.key_locked(tab, key).await
        }.await;
        self.trace("press", t0, &r);
        r
    }

    async fn key_locked(&self, tab: &str, key: &str) -> Result<Value> {
        let (code, vk) = key_code(key);
        for ty in ["keyDown", "keyUp"] {
            self.rpc(tab, "Input.dispatchKeyEvent", json!({
                "type": ty, "key": key, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
            }), 30_000).await?;
        }
        Ok(json!({"ok": true}))
    }

    /// Fill the composer and submit: focus, select-all + delete (only when `force`, mirroring the relay
    /// fill), Input.insertText (real text input, React-safe), then Enter.
    async fn fill_locked(&self, tab: &str, focus_js: &str, value: &str, force: bool) -> Result<Value> {
        let focused = self.eval_locked(tab, focus_js).await?;
        if focused.as_bool() != Some(true) { return Err(anyhow!("cdp fill: composer not found")); }
        if force {
            let _ = self.eval_locked(tab, "(() => { const el = document.activeElement; if (el && el.select) el.select(); document.execCommand('selectAll', false, null); return true; })()").await;
            let _ = self.key_locked(tab, "Backspace").await;
        }
        if !value.is_empty() {
            self.rpc(tab, "Input.insertText", json!({"text": value}), 60_000).await?;
        }
        self.key_locked(tab, "Enter").await
    }

    pub async fn fill_submit(&self, tab: &str, ref_: &str, value: &str, force: bool) -> Result<Value> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let r = async {
            let backend = self.ref_backend(tab, ref_)?;
            self.rpc(tab, "DOM.focus", json!({"backendNodeId": backend}), 30_000).await?;
            self.fill_locked(tab, "!!document.activeElement", value, force).await
        }.await;
        self.trace("fill", t0, &r);
        r
    }

    pub async fn fill_submit_selector(&self, tab: &str, selector: &str, value: &str, force: bool) -> Result<Value> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let js = format!("(() => {{ const el = document.querySelector({}); if (!el) return false; el.focus(); return document.activeElement === el; }})()", json!(selector));
        let r = self.fill_locked(tab, &js, value, force).await;
        self.trace("fill", t0, &r);
        r
    }

    /// Put files into the page's file input via DOM.setFileInputFiles. When no input exists yet (the
    /// site creates it on demand), click the attach button first — the same fallback the relay upload
    /// relied on — then retry.
    pub async fn upload(&self, tab: &str, files: Vec<String>) -> Result<Value> {
        let t0 = Instant::now();
        self.last_call.lock().insert(tab.to_string(), Instant::now());
        let chain = self.chain(tab);
        let _p = chain.lock().await;
        let r = async {
            for attempt in 0..2 {
                let doc = self.rpc(tab, "DOM.getDocument", json!({"depth": 0}), 30_000).await?;
                let root = doc.pointer("/root/nodeId").and_then(|x| x.as_i64()).unwrap_or(0);
                let q = self.rpc(tab, "DOM.querySelector", json!({"nodeId": root, "selector": "input[type=file]"}), 30_000).await?;
                let node = q.get("nodeId").and_then(|x| x.as_i64()).unwrap_or(0);
                if node > 0 {
                    return self.rpc(tab, "DOM.setFileInputFiles", json!({"nodeId": node, "files": files}), 180_000).await
                        .map(|_| json!({"ok": true}));
                }
                if attempt == 0 {
                    let _ = self.eval_locked(tab, "(() => { const b = document.querySelector('button[aria-label=\"Attach file\"], button[aria-label=\"Add attachment\"], [aria-label*=\"ttach\"]'); if (b) { b.click(); return true; } return false; })()").await;
                    tokio::time::sleep(Duration::from_millis(800)).await;
                }
            }
            Err(anyhow!("cdp upload: no input[type=file] on the page (attach button did not create one)"))
        }.await;
        self.trace("upload", t0, &r);
        r
    }

    /// Console status card shape, mirroring the relay status fields the console reads.
    pub async fn status(&self) -> Value {
        if let Some((at, v)) = self.status_cache.lock().as_ref() {
            if at.elapsed() < Duration::from_secs(5) { return v.clone(); }
        }
        let v = match self.version().await {
            Ok(ver) => {
                let tabs = self.list_targets().await.unwrap_or_default();
                json!({
                    "connected": true, "driver": "cdp",
                    "browser": ver.get("Browser"), "protocolVersion": ver.get("Protocol-Version"),
                    "extension": {"browserConnected": true, "browsers": [{"id": format!("cdp-{}", self.cfg.name), "name": format!("Edge (CDP {})", self.cfg.name), "default": true, "connected": true}]},
                    "profile": self.cfg.name,
                    "pageEvents": self.event_state.lock().clone(),
                    "tabs": tabs.iter().filter(|t| t.get("type").and_then(|x| x.as_str()) == Some("page"))
                        .map(|t| json!({"id": t.get("id"), "url": t.get("url"), "title": t.get("title")})).collect::<Vec<_>>(),
                })
            }
            Err(e) => json!({"connected": false, "driver": "cdp", "profile": self.cfg.name, "error": e.to_string()}),
        };
        *self.status_cache.lock() = Some((Instant::now(), v.clone()));
        v
    }
}

/// One CDP request frame body.
pub fn cdp_request(id: u64, method: &str, params: &Value) -> Value {
    json!({"id": id, "method": method, "params": params})
}

/// CDP response -> result value; protocol errors become BrowseError (tab_hung classification shared).
pub fn parse_cdp_response(v: &Value, method: &str) -> Result<Value> {
    if let Some(e) = v.get("error") {
        let msg = e.get("message").and_then(|m| m.as_str()).unwrap_or("cdp error");
        return Err(anyhow!("{}", BrowseError::msg(method, msg.to_string()).classify()));
    }
    Ok(v.get("result").cloned().unwrap_or(Value::Null))
}

/// Runtime.evaluate result -> the JS value (undefined -> Null), exceptions -> error with the page's text.
pub fn eval_value(r: &Value) -> Result<Value> {
    if let Some(ex) = r.get("exceptionDetails") {
        let text = ex.pointer("/exception/description").and_then(|x| x.as_str())
            .or_else(|| ex.get("text").and_then(|x| x.as_str())).unwrap_or("eval exception");
        return Err(anyhow!("{}", BrowseError::msg("eval", text.to_string()).classify()));
    }
    Ok(r.pointer("/result/value").cloned().unwrap_or(Value::Null))
}

/// AX tree nodes -> relay-style outline text + ref map. Depth-first from the root (the node nobody
/// lists as a child), ignored nodes skipped but their children kept, refs e1.. in outline order.
pub fn ax_outline(nodes: &[Value], max_items: usize) -> (String, Vec<(String, i64)>) {
    let by_id: HashMap<&str, &Value> = nodes.iter().filter_map(|n| n.get("nodeId").and_then(|x| x.as_str()).map(|id| (id, n))).collect();
    let mut is_child: std::collections::HashSet<&str> = Default::default();
    for n in nodes {
        if let Some(kids) = n.get("childIds").and_then(|c| c.as_array()) {
            for k in kids { if let Some(k) = k.as_str() { is_child.insert(k); } }
        }
    }
    let mut out = String::new();
    let mut refs: Vec<(String, i64)> = Vec::new();
    fn walk(id: &str, depth: usize, by_id: &HashMap<&str, &Value>, max: usize, out: &mut String, refs: &mut Vec<(String, i64)>, seen: &mut std::collections::HashSet<String>) {
        if refs.len() >= max || !seen.insert(id.to_string()) { return; }
        let Some(n) = by_id.get(id) else { return };
        let ignored = n.get("ignored").and_then(|x| x.as_bool()).unwrap_or(false);
        let role = n.pointer("/role/value").and_then(|x| x.as_str()).unwrap_or("");
        let mut child_depth = depth;
        if !ignored && !role.is_empty() && role != "none" && role != "generic" || (!ignored && role == "generic" && n.pointer("/name/value").and_then(|x| x.as_str()).is_some_and(|s| !s.is_empty())) {
            let name = n.pointer("/name/value").and_then(|x| x.as_str()).unwrap_or("").replace('"', "'");
            let ref_ = format!("e{}", refs.len() + 1);
            out.push_str(&format!("{}- {} \"{}\" [ref={}]\n", "  ".repeat(depth), role, name, ref_));
            refs.push((ref_, n.get("backendDOMNodeId").and_then(|x| x.as_i64()).unwrap_or(0)));
            child_depth = depth + 1;
        }
        if let Some(kids) = n.get("childIds").and_then(|c| c.as_array()) {
            for k in kids { if let Some(k) = k.as_str() { walk(k, child_depth, by_id, max, out, refs, seen); } }
        }
    }
    let mut seen: std::collections::HashSet<String> = Default::default();
    for n in nodes {
        if let Some(id) = n.get("nodeId").and_then(|x| x.as_str()) {
            if !is_child.contains(id) { walk(id, 0, &by_id, max_items, &mut out, &mut refs, &mut seen); }
        }
    }
    (out, refs)
}

/// True when an rpc error means the transport is gone (reconnect), as opposed to a page
/// exception / protocol error / timeout on a healthy socket (keep the session).
pub fn is_dead_error(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    m.contains("connection closed") || m.contains("connection refused") || m.contains("target closed")
        || m.contains("websocket closed") || m.contains("reader gone") || m.contains("session dead")
}

/// A trusted-click point must land inside the viewport; dispatching outside it clicks nothing.
pub fn click_point_on_screen(x: f64, y: f64, vw: f64, vh: f64) -> bool {
    x.is_finite() && y.is_finite() && x >= 0.0 && y >= 0.0 && x < vw && y < vh
}

fn key_code(key: &str) -> (String, u32) {
    match key {
        "Enter" => ("Enter".into(), 13),
        "Escape" => ("Escape".into(), 27),
        "Tab" => ("Tab".into(), 9),
        "Backspace" => ("Backspace".into(), 8),
        "Delete" => ("Delete".into(), 46),
        "ArrowUp" => ("ArrowUp".into(), 38),
        "ArrowDown" => ("ArrowDown".into(), 40),
        "ArrowLeft" => ("ArrowLeft".into(), 37),
        "ArrowRight" => ("ArrowRight".into(), 39),
        " " | "Space" => ("Space".into(), 32),
        k if k.chars().count() == 1 => {
            let c = k.chars().next().unwrap();
            if c.is_ascii_digit() { (format!("Digit{c}"), c as u32) }
            else { (format!("Key{}", c.to_ascii_uppercase()), c.to_ascii_uppercase() as u32) }
        }
        k => (k.to_string(), 0),
    }
}

fn urlencoding(s: &str) -> String {
    s.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

// ---- minimal RFC 6455 client (ws:// loopback only) --------------------------

struct Ws;

impl Ws {
    async fn connect(url: &str) -> Result<(tokio::net::tcp::OwnedReadHalf, tokio::net::tcp::OwnedWriteHalf, Vec<u8>)> {
        let rest = url.strip_prefix("ws://").ok_or_else(|| anyhow!("cdp: only ws:// loopback urls supported, got {url}"))?;
        let (hostport, path) = match rest.find('/') { Some(i) => (&rest[..i], &rest[i..]), None => (rest, "/") };
        let mut stream = TcpStream::connect(hostport).await
            .map_err(|e| anyhow!("{}", BrowseError::msg("cdp", format!("connection refused: {e}")).classify()))?;
        let key = base64::engine::general_purpose::STANDARD.encode(rand::random::<[u8; 16]>());
        let req = format!("GET {path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n");
        stream.write_all(req.as_bytes()).await?;
        // Read the 101 response head; anything past \r\n\r\n is already frame bytes.
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = stream.read(&mut chunk).await?;
            if n == 0 { return Err(anyhow!("cdp: websocket handshake closed by browser")); }
            buf.extend_from_slice(&chunk[..n]);
            if let Some(i) = find_subslice(&buf, b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..i]).into_owned();
                if !head.contains(" 101") { return Err(anyhow!("cdp: websocket handshake rejected: {}", head.lines().next().unwrap_or(""))); }
                buf.drain(..i + 4);
                break;
            }
            if buf.len() > 64 * 1024 { return Err(anyhow!("cdp: websocket handshake response too large")); }
        }
        let (read, write) = stream.into_split();
        Ok((read, write, buf))
    }

}

/// Next complete frame from the read half, buffering partial bytes in `buf`.
async fn recv_frame(read: &mut tokio::net::tcp::OwnedReadHalf, buf: &mut Vec<u8>) -> Result<(bool, u8, Vec<u8>)> {
    loop {
        if let Some((fin, opcode, payload, used)) = decode_frame(buf) {
            buf.drain(..used);
            return Ok((fin, opcode, payload));
        }
        let mut chunk = vec![0u8; 64 * 1024];
        let n = read.read(&mut chunk).await?;
        if n == 0 { return Err(anyhow!("websocket closed by browser")); }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn find_subslice(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Client frame: FIN + opcode, masked payload (RFC 6455 requires client masking).
pub fn encode_frame(opcode: u8, payload: &[u8], mask: [u8; 4]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 14);
    out.push(0x80 | opcode);
    let len = payload.len();
    if len < 126 {
        out.push(0x80 | len as u8);
    } else if len <= 0xFFFF {
        out.push(0x80 | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    out.extend_from_slice(&mask);
    out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    out
}

/// One server frame from the head of `buf`: (fin, opcode, payload, bytes consumed), None when incomplete.
/// Server frames are unmasked; a mask bit is tolerated anyway.
pub fn decode_frame(buf: &[u8]) -> Option<(bool, u8, Vec<u8>, usize)> {
    if buf.len() < 2 { return None; }
    let fin = buf[0] & 0x80 != 0;
    let opcode = buf[0] & 0x0F;
    let masked = buf[1] & 0x80 != 0;
    let mut len = (buf[1] & 0x7F) as usize;
    let mut at = 2usize;
    if len == 126 {
        if buf.len() < at + 2 { return None; }
        len = u16::from_be_bytes([buf[at], buf[at + 1]]) as usize;
        at += 2;
    } else if len == 127 {
        if buf.len() < at + 8 { return None; }
        len = u64::from_be_bytes(buf[at..at + 8].try_into().ok()?) as usize;
        at += 8;
    }
    let mask = if masked {
        if buf.len() < at + 4 { return None; }
        let m = [buf[at], buf[at + 1], buf[at + 2], buf[at + 3]];
        at += 4;
        Some(m)
    } else { None };
    if buf.len() < at + len { return None; }
    let mut payload = buf[at..at + len].to_vec();
    if let Some(m) = mask {
        for (i, b) in payload.iter_mut().enumerate() { *b ^= m[i % 4]; }
    }
    Some((fin, opcode, payload, at + len))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_and_response_shapes() {
        let r = cdp_request(7, "Runtime.evaluate", &json!({"expression": "1+1"}));
        assert_eq!(r["id"], 7);
        assert_eq!(r["method"], "Runtime.evaluate");
        assert_eq!(parse_cdp_response(&json!({"id":7,"result":{"ok":true}}), "x").unwrap()["ok"], true);
        assert!(parse_cdp_response(&json!({"id":7,"error":{"code":-32601,"message":"'Foo' wasn't found"}}), "Foo").is_err());
        assert_eq!(eval_value(&json!({"result":{"type":"number","value":2}})).unwrap(), json!(2));
        assert_eq!(eval_value(&json!({"result":{"type":"undefined"}})).unwrap(), Value::Null);
        assert!(eval_value(&json!({"exceptionDetails":{"text":"Uncaught","exception":{"description":"ReferenceError: x is not defined"}}})).is_err());
    }

    #[test]
    fn ax_tree_becomes_relay_outline() {
        let nodes = vec![
            json!({"nodeId":"1","ignored":false,"role":{"value":"WebArea"},"name":{"value":"muse"},"backendDOMNodeId":10,"childIds":["2","3"]}),
            json!({"nodeId":"2","ignored":false,"role":{"value":"button"},"name":{"value":"Projects"},"backendDOMNodeId":11,"childIds":[]}),
            json!({"nodeId":"3","ignored":true,"role":{"value":"generic"},"name":{"value":""},"childIds":["4"]}),
            json!({"nodeId":"4","ignored":false,"role":{"value":"textbox"},"name":{"value":"Message input"},"backendDOMNodeId":12,"childIds":[]}),
        ];
        let (text, refs) = ax_outline(&nodes, 2000);
        // ref_of must find these exactly as it does in relay snapshots.
        assert_eq!(crate::browse::ref_of(&text, "button", "Projects").as_deref(), Some("e2"));
        assert_eq!(crate::browse::ref_of(&text, "textbox", "Message input").as_deref(), Some("e3"));
        assert_eq!(refs, vec![("e1".to_string(), 10), ("e2".to_string(), 11), ("e3".to_string(), 12)]);
        assert!(text.contains("- button \"Projects\" [ref=e2]"));
    }

    #[test]
    fn ws_frame_codec_round_trips() {
        for payload in [b"hi".to_vec(), vec![b'x'; 300], vec![b'y'; 70_000]] {
            let frame = encode_frame(0x1, &payload, [1, 2, 3, 4]);
            assert_eq!(frame[1] & 0x80, 0x80, "client frames are masked");
            let (fin, opcode, got, used) = decode_frame(&frame).expect("complete frame decodes");
            assert!(fin && opcode == 0x1 && got == payload && used == frame.len());
            // A truncated frame is incomplete, not an error.
            assert!(decode_frame(&frame[..frame.len() - 1]).is_none());
        }
        // Unmasked server frame.
        let (fin, opcode, got, _) = decode_frame(&[0x81, 0x02, b'o', b'k']).unwrap();
        assert!(fin && opcode == 0x1 && got == b"ok");
    }

    #[test]
    fn page_event_payload_and_throttle() {
        assert_eq!(parse_page_event(r#"{"kind":"transcript"}"#), Some("transcript"));
        assert_eq!(parse_page_event(r#"{"kind":"activity"}"#), Some("activity"));
        assert_eq!(parse_page_event(r#"{"kind":"bogus"}"#), None);
        assert_eq!(parse_page_event("not json"), None);
        let t0 = Instant::now();
        assert!(should_emit(None, t0, "transcript"));
        assert!(!should_emit(Some(t0), t0 + Duration::from_millis(100), "transcript"));
        assert!(should_emit(Some(t0), t0 + Duration::from_millis(200), "transcript"));
        assert!(should_emit(Some(t0), t0, "navigated"));
        // Observer is fingerprint-gated and throttled, and covers both sites' markers.
        for needle in ["data-message-item", "data-bubble-id", "hatch-chat-typing-indicator", "setTimeout(fire, 200)", PAGE_EVENT_BINDING] {
            assert!(OBSERVER_JS.contains(needle), "observer missing {needle}");
        }
    }

    #[test]
    fn key_codes_cover_adapter_keys() {
        assert_eq!(key_code("Enter"), ("Enter".to_string(), 13));
        assert_eq!(key_code("Escape").1, 27);
        assert_eq!(key_code("Backspace").1, 8);
        assert_eq!(key_code("5"), ("Digit5".to_string(), 53));
        assert_eq!(key_code("a"), ("KeyA".to_string(), 65));
    }

    #[test]
    fn dead_errors_reconnect_page_errors_do_not() {
        // Transport failures: reconnect.
        for m in ["connection closed: session dead", "connection refused: os error 10061",
                  "target closed (no webSocketDebuggerUrl)", "websocket closed by browser"] {
            assert!(is_dead_error(m), "{m}");
        }
        // Page/protocol failures on a healthy socket: keep the session (review #1).
        for m in ["ReferenceError: x is not defined", "timed out after 30000 ms waiting for page",
                  "'DOM.scrollIntoViewIfNeeded' wasn't found", "SyntaxError: Unexpected token"] {
            assert!(!is_dead_error(m), "{m}");
        }
    }

    #[test]
    fn click_point_must_be_on_screen() {
        assert!(click_point_on_screen(100.0, 200.0, 1280.0, 800.0));
        assert!(!click_point_on_screen(100.0, 900.0, 1280.0, 800.0), "below the fold");
        assert!(!click_point_on_screen(-5.0, 100.0, 1280.0, 800.0));
        assert!(!click_point_on_screen(f64::NAN, 100.0, 1280.0, 800.0));
    }
}
