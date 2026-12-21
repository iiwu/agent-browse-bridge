//! Federation: peer hubs on the LAN see and drive each other's sites. Every node is equal; a pairing adds the
//! other node's sites to this console (and this node's sites to theirs). Trust is established once by a PIN the
//! initiating node shows and the accepting node's user types in; afterwards both sides hold a random pair token.
//!
//! Site keys grow a node suffix: `muse@helium` here, `muse@helium@<nodeId>` on the peer. `family_of`/`browser_of`
//! read only the first `@`, so the local key is unchanged; `node_of` reads the last one.
use anyhow::{anyhow, bail, Result};
use parking_lot::Mutex;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const PIN_TTL: Duration = Duration::from_secs(300);
pub const PIN_MAX_TRIES: u32 = 3;

/// A peer we are paired with. Persisted in .runtime/peers.json so a restart keeps the pairing.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Peer {
    pub node: String,
    pub name: String,
    /// `host:port` of the peer's hub (as the user typed it when pairing).
    pub addr: String,
    /// Shared secret: both sides present it as a bearer on every federated call.
    pub token: String,
    pub paired_at: i64,
    #[serde(default)]
    pub last_seen: Option<i64>,
}

/// A PIN this node has issued and is waiting for the peer to type in (the peer initiated by giving us its addr).
#[derive(Debug, Clone)]
pub struct PendingPin {
    pub pin: String,
    pub peer_addr: String,
    pub peer_name: String,
    pub created: Instant,
    pub tries: u32,
}

/// A pairing request this node made to a peer: we are waiting for the user to type the PIN the peer shows.
#[derive(Debug, Clone)]
pub struct Outgoing {
    pub addr: String,
    pub created: Instant,
}

#[derive(Default, Serialize, Deserialize)]
struct PeersFile {
    #[serde(default)]
    peers: Vec<Peer>,
}

