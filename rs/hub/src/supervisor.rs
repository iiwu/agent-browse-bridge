//! Supervisor role of the agent-bridge binary: keeps the hub alive from logon. Started hidden by the Startup
//! shortcut (AgentBridge.vbs) with no arguments; the same executable with `--hub` is the hub itself.
//!   agent-bridge.exe              supervisor (single instance on 127.0.0.1:3221)
//!   agent-bridge.exe --hub        the hub (spawned by the supervisor; also runnable by hand)
//! - runs the hub as a child (this exe with --hub, or AGENT_BRIDGE_HUB_CMD for a foreign hub such as the Node one),
//!   stdout/stderr appended to logs/hub-YYYY-MM-DD.log
//! - restarts the hub when it exits (10 s later, up to 60 s after rapid crashes)
//! - kills and restarts a hub that fails GET /api/health three times in a row (checked every 30 s), also one it did
//!   not start itself (a hub that was already running when the supervisor came up)
//! - Ctrl+C / close takes the hub down with it
//! Same contract as the Node supervisor it replaces.
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use crate::update;
use std::{env, thread};

const HEALTH_MS: u64 = 30_000;
const FAILS_BEFORE_KILL: u32 = 3;
const LOCK_PORT: u16 = 3221;

static STOPPING: AtomicBool = AtomicBool::new(false);
/// Set after a successful update: this supervisor's own code is the OLD build (it never restarts itself), so it
/// must hand over to the new exe — spawn it, release the lock, exit without touching the running hub.
static REEXEC: AtomicBool = AtomicBool::new(false);

