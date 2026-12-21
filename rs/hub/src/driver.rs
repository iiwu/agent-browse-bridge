//! Page driver abstraction: the adapters talk to this enum, never to a concrete transport.
//! `Browse` = OpenCode Browse relay + extension in the daily browser (the original path, behaviour
//! unchanged); `Cdp` = hub speaks CDP directly to a dedicated Edge profile (see cdp.rs). Selected by
//! `driver: browse|cdp` in config.yaml, default browse. The method set is exactly the primitive surface
//! the adapters/console already used on `Browse`, so call sites only changed type, not code.
use crate::browse::{Browse, TabOpts};
use crate::cdp::Cdp;
use crate::types::SiteId;
use anyhow::Result;
use serde_json::Value;
use std::sync::Arc;
use std::time::Instant;

pub enum Driver {
    Browse(Arc<Browse>),
    Cdp(Arc<Cdp>),
}

macro_rules! fwd {
    ($self:expr, $m:ident $(, $a:expr)*) => {
        match $self {
            Driver::Browse(b) => b.$m($($a),*).await,
            Driver::Cdp(c) => c.$m($($a),*).await,
        }
    };
}

impl Driver {
    pub fn name(&self) -> &'static str {
        match self { Driver::Browse(_) => "browse", Driver::Cdp(_) => "cdp" }
    }
    pub fn last_call(&self, tab: &str) -> Option<Instant> {
        match self { Driver::Browse(b) => b.last_call(tab), Driver::Cdp(c) => c.last_call(tab) }
    }
    pub fn register_browser(&self, tab: &str, browser: Option<String>) {
        // CDP has one dedicated browser; the relay browser id is meaningless there.
        if let Driver::Browse(b) = self { b.register_browser(tab, browser); }
    }
    pub fn tabs_for_site(&self, site: &SiteId) -> Option<TabOpts> {
        match self { Driver::Browse(b) => b.tabs_for_site(site), Driver::Cdp(c) => c.tabs_for_site(site) }
    }
    pub async fn call(&self, name: &str, args: Value, timeout_ms: u64) -> Result<Value> { fwd!(self, call, name, args, timeout_ms) }
    pub async fn ensure_tab(&self, opts: TabOpts) -> Result<Value> { fwd!(self, ensure_tab, opts) }
    pub async fn reopen(&self, opts: TabOpts) -> Result<()> { fwd!(self, reopen, opts) }
    pub async fn prune_duplicates(&self, keep_tab: &str, browser: Option<&str>, host: &str, group: &str) -> Result<usize> {
        fwd!(self, prune_duplicates, keep_tab, browser, host, group)
    }
    pub async fn snapshot(&self, tab: &str) -> Result<String> { fwd!(self, snapshot, tab) }
    pub async fn click(&self, tab: &str, target: &str) -> Result<Value> { fwd!(self, click, tab, target) }
    pub async fn press(&self, tab: &str, target: &str, key: &str) -> Result<Value> { fwd!(self, press, tab, target, key) }
    pub async fn upload(&self, tab: &str, files: Vec<String>) -> Result<Value> { fwd!(self, upload, tab, files) }
    pub async fn fill_submit(&self, tab: &str, ref_: &str, value: &str, force: bool) -> Result<Value> { fwd!(self, fill_submit, tab, ref_, value, force) }
    pub async fn fill_submit_selector(&self, tab: &str, selector: &str, value: &str, force: bool) -> Result<Value> {
        fwd!(self, fill_submit_selector, tab, selector, value, force)
    }
    pub async fn eval(&self, tab: &str, expression: &str) -> Result<Value> { fwd!(self, eval, tab, expression) }
    pub async fn ping(&self, tab: &str) -> Result<Value> { fwd!(self, ping, tab) }
    pub async fn navigate(&self, tab: &str, url: &str) -> Result<Value> { fwd!(self, navigate, tab, url) }
    pub async fn reload(&self, tab: &str) -> Result<Value> { fwd!(self, reload, tab) }
    pub async fn status(&self) -> Value { fwd!(self, status) }
}

/// Wait for the page to show its composer. `probe_js` must return "<readyState>|<composer?>". Patient with a
/// navigation still in flight and with a busy driver. Returns false only when the page has been complete without a
/// composer for ~8 s, or after `timeout_ms`. 8 s of complete-without-composer is enough for a slow SPA mount
/// (the loading state resets the counter, so only a settled page counts); longer just delays the reload path.
pub async fn wait_composer(driver: &Driver, tab: &str, probe_js: &str, timeout_ms: u64) -> bool {
    let t0 = Instant::now();
    let mut complete_without: u64 = 0;
    while t0.elapsed().as_millis() < u128::from(timeout_ms) {
        let state = match driver.call("eval", serde_json::json!({"tab":tab,"expression":probe_js}), 8_000).await {
            Ok(v) => v.as_str().map(|s| s.to_string()).or_else(|| v.as_object().and_then(|o| o.get("value")).and_then(|x| x.as_str()).map(|s| s.to_string())).unwrap_or_default(),
            Err(_) => "busy|".into(),
        };
        if state.ends_with("|true") {
            return true;
        }
        let loading = state == "busy|" || !state.starts_with("complete");
        if loading {
            complete_without = 0;
        } else {
            complete_without += 400;
        }
        if complete_without >= 8_000 {
            return false;
        }
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    }
    false
}
