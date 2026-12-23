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
    Cdp(Arc<CdpPool>),
}
/// CDP with several dedicated profiles (one browser process + debugging port each). Sites route by
/// their `@suffix` (`muse@alt` -> profile `alt`, no suffix -> first profile); main.rs hands over the
/// tab->profile map it derived from config, and `ensure_tab` records any tab it has not seen by
/// matching `TabOpts.browser` against profile names. A single profile behaves exactly as before.
pub struct CdpPool {
    profiles: Vec<Arc<Cdp>>,
    tab_profile: parking_lot::Mutex<std::collections::HashMap<String, usize>>,
}

impl CdpPool {
    pub fn new(profiles: Vec<Arc<Cdp>>, tab_profile: std::collections::HashMap<String, usize>) -> Self {
        Self { profiles, tab_profile: parking_lot::Mutex::new(tab_profile) }
    }
    fn route(&self, tab: &str) -> Arc<Cdp> {
        let i = self.tab_profile.lock().get(tab).copied().unwrap_or(0);
        self.profiles.get(i).unwrap_or(&self.profiles[0]).clone()
    }
    fn route_opts(&self, opts: &TabOpts) -> Arc<Cdp> {
        if let Some(i) = self.tab_profile.lock().get(&opts.id).copied() {
            return self.profiles.get(i).unwrap_or(&self.profiles[0]).clone();
        }
        // Unseen tab: match the relay-style browser id (`alt`, `alt-dell`) to a profile name.
        let i = opts.browser.as_deref().and_then(|b| {
            self.profiles.iter().position(|c| b == c.profile_name() || b.starts_with(&format!("{}-", c.profile_name())))
        }).unwrap_or(0);
        self.tab_profile.lock().insert(opts.id.clone(), i);
        self.profiles[i].clone()
    }
    pub fn last_call(&self, tab: &str) -> Option<Instant> { self.route(tab).last_call(tab) }
    pub fn set_page_event_handler(&self, f: Arc<dyn Fn(&str, &str) + Send + Sync>) {
        for c in &self.profiles { c.set_page_event_handler(f.clone()); }
    }
    pub fn tabs_for_site(&self, site: &SiteId) -> Option<TabOpts> { self.route(site).tabs_for_site(site) }
    pub async fn call(&self, name: &str, args: Value, timeout_ms: u64) -> Result<Value> {
        match name {
            // Aggregate across profiles so the console sees every dedicated browser's tabs.
            "status" => Ok(self.status().await),
            "tabs" if args.get("action").and_then(|a| a.as_str()).unwrap_or("list") == "list" => {
                let mut tabs = Vec::new();
                for c in &self.profiles {
                    if let Ok(v) = c.call(name, args.clone(), timeout_ms).await {
                        if let Some(list) = v.get("tabs").and_then(|t| t.as_array()) {
                            for t in list { let mut t = t.clone(); t["profile"] = Value::String(c.profile_name().to_string()); tabs.push(t); }
                        }
                    }
                }
                Ok(serde_json::json!({ "tabs": tabs }))
            }
            _ => {
                let tab = args.get("tab").and_then(|t| t.as_str()).unwrap_or("");
                self.route(tab).call(name, args, timeout_ms).await
            }
        }
    }
    pub async fn ensure_tab(&self, opts: TabOpts) -> Result<Value> { self.route_opts(&opts).ensure_tab(opts).await }
    pub async fn reopen(&self, opts: TabOpts) -> Result<()> { self.route_opts(&opts).reopen(opts).await }
    pub async fn prune_duplicates(&self, keep_tab: &str, browser: Option<&str>, host: &str, group: &str) -> Result<usize> {
        self.route(keep_tab).prune_duplicates(keep_tab, browser, host, group).await
    }
    pub async fn snapshot(&self, tab: &str) -> Result<String> { self.route(tab).snapshot(tab).await }
    pub async fn click(&self, tab: &str, target: &str) -> Result<Value> { self.route(tab).click(tab, target).await }
    pub async fn press(&self, tab: &str, target: &str, key: &str) -> Result<Value> { self.route(tab).press(tab, target, key).await }
    pub async fn upload(&self, tab: &str, files: Vec<String>) -> Result<Value> { self.route(tab).upload(tab, files).await }
    pub async fn fill_submit(&self, tab: &str, ref_: &str, value: &str, force: bool) -> Result<Value> { self.route(tab).fill_submit(tab, ref_, value, force).await }
    pub async fn fill_submit_selector(&self, tab: &str, selector: &str, value: &str, force: bool) -> Result<Value> {
        self.route(tab).fill_submit_selector(tab, selector, value, force).await
    }
    pub async fn eval(&self, tab: &str, expression: &str) -> Result<Value> { self.route(tab).eval(tab, expression).await }
    pub async fn ping(&self, tab: &str) -> Result<Value> { self.route(tab).ping(tab).await }
    pub async fn navigate(&self, tab: &str, url: &str) -> Result<Value> { self.route(tab).navigate(tab, url).await }
    pub async fn reload(&self, tab: &str) -> Result<Value> { self.route(tab).reload(tab).await }
    pub async fn status(&self) -> Value {
        if self.profiles.len() == 1 { return self.profiles[0].status().await; }
        let mut connected = false;
        let mut tabs = Vec::new();
        let mut browsers = Vec::new();
        let mut errors = Vec::new();
        for c in &self.profiles {
            let v = c.status().await;
            if v.get("connected").and_then(|x| x.as_bool()).unwrap_or(false) {
                connected = true;
                if let Some(list) = v.get("tabs").and_then(|t| t.as_array()) {
                    for t in list { let mut t = t.clone(); t["profile"] = Value::String(c.profile_name().to_string()); tabs.push(t); }
                }
                browsers.push(serde_json::json!({"id": format!("cdp-{}", c.profile_name()), "name": format!("Edge (CDP {})", c.profile_name()), "connected": true}));
            } else {
                browsers.push(serde_json::json!({"id": format!("cdp-{}", c.profile_name()), "name": format!("Edge (CDP {})", c.profile_name()), "connected": false}));
                if let Some(e) = v.get("error").and_then(|x| x.as_str()) { errors.push(format!("{}: {e}", c.profile_name())); }
            }
        }
        let mut out = serde_json::json!({
            "connected": connected, "driver": "cdp",
            "extension": {"browserConnected": connected, "browsers": browsers},
            "tabs": tabs,
        });
        if !errors.is_empty() { out["error"] = Value::String(errors.join("; ")); }
        out
    }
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
    /// CDP only: page-change events (tab id, kind) from the injected observer. Browse has no event
    /// channel; its console falls back to chained polling.
    pub fn set_page_event_handler(&self, f: Arc<dyn Fn(&str, &str) + Send + Sync>) {
        if let Driver::Cdp(c) = self { c.set_page_event_handler(f); }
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
