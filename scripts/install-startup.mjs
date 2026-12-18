#!/usr/bin/env node
// Install the logon autostart: copies scripts/AgentBridge.vbs into the Startup folder next to two small files the
// script reads (agent-bridge-root.txt = this checkout's path; helium-exe.txt = optional second browser).
// Re-run after moving the checkout. Nothing else on the machine changes; the running hub is left alone.
//   node scripts/install-startup.mjs            install / refresh
//   node scripts/install-startup.mjs --uninstall remove the three files
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const startup = join(homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const files = {
  vbs: join(startup, 'AgentBridge.vbs'),
  root: join(startup, 'agent-bridge-root.txt'),
  helium: join(startup, 'helium-exe.txt'),
  hubCmd: join(startup, 'hub-cmd.txt'),
};

if (process.argv.includes('--uninstall')) {
  for (const f of Object.values(files)) if (existsSync(f)) rmSync(f);
  console.log('removed Startup entries (AgentBridge.vbs, agent-bridge-root.txt, helium-exe.txt, hub-cmd.txt)');
  process.exit(0);
}

if (process.platform !== 'win32') { console.error('Windows only'); process.exit(1); }
// The Rust binary (supervisor + --hub in one): build it if cargo is available and the source is newer than the
// copy, then keep it next to the VBS (which prefers it over the Node fallback).
const rsDir = join(root, 'rs', 'hub');
const exe = join(root, 'scripts', 'agent-bridge.exe');
if (existsSync(rsDir) && spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status === 0) {
  const stale = !existsSync(exe) || mtimesNewer(join(rsDir, 'src'), exe);
  if (stale) {
    console.log('building Rust supervisor (cargo build --release)...');
    const r = spawnSync('cargo', ['build', '--release'], { cwd: rsDir, stdio: 'inherit' });
    if (r.status === 0) {
      copyFileSync(join(rsDir, 'target', 'release', 'agent-bridge.exe'), exe);
      console.log('  -> scripts/agent-bridge.exe (supervisor + hub in one)');
    } else console.log('  cargo build failed; the Node supervisor fallback will be used');
  }
}
function mtimesNewer(dir, file) {
  const limit = statSync(file).mtimeMs;
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = join(d, e.name); if (e.isDirectory()) { if (walk(f)) return true; } else if (statSync(f).mtimeMs > limit) return true; } return false; };
  return walk(dir);
}
mkdirSync(startup, { recursive: true });
copyFileSync(join(root, 'scripts', 'AgentBridge.vbs'), files.vbs);
writeFileSync(files.root, root + '\r\n');

// Helium: keep a previous setting, else the known per-user install location when it exists.
let helium = existsSync(files.helium) ? readFileSync(files.helium, 'utf8').trim() : '';
if (!helium) {
  const guess = join(homedir(), 'AppData', 'Local', 'imput', 'Helium', 'Application', 'chrome.exe');
  if (existsSync(guess)) helium = guess;
}
if (helium) writeFileSync(files.helium, helium + '\r\n');
else if (existsSync(files.helium)) rmSync(files.helium);

// Which hub the Rust supervisor guards. During the transition: the Node hub (validated, in daily use). The Rust hub
// (same exe, --hub) is switched on by emptying this file. An existing file is kept as is.
if (!existsSync(files.hubCmd)) {
  const node = join(process.env['ProgramFiles'] || 'C:\\Program Files', 'nodejs', 'node.exe');
  writeFileSync(files.hubCmd, '"' + node + '" --import tsx src/index.ts\r\n');
}
// The supervisor reads it next to the executable.
if (existsSync(files.hubCmd)) copyFileSync(files.hubCmd, join(root, 'scripts', 'hub-cmd.txt'));

console.log('Startup:');
console.log('  AgentBridge.vbs        <- scripts/AgentBridge.vbs' + (existsSync(join(root, 'scripts', 'agent-bridge.exe')) ? ' (Rust: supervisor + hub)' : ' (Node fallback)'));
console.log('  agent-bridge-root.txt  -> ' + root);
console.log('  helium-exe.txt         -> ' + (helium || '(none: Helium not started by the script)'));
console.log('  hub-cmd.txt            -> ' + readFileSync(files.hubCmd, 'utf8').trim() + '   (empty = the Rust hub)');
