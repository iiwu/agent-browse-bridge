//! config.yaml — the Rust hub's config. Only fields with a reader live here; the Node-era dead sections
//! (`browsers`, `channels`, `notify`, `web.enabled`) were removed, and an old config.yaml still carrying them
//! parses fine (unknown fields are tolerated — no `deny_unknown_fields`) but earns a startup warning per key
//! via [`dead_key_warnings`], so nobody thinks they still do something.
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    /// Page driver: `browse` (default, OpenCode Browse relay + extension in the daily browser) or `cdp`
    /// (hub talks CDP directly to a dedicated Edge profile started with --remote-debugging-port; see `cdp:`).
    pub driver: Option<String>,
    pub cdp: Option<CdpCfg>,
    pub relay: Option<String>,
    pub relay_token: Option<String>,
    pub browse_cli: Option<String>,
    pub group: Option<String>,
    pub tabs: BTreeMap<String, String>,
    /// Browser for sites WITHOUT an `@browser` suffix (`edge`, or `helium-this-computer`). Unset = the relay's default
    /// browser, which is whichever extension paired first — fine on a single-browser machine, wrong on a two-browser
    /// one where the tab ids would then be created in the second browser.
    pub default_browser: Option<String>,
    pub tracker: Option<TrackerCfg>,
    pub web: Option<WebCfg>,
    pub heartbeat_minutes: Option<u64>,
    /// Page heartbeat interval in seconds (read-only eval per managed tab, keeps the page from being
    /// discarded by the browser while idle). Default 60; 0 disables.
    pub heartbeat_seconds: Option<u64>,
    /// Keep Windows awake while an ask waits for its reply (SetThreadExecutionState). Default true.
    pub prevent_sleep: Option<bool>,
    /// Startup warnings for dead keys found in the file by [`Config::load`] (see [`dead_key_warnings`]).
    /// Not a config key itself; main.rs logs these once at startup.
    #[serde(skip)]
    pub dead_config_warnings: Vec<String>,
}