pub fn run_supervisor() {
    let foreground = env::args().any(|a| a == "--foreground");
    let root = env::var("AGENT_BRIDGE_ROOT").map(PathBuf::from).unwrap_or_else(|_| default_root());
    let port: u16 = env::var("AGENT_BRIDGE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(3220);
    let logs = root.join("logs");
    let _ = std::fs::create_dir_all(&logs);
    let sup = Supervisor { root, logs, port, foreground };

    // Single instance: bind the lock port before anything else. Kept open for the process lifetime, never accepted.
    let listener = match TcpListener::bind(("127.0.0.1", LOCK_PORT)) {
        Ok(l) => l,
        Err(_) => {
            eprintln!("another supervisor is already running");
            return;
        }
    };
    // The acceptor thread holds a second Arc; it stops on REEXEC so the socket really closes when we drop ours.
    let listener = std::sync::Arc::new(listener);
    let l2 = listener.clone();
    thread::spawn(move || {
        while !REEXEC.load(Ordering::SeqCst) {
            if let Ok(c) = l2.accept() { drop(c); }
        }
    });

    install_console_handler();
    sup.run();
    if REEXEC.load(Ordering::SeqCst) {
        // Release the lock FIRST (the child must be able to bind it), then start the new build and leave.
        // The hub is left running: the new supervisor finds it on the health check and adopts it.
        // Give the freshly restarted hub time to bind its port before the new supervisor comes up to adopt it.
        for _ in 0..40 { if healthy(sup.port) { break; } thread::sleep(Duration::from_millis(250)); }
        drop(listener);
        thread::sleep(Duration::from_millis(300));
        if let Ok(exe) = env::current_exe() {
            let mut cmd = Command::new(&exe);
            cmd.current_dir(&sup.root);
            if foreground { cmd.arg("--foreground"); }
            cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            if cfg!(windows) { use std::os::windows::process::CommandExt; cmd.creation_flags(0x0800_0000); } // CREATE_NO_WINDOW
            match cmd.spawn() {
                Ok(c) => eprintln!("{} supervisor: handed over to pid {}", iso_now(), c.id()),
                Err(e) => eprintln!("{} supervisor: hand-over failed ({e}); staying as the old build", iso_now()),
            }
        }
    }
}

struct Supervisor {
    root: PathBuf,
    logs: PathBuf,
    port: u16,
    foreground: bool,
}

impl Supervisor {
    fn log(&self, msg: &str) {
        let line = format!("{} {}", iso_now(), msg);
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(self.logs.join("supervisor.log")) {
            let _ = writeln!(f, "{line}");
        }
        if self.foreground {
            println!("{line}");
        }
    }

    fn run(&self) {
        let mut child: Option<Child> = None;
        let mut started_at = Instant::now();
        let mut crashes: u32 = 0;
        let mut failures: u32 = 0;

        // A leftover from a previous update (the old binary could not be deleted while this process ran from it).
        if let Some(exe) = env::current_exe().ok() { let _ = std::fs::remove_file(exe.with_extension("old.exe")); }
        self.start(&mut child, &mut started_at);
        loop {
            // A pending update (the hub dropped <exe>.update): swap the new binary in and restart the hub with it.
            // On Windows a running exe cannot be overwritten, but it CAN be renamed: the old file moves aside, the new
            // one takes its name, the hub restarts from the new file. The supervisor itself keeps running from the
            // renamed file until the next logon.
            if let Some(exe) = env::current_exe().ok() {
                if update::pending_marker(&exe).is_some() {
                    if let Some(c) = child.as_mut() { if !has_exited(c) { kill_tree(c.id()); } }
                    let _ = child.as_mut().map(|c| c.wait());
                    child = None;
                    match apply_update(&exe) {
                        Ok(v) => {
                            self.log(&format!("updated to {v}; restarting hub"));
                            let _ = std::fs::write(exe.with_extension("update-result"), format!("ok {v}\n"));
                            // The hub restarts below; THIS process is still the old build and would never learn the new
                            // swap logic (asset sync arrived after it started, so peers kept their old console page).
                            // Hand over: the loop exits after restarting the hub, a fresh supervisor from the new exe
                            // takes the lock and adopts the hub.
                            REEXEC.store(true, Ordering::SeqCst);
                        }
                        Err(e) => {
                            self.log(&format!("update failed: {e}"));
                            // Leave the reason where the hub can show it (status.version.error) — the supervisor log is invisible from the console.
                            let _ = std::fs::write(exe.with_extension("update-result"), format!("error {e}\n"));
                            let _ = std::fs::remove_file(exe.with_extension("update"));
                        }
                    }
                    thread::sleep(Duration::from_millis(500));
                    self.start(&mut child, &mut started_at);
                    if REEXEC.load(Ordering::SeqCst) { self.log("handing over to the new supervisor"); break; }
                    continue;
                }
            }
            if STOPPING.load(Ordering::SeqCst) {
                self.log("supervisor stopping");
                if let Some(c) = child.as_mut() {
                    if !has_exited(c) {
                        self.log(&format!("killing pid {}", c.id()));
                        kill_tree(c.id());
                    }
                }
                return;
            }
            // Sleep in short slices so Ctrl+C / shutdown is honoured promptly.
            let mut slept = 0u64;
            while slept < HEALTH_MS {
                if STOPPING.load(Ordering::SeqCst) {
                    break;
                }
                thread::sleep(Duration::from_millis(200));
                slept += 200;
            }
            if STOPPING.load(Ordering::SeqCst) {
                continue;
            }

            // Reap a child that exited since the last tick: restart with backoff.
            if let Some(c) = child.as_mut() {
                if let Some(status) = c.try_wait().expect("try_wait") {
                    let secs = started_at.elapsed().as_secs();
                    self.log(&format!("hub exit code={} after {secs}s", status.code().unwrap_or(-1)));
                    // A hub that ran for a while and then died (or was killed by hand to load new code) restarts
                    // after the short delay.
                    crashes = if secs < 60 { crashes + 1 } else { 0 };
                    let delay = (10_000u64 * (crashes as u64 + 1)).min(60_000);
                    self.log(&format!("hub exited; restart in {}s", delay / 1000));
                    child = None;
                    if !self.sleep_unless_stopping(delay) {
                        continue;
                    }
                    self.start(&mut child, &mut started_at);
                    continue;
                }
            }

            if healthy(self.port) {
                failures = 0;
                continue;
            }
            if child.is_none() && failures == 0 && started_at.elapsed() < Duration::from_secs(10) {
                continue; // still booting
            }
            failures += 1;
            self.log(&format!("health check failed ({failures}/{FAILS_BEFORE_KILL})"));
            if failures < FAILS_BEFORE_KILL {
                continue;
            }
            failures = 0;
            let alive = match child.as_mut() {
                Some(c) => !has_exited(c),
                None => false,
            };
            if alive {
                if let Some(c) = child.as_ref() {
                    self.log(&format!("hub is hung: killing it (pid {})", c.id()));
                    kill_tree(c.id());
                }
                continue; // the exit branch restarts it
            }
            // A hub this supervisor did not start: kill whatever holds the port, then start ours.
            for pid in pids_on_port(self.port) {
                self.log(&format!("killing pid {pid}"));
                kill_tree(pid);
            }
            self.start(&mut child, &mut started_at);
        }
    }

    /// Sleep `ms` in slices; returns false when a stop was requested meanwhile.
    fn sleep_unless_stopping(&self, ms: u64) -> bool {
        let until = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < until {
            if STOPPING.load(Ordering::SeqCst) {
                return false;
            }
            thread::sleep(Duration::from_millis(200));
        }
        true
    }

    /// GET /api/health on our port answers ok.
    fn hub_healthy(&self) -> bool {
        healthy(self.port)
    }
    fn start(&self, child: &mut Option<Child>, started_at: &mut Instant) {
        // A hub that already answers on the port (left running by a supervisor that handed over, or started by hand)
        // is adopted, not duplicated: spawning another would just crash on the bind and count as "crashes".
        if self.hub_healthy() {
            self.log(&format!("adopted a running hub on port {}", self.port));
            *child = None;
            return;
        }
        let log = self.hub_log();
        let what = hub_command().map(|c| format!("hub ({c})")).unwrap_or_else(|| "hub (--hub)".into());
        self.log(&format!("started {what} -> logs/{}", format!("hub-{}.log", date_today())));
        let hub_cmd = hub_command();
        let c = match hub_cmd {
            Some(cmd) => {
                // A foreign hub, e.g. `"C:\Program Files\nodejs\node.exe" --import tsx src/index.ts`:
                // whitespace-split, with double-quoted groups kept together.
                let parts = split_cmd(&cmd);
                let mut it = parts.into_iter();
                let mut c = Command::new(it.next().unwrap_or_else(|| "node".into()));
                c.args(it);
                c
            }
            _ => {
                // Ourselves, in hub mode. Absolute path so it works from any cwd.
                let exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("agent-bridge.exe"));
                let mut c = Command::new(exe);
                c.arg("--hub");
                c
            }
        };
        let mut c = c;
        c.current_dir(&self.root)
            .env("AGENT_BRIDGE_SUPERVISED", "1")
            .env("AGENT_BRIDGE_ROOT", &self.root)
            .env("AGENT_BRIDGE_PORT", env::var("AGENT_BRIDGE_PORT").unwrap_or_else(|_| "3220".into()))
            .stdin(Stdio::null())
            .stdout(Stdio::from(log.try_clone().expect("clone stdout")))
            .stderr(Stdio::from(log));
        let c = c.spawn();
        match c {
            Ok(c) => {
                self.log(&format!("hub pid {}", c.id()));
                *child = Some(c);
            }
            Err(e) => {
                self.log(&format!("spawn error: {e}"));
                *child = None;
            }
        }
        *started_at = Instant::now();
    }

    fn hub_log(&self) -> File {
        OpenOptions::new().create(true).append(true).open(self.logs.join(format!("hub-{}.log", date_today()))).expect("open hub log")
    }
}

