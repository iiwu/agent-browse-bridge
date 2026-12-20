//! Hub: per-site mutual exclusion + the inbound-message flow (src/hub.ts). One site = one browser tab: never let
//! two chats drive the same tab at once. Console reads must answer even when a send holds the tab: they fail with
//! the "正忙" error after `max_wait_ms` instead of queueing for minutes.
use crate::adapter::SiteAdapter;
use crate::types::{ApprovalRequest, SiteId, Task};
use anyhow::{anyhow, Result};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;

/// Ring-buffered event bus (src/bus.ts): logs, traces, inbound, replies; the console's SSE replays the tail.
pub struct Bus {
    pub logs: Mutex<Vec<Value>>,
    pub traces: Mutex<Vec<Value>>,
    pub inbounds: Mutex<Vec<Value>>,
    pub replies: Mutex<Vec<Value>>,
    tx: tokio::sync::broadcast::Sender<(&'static str, Value)>,
}

impl Default for Bus {
    fn default() -> Self {
        let (tx, _) = tokio::sync::broadcast::channel(256);
        Self { logs: Mutex::new(Vec::new()), traces: Mutex::new(Vec::new()), inbounds: Mutex::new(Vec::new()), replies: Mutex::new(Vec::new()), tx }
    }
}

impl Bus {
    pub fn now() -> i64 { chrono::Local::now().timestamp_millis() }
    pub fn log(&self, level: &str, message: impl Into<String>) {
        let e = serde_json::json!({ "ts": Self::now(), "level": level, "message": message.into() });
        self.push("log", e, &self.logs);
    }
    pub fn trace(&self, e: Value) { self.push("trace", e, &self.traces); }
    pub fn inbound(&self, e: Value) { self.push("inbound", e, &self.inbounds); }
    pub fn reply(&self, e: Value) { self.push("reply", e, &self.replies); }
    fn push(&self, kind: &'static str, e: Value, buf: &Mutex<Vec<Value>>) {
        let mut b = buf.lock();
        b.push(e.clone());
        if b.len() > 500 { let drop = b.len() - 500; b.drain(0..drop); }
        let _ = self.tx.send((kind, e));
    }
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<(&'static str, Value)> { self.tx.subscribe() }
}

pub struct Hub {
    adapters: HashMap<SiteId, Arc<dyn SiteAdapter>>,
    locks: Mutex<HashMap<SiteId, Arc<AsyncMutex<()>>>>,
    pub approvals: Mutex<HashMap<String, Pending>>,
    pub bus: Arc<Bus>,
    pub tracker: crate::types::TrackerOptions,
}

#[derive(Clone)]
pub struct Pending {
    pub site: SiteId,
    pub task: Task,
    pub approval: ApprovalRequest,
}

impl Hub {
    pub fn new(adapters: HashMap<SiteId, Arc<dyn SiteAdapter>>, tracker: crate::types::TrackerOptions, bus: Arc<Bus>) -> Arc<Self> {
        Arc::new(Hub { adapters, locks: Mutex::new(HashMap::new()), approvals: Mutex::new(HashMap::new()), bus, tracker })
    }
    pub fn adapters(&self) -> &HashMap<SiteId, Arc<dyn SiteAdapter>> { &self.adapters }
    pub fn sites(&self) -> Vec<SiteId> { let mut v: Vec<_> = self.adapters.keys().cloned().collect(); v.sort(); v }
    pub fn adapter(&self, site: &str) -> Result<Arc<dyn SiteAdapter>> {
        self.adapters.get(site).cloned().ok_or_else(|| anyhow!("[{site}] unknown site"))
    }
    fn lock(&self, site: &str) -> Arc<AsyncMutex<()>> {
        self.locks.lock().entry(site.to_string()).or_insert_with(|| Arc::new(AsyncMutex::new(()))).clone()
    }

    /// Run `f` with the site's tab exclusively; `max_wait_ms` = fail instead of queueing behind a long send.
    pub async fn with_site<T, F, Fut>(&self, site: impl Into<String>, f: F, max_wait_ms: Option<u64>) -> Result<T>
    where
        F: FnOnce(Arc<dyn SiteAdapter>) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        let site = site.into();
        let lock = self.lock(&site);
        let a = self.adapter(&site)?;
        let permit = match max_wait_ms {
            None => Some(lock.lock().await),
            Some(ms) => match tokio::time::timeout(Duration::from_millis(ms), lock.lock()).await {
                Ok(p) => Some(p),
                Err(_) => return Err(anyhow!("{} 正忙：正在发送或等待回复（或页面卡住），先显示上次的任务列表", site)),
            },
        };
        let _p = permit;
        f(a).await
    }

    /// The question was answered elsewhere (the console clicked it): no chat owes a decision any more.
    pub fn resolve_approvals(&self, site: &str, task_name: &str, message_id: Option<&str>) {
        let mut a = self.approvals.lock();
        a.retain(|_, p| !(p.site == site && p.task.name == task_name && message_id.map(|m| p.approval.message_id == m).unwrap_or(true)));
    }
}

/// Completion = text appeared after the user's message AND the page is not "generating" AND the transcript length is
/// unchanged for `quiet_polls` consecutive polls (src/tracker.ts). Deterministic; no model involved.
pub async fn wait_reply(
    adapter: Arc<dyn SiteAdapter>,
    user_text: &str,
    opts: &crate::types::TrackerOptions,
    mut on_tick: impl FnMut(&crate::types::PageState) -> bool,
) -> Result<(String, bool, u64, bool)> {
    let t0 = std::time::Instant::now();
    let (mut quiet, mut last_len, mut last, mut saw_user) = (0u32, -1i64, String::new(), false);
    let mut was_busy = false; // the page signalled "generating" at least once: its going quiet is a real completion signal
    let mut first = true; // send() already confirmed our message is on the page: the first poll comes right away
    while t0.elapsed().as_millis() < u128::from(opts.timeout_ms) {
        // send() already confirmed our message is on the page; poll right away (the first quiet sample comes
        // poll_ms later, so this only removes one dead interval at the start of every ask).
        tokio::time::sleep(Duration::from_millis(if first { 300 } else { opts.poll_ms })).await;
        first = false;
        let s = match adapter.read_state(user_text).await { Ok(s) => s, Err(_) => continue };
        if !on_tick(&s) { return Ok((s.after_user.clone(), false, t0.elapsed().as_millis() as u64, true)); }
        if !saw_user && s.saw_user { saw_user = true; }
        if !s.after_user.is_empty() { last = s.after_user.clone(); }
        let stable = s.len as i64 == last_len;
        last_len = s.len as i64;
        if s.busy { was_busy = true; }
        if saw_user && !s.after_user.is_empty() && !s.busy && stable {
            // A page that was generating and then went idle is done — one quiet poll suffices. Without that signal
            // (instant reply) keep the conservative quiet_polls.
            let need = if was_busy { 1 } else { opts.quiet_polls };
            quiet += 1;
            if quiet >= need { return Ok((s.after_user.clone(), false, t0.elapsed().as_millis() as u64, false)); }
        } else {
            quiet = 0;
        }
    }
    Ok((last, true, t0.elapsed().as_millis() as u64, false))
}
