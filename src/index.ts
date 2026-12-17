/**
 * agent-bridge entry.
 *   npm run console            # CLI channel only (no web)
 *   npm start                  # channels from config.yaml + local web console (http://127.0.0.1:3220/#token=…)
 *   flags: --config <path>  --channel console  --no-web  --port <n>
 */
import { join, resolve } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { BrowseClient } from './browse.js';
import { HarkAdapter } from './adapters/hark.js';
import { MuseAdapter } from './adapters/muse.js';
import { familyOf, isSiteKey, type SiteAdapter, type SiteId } from './adapters/types.js';
import { Router } from './router.js';
import { Hub } from './hub.js';
import { ConsoleChannel } from './channels/console.js';
import { FeishuChannel } from './channels/feishu.js';
import { DingtalkChannel } from './channels/dingtalk.js';
import { RunnerChannel } from './channels/runner.js';
import type { Channel, InboundMessage } from './channels/types.js';
import { defaults, loadConfig, type Config } from './config.js';
import { startWeb, newToken, writeYaml } from './web/server.js';
import { bus } from './bus.js';
import { Sessions } from './session.js';
import { Notifier } from './notify.js';
import { OrphanWatch } from './orphans.js';

/**
 * Connect a Firefox-family browser through WebDriver BiDi. `browse firefox --app …` is idempotent and instant when the
 * profile is already under remote control; when Firefox runs without it, browse refuses to kill it (the user may have
 * unsaved work) and asks for a quit. The hub never blocks on that: it says so once and retries in the background, so the
 * next Firefox start (or the user's quit) is picked up by itself.
 */