/// GET /api/health over a raw TCP connection with a hard 5 s cap (a hub that accepts but never answers must not stall us).
fn healthy(port: u16) -> bool {
    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    thread::spawn(move || {
        let ok = (|| {
            let mut s = TcpStream::connect(("127.0.0.1", port)).ok()?;
            s.set_read_timeout(Some(Duration::from_secs(4))).ok()?;
            s.write_all(format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes()).ok()?;
            let mut buf = [0u8; 32];
            let n = s.read(&mut buf).ok()?;
            Some(n >= 12 && buf.starts_with(b"HTTP/1.1 200"))
        })()
        .unwrap_or(false);
        let _ = tx.send(ok);
    });
    matches!(rx.recv_timeout(Duration::from_secs(5)), Ok(true))
}

/// Which hub to guard: AGENT_BRIDGE_HUB_CMD, else the first line of `hub-cmd.txt` next to this executable (what
/// the Startup install writes during the transition to the Rust hub); empty = ourselves with --hub.
fn hub_command() -> Option<String> {
    if let Ok(c) = env::var("AGENT_BRIDGE_HUB_CMD") {
        if !c.trim().is_empty() { return Some(c); }
    }
    let exe = env::current_exe().ok()?;
    let f = exe.parent()?.join("hub-cmd.txt");
    let text = std::fs::read_to_string(f).ok()?;
    let line = text.lines().next().unwrap_or("").trim().to_string();
    if line.is_empty() { None } else { Some(line) }
}

