//! In-page scripts live as plain .js files under page/<family>/<name>.js (shared with the Node hub), read at startup
//! and re-read when a file changes, so a site redesign is a file edit, not a release. The hub never runs them: they
//! are sent as strings to the browser through the relay. Placeholders: `{{name}}` -> JSON literal, `{{=name}}` -> raw.
use parking_lot::RwLock;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

#[cfg(test)]
mod tests {
    use super::*;
    /// Rust callers hand a JSON LITERAL (json!(..).to_string()) and must use the raw form {{=x}}; the plain {{x}}
    /// serialises whatever it gets, so a literal would be stringified twice ("{\"base\":..}") and the page script
    /// would compare a string against an object. (Found via "side chat not found" on every never-opened chat.)
    #[test]
    fn raw_placeholder_keeps_a_json_literal() {
        let dir = std::env::temp_dir().join(format!("ab-pages-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("muse")).unwrap();
        std::fs::write(dir.join("muse/x.js"), "const p = {{=parts}}; const b = {{b}};").unwrap();
        let pages = Pages::load(&dir).unwrap();
        let parts = serde_json::json!({"base": "o3ku/KJZ", "index": 0}).to_string();
        let out = pages.render_with("muse/x", &[("parts", parts), ("b", "o3ku/KJZ".into())]).unwrap();
        assert!(out.contains(r#"const p = {"base":"o3ku/KJZ","index":0};"#), "raw must keep the literal: {out}");
        assert!(out.contains(r#"const b = "o3ku/KJZ";"#), "plain must JSON-encode: {out}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

pub struct Pages {
    dir: PathBuf,
    cache: RwLock<BTreeMap<String, Arc<String>>>,
}

#[derive(Debug)]
pub struct PageError(pub String);

impl std::fmt::Display for PageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for PageError {}

impl Pages {
    pub fn load(dir: impl Into<PathBuf>) -> anyhow::Result<Arc<Pages>> {
        let dir = dir.into();
        let pages = Arc::new(Pages { dir: dir.clone(), cache: RwLock::new(BTreeMap::new()) });
        pages.reload()?;
        Ok(pages)
    }

    /// Read every page/**/*.js into the cache (id = "<family>/<name>" without .js).
    pub fn reload(&self) -> anyhow::Result<()> {
        let mut map = BTreeMap::new();
        for family in read_dir(&self.dir)? {
            let fdir = self.dir.join(&family);
            if !fdir.is_dir() {
                continue;
            }
            for f in read_dir(&fdir)? {
                if !f.ends_with(".js") {
                    continue;
                }
                let id = format!("{family}/{}", f.trim_end_matches(".js"));
                let text = std::fs::read_to_string(fdir.join(&f))?;
                if !text.trim().is_empty() {
                    map.insert(id, Arc::new(text));
                }
            }
        }
        *self.cache.write() = map;
        Ok(())
    }

    pub fn ids(&self) -> Vec<String> {
        self.cache.read().keys().cloned().collect()
    }

    pub fn has(&self, id: &str) -> bool {
        self.cache.read().contains_key(id)
    }

    /// The raw file text.
    pub fn raw(&self, id: &str) -> Result<Arc<String>, PageError> {
        self.cache.read().get(id).cloned().ok_or_else(|| {
            let have = self.ids().join(", ");
            PageError(format!("page script not found: {id} (have: {have})"))
        })
    }

    /// The script with placeholders replaced: `{{name}}` by a JSON literal, `{{=name}}` by the raw value.
    pub fn render(&self, id: &str, vars: &BTreeMap<String, String>) -> Result<String, PageError> {
        let src = self.raw(id)?;
        let mut out = String::with_capacity(src.len() + 64);
        let mut rest = src.as_str();
        while let Some(i) = rest.find("{{") {
            let Some(j) = rest[i..].find("}}").map(|j| i + j + 2) else { break };
            out.push_str(&rest[..i]);
            let inner = &rest[i + 2..j - 2];
            let (raw, name) = match inner.strip_prefix('=') {
                Some(n) => (true, n),
                None => (false, inner),
            };
            let v = vars.get(name).ok_or_else(|| PageError(format!("page script {id}: placeholder {{{{{name}}}}} has no value")))?;
            out.push_str(&if raw { v.clone() } else { serde_json::to_string(v).unwrap_or_default() });
            rest = &rest[j..];
        }
        out.push_str(rest);
        if let Some(m) = out.find("{{") {
            if out[m..].contains("}}") {
                return Err(PageError(format!("page script {id}: unresolved placeholder near {}", &out[m..(m + 40).min(out.len())])));
            }
        }
        Ok(out)
    }

    /// Convenience: vars from (&str, String) pairs.
    pub fn render_with(&self, id: &str, vars: &[(&str, String)]) -> Result<String, PageError> {
        let mut m = BTreeMap::new();
        for (k, v) in vars {
            m.insert(k.to_string(), v.clone());
        }
        self.render(id, &m)
    }

    /// Watch the directory (2 s poll) and reload on change. Spawns a background task; call from a tokio runtime.
    pub fn watch(self: &Arc<Self>, log: impl Fn(String) + Send + Sync + 'static) {
        let pages = self.clone();
        let log = Arc::new(log);
        std::thread::spawn(move || {
            let mut last = snapshot(&pages.dir);
            loop {
                std::thread::sleep(Duration::from_secs(2));
                let now = snapshot(&pages.dir);
                if now != last {
                    last = now;
                    match pages.reload() {
                        Ok(()) => log("page scripts: reloaded".into()),
                        Err(e) => log(format!("page scripts: reload failed: {e}")),
                    }
                }
            }
        });
    }
}

fn read_dir(p: &Path) -> anyhow::Result<Vec<String>> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(p)? {
        out.push(e?.file_name().to_string_lossy().into_owned());
    }
    out.sort();
    Ok(out)
}

/// (path, mtime, len) of every file, for cheap change detection.
fn snapshot(dir: &Path) -> Vec<(PathBuf, std::time::SystemTime, u64)> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    for d in rd.flatten() {
        if !d.path().is_dir() {
            continue;
        }
        if let Ok(rd) = std::fs::read_dir(d.path()) {
            for f in rd.flatten() {
                if let Ok(m) = f.metadata() {
                    out.push((f.path(), m.modified().unwrap_or(std::time::UNIX_EPOCH), m.len()));
                }
            }
        }
    }
    out.sort();
    out
}
