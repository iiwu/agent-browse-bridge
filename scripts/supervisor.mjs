// agent-bridge supervisor: keeps the hub alive from logon. Started hidden by the Startup shortcut (AgentBridge.vbs).
//   node scripts/supervisor.mjs
// - single instance: listens on 127.0.0.1:3221; a second copy exits at once
// - runs `tsx src/index.ts` (cwd = project root), stdout/stderr appended to logs/hub-YYYY-MM-DD.log
// - restarts the hub when it exits (10 s later, up to 60 s after rapid crashes)
// - kills and restarts a hub that fails GET /api/health three times in a row (checked every 30 s), also one it did not
//   start itself (a hub that was already running when the supervisor came up)
// - stops with Ctrl+C / SIGTERM (and takes the hub down)
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const logs = join(root, 'logs');
mkdirSync(logs, { recursive: true });
const port = Number(process.env.AGENT_BRIDGE_PORT || 3220);
const HEALTH_MS = 30_000;
const FAILS_BEFORE_KILL = 3;

const log = (...a) => {
  const line = `${new Date().toISOString()} ${a.join(' ')}`;
  appendFileSync(join(logs, 'supervisor.log'), line + '\n');
  if (process.argv.includes('--foreground')) console.log(line);
};

const lock = createServer();
lock.on('error', (e) => {
  console.error('another supervisor is already running:', e.code);
  process.exit(0);
});
lock.listen(3221, '127.0.0.1');

const healthy = () =>
  fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) })
    .then((r) => r.ok)
    .catch(() => false);

/** PIDs listening on the hub port (the hub itself; on Windows netstat prints them in the last column). */
const pidsOnPort = () =>
  new Promise((resolve) => {
    const out = [];
    const p = spawn('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true });
    p.stdout.on('data', (d) => out.push(d));
    p.on('exit', () => {
      const pids = new Set();
      for (const line of Buffer.concat(out).toString('latin1').split(/\r?\n/)) {
        const m = /^\s*TCP\s+\S+:PORT\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line.replace('PORT', String(port)));
        if (m && m[1] !== '0') pids.add(Number(m[1]));
      }
      resolve([...pids]);
    });
    p.on('error', () => resolve([]));
  });

const kill = (pid) => {
  log('killing pid', pid);
  return new Promise((resolve) => {
    const p = spawn('taskkill', ['/f', '/t', '/pid', String(pid)], { windowsHide: true, stdio: 'ignore' });
    p.on('exit', () => resolve());
    p.on('error', () => resolve());
  });
};

let child = null;
let stopping = false;
let startedAt = 0;
let crashes = 0;

function start() {
  if (child || stopping) return;
  const out = join(logs, `hub-${new Date().toISOString().slice(0, 10)}.log`);
  const stream = createWriteStream(out, { flags: 'a' });
  startedAt = Date.now();
  child = spawn(process.execPath, [join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'src/index.ts'], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AGENT_BRIDGE_SUPERVISED: '1' },
  });
  log('started hub pid', child.pid, '->', join('logs', out.split(/[\\/]/).pop()));
  child.stdout.on('data', (d) => stream.write(d));
  child.stderr.on('data', (d) => stream.write(d));
  child.on('error', (e) => log('spawn error', e.message));
  child.on('exit', (code, sig) => {
    stream.end();
    child = null;
    log('hub exit', 'code=' + code, sig ? ('signal=' + sig) : '', 'after ' + Math.round((Date.now() - startedAt) / 1000) + 's');
    // A hub that ran for a while and then died (or was killed by hand to load new code) restarts after the short delay.
    crashes = Date.now() - startedAt < 60_000 ? crashes + 1 : 0;
    const delay = Math.min(10_000 * (crashes + 1), 60_000);
    log(`hub exited (code ${code ?? '-'}${sig ? ' ' + sig : ''}); restart in ${delay / 1000}s`);
    if (!stopping) setTimeout(start, delay).unref?.();
  });
}

let failures = 0;
const watch = setInterval(async () => {
  if (stopping) return;
  if (await healthy()) {
    failures = 0;
    return;
  }
  if (!child && failures === 0 && Date.now() - startedAt < 10_000) return; // still booting
  failures++;
  log(`health check failed (${failures}/${FAILS_BEFORE_KILL})`);
  if (failures < FAILS_BEFORE_KILL) return;
  failures = 0;
  if (child && child.exitCode === null) {
    log('hub is hung: killing it');
    await kill(child.pid);
    return; // the exit handler restarts it
  }
  // A hub this supervisor did not start: kill whatever holds the port, then start ours.
  for (const pid of await pidsOnPort()) await kill(pid);
  start();
}, HEALTH_MS);
watch.unref?.();

const shutdown = () => {
  stopping = true;
  log('supervisor stopping');
  if (child && child.exitCode === null) kill(child.pid).then(() => process.exit(0));
  else process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

(async () => {
  if (await healthy()) {
    log(`hub already running on :${port}; supervising it`);
    startedAt = Date.now();
  } else {
    start();
  }
})();