/// CDP driver settings (only read when `driver: cdp`). The browser is a DEDICATED profile: hub launches
/// Edge with `--user-data-dir=<profileDir> --remote-debugging-port=<port>` (never the daily profile —
/// Chromium refuses the debugging port on the default profile anyway) and drives muse/hark tabs in it.
/// Copy an existing Edge User Data dir to profileDir to carry the login over without re-signing-in.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CdpCfg {
    pub port: u16,
    pub profile_dir: Option<String>,
    pub exe_path: Option<String>,
    /// Launch the browser when the debugging port does not answer. Default true; false = connect only
    /// (the user starts Edge themselves with the same flags).
    pub auto_launch: bool,
    /// Start the dedicated window minimized. Default false (visible window, like the Browse tabs).
    pub start_minimized: bool,
}
impl Default for CdpCfg {
    fn default() -> Self {
        Self { port: 9222, profile_dir: None, exe_path: None, auto_launch: true, start_minimized: false }
    }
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
pub struct WebCfg {
    // No `enabled`: the console always starts. An old config's `web.enabled` is ignored + warned about.
    pub host: Option<String>,
    pub port: Option<u16>,
    pub token: Option<String>,
    /// GitHub token with repo read scope: lets the update check/download work on a private repository.
    #[serde(rename = "releaseToken")]
    pub release_token: Option<String>,
    /// owner/repo for self-update releases (default o3ku/agent-browse-bridge). Fork installs set this
    /// to the fork so the 6 h check + console update button follow the fork's releases.
    #[serde(rename = "releaseRepo")]
    pub release_repo: Option<String>,
}

impl Config {
    pub fn load(path: &PathBuf) -> anyhow::Result<Config> {
        let text = std::fs::read_to_string(path)?;
        let mut cfg: Config = serde_yaml::from_str(&text)?;
        cfg.dead_config_warnings = dead_key_warnings(&text);
        Ok(cfg)
    }
    pub fn group(&self) -> &str {
        self.group.as_deref().unwrap_or("agent-bridge")
    }
    /// True when `driver: cdp`; anything else (unset, `browse`, a typo) keeps the Browse relay path.
    pub fn use_cdp(&self) -> bool {
        self.driver.as_deref().map(|d| d.trim().eq_ignore_ascii_case("cdp")).unwrap_or(false)
    }
    pub fn cdp(&self) -> CdpCfg {
        self.cdp.clone().unwrap_or_default()
    }
    pub fn tracker(&self) -> TrackerCfg {
        self.tracker.clone().unwrap_or_default()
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

/// One startup warning per dead key still present in config.yaml. The keys themselves are simply ignored by
/// serde (unknown-field tolerance keeps old configs parsing); this raw re-parse exists only so the user is told
/// they do nothing, instead of the sections silently looking configured. Unknown keys NOT on this list stay
/// silent — they may belong to a newer hub.
pub fn dead_key_warnings(text: &str) -> Vec<String> {
    const DEAD: &[(&str, &str)] = &[
        ("browsers", "额外浏览器只需 tabs 里的 站点@浏览器 + defaultBrowser"),
        ("channels", "飞书 / 钉钉 / Runner / console 渠道未移植"),
        ("notify", "主动通知未移植"),
        ("defaultTask", "IM 新会话默认绑定未移植，仅 /api/status 回显"),
    ];
    let Ok(serde_yaml::Value::Mapping(root)) = serde_yaml::from_str::<serde_yaml::Value>(text) else { return Vec::new() };
    let has = |m: &serde_yaml::Mapping, k: &str| m.contains_key(k);
    let mut out: Vec<String> = DEAD.iter().filter(|(k, _)| has(&root, k)).map(|(k, why)| format!("config: `{k}:` 未移植/不生效，已忽略（{why}），可从 config.yaml 删除")).collect();
    if let Some(serde_yaml::Value::Mapping(web)) = root.get("web") {
        if has(web, "enabled") { out.push("config: `web.enabled` 不生效，已忽略（控制台总是启动），可从 config.yaml 删除".to_string()); }
    }
    out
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
        // Before rename_all, pollMs / quietPolls were silently None and fell back to hard-coded
        // defaults that happened to match; defaultBrowser then made the Edge sites land in Helium.
        // Constructed from the config.yaml.example shape, NOT the developer's own config.yaml (gitignored,
        // absent in CI — this test used to fail there and pass only on one machine).
        let text =
            "relay: http://127.0.0.1:19988\n\
             group: hark-muse\n\
             defaultBrowser: edge\n\
             tabs:\n  hark: hark\n  muse: muse\n\
             tracker:\n  pollMs: 1000\n  quietPolls: 2\n  timeoutMs: 600000\n\
             heartbeatMinutes: 10\n\
             preventSleep: true\n\
             heartbeatSeconds: 60\n\
             web:\n  host: 0.0.0.0\n  port: 3220\n";
        let c: Config = serde_yaml::from_str(text).expect("example-shaped config parses");
        assert_eq!(c.default_browser.as_deref(), Some("edge"));
        assert!(dead_key_warnings(text).is_empty(), "example shape has no dead keys");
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

    #[test]
    fn driver_defaults_to_browse_and_cdp_section_parses() {
        // Old config without driver/cdp: Browse path, CDP defaults ready if switched on later.
        let c: Config = serde_yaml::from_str("tabs:\n  muse: muse\n").expect("minimal config parses");
        assert!(!c.use_cdp());
        let d = c.cdp();
        assert_eq!((d.port, d.auto_launch, d.start_minimized), (9222, true, false));
        assert!(d.profile_dir.is_none() && d.exe_path.is_none());
        let text = "driver: cdp\ncdp:\n  port: 9333\n  profileDir: D:/edge-cdp-profile\n  exePath: C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe\n  autoLaunch: false\n  startMinimized: true\ntabs:\n  muse: muse\n";
        let c: Config = serde_yaml::from_str(text).expect("cdp config parses");
        assert!(c.use_cdp());
        let d = c.cdp();
        assert_eq!(d.port, 9333);
        assert_eq!(d.profile_dir.as_deref(), Some("D:/edge-cdp-profile"));
        assert!(d.exe_path.as_deref().unwrap().ends_with("msedge.exe"));
        assert!(!d.auto_launch && d.start_minimized);
        // A typo must not silently switch drivers.
        let c: Config = serde_yaml::from_str("driver: cdp2\ntabs:\n  muse: muse\n").unwrap();
        assert!(!c.use_cdp());
    }

    #[test]
    fn old_config_with_dead_sections_still_parses_and_warns() {
        // Pre-cleanup config.yaml (dead sections + an unknown future key): unknown-field tolerance must keep
        // it parsing with live fields intact, and every dead key must earn exactly one startup warning.
        let text =
            "relay: http://127.0.0.1:19988\n\
             tabs:\n  hark: hark\n\
             browsers:\n  helium-this-computer:\n    connect: false\n\
             defaultTask:\n  site: hark\n  name: Main chat\n\
             channels:\n  console:\n    enabled: true\n  feishu:\n    enabled: false\n    appId: cli_xxx\n    appSecret: xxx\n\
             notify:\n  enabled: true\n  pollMs: 20000\n\
             web:\n  enabled: false\n  port: 3220\n\
             someFutureKey: true\n";
        let c: Config = serde_yaml::from_str(text).expect("old config still parses");
        assert_eq!(c.sites(), vec!["hark".to_string()]);
        assert_eq!(c.web.as_ref().and_then(|w| w.port), Some(3220));
        let w = dead_key_warnings(text);
        assert_eq!(w.len(), 5, "one warning per dead key: {w:?}");
        for key in ["browsers", "channels", "notify", "defaultTask", "web.enabled"] {
            assert!(w.iter().any(|m| m.contains(key) && m.contains("不生效")), "warning for {key}: {w:?}");
        }
        assert!(!w.iter().any(|m| m.contains("someFutureKey")), "unknown keys stay silent: {w:?}");
    }
}
