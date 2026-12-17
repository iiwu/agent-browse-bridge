/**
 * Built-in web console (local only, no frontend tooling): status / debug / channel config.
 * Serves public/index.html and a small JSON + SSE API under /api/*. Auth: bearer token (or ?token= for SSE).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createReadStream, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleMcp } from '../mcp.js';
import yaml from 'js-yaml';
import type { Config } from '../config.js';
import type { Channel } from '../channels/types.js';
import { describeError, type BrowseClient } from '../browse.js';
import type { Hub } from '../hub.js';
import type { Router } from '../router.js';
import { bus } from '../bus.js';
import type { Sessions, TaskRef } from '../session.js';
import { isSiteKey, type SiteId } from '../adapters/types.js';

export interface WebDeps {
  port: number;
  host: string;
  token: string;
  configPath: string;
  getConfig: () => Config;
  saveConfig: (next: Config) => Promise<void>;
  reloadChannels: () => Promise<void>;
  channels: () => Channel[];
  router: Router;
  browse: BrowseClient;
  hub: Hub;
  startedAt: number;
  send: (chatKey: string, text: string) => Promise<void>;
  sessions: Sessions;
  /** Configured site keys with their tab ids and browser (for the console's tabs card). */
  sites?: () => Array<{ site: SiteId; tab: string; browser?: string }>;
  notifier?: { status(): unknown };
}

const SECRET_KEYS = new Set(['appSecret', 'clientSecret', 'relayToken']);
const MASK = '********';

function maskSecrets(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(maskSecrets);
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.has(k) && typeof v === 'string' && v ? MASK + v.slice(-4) : maskSecrets(v);
    }
    return out;
  }
  return obj;
}

/** A masked or empty secret in a patch means "keep the current value". */
function keepSecrets(next: unknown, cur: unknown): unknown {
  if (Array.isArray(next) || Array.isArray(cur)) return next;
  if (next && typeof next === 'object' && cur && typeof cur === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
      if (SECRET_KEYS.has(k)) {
        const s = typeof v === 'string' ? v : '';
        out[k] = !s || s.startsWith(MASK) ? (cur as Record<string, unknown>)[k] : v;
      } else {
        out[k] = keepSecrets(v, (cur as Record<string, unknown>)[k]);
      }
    }
    return out;
  }
  return next;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function rmFiles(files: string[]): Promise<void> {
  await Promise.all(files.map((f) => unlink(f).catch(() => {})));
}

