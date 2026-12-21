//! config.yaml — mirrors src/config.ts. Same file as the Node hub reads; the Rust hub only overrides what it must
//! (web.port, so both hubs can run side by side).
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub relay: Option<String>,
    pub relay_token: Option<String>,
    pub browse_cli: Option<String>,
    pub group: Option<String>,
    pub tabs: BTreeMap<String, String>,
    pub browsers: BTreeMap<String, BrowserConfig>,
    /// Browser for sites WITHOUT an `@browser` suffix (`edge`, or `helium-this-computer`). Unset = the relay's default
    /// browser, which is whichever extension paired first — fine on a single-browser machine, wrong on a two-browser
    /// one where the tab ids would then be created in the second browser.
    pub default_browser: Option<String>,
    pub default_task: Option<DefaultTask>,
    pub tracker: Option<TrackerCfg>,
    pub channels: Option<ChannelsCfg>,
    pub notify: Option<NotifyCfg>,
    pub web: Option<WebCfg>,
    pub heartbeat_minutes: Option<u64>,
    /// Page heartbeat interval in seconds (read-only eval per managed tab, keeps the page from being
    /// discarded by the browser while idle). Default 60; 0 disables.
    pub heartbeat_seconds: Option<u64>,
    /// Keep Windows awake while an ask waits for its reply (SetThreadExecutionState). Default true.
    pub prevent_sleep: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct BrowserConfig {
    pub connect: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DefaultTask {
    pub site: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TrackerCfg {
    pub poll_ms: u64,
    pub quiet_polls: u32,
    pub timeout_ms: u64,
}
impl Default for TrackerCfg {
    fn default() -> Self {
        Self { poll_ms: 1500, quiet_polls: 3, timeout_ms: 600_000 }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ChannelsCfg {
    pub console: Option<Enabled>,
    pub feishu: Option<serde_json::Value>,
    pub dingtalk: Option<serde_json::Value>,
    pub runner: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Enabled {
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct NotifyCfg {
    pub enabled: Option<bool>,
    pub poll_ms: Option<u64>,
}
impl Default for NotifyCfg {
    fn default() -> Self {
        Self { enabled: None, poll_ms: None }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct WebCfg {
    pub enabled: Option<bool>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub token: Option<String>,
    /// GitHub token with repo read scope: lets the update check/download work on a private repository.
    #[serde(rename = "releaseToken")]
    pub release_token: Option<String>,
}

impl Config {
    pub fn load(path: &PathBuf) -> anyhow::Result<Config> {
        let text = std::fs::read_to_string(path)?;
        Ok(serde_yaml::from_str(&text)?)
    }
    pub fn group(&self) -> &str {
        self.group.as_deref().unwrap_or("agent-bridge")
    }
    pub fn tracker(&self) -> TrackerCfg {
        self.tracker.clone().unwrap_or_default()
    }
    pub fn notify(&self) -> NotifyCfg {
        self.notify.clone().unwrap_or_default()
    }
    /// Site keys in config order: the `tabs` map keys (hark, muse, site@browser …).
    pub fn sites(&self) -> Vec<String> {
        self.tabs.keys().cloned().collect()
    }
}

impl Config {
    /// Relay browser id for a site: its own suffix, else `defaultBrowser`, else None (= relay default). The suffix
    /// `name-this-computer` means the relay's `name-<COMPUTERNAME lowercase>`.
    pub fn browser_id_for(&self, site: &str) -> Option<String> {
        let raw = crate::types::browser_of(site).map(|b| b.to_string()).or_else(|| self.default_browser.clone())?;
        let host = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_default().to_lowercase();
        // The relay names a browser `<product>-<machine>` (edge-dell, helium-dell). Config may give the product
        // (`edge`, `helium-this-computer`) or the full id (`edge-dell`); only the former gets the host appended.
        let name = raw.strip_suffix("-this-computer").unwrap_or(&raw).to_string();
        Some(if name.ends_with(&format!("-{host}")) { name } else { format!("{name}-{host}") })
    }
}

/// Relay tab ids must be slugs (lowercase letters, digits, dashes, <= 64). Site keys are unique, so the slug of
/// the site key is a unique tab id: `muse@helium-this-computer` -> `muse-helium-this-computer`.
pub fn site_slug(site: &str) -> String {
    let mut s: String = site.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
    while s.contains("--") { s = s.replace("--", "-"); }
    s.trim_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn yaml_keys_are_camel_case_and_reach_the_structs() {
        // Before rename_all, defaultTask / pollMs / quietPolls were silently None and fell back to hard-coded
        // defaults that happened to match; defaultBrowser then made the Edge sites land in Helium.
        // Constructed from the config.yaml.example shape, NOT the developer's own config.yaml (gitignored,
        // absent in CI — this test used to fail there and pass only on one machine).
        let c: Config = serde_yaml::from_str(
            "relay: http://127.0.0.1:19988\n\
             group: hark-muse\n\
             defaultBrowser: edge\n\
             tabs:\n  hark: hark\n  muse: muse\n\
             defaultTask:\n  site: hark\n  name: Main chat\n\
             tracker:\n  pollMs: 1000\n  quietPolls: 2\n  timeoutMs: 600000\n\
             heartbeatMinutes: 10\n\
             preventSleep: true\n\
             heartbeatSeconds: 60\n\
             web:\n  enabled: true\n  host: 0.0.0.0\n  port: 3220\n",
        )
        .expect("example-shaped config parses");
        assert_eq!(c.default_browser.as_deref(), Some("edge"));
        assert_eq!(c.default_task.as_ref().map(|d| d.site.as_str()), Some("hark"));
        assert_eq!(c.default_task.as_ref().map(|d| d.name.as_str()), Some("Main chat"));
        let t = c.tracker(); assert_eq!((t.poll_ms, t.quiet_polls, t.timeout_ms), (1000, 2, 600_000));
        assert_eq!(c.heartbeat_seconds, Some(60));
        assert_eq!(c.prevent_sleep, Some(true));
        assert_eq!(c.web.as_ref().and_then(|w| w.port), Some(3220));
        assert_eq!(c.sites(), vec!["hark".to_string(), "muse".to_string()]);
        // browser_id_for appends this machine's name (COMPUTERNAME, else HOSTNAME) to a bare product name.
        let host = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_default().to_lowercase();
        assert_eq!(c.browser_id_for("muse"), Some(format!("edge-{host}")));
        // A full relay id (already ends in -<host>) is left alone; only a bare product gets the host appended.
        assert_eq!(c.browser_id_for(&format!("muse@edge-{host}")), Some(format!("edge-{host}")));
        assert_eq!(c.browser_id_for("muse@helium-this-computer"), Some(format!("helium-{host}")));
        assert_eq!(site_slug("muse@helium-this-computer"), "muse-helium-this-computer");
        assert_eq!(site_slug("hark"), "hark");
    }
}
