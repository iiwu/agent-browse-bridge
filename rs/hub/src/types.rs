//! Shared data model — mirrors src/adapters/types.ts. Every doc comment on the TS side applies here.
use chrono::Datelike;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A site is addressed per browser: `hark` / `muse` (the default browser) or `hark@firefox` when the same site is
/// also driven in a second browser. The part before `@` picks the adapter's DOM rules; the whole key is what
/// bindings, locks, tabs and the console use.
pub type SiteId = String;

pub fn family_of(site: &str) -> &str {
    site.split('@').next().unwrap_or(site)
}

pub fn browser_of(site: &str) -> Option<&str> {
    site.split_once('@').map(|(_, b)| b)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Task {
    pub id: String,
    pub name: String,
    pub kind: TaskKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskKind {
    Main,
    Project,
    Side,
}

/// A pending authorization on the page (only while the agent waits for the user).
/// Field names are camelCase on the wire (page scripts and the console both use them) — without the rename every
/// approval silently failed to deserialise and the console never showed a choice.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRequest {
    pub kind: ApprovalKind,
    pub message_id: String,
    pub summary: String,
    pub options: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<String>,
    pub yes_option: String,
    pub no_option: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalKind {
    Approval,
    Choice,
}

/// Page state sampled while waiting for a reply (src/adapters/types.ts PageState).
#[derive(Debug, Clone, Default)]
pub struct PageState {
    pub url: String,
    pub saw_user: bool,
    pub after_user: String,
    pub len: usize,
    pub busy: bool,
    pub approval: Option<ApprovalRequest>,
    /// Transcript signature computed in the same eval (send confirmation used to pay a second eval for it).
    pub sig: String,
}

/// What each site instance is doing right now (Activity).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Activity {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub busy: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub awaiting: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Attachment {
    pub name: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
    /// Data-URL thumbnail for images (the page draws it on a canvas: blob: and cookie-gated http: sources
    /// cannot be loaded by the console directly).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscriptMessage {
    pub id: String,
    pub role: String,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub html: String,
    #[serde(default)]
    pub time: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub date: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<ApprovalRequest>,
    /// Message shape for the console: "" = ordinary message, "card" = document card (hark summary/artifact).
    /// Choice/approval need no kind: the approval field already carries them.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    /// Card title (kind == "card"); empty otherwise.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Transcript {
    pub messages: Vec<TranscriptMessage>,
    pub has_more_older: bool,
}

/// A message fetched through the page's own session into a local temp file.
#[derive(Debug, Clone)]
pub struct DownloadedFile {
    pub path: std::path::PathBuf,
    pub file_name: String,
    pub mime: String,
}

/// The tracker options (src/tracker.ts).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackerOptions {
    pub poll_ms: u64,
    pub quiet_polls: u32,
    pub timeout_ms: u64,
}

impl Default for TrackerOptions {
    fn default() -> Self {
        Self { poll_ms: 3000, quiet_polls: 3, timeout_ms: 600_000 }
    }
}

/// hark's limit card repeats its own sentence twice and ends in button labels; keep the sentence once and append the
/// reset time when there is one ("Monthly resets Dec 18, 2026 at 12:08 PM").
pub fn dedupe_blocked(t: &str) -> String {
    let head = &t[..t.char_indices().nth(40).map(|(i, _)| i).unwrap_or(t.len())];
    let again = t[head.len()..].find(head).map(|i| i + head.len());
    let mut body = match again {
        Some(i) if i > 0 => t[..i].to_string(),
        _ => t.to_string(),
    };
    body = regex::Regex::new(r"(?i)\s*hark pro\s*$").unwrap().replace(&body, "").trim().to_string();
    static RESET: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        regex::Regex::new(r"(?i)Monthly resets?\s*([A-Z][a-z]{2} \d{1,2}, \d{4}[\s\w:]*\d{1,2}:\d{2}\s*[AP]M)").unwrap()
    });
    if let Some(m) = RESET.find(t) {
        body.push('（');
        body.push_str(&regex::Regex::new(r"(?i)Monthly resets?\s*").unwrap().replace(m.as_str(), "重置于 ").to_string());
        body.push('）');
    }
    body.chars().take(240).collect()
}

/// muse wraps outgoing links in a tracker (https://l.meta.ai/?u=<url>&h=…): show and follow the destination instead.
/// Applied to all returned text, rich HTML, attachment names/hrefs and reply text.
pub fn direct_links(text: &str) -> String {
    static RE: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        regex::Regex::new(r#"(?i)https?://l\.meta\.ai/\?u=([^&\s<>"')]+)(?:&[^\s<>"')]*)?"#).unwrap()
    });
    if !text.is_empty() && regex::Regex::new(r"(?i)l\.meta\.ai/?\?u=").unwrap().is_match(text) {
        return RE.replace_all(text, |caps: &regex::Captures| {
            let u = &caps[1];
            match percent_decode(u) {
                d if d.starts_with("http://") || d.starts_with("https://") => d,
                _ => caps[0].to_string(),
            }
        }).into_owned();
    }
    text.to_string()
}

/// Minimal percent-decoding (the relay only ever hands us ASCII URLs).
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Clock time "h:mm AM/PM" (fmtClock).
pub fn fmt_clock(d: chrono::DateTime<chrono::Local>) -> String {
    d.format("%-I:%M %p").to_string()
}

/// "Dec 11" with the year when it is not the current one (fmtDate).
pub fn fmt_date(d: chrono::DateTime<chrono::Local>) -> String {
    let now = chrono::Local::now();
    if d.year() == now.year() { d.format("%b %-d").to_string() } else { d.format("%b %-d, %Y").to_string() }
}

/// Stable hash id: 64-bit FNV-1a over UTF-16 code units, base36. Was 32-bit (identical to the old TS hub);
/// widened because message ids are now hashes of the sites' native ids and a 32-bit space collides at
/// birthday scale (~65k messages) inside long transcripts. Console caches are versioned (tx9) for the change.
pub fn hash_id(s: &str) -> String {
    let mut h: u64 = 14_695_981_039_346_656_037;
    for u in s.encode_utf16() {
        h ^= u as u64;
        h = h.wrapping_mul(1_099_511_628_211);
    }
    to_base36(h)
}

fn to_base36(mut n: u64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(D[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

/// A task list per site (web API shape): tasks plus an optional error.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskListEntry {
    pub tasks: Vec<Task>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<bool>,
}

pub type TaskList = BTreeMap<SiteId, TaskListEntry>;