async function connectFirefox(id: string, cli: string | undefined, b: { profile?: string; app?: string }, log: (m: string) => void, notify: (text: string) => void): Promise<string | null> {
  const exe = cli ?? join(homedir(), '.local', 'bin', 'browse.exe');
  const args = ['firefox'];
  if (b.app) args.push('--app', b.app);
  if (b.profile) args.push('--profile', b.profile);
  const run = () => new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: 90_000 }, (err, stdout, stderr) => {
      const out = `${stdout}${stderr}`.trim();
      resolve({ ok: !err && /connected/i.test(out), out });
    });
  });
  const first = await run();
  const head = first.out.split('\n')[0];
  if (first.ok) return head;
  const needsQuit = /still running|Quit Firefox|relaunch/i.test(first.out);
  log(`browser ${id}: ${needsQuit ? 'Firefox 在跑但没开远程控制' : first.out.replace(/\s+/g, ' ').slice(0, 160)}`);
  if (needsQuit) notify(`🦊 Firefox 还没被接管：请在 Firefox 里退出一次（菜单 → 退出），hub 会自动重新打开并接上（标签页会恢复）。`);
  let reported = false;
  const timer = setInterval(async () => {
    const r = await run();
    if (!r.ok) return;
    clearInterval(timer);
    log(`browser ${id}: ${r.out.split('\n')[0]}`);
    if (reported || needsQuit) notify(`🦊 Firefox 已接管（${id}），标签页已恢复。`);
  }, 30_000);
  timer.unref();
  return null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const forceConsole = flag('--channel') === 'console';
  const noWeb = args.includes('--no-web') || forceConsole;
  const cfg0 = loadConfig(flag('--config'));
  const configFile = (cfg0 as { __file?: string }).__file ?? resolve('config.yaml');
  let cfg: Config = cfg0;
  const log = (m: string) => bus.log('info', m);
  // Everything the hub says also goes to stdout: the supervisor's logs/hub-<date>.log is the only record of a
  // hub that died (the console's in-memory copy disappears with it).
  bus.sink = (line) => process.stdout.write(line + '\n');
  const startedAt = Date.now();
  log(`config: ${existsSync(configFile) ? configFile : '(defaults; will create ' + configFile + ' on save)'}`);

  const group = cfg.group ?? defaults.group;
  const adapters = {} as Record<SiteId, SiteAdapter>;
  const browse = new BrowseClient({
    relay: cfg.relay,
    token: cfg.relayToken,
    cli: cfg.browseCli,
    log,
    onCall: (e) => bus.trace({ ts: Date.now(), ...e }),
    onRelayUp: () => {
      // The relay restarts after a hung tab blocked its runtime: reopen such tabs before the next call hits them.
      for (const a of Object.values(adapters)) void a.recover().catch((e: unknown) => log(`recover ${a.site}: ${(e as Error).message}`));
    },
  });
  // One adapter per configured site key: `hark`/`muse` (default browser) plus `site@browser` entries, e.g. `muse@firefox`.
  const extraBrowsers = Object.keys(cfg.browsers ?? {});
  const siteKeys: SiteId[] = ['hark', 'muse'];
  for (const k of Object.keys(cfg.tabs ?? {})) if (isSiteKey(k) && !siteKeys.includes(k)) siteKeys.push(k);
  for (const b of extraBrowsers) for (const fam of ['hark', 'muse'] as const) { const k = `${fam}@${b}` as SiteId; if (!siteKeys.includes(k)) siteKeys.push(k); }
  for (const key of siteKeys) {
    const fam = familyOf(key);
    const browser = key.includes('@') ? key.slice(key.indexOf('@') + 1) : undefined;
    const tabId = cfg.tabs?.[key] ?? (browser ? `${fam}-${browser}` : fam);
    const ctx = { browse, group, browser };
    adapters[key] = fam === 'hark' ? new HarkAdapter(ctx, tabId, key) : new MuseAdapter(ctx, tabId, key);
    log(`site ${key}: tab ${tabId}${browser ? ` in browser ${browser}` : ''}`);
  }
  // Firefox (WebDriver BiDi): `browse firefox --relaunch` restarts the user's Firefox with remote control; tabs come back.
  for (const [id, b] of Object.entries(cfg.browsers ?? {})) {
    if (b.connect === false) continue;
    const r = await connectFirefox(id, cfg.browseCli, b, log, (text) => bus.reply({ ts: Date.now(), channel: 'notify', chatKey: 'web:orphans', text }));
    if (r) log(`browser ${id}: ${r}`);
  }
  const router = new Router(() => defaultBinding(cfg));
  const hub = new Hub({ adapters, router, tracker: { ...defaults.tracker, ...(cfg.tracker ?? {}) }, status: () => browse.status(), log });

  const sessions = new Sessions({ adapters, hub, router });

  // Heartbeat: restarts the relay if it exited (it idles out after 30 minutes without calls) and, under each
  // site's lock so it never races an operation, reopens a site tab whose renderer stopped answering.
  setInterval(() => {
    void (async () => {
      await browse.status().catch(() => {});
      for (const [site, a] of Object.entries(adapters)) await hub.withSite(site as SiteId, () => a.recover()).catch(() => {});
    })();
  }, (cfg.heartbeatMinutes ?? defaults.heartbeatMinutes) * 60_000).unref();

  // ---- channels (rebuildable from config) ----
  let running: Channel[] = [];
  /** The channel each chatKey arrived on, so proactive notices can reach that chat. */
  const chatChannels = new Map<string, Channel>();
  const webEnabled = !noWeb && cfg.web?.enabled !== false;
  // Replies to the web console are recorded by the hub itself (bus.reply); this callback only needs to resolve.
  const webSend = async () => {};

  async function startChannels(): Promise<void> {
    const ch = cfg.channels ?? {};
    const wanted: Channel[] = [];
    // The stdin REPL is a developer channel: it only makes sense in an interactive terminal (npm run console).
    // Under the supervisor stdin is closed, so the channel would sit in the status list as "stopped" forever.
    if (forceConsole || (ch.console?.enabled !== false && !!process.stdin.isTTY)) wanted.push(new ConsoleChannel(webEnabled));
    const feishu = ch.feishu ? { ...ch.feishu, appId: ch.feishu.appId ?? process.env.FEISHU_APP_ID, appSecret: ch.feishu.appSecret ?? process.env.FEISHU_APP_SECRET } : undefined;
    const dingtalk = ch.dingtalk ? { ...ch.dingtalk, clientId: ch.dingtalk.clientId ?? process.env.DINGTALK_CLIENT_ID, clientSecret: ch.dingtalk.clientSecret ?? process.env.DINGTALK_CLIENT_SECRET } : undefined;
    if (feishu?.enabled && feishu.appId && feishu.appSecret) wanted.push(new FeishuChannel(feishu));
    if (dingtalk?.enabled && dingtalk.clientId && dingtalk.clientSecret) wanted.push(new DingtalkChannel(dingtalk));
    const runner = ch.runner;
    if (runner?.enabled && runner.missions?.length) { const c = new RunnerChannel(runner); c.setLog?.(log); wanted.push(c); }
    for (const channel of wanted) {
      try {
        await channel.start((m: InboundMessage) => {
          chatChannels.set(m.chatKey, channel);
          return hub.handle(m, (t) => channel.send(m.chatKey, t));
        });
        running.push(channel);
        log(`channel started: ${channel.id}`);
      } catch (e) {
        running.push(channel); // keep it listed so the console shows the error state
        log(`channel ${channel.id} failed to start: ${(e as Error).message}`);
      }
    }
  }

  async function stopChannels(): Promise<void> {
    for (const c of running) await c.stop().catch(() => {});
    running = [];
  }

  async function reloadChannels(): Promise<void> {
    await stopChannels();
    cfg = loadConfig(configFile);
    await startChannels();
  }

  await startChannels();
  if (!running.some((c) => c.id === 'console') && running.length === 0 && !!process.stdin.isTTY) {
    log('no channel running; falling back to console');
    const c = new ConsoleChannel(webEnabled);
    await c.start((m) => {
      chatChannels.set(m.chatKey, c);
      return hub.handle(m, (t) => c.send(m.chatKey, t));
    });
    running.push(c);
  }

  // ---- proactive notices: watch the open conversation of each site while nothing else uses it ----
  const notifier = new Notifier({
    adapters,
    hub,
    router,
    channelOf: (chatKey) => chatChannels.get(chatKey) ?? running.find((c) => c.id === 'console'),
    config: cfg.notify ?? {},
    log,
  });
  notifier.start();

  // ---- Edge session restore brings old hark/muse pages back as orphans Browse cannot touch: tell the user ----
  const orphanWatch = new OrphanWatch({
    // Every managed tab; the watcher splits them per browser (tab.browser) to compare with each browser's tab strip.
    managedTabs: () => browse.listTabs(),
    browserStatus: () => browse.status(),
    log,
    onBrowserDown: (why) => {
      const text = `⚠️ 浏览器不可用：${why}。Hub 发不了消息；Edge 开着的话等几秒扩展会自动连上。`;
      bus.reply({ ts: Date.now(), channel: 'notify', chatKey: 'web:orphans', text });
    },
    onExcess: (extra, titles, browser = 'Edge') => {
      const names = [...new Set(titles.map((t) => t.replace(/ - .*$| . Mozilla Firefox$/, '')))].join('、');
      const text = `🧹 ${browser} 里有 ${extra} 个 Browse 接管不了的旧站点页面（${names}）：会话恢复或 relay 重启留下的，Hub 自己的页面在「标签页」卡片里；请在 ${browser} 里关掉多余的。`;
      bus.reply({ ts: Date.now(), channel: 'notify', chatKey: 'web:orphans', text });
      log(text);
      log(text);
    },
  });
  orphanWatch.start();

  // ---- web console ----
  let web: { url: string; close: () => Promise<void> } | null = null;
  if (!noWeb && cfg.web?.enabled !== false) {
    const token = cfg.web?.token ?? process.env.AGENT_BRIDGE_WEB_TOKEN ?? newToken();
    web = await startWeb({
      port: Number(flag('--port') ?? cfg.web?.port ?? 3220),
      host: cfg.web?.host ?? '127.0.0.1',
      token,
      configPath: configFile,
      getConfig: () => cfg,
      saveConfig: async (next) => {
        const merged: Config = { ...cfg, ...next };
        await writeYaml(configFile, merged);
        cfg = merged;
        router.fallback = () => defaultBinding(cfg);
      },
      reloadChannels,
      channels: () => running,
      router,
      browse,
      hub,
      startedAt,
      send: webSend,
      sessions,
      sites: () => Object.values(adapters).map((a) => ({ site: a.site, tab: a.tabId, browser: a.browser })),
      notifier,
    });
    const host = cfg.web?.host ?? '127.0.0.1';
    const lan = host === '0.0.0.0' || host === '::' ? lanAddresses() : [];
    log(`web console: ${web.url}`);
    console.error(`\n  agent-bridge 控制台: ${web.url}`);
    for (const ip of lan) {
      const u = `http://${ip}:${webUrlPort(web.url)}/#token=${token}`;
      log(`web console (LAN): ${u}`);
      console.error(`  agent-bridge 局域网: ${u}`);
    }
    if (lan.length) console.error(`  已监听 ${host}：局域网内任何设备持 token 均可访问（Browse relay 仍只在本机 127.0.0.1:19988）\n`);
  }

  const shutdown = async () => {
    notifier.stop();
    await web?.close().catch(() => {});
    await stopChannels();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function defaultBinding(cfg: Config) {
  const site = cfg.defaultTask?.site ?? 'hark';
  const name = cfg.defaultTask?.name ?? 'Main chat';
  return { site, task: { id: name === 'Main chat' ? 'main' : name, name, kind: name === 'Main chat' ? ('main' as const) : ('side' as const) } };
}

process.on('unhandledRejection', (e) => { console.error(new Date().toISOString(), 'unhandledRejection', e); process.exit(1); });
process.on('uncaughtException', (e) => { console.error(new Date().toISOString(), 'uncaughtException', e); process.exit(1); });
main().catch((e) => {
  console.error(new Date().toISOString(), 'fatal', e);
  process.exit(1);
});

/** Non-loopback IPv4 addresses, for printing LAN URLs when bound to 0.0.0.0. */
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal) out.push(n.address);
  return out;
}

function webUrlPort(url: string): string {
  return new URL(url).port || '80';
}