/** Minimal multipart/form-data parser: text fields by name, file parts as {fieldname, filename, type, data}. */
function parseMultipart(body: Buffer, boundary: string): { fields: Record<string, string>; files: Array<{ fieldname: string; filename?: string; type?: string; data: Buffer }> } {
  const fields: Record<string, string> = {};
  const files: Array<{ fieldname: string; filename?: string; type?: string; data: Buffer }> = [];
  const delim = Buffer.from(`--${boundary}`);
  let pos = body.indexOf(delim);
  while (pos >= 0) {
    let start = pos + delim.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // closing "--"
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    const headEnd = body.indexOf('\r\n\r\n', start);
    if (headEnd < 0) break;
    const head = body.slice(start, headEnd).toString('utf8');
    const next = body.indexOf(delim, headEnd);
    if (next < 0) break;
    const data = body.slice(headEnd + 4, next - 2); // without the trailing CRLF
    const cd = /content-disposition:\s*([^\r\n]*)/i.exec(head)?.[1] ?? '';
    const name = /name="([^"]*)"/i.exec(cd)?.[1] ?? '';
    const filename = /filename="([^"]*)"/i.exec(cd)?.[1];
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim();
    if (filename !== undefined) files.push({ fieldname: name, filename, type, data });
    else fields[name] = data.toString('utf8');
    pos = next;
  }
  return { fields, files };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function startWeb(deps: WebDeps): Promise<{ url: string; close: () => Promise<void> }> {
  const html = await readFile(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'index.html'), 'utf8');
  const sseClients = new Set<ServerResponse>();
  const push = (event: string, data: unknown) => {
    for (const c of sseClients) c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  bus.on('log', (e) => push('log', e));
  bus.on('trace', (e) => push('trace', e));
  bus.on('reply', (e) => push('reply', e));
  bus.on('inbound', (e) => push('inbound', e));

  const authorized = (req: IncomingMessage, url: URL): boolean => {
    const h = req.headers.authorization ?? '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
    return !!deps.token && t === deps.token;
  };

  /** Send to a task and resolve with everything that came back. Shared by POST /api/ask and the MCP `chat` tool.
   *  Binds the router first: an unbound chatKey would make the hub fall back to config.defaultTask (hark), so
   *  site=muse would silently message Hark instead of muse. */
  const ask = async (site: SiteId, name: string, text: string, timeoutMs = 10 * 60_000): Promise<{ outcome: string; elapsedMs: number; text: string }> => {
    const chatKey = `web:${site}:${name}`;
    const task = name === 'Main chat' ? { id: 'main', name: 'Main chat', kind: 'main' as const } : (await deps.sessions.resolve({ site, name })).task;
    deps.router.set(chatKey, { site, task });
    const parts: string[] = [];
    const t0 = Date.now();
    const wait = Math.min(Math.max(timeoutMs, 5_000), 15 * 60_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = deps.hub.handle({ channel: 'web', chatKey, text, userName: 'mcp', addressed: true }, async (t) => { parts.push(t); }).then(() => 'done') as Promise<string>;
    const outcome = await Promise.race([done, new Promise<string>((r) => { timer = setTimeout(() => r('timeout'), wait); })]).finally(() => clearTimeout(timer));
    return { outcome, elapsedMs: Date.now() - t0, text: parts.join('\n') };
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const path = url.pathname;
    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && (path === '/' || path === '/index.html' || path === '/favicon.ico')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(path === '/favicon.ico' ? '' : html);
        return;
      }
      // MCP over Streamable HTTP: agents (pi, Claude Code, Codex, …) get list_tasks / chat / list_sessions from
      // http://127.0.0.1:3220/mcp with the same Bearer token as the console API.
      if (path === '/mcp') {
        if (!authorized(req, url)) return json(res, 401, { error: 'unauthorized' });
        return handleMcp({
          browseCall: (name, args) => deps.browse.call(name, args),
          tasks: (refresh) => deps.sessions.taskLists(refresh),
          status: () => status(deps),
          ask,
          // Reading another task navigates the site tab there (same as the console); read is not under the site lock
          // but open() is, so this waits for a send in progress to finish.
          read: async (site, name, _limit) => {
            const r = await deps.sessions.open({ site, name, full: true });
            if (r.superseded || !r.showing) throw new Error(`${site}: 无法显示任务「${name}」（页面正在别处或正忙）`);
            return { task: r.task, messages: r.messages as never };
          },
        }, req, res);
      }
      if (!path.startsWith('/api/')) return json(res, 404, { error: 'not found' });
      // Liveness for the supervisor (scripts/supervisor.mjs): no auth, nothing but the uptime.
      if (req.method === 'GET' && path === '/api/health') return json(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()) });
      // Unauthenticated, for the startup script / supervisor: is Edge with the extension reachable?
      if (req.method === 'GET' && path === '/api/health/browser') {
        const st = await deps.browse.status().catch((e: unknown) => ({ error: describeError(e) })) as { connected?: boolean; extension?: { browserConnected?: boolean } };
        const ok = !!(st.connected && st.extension?.browserConnected);
        return json(res, ok ? 200 : 503, { ok });
      }
      if (!authorized(req, url)) return json(res, 401, { error: 'unauthorized' });

      if (req.method === 'GET' && path === '/api/status') return json(res, 200, await status(deps));
      // ---- task-centric console API ----
      if (req.method === 'GET' && path === '/api/tasks') {
        if (url.searchParams.get('cached') === '1') return json(res, 200, deps.sessions.cachedLists());
        const refresh = url.searchParams.get('refresh') === '1';
        const site = url.searchParams.get('site');
        if (site === null) return json(res, 200, await deps.sessions.taskLists(refresh));
        if (!isSiteKey(site) || !Object.hasOwn(deps.sessions.cachedLists(), site)) return json(res, 400, { error: 'unknown site' });
        return json(res, 200, await deps.sessions.taskList(site, refresh));
      }
      // Close a stray browser tab (numeric id only): the hub-managed site tabs are never closable from here.
      if (req.method === 'POST' && path === '/api/tabs/close') {
        const { tab } = JSON.parse((await readBody(req)) || '{}') as { tab?: unknown };
        if (typeof tab !== 'number' || !Number.isInteger(tab) || tab <= 0) return json(res, 400, { error: 'tab must be a numeric tab id' });
        try { return json(res, 200, { ok: true, result: await deps.browse.closeTab(tab) }); }
        catch (e) { return json(res, 502, { error: describeError(e) }); }
      }
      if (req.method === 'POST' && path === '/api/session/open') {
        const ref = JSON.parse((await readBody(req)) || '{}') as TaskRef;
        return json(res, 200, await deps.sessions.open(ref));
      }
      if (req.method === 'POST' && path === '/api/session/read') {
        const ref = JSON.parse((await readBody(req)) || '{}') as TaskRef;
        return json(res, 200, await deps.sessions.read(ref));
      }
      if (req.method === 'POST' && path === '/api/session/decide') {
        const { messageId, option, ...ref } = JSON.parse((await readBody(req)) || '{}') as TaskRef & { messageId?: string; option?: string };
        if (!ref?.site || !ref?.name || !messageId || !option) return json(res, 400, { error: 'site, name, messageId, option are required' });
        await deps.sessions.decide(ref, messageId, option);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && (path === '/api/session/rename' || path === '/api/session/archive' || path === '/api/session/delete' || path === '/api/session/unarchive')) {
        const body = JSON.parse((await readBody(req)) || '{}') as TaskRef & { newName?: string };
        const ref: TaskRef = { site: body.site, name: body.name, url: body.url };
        if (!ref.site || !ref.name) return json(res, 400, { error: 'site and name are required' });
        if (path.endsWith('/rename')) { if (!body.newName?.trim()) return json(res, 400, { error: 'newName is required' }); await deps.sessions.rename(ref, body.newName); }
        else if (path.endsWith('/archive')) await deps.sessions.archive(ref);
        else if (path.endsWith('/unarchive')) await deps.sessions.unarchive(ref);
        else await deps.sessions.remove(ref);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/session/older') {
        const ref = JSON.parse((await readBody(req)) || '{}') as TaskRef;
        return json(res, 200, await deps.sessions.older(ref));
      }
      if (req.method === 'GET' && path === '/api/attachment') {
        const ref: TaskRef = { site: (url.searchParams.get('site') ?? '') as SiteId, name: url.searchParams.get('name') ?? '' };
        const file = url.searchParams.get('file') ?? '';
        const inline = url.searchParams.get('inline') === '1';
        if (!ref.site || !ref.name || !file) return json(res, 400, { error: 'site, name, file are required' });
        const f = await deps.sessions.download(ref, file);
        try {
          const size = statSync(f.path).size;
          res.writeHead(200, {
            'content-type': f.mime || 'application/octet-stream',
            'content-length': size,
            'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.fileName)}`,
            'cache-control': 'no-store',
          });
          await new Promise<void>((ok, no) => {
            const st = createReadStream(f.path);
            st.on('error', no);
            st.on('end', () => ok());
            st.pipe(res);
          });
        } finally {
          void unlink(f.path).catch(() => {});
        }
        return;
      }
      if (req.method === 'POST' && path === '/api/session/send') {
        // JSON {site,name,url?,text} — or multipart with a `ref` JSON field, optional `text` and any number of files.
        const ct = req.headers['content-type'] ?? '';
        let ref: TaskRef; let text = ''; let files: string[] = [];
        if (/^multipart\/form-data;/i.test(ct)) {
          const boundary = /boundary=("?)[^";]+\1/i.exec(ct)?.[0].replace(/^boundary="?/i, '').replace(/"$/, '');
          if (!boundary) return json(res, 400, { error: 'multipart boundary missing' });
          const parts = parseMultipart(await readRawBody(req), boundary);
          ref = JSON.parse(parts.fields.ref || '{}') as TaskRef;
          text = parts.fields.text ?? '';
          const dir = join(tmpdir(), `agent-bridge-upload-${Date.now()}-${randomBytes(3).toString('hex')}`);
          await mkdir(dir, { recursive: true });
          for (const f of parts.files) {
            const name = basename(f.filename || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'file';
            const target = join(dir, name);
            await writeFile(target, f.data);
            files.push(target);
          }
        } else {
          const body = JSON.parse((await readBody(req)) || '{}') as TaskRef & { text?: string };
          text = body.text ?? '';
          ref = { site: body.site, name: body.name, url: body.url };
        }
        if (!ref?.site || !ref?.name || (!text?.trim() && !files.length)) {
          if (files.length) void rmFiles(files);
          return json(res, 400, { error: 'site, name and text or files are required' });
        }
        void deps.sessions
          .send(ref, text.trim(), files)
          .catch((e) => bus.log('error', `session send failed: ${(e as Error).message}`));
        return json(res, 202, { ok: true, files: files.length });
      }
      if (req.method === 'GET' && path === '/api/config') return json(res, 200, { path: deps.configPath, config: maskSecrets(deps.getConfig()) });
      if (req.method === 'PUT' && path === '/api/config') {
        const patch = JSON.parse((await readBody(req)) || '{}') as Config;
        const next = keepSecrets(patch, deps.getConfig()) as Config;
        await deps.saveConfig(next);
        return json(res, 200, { ok: true, path: deps.configPath, config: maskSecrets(next) });
      }
      if (req.method === 'POST' && path === '/api/channels/reload') {
        await deps.reloadChannels();
        return json(res, 200, { ok: true, channels: deps.channels().map((c) => ({ id: c.id, ...c.status() })) });
      }
      if (req.method === 'POST' && path === '/api/simulate') {
        const { chatKey, text } = JSON.parse((await readBody(req)) || '{}') as { chatKey?: string; text?: string };
        if (!chatKey || !text?.trim()) return json(res, 400, { error: 'chatKey and text are required' });
        void deps.hub.handle({ channel: 'web', chatKey, text: text.trim(), userName: 'web', addressed: true }, (t) => deps.send(chatKey, t));
        return json(res, 202, { ok: true });
      }
      // Send to a task and answer with what came back (one JSON body): for callers without an event stream, i.e. the
      // MCP relay that lets an agent session (pi in Runner, Claude, Codex) chat with a site through the hub.
      if (req.method === 'POST' && path === '/api/ask') {
        const body = JSON.parse((await readBody(req)) || '{}') as { site?: string; name?: string; chatKey?: string; text?: string; timeoutMs?: number };
        const text = (body.text ?? '').trim();
        const site = isSiteKey(body.site) ? body.site : undefined;
        if (body.chatKey && !site) {
          // Explicit chatKey: the caller owns the binding (a Feishu/Runner chat it already /use'd).
          const parts: string[] = []; const t0 = Date.now();
          const wait = Math.min(Math.max(body.timeoutMs ?? 10 * 60_000, 5_000), 15 * 60_000);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const done = deps.hub.handle({ channel: 'web', chatKey: body.chatKey, text, userName: 'mcp', addressed: true }, async (t) => { parts.push(t); }).then(() => 'done') as Promise<string>;
          const outcome = await Promise.race([done, new Promise<string>((r) => { timer = setTimeout(() => r('timeout'), wait); })]).finally(() => clearTimeout(timer));
          return json(res, 200, { ok: true, outcome, elapsedMs: Date.now() - t0, text: parts.join('\n') });
        }
        if (!site || !body.name || !text) return json(res, 400, { error: 'site, name and text are required' });
        try { return json(res, 200, { ok: true, ...(await ask(site, body.name, text, body.timeoutMs)) }); }
        catch (e) { return json(res, 400, { error: (e as Error).message }); }
      }
      if (req.method === 'GET' && path === '/api/history') {
        const chatKey = url.searchParams.get('chatKey') ?? '';
        const items = [...bus.inbounds, ...bus.replies].filter((e) => e.chatKey === chatKey).sort((a, b) => a.ts - b.ts);
        return json(res, 200, { items });
      }
      if (req.method === 'GET' && path === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(': connected\n\n');
        for (const e of bus.logs.slice(-100)) res.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
        for (const e of bus.traces.slice(-100)) res.write(`event: trace\ndata: ${JSON.stringify(e)}\n\n`);
        for (const e of bus.inbounds.slice(-50)) res.write(`event: inbound\ndata: ${JSON.stringify(e)}\n\n`);
        for (const e of bus.replies.slice(-50)) res.write(`event: reply\ndata: ${JSON.stringify(e)}\n\n`);
        // Marks the end of the replay: the console raises notices only for events arriving after this one.
        res.write('event: live\ndata: {}\n\n');
        // Marks the end of the replay: the console raises notices only for events arriving after this line.
        res.write(': live\n\n');
        sseClients.add(res);
        const keep = setInterval(() => res.write(': ping\n\n'), 20_000);
        req.on('close', () => {
          clearInterval(keep);
          sseClients.delete(res);
        });
        return;
      }
      return json(res, 404, { error: 'unknown endpoint' });
    } catch (e) {
      return json(res, 500, { error: (e as Error).message });
    }
  });

  await new Promise<void>((ok, no) => {
    server.once('error', no);
    server.listen(deps.port, deps.host, () => ok());
  });
  const displayHost = deps.host === '0.0.0.0' ? '127.0.0.1' : deps.host;
  const url = `http://${displayHost}:${deps.port}/#token=${deps.token}`;
  return {
    url,
    close: () =>
      new Promise<void>((ok) => {
        for (const c of sseClients) c.end();
        server.close(() => ok());
      }),
  };
}

