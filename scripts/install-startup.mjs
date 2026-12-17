#!/usr/bin/env node
// Install the logon autostart: copies scripts/AgentBridge.vbs into the Startup folder next to two small files the
// script reads (agent-bridge-root.txt = this checkout's path; helium-exe.txt = optional second browser).
// Re-run after moving the checkout. Nothing else on the machine changes; the running hub is left alone.
//   node scripts/install-startup.mjs            install / refresh
//   node scripts/install-startup.mjs --uninstall remove the three files
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const startup = join(homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const files = {
  vbs: join(startup, 'AgentBridge.vbs'),
  root: join(startup, 'agent-bridge-root.txt'),
  helium: join(startup, 'helium-exe.txt'),
};

if (process.argv.includes('--uninstall')) {
  for (const f of Object.values(files)) if (existsSync(f)) rmSync(f);
  console.log('removed Startup entries (AgentBridge.vbs, agent-bridge-root.txt, helium-exe.txt)');
  process.exit(0);
}

if (process.platform !== 'win32') { console.error('Windows only'); process.exit(1); }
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

console.log('Startup:');
console.log('  AgentBridge.vbs        <- scripts/AgentBridge.vbs');
console.log('  agent-bridge-root.txt  -> ' + root);
console.log('  helium-exe.txt         -> ' + (helium || '(none: Helium not started by the script)'));
