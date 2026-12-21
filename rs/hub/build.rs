// Embeds assets/agent-bridge.ico as the executable's icon (Explorer / taskbar / tray). Uses the resource compiler
// that comes with the MSVC toolchain cargo already needs; if rc.exe is not found the build continues without an
// embedded icon (the tray then falls back to the same .ico bytes loaded at runtime).
use std::process::Command;
fn main() {
    let manifest = std::path::Path::new("assets/agent-bridge.rc");
    std::fs::write(manifest, "1 ICON \"agent-bridge.ico\"\n").ok();
    println!("cargo:rerun-if-changed=assets/agent-bridge.ico");
    let rc = which_rc();
    let Some(rc) = rc else { eprintln!("build: rc.exe not found, no embedded exe icon"); return };
    let out = std::env::var("OUT_DIR").unwrap();
    let res = std::path::Path::new(&out).join("agent-bridge.res");
    let st = Command::new(&rc).args(["/nologo", "/fo"]).arg(&res).arg(manifest).status();
    match st { Ok(s) if s.success() => println!("cargo:rustc-link-arg={}", res.display()), _ => eprintln!("build: rc.exe failed, no embedded exe icon") }
}
fn which_rc() -> Option<std::path::PathBuf> {
    // 1) Windows SDK via the registry/kits, 2) PATH.
    for kit in ["C:\\Program Files (x86)\\Windows Kits\\10\\bin"] { if let Ok(rd) = std::fs::read_dir(kit) { let mut vers: Vec<_> = rd.flatten().map(|e| e.path()).collect(); vers.sort(); for v in vers.iter().rev() { for arch in ["x64", "arm64", "x86"] { let c = v.join(arch).join("rc.exe"); if c.is_file() { return Some(c); } } } } }
    which("rc.exe")
}
fn which(name: &str) -> Option<std::path::PathBuf> {
    std::env::var_os("PATH").and_then(|p| std::env::split_paths(&p).map(|d| d.join(name)).find(|c| c.is_file()))
}