async function status(deps: WebDeps): Promise<unknown> {
  const relay = await deps.browse.status().catch((e: unknown) => ({ error: describeError(e) }));
  const tabs = await deps.browse.listTabs().catch((e: unknown) => ({ error: describeError(e) }));
  const cfg = deps.getConfig();
  return {
    startedAt: deps.startedAt,
    uptimeSec: Math.round((Date.now() - deps.startedAt) / 1000),
    configPath: deps.configPath,
    relay,
    tabs,
    channels: deps.channels().map((c) => ({ id: c.id, ...c.status() })),
    bindings: deps.router.all(),
    current: await deps.sessions.current(),
    blocked: await deps.sessions.blocked().catch(() => ({})),
    activity: await deps.sessions.activities().catch(() => ({})),
    sites: deps.sites?.() ?? [],
    // Which thread-management actions each site's adapter supports (the console hides the rest).
    caps: Object.fromEntries(Object.entries(deps.hub['deps'].adapters as Record<string, { renameTask?: unknown; archiveTask?: unknown; unarchiveTask?: unknown; deleteTask?: unknown }>).map(([k, a]) => [k, { rename: !!a.renameTask, archive: !!a.archiveTask, unarchive: !!a.unarchiveTask, del: !!a.deleteTask }])),
    notify: deps.notifier?.status() ?? null,
    seenChats: deps.router.seenChats(),
    defaultTask: cfg.defaultTask ?? { site: 'hark', name: 'Main chat' },
    tracker: cfg.tracker ?? { pollMs: 3000, quietPolls: 2, timeoutMs: 600000 },
    counts: { logs: bus.logs.length, traces: bus.traces.length, inbound: bus.inbounds.length, replies: bus.replies.length },
  };
}

export function newToken(): string {
  return randomBytes(12).toString('base64url');
}

export function dumpYaml(cfg: Config): string {
  const { __file, ...rest } = cfg as Config & { __file?: string };
  return yaml.dump(rest, { lineWidth: 120, noRefs: true });
}

export async function writeYaml(path: string, cfg: Config): Promise<void> {
  await writeFile(path, dumpYaml(cfg), 'utf8');
}