pub struct Federate {
    pub node: Mutex<NodeInfo>,
    peers: Mutex<HashMap<String, Peer>>,
    pending: Mutex<HashMap<String, PendingPin>>, // key: peer addr
    outgoing: Mutex<HashMap<String, Outgoing>>,   // key: peer addr
    path: PathBuf,
    http: reqwest::Client,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NodeInfo {
    pub id: String,
    pub name: String,
}

fn rand_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::rngs::OsRng.fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn now_ms() -> i64 { chrono::Local::now().timestamp_millis() }

impl Federate {
    /// Load (or create) the node id and the peers file under `<root>/.runtime/`.
    pub fn load(root: &std::path::Path) -> Result<Arc<Self>> {
        let dir = root.join(".runtime");
        std::fs::create_dir_all(&dir)?;
        let id_path = dir.join("node.id");
        let id = match std::fs::read_to_string(&id_path) { Ok(s) if s.trim().len() >= 8 => s.trim().to_string(), _ => { let id = rand_hex(8); std::fs::write(&id_path, &id)?; id } };
        let name = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_else(|_| "node".into());
        let path = dir.join("peers.json");
        let peers: Vec<Peer> = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<PeersFile>(&b).ok()).map(|f| f.peers).unwrap_or_default();
        let m = peers.into_iter().map(|p| (p.node.clone(), p)).collect();
        Ok(Arc::new(Federate {
            node: Mutex::new(NodeInfo { id, name }),
            peers: Mutex::new(m),
            pending: Mutex::new(HashMap::new()),
            outgoing: Mutex::new(HashMap::new()),
            path,
            http: reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(20)).build()?,
        }))
    }

    pub fn node_info(&self) -> NodeInfo { self.node.lock().clone() }

    /// Suffix a local site key gets on peers: `<site>@<nodeId>`.
    /// Always two `@` on the wire so peers can tell node from browser: `muse` -> `muse@@node`, `muse@helium` -> `muse@helium@node`.
    pub fn qualify(site: &str, node: &str) -> String { if site.contains('@') { format!("{site}@{node}") } else { format!("{site}@@{node}") } }

    fn save(&self, peers: &HashMap<String, Peer>) {
        let f = PeersFile { peers: peers.values().cloned().collect() };
        let _ = std::fs::write(&self.path, serde_json::to_vec_pretty(&f).unwrap_or_default());
    }

    pub fn peers(&self) -> Vec<Peer> { let mut v: Vec<_> = self.peers.lock().values().cloned().collect(); v.sort_by(|a, b| a.name.cmp(&b.name)); v }

    /// The user on THIS node wants to add a peer: we generate a PIN and wait for the peer to present it.
    /// Pending entries are keyed by the PIN (the peer knows the PIN, not the address our user typed for it).
    pub fn begin_pair(&self, addr: &str) -> Result<String> {
        let addr = normalize_addr(addr)?;
        let mut p = self.pending.lock();
        p.retain(|_, x| x.created.elapsed() < PIN_TTL);
        // One pending pairing per address: re-show the same PIN if asked again within the TTL.
        if let Some((_, x)) = p.iter().find(|(_, x)| x.peer_addr == addr) { return Ok(x.pin.clone()); }
        let pin = format!("{:06}", rand::rngs::OsRng.next_u32() % 1_000_000);
        p.insert(pin.clone(), PendingPin { pin: pin.clone(), peer_addr: addr, peer_name: String::new(), created: Instant::now(), tries: 0 });
        Ok(pin)
    }

    /// A peer POSTs here with the PIN we showed: verify, register it, and tell it who we are.
    pub fn accept(&self, pin: &str, peer_node: &NodeInfo) -> Result<(NodeInfo, String)> {
        let mut p = self.pending.lock();
        let Some(x) = p.get_mut(pin) else { bail!("PIN not recognised") };
        if x.created.elapsed() > PIN_TTL { p.remove(pin); bail!("PIN expired"); }
        if x.pin != pin {
            x.tries += 1;
            if x.tries >= PIN_MAX_TRIES { p.remove(pin); bail!("PIN wrong 3 times, pairing cancelled"); }
            bail!("PIN wrong");
        }
        let addr = p.remove(pin).map(|x| x.peer_addr).unwrap_or_default();
        let token = rand_hex(24);
        let mut peers = self.peers.lock();
        peers.insert(peer_node.id.clone(), Peer { node: peer_node.id.clone(), name: peer_node.name.clone(), addr, token: token.clone(), paired_at: now_ms(), last_seen: None });
        self.save(&peers);
        Ok((self.node.lock().clone(), token))
    }

    /// Record a peer we paired with as the initiator (the peer accepted our PIN and returned its node + token).
    pub fn complete_pair(&self, addr: &str, peer_node: &NodeInfo, token: &str) {
        self.outgoing.lock().remove(addr);
        let mut peers = self.peers.lock();
        peers.insert(peer_node.id.clone(), Peer { node: peer_node.id.clone(), name: peer_node.name.clone(), addr: addr.into(), token: token.into(), paired_at: now_ms(), last_seen: None });
        self.save(&peers);
    }

    /// The user cancelled a PIN this node issued (keyed by PIN).
    pub fn cancel_pair(&self, pin: &str) { self.pending.lock().remove(pin); }

    /// Drop a peer by node id (the user clicked "断开").
    pub fn unpair(&self, node: &str) -> bool {
        let mut peers = self.peers.lock();
        let had = peers.remove(node).is_some();
        if had { self.save(&peers); }
        had
    }

    /// Call a paired peer's API with the pair token. `path` is under /api/.
    pub async fn call(&self, node: &str, method: &str, path: &str, body: Option<Value>) -> Result<Value> {
        self.call_timeout(node, method, path, body, None).await
    }

    /// `ask` runs a whole page round trip (minutes); everything else is a quick read.
    pub async fn call_timeout(&self, node: &str, method: &str, path: &str, body: Option<Value>, timeout: Option<Duration>) -> Result<Value> {
        let peer = self.peers.lock().get(node).cloned().ok_or_else(|| anyhow!("peer {node} not paired"))?;
        let url = format!("http://{}/api/{}", peer.addr, path);
        let mut rb = self.http.request(reqwest::Method::from_bytes(method.as_bytes())?, &url).header("User-Agent", "agent-bridge-fed").bearer_auth(&peer.token);
        if let Some(b) = body { rb = rb.json(&b); }
        let mut rb = rb; if let Some(t) = timeout { rb = rb.timeout(t); }
        let resp = rb.send().await.map_err(|e| anyhow!("peer {} unreachable: {e}", peer.name))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() { bail!("peer {}: {} {}", peer.name, status, text.chars().take(300).collect::<String>()); }
        self.peers.lock().get_mut(node).map(|p| p.last_seen = Some(now_ms()));
        serde_json::from_str(&text).map_err(|e| anyhow!("peer {}: bad json: {e}", peer.name))
    }

    /// GET a binary response from a paired peer (attachment download): (content-type, bytes) verbatim.
    pub async fn call_bytes(&self, node: &str, path: &str) -> Result<(String, Vec<u8>)> {
        let peer = self.peers.lock().get(node).cloned().ok_or_else(|| anyhow!("peer {node} not paired"))?;
        let url = format!("http://{}/api/{}", peer.addr, path);
        let resp = self.http.get(&url).header("User-Agent", "agent-bridge-fed").bearer_auth(&peer.token)
            .timeout(Duration::from_secs(180)).send().await.map_err(|e| anyhow!("peer {} unreachable: {e}", peer.name))?;
        let status = resp.status();
        let mime = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
        let bytes = resp.bytes().await.map_err(|e| anyhow!("peer {}: {e}", peer.name))?.to_vec();
        if !status.is_success() { bail!("peer {}: {} {}", peer.name, status, String::from_utf8_lossy(&bytes).chars().take(300).collect::<String>()); }
        self.peers.lock().get_mut(node).map(|p| p.last_seen = Some(now_ms()));
        Ok((mime, bytes))
    }

    /// Reach a peer we are NOT yet paired with (pairing handshake only).
    pub async fn call_unpaired(&self, addr: &str, method: &str, path: &str, body: Option<Value>, token: Option<&str>) -> Result<(u16, Value)> {
        let url = format!("http://{}/api/{}", normalize_addr(addr)?, path);
        let mut rb = self.http.request(reqwest::Method::from_bytes(method.as_bytes())?, &url).header("User-Agent", "agent-bridge-fed");
        if let Some(t) = token { rb = rb.bearer_auth(t); }
        if let Some(b) = body { rb = rb.json(&b); }
        let resp = rb.send().await.map_err(|e| anyhow!("unreachable: {e}"))?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let v = serde_json::from_str(&text).unwrap_or(json!({ "raw": text }));
        Ok((status, v))
    }
}

