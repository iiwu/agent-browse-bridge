#!/usr/bin/env node
// `npm test`: everything that caught (or would have caught) a broken release, in one command.
//   1. tsc --noEmit                 – TypeScript over src/ and test/
//   2. page script syntax           – the console's inline <script> must parse (a stray brace blanked the UI twice)
//   3. node --test test/*.test.ts   – logic tests, no browser
//   4. console smoke (Playwright)   – the page must render the task list and open a task without page errors
// Steps 1–3 need only Node; step 4 needs `pip install playwright` and falls back to stubbed API responses when no
// hub is running (AGENT_BRIDGE_URL / AGENT_BRIDGE_WEB_TOKEN point it at a live one).
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const steps = [];
const fail = (msg) => { console.error(`\n✗ ${msg}`); process.exit(1); };
const run = (title, cmd, args, opts = {}) => {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', ...opts });
  const ms = Date.now() - t0;
  if (r.status !== 0) fail(`${title} (exit ${r.status}, ${ms} ms)`);
  steps.push(`${title} ${ms} ms`);
};

run('typecheck', process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit']);

// The page script: extract and parse it the way the browser would.
{
  const html = readFileSync(join(root, 'public', 'index.html'), 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!m) fail('public/index.html has no inline <script>');
  const r = spawnSync(process.execPath, ['--check', '-'], { input: m[1], encoding: 'utf8' });
  if (r.status !== 0) fail(`public/index.html inline script does not parse:\n${r.stderr}`);
  // Every id the script looks up must exist in the markup (a renamed id is a silent null deref later).
  const ids = new Set([...m[1].matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map((x) => x[1]));
  const missing = [...ids].filter((id) => !new RegExp(`id="${id}"`).test(html));
  if (missing.length) fail(`script references missing #ids: ${missing.join(', ')}`);
  steps.push(`page script parses (${ids.size} ids resolved)`);
}

run('logic tests', process.execPath, ['--import', 'tsx', '--test', 'test/logic.test.ts', 'test/pages.test.ts', 'test/page-scripts.test.ts']);

// Console smoke: Python Playwright when available.
const py = spawnSync('python', ['-c', 'import playwright.sync_api'], { encoding: 'utf8' });
if (py.status !== 0) {
  console.error('! console smoke skipped: `pip install playwright` to enable it');
  steps.push('console smoke skipped');
} else {
  run('console smoke', 'python', ['test/console_smoke.py'], { env: { ...process.env, PYTHONIOENCODING: 'utf8' } });
}

console.log('\n' + steps.map((s) => '✓ ' + s).join('\n'));