/// Whitespace-split a command line, honouring double-quoted groups ("C:\Program Files\x.exe" is one token).
fn split_cmd(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    for ch in cmd.chars() {
        match ch {
            '"' => in_quote = !in_quote,
            c if c.is_whitespace() && !in_quote => { if !cur.is_empty() { out.push(std::mem::take(&mut cur)); } }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

/// `<exe>.new` + `<exe>.update` -> the new binary at `<exe>` (old one renamed to `<exe>.old`, removed on success).
fn apply_update(exe: &Path) -> std::result::Result<String, String> {
    let new = exe.with_extension("new.exe");
    let old = exe.with_extension("old.exe");
    let marker = exe.with_extension("update");
    let version = std::fs::read_to_string(&marker).unwrap_or_default().trim().to_string();
    if !new.exists() { return Err("no .new binary".into()); }
    // Assets from the same Release (page scripts + console page) are staged in <exe>.assets; a half-copied set is
    // worse than none, so only swap them after the binary moved in.
    if !new.exists() { return Err("no .new binary".into()); }
    let _ = std::fs::remove_file(&old);
    std::fs::rename(exe, &old).map_err(|e| format!("move old aside: {e}"))?;
    match std::fs::rename(&new, exe) {
        Ok(()) => {
            let _ = std::fs::remove_file(&old); let _ = std::fs::remove_file(&marker);
            if let Err(e) = sync_assets(exe) { /* the binary is in; stale assets are survivable — the next update retries */ let _ = std::fs::write(exe.with_extension("assets-error"), format!("{e}\n")); }
            Ok(if version.is_empty() { "?".into() } else { version })
        }
        Err(e) => { let _ = std::fs::rename(&old, exe); Err(format!("move new in: {e}")) }
    }
}

/// Copy <exe>.assets/page/* and <exe>.assets/public/* into the install root (the dir with config.yaml).
fn sync_assets(exe: &Path) -> std::result::Result<(), String> {
    let dir = exe.with_extension("assets");
    if !dir.is_dir() { return Ok(()); }
    let mut root = exe.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let mut p: &Path = exe;
    while let Some(parent) = p.parent() {
        if parent.join("config.yaml").is_file() { root = parent.to_path_buf(); break; }
        p = parent;
    }
    fn walk(dir: &Path, base: &Path, dst: &Path) -> std::result::Result<(), String> {
        for e in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
            let from = e.path(); let to = dst.join(from.strip_prefix(base).unwrap_or(&from));
            if from.is_dir() { std::fs::create_dir_all(&to).map_err(|e| e.to_string())?; walk(&from, base, dst)?; }
            else { if let Some(par) = to.parent() { std::fs::create_dir_all(par).map_err(|e| e.to_string())?; } std::fs::copy(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?; }
        }
        Ok(())
    }
    walk(&dir, &dir, &root)?;
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

fn has_exited(c: &mut Child) -> bool {
    matches!(c.try_wait(), Ok(Some(_)))
}

/// <root>/target/release/x.exe, <root>/target/debug/x.exe, <root>/bin/x.exe or <root>/scripts/x.exe -> <root>; else the exe's folder.
fn default_root() -> PathBuf {
    let exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    let mut p: &Path = &exe;
    for _ in 0..4 {
        if let Some(parent) = p.parent() {
            if matches!(parent.file_name().and_then(|n| n.to_str()), Some("release" | "debug" | "bin" | "scripts")) {
                if let Some(root) = parent.parent() {
                    return root.to_path_buf();
                }
            }
            p = parent;
        }
    }
    exe.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."))
}

/// PIDs listening on the hub port (netstat; Windows prints them in the last column).
fn pids_on_port(port: u16) -> Vec<u32> {
    let Ok(out) = Command::new("netstat").args(["-ano", "-p", "TCP"]).output() else { return vec![] };
    let text = String::from_utf8_lossy(&out.stdout);
    let suffix = format!(":{port}");
    let mut pids = Vec::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 5 && cols[0].eq_ignore_ascii_case("TCP") && cols[3].eq_ignore_ascii_case("LISTENING") {
            // local address is host:port; match the port exactly (not ":3220" vs ":32201")
            let local = cols[1].rsplit(':').next().unwrap_or("");
            if local == &suffix[1..] {
                if let Ok(pid) = cols[4].parse::<u32>() {
                    if pid != 0 && !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
            }
        }
    }
    pids
}

fn kill_tree(pid: u32) {
    let _ = Command::new("taskkill").args(["/f", "/t", "/pid", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// Ctrl+C / Ctrl+Break / console close / logoff -> request a clean stop (hub goes down with us).
fn install_console_handler() {
    extern "system" {
        fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
    }
    unsafe extern "system" fn on_ctrl(_code: u32) -> i32 {
        STOPPING.store(true, Ordering::SeqCst);
        1
    }
    unsafe {
        SetConsoleCtrlHandler(Some(on_ctrl), 1);
    }
}

fn iso_now() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (y, m, dd) = civil_from_days((d.as_secs() / 86_400) as i64);
    let rem = d.as_secs() % 86_400;
    format!("{y:04}-{m:02}-{dd:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, (rem % 3600) / 60, rem % 60, d.subsec_millis())
}

fn date_today() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (y, m, dd) = civil_from_days((d.as_secs() / 86_400) as i64);
    format!("{y:04}-{m:02}-{dd:02}")
}

/// Howard Hinnant's civil_from_days: days since 1970-01-01 -> (year, month, day).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