/// Accept `host:port`, `http://host:port/`, or a bare host (port defaults to 3220).
pub fn normalize_addr(addr: &str) -> Result<String> {
    let a = addr.trim().trim_end_matches('/').to_string();
    let a = a.strip_prefix("http://").or_else(|| a.strip_prefix("https://")).unwrap_or(&a).to_string();
    let a = a.split('/').next().unwrap_or("").to_string();
    if a.is_empty() { bail!("address required"); }
    if !a.contains(':') { return Ok(format!("{a}:3220")); }
    // An IPv6 literal in brackets: [::1]:3220 — the port is after ']'.
    if a.starts_with('[') { if !a.contains("]:") { return Ok(format!("{a}:3220")); } return Ok(a); }
    if a.matches(':').count() > 1 { return Ok(format!("{a}:3220")); }
    Ok(a)
}

/// The node segment of a site key (`muse@helium@abc` -> `abc`), None when it is local.
pub fn node_of(site: &str) -> Option<&str> {
    // A local key has at most one `@` (site@browser); a federated one has exactly two (site@browser@node or site@@node).
    if site.matches('@').count() < 2 { return None; }
    Some(site.rsplit('@').next().unwrap_or(""))
}

/// Strip the node segment: `muse@helium@abc` -> `muse@helium`.
pub fn unqualify(site: &str) -> &str {
    if site.matches('@').count() < 2 { return site; }
    let i = site.rfind('@').unwrap_or(0);
    let local = &site[..i];
    // `muse@@node` was `muse` locally (no browser segment): drop the empty segment.
    match local.strip_suffix('@') { Some(s) if !s.contains('@') => s, _ => local }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn keys() {
        assert_eq!(node_of("muse"), None);
        assert_eq!(node_of("muse@helium"), None);
        assert_eq!(node_of("muse@helium@abc"), Some("abc"));
        assert_eq!(unqualify("muse@helium@abc"), "muse@helium");
        assert_eq!(unqualify("muse@helium"), "muse@helium");
        assert_eq!(unqualify("hark"), "hark");
        assert_eq!(Federate::qualify("hark", "abc"), "hark@@abc");
        assert_eq!(Federate::qualify("muse@helium", "abc"), "muse@helium@abc");
        assert_eq!(node_of(&Federate::qualify("hark", "abc")), Some("abc"));
        assert_eq!(unqualify(&Federate::qualify("muse", "abc")), "muse");
        assert_eq!(unqualify("hark@@abc"), "hark");
        assert_eq!(node_of("hark@@abc"), Some("abc"));
        assert_eq!(unqualify("muse@@abc"), "muse");
    }
    #[test]
    fn addrs() {
        assert_eq!(normalize_addr("192.168.1.5:3220").unwrap(), "192.168.1.5:3220");
        assert_eq!(normalize_addr("http://192.168.1.5:3220/").unwrap(), "192.168.1.5:3220");
        assert_eq!(normalize_addr("192.168.1.5").unwrap(), "192.168.1.5:3220");
        assert_eq!(normalize_addr("[::1]:3221").unwrap(), "[::1]:3221");
        assert_eq!(normalize_addr("fe80::1").unwrap(), "fe80::1:3220");
    }
}
