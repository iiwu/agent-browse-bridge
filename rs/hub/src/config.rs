//! config.yaml — mirrors src/config.ts. Same file as the Node hub reads; the Rust hub only overrides what it must
//! (web.port, so both hubs can run side by side).
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct Config {
    pub relay: Option<String>,
    pub relay_token: Option<String>,
    pub browse_cli: Option<String>,
    pub group: Option<String>,
    pub tabs: BTreeMap<String, String>,
    pub browsers: BTreeMap<String, BrowserConfig>,
    pub default_task: Option<DefaultTask>,
    pub tracker: Option<TrackerCfg>,
    pub channels: Option<ChannelsCfg>,
    pub notify: Option<NotifyCfg>,
    pub web: Option<WebCfg>,
    pub heartbeat_minutes: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct BrowserConfig {
    pub connect: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DefaultTask {
    pub site: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct TrackerCfg {
    pub poll_ms: u64,
    pub quiet_polls: u32,
    pub timeout_ms: u64,
}
impl Default for TrackerCfg {
    fn default() -> Self {
        Self { poll_ms: 3000, quiet_polls: 3, timeout_ms: 600_000 }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct ChannelsCfg {
    pub console: Option<Enabled>,
    pub feishu: Option<serde_json::Value>,
    pub dingtalk: Option<serde_json::Value>,
    pub runner: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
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
#[serde(default)]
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
