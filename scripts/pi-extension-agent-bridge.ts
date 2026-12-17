/**
 * agent-bridge commands for pi: talk to muse.ai / hark.com from any pi chat (Runner or terminal) without a model
 * in between. Each command calls the agent-bridge hub over HTTP (same token as ~/.pi/agent/mcp.json) and shows
 * the reply as a message in the transcript. muse and hark get the same commands:
 *
 *   /muse <text>                 send to the current muse thread, show the reply
 *   /muse-chat <task>：<text>    send to that muse side chat AND make it current (task name up to "：" / ":" / "|")
 *   /muse-read [task] [n]        show the latest n (default 12) messages of a side chat (current one if no task); sends nothing
 *   /muse-tasks                  list the muse tasks / side chats, numbered (stable: Main chat, then alphabetical)
 *   /muse-use <n | name>         switch the current muse thread (n = the number in /muse-tasks); shows its last 2 messages
 *   /muse-cur                    show the current muse thread
 *   /muse-main                   back to muse Main chat
 *   (same eight with /hark for hark.com projects)
 *
 * The current thread starts at Main chat, lives per site, and is persisted as a session entry (survives /reload and
 * /resume). Replies are injected with pi.sendMessage({ display: true, triggerTurn: false }): visible in the transcript
 * and in the LLM context, but no model turn is started.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

type Site = 'muse' | 'hark';
type Ctx = { hasUI: boolean; ui: { notify: (m: string, lvl: 'info' | 'error' | 'warning') => void; setStatus: (k: string, s?: string) => void }; sessionManager?: { getEntries: () => unknown[] } };
type Pi = {
  registerCommand: (name: string, def: { description: string; handler: (args: string, ctx: Ctx) => Promise<void> }) => void;
  sendMessage: (m: { customType: string; content: string; display: boolean; details?: unknown }, o: { deliverAs: 'followUp'; triggerTurn: false }) => Promise<void>;
  appendEntry: (customType: string, data?: unknown) => void;
  on: (event: 'session_start', handler: (event: unknown, ctx: Ctx) => Promise<void> | void) => void;
};

const STATE = 'agent-bridge-state';
const UNIT: Record<Site, string> = { muse: 'side chat', hark: '项目' };
const current: Partial<Record<Site, string>> = {};
const cur = (site: Site): string => current[site] || 'Main chat';

function hub(): { url: string; token: string } {
  let url = process.env.AGENT_BRIDGE_URL || 'http://127.0.0.1:3220';
  let token = process.env.AGENT_BRIDGE_TOKEN || '';
  if (!token) {
    try {
      const cfg = JSON.parse(readFileSync(join(homedir(), '.pi', 'agent', 'mcp.json'), 'utf8')) as { mcpServers?: Record<string, { url?: string; headers?: Record<string, string> }> };
      const e = cfg.mcpServers?.['agent-bridge'];
      if (e?.url) url = e.url.replace(/\/mcp\/?$/, '');
      const h = e?.headers?.Authorization || e?.headers?.authorization || '';
      if (h.startsWith('Bearer ')) token = h.slice(7);
    } catch { /* no config: fall back to env */ }
  }
  return { url: url.replace(/\/$/, ''), token };
}

async function call<T = unknown>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  const { url, token } = hub();
  if (!token) throw new Error('agent-bridge token not found: set AGENT_BRIDGE_TOKEN or ~/.pi/agent/mcp.json → agent-bridge');
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(new Error(`hub did not answer in ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  try {
    const r = await fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
    const j = (await r.json().catch(() => ({}))) as { error?: string } & T;
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  } finally { clearTimeout(t); }
}

async function tool(name: string, args: Record<string, unknown>): Promise<string> {
  const r = await call<{ result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean }; error?: { message: string } }>('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, 120_000);
  if (r.error) throw new Error(r.error.message);
  const text = (r.result?.content || []).map((c) => c.text || '').join('\n');
  if (r.result?.isError) throw new Error(text);
  return text;
}

/**
 * This site's tasks as numbered lines ("1. [muse] Main chat（主对话）"), the numbering /<site>-use refers to.
 * Stable on purpose: the sites list threads by recent activity, so a recency-ordered list would renumber every time
 * something is used. Main chat is 1, the rest follow alphabetically; numbers only change when a task is added/removed.
 */
async function siteTasks(site: Site): Promise<string[]> {
  const all = (await tool('list_tasks', {})).split('\n').filter((l) => l.includes(`[${site}]`));
  const sorted = [...all].sort((a, b) => {
    const na = nameOf(a), nb = nameOf(b);
    if (na === 'Main chat') return -1;
    if (nb === 'Main chat') return 1;
    return na.localeCompare(nb, 'en', { sensitivity: 'base' });
  });
  return sorted.map((l, i) => l.replace(/^\d+\./, `${i + 1}.`));
}
const nameOf = (line: string): string => /^\d+\.\s+\[\w+\]\s+(.+?)(?:（[^）]*）)?$/.exec(line)?.[1]?.trim() ?? line;

/** "<task>：<text>" / "<task>: <text>" / "<task> | <text>" → [task, text]; no separator → [null, rest]. */
function splitTask(rest: string): [string | null, string] {
  const m = /^([^：:|]+)[：:|]\s*([\s\S]+)$/.exec(rest.trim());
  return m ? [m[1].trim().replace(/^[「"']+|[」"']+$/g, ''), m[2].trim()] : [null, rest.trim()];
}
const unquote = (s: string): string => s.trim().replace(/^[「"']+|[」"']+$/g, '').trim();

async function emit(pi: Pi, ctx: Ctx, customType: string, content: string, details?: unknown): Promise<void> {
  try { await pi.sendMessage({ customType, content, display: true, ...(details ? { details } : {}) }, { deliverAs: 'followUp', triggerTurn: false });
  } catch (e) { ctx.ui.notify(`agent-bridge: ${(e as Error).message}`, 'error'); }
}

const PREVIEW = 2;
async function setCurrent(pi: Pi, ctx: Ctx, site: Site, task: string, preview = false): Promise<void> {
  current[site] = task;
  try { pi.appendEntry(STATE, { site, task }); } catch { /* ephemeral session */ }
  ctx.ui.notify(`${site} 当前线程 → ${task}`, 'info');
  // Show where the thread stands, so the next message continues from what was last said.
  if (preview) await show(pi, ctx, `读取 ${site} ${task} 最近 ${PREVIEW} 条`, () => tool('read_task', { task, site, limit: PREVIEW }));
}

/** "<n | name>" → task name, validated against the site's list when that list is reachable. */
async function resolveTarget(site: Site, arg: string): Promise<string> {
  const a = unquote(arg);
  if (!a) throw new Error('缺少编号或名字');
  let lines: string[] = [];
  try { lines = await siteTasks(site); } catch { /* list unreachable: accept the name as given */ }
  if (/^\d+$/.test(a)) {
    const line = lines[Number(a) - 1];
    if (!line) throw new Error(`编号 ${a} 不在 /${site}-tasks 列表里（1–${lines.length || '?'}）`);
    return nameOf(line);
  }
  const hit = lines.map(nameOf).find((n) => n.toLowerCase() === a.toLowerCase()) || lines.map(nameOf).find((n) => n.toLowerCase().includes(a.toLowerCase()));
  return hit || a;
}

async function ask(pi: Pi, ctx: Ctx, site: Site, text: string): Promise<void> {
  const name = cur(site);
  const label = `${site}:${name}`;
  ctx.ui.setStatus('agent-bridge', `⏳ 等待 ${label} 回复…`);
  const started = Date.now();
  try {
    const r = await call<{ outcome: string; text: string }>('/api/ask', { site, name, text, timeoutMs: 14 * 60_000 }, 15 * 60_000);
    const secs = Math.round((Date.now() - started) / 1000);
    const body = r.text ? (r.outcome === 'timeout' ? `（超时，部分回复）\n${r.text}` : r.text) : `（${label} 没有返回内容，${secs}s）`;
    await emit(pi, ctx, `agent-bridge-${site}`, body, { site, task: name, sent: text, secs, outcome: r.outcome });
  } catch (e) {
    ctx.ui.notify(`agent-bridge: ${(e as Error).message}`, 'error');
    await emit(pi, ctx, 'agent-bridge-error', `⚠️ ${(e as Error).message}`).catch(() => {});
  } finally { ctx.ui.setStatus('agent-bridge', undefined); }
}

async function show(pi: Pi, ctx: Ctx, what: string, run: () => Promise<string>): Promise<void> {
  ctx.ui.setStatus('agent-bridge', `⏳ ${what}…`);
  try { await emit(pi, ctx, 'agent-bridge-read', await run()); }
  catch (e) { ctx.ui.notify(`agent-bridge: ${(e as Error).message}`, 'error'); }
  finally { ctx.ui.setStatus('agent-bridge', undefined); }
}

function registerSite(pi: Pi, site: Site): void {
  const unit = UNIT[site];
  pi.registerCommand(site, {
    description: `发送到 ${site} 当前线程并显示回复：/${site} <消息>`,
    handler: async (args, ctx) => { const text = args.trim(); if (!text) return ctx.ui.notify(`用法：/${site} <消息>（当前线程：用 /${site}-cur 查看）`, 'warning'); await ask(pi, ctx, site, text); },
  });
  pi.registerCommand(`${site}-chat`, {
    description: `发送到 ${site} 的某个${unit}并切换过去：/${site}-chat <名字>：<消息>`,
    handler: async (args, ctx) => {
      const [task, text] = splitTask(args);
      if (!task || !text) return ctx.ui.notify(`用法：/${site}-chat <${unit}名>：<消息>（名字含空格时用「」括起来）`, 'warning');
      const name = await resolveTarget(site, task).catch(() => task);
      await setCurrent(pi, ctx, site, name);
      await ask(pi, ctx, site, text);
    },
  });
  pi.registerCommand(`${site}-read`, {
    description: `查看 ${site} 某${unit}最近的对话（不发送；不带名字=当前线程）：/${site}-read [名字] [条数]`,
    handler: async (args, ctx) => {
      const m = /^(.*?)\s*(?:(\d+))?$/.exec(args.trim());
      let name = unquote(m?.[1] || '');
      const limit = Number(m?.[2] || 12);
      // A single number means "n messages of the current thread", not task #n.
      if (/^\d+$/.test(name)) { name = ''; }
      if (name) name = await resolveTarget(site, name).catch(() => name);
      const target = name || cur(site);
      await show(pi, ctx, `读取 ${site} ${target}`, () => tool('read_task', { task: target, site, limit }));
    },
  });
  pi.registerCommand(`${site}-tasks`, {
    description: `列出 ${site} 的${unit === '项目' ? '项目' : '任务和 side chats'}（编号用于 /${site}-use）`,
    handler: async (_args, ctx) => {
      await show(pi, ctx, `读取 ${site} 任务列表`, async () => {
        const lines = await siteTasks(site);
        const mark = lines.map((l) => (nameOf(l) === cur(site) ? l.replace(/^(\d+)\./, '$1.*') : l));
        return (mark.join('\n') || `（${site} 没有任务）`) + `\n\n（* = 当前线程，${cur(site)}；切换：/${site}-use <编号>）`;
      });
    },
  });
  pi.registerCommand(`${site}-use`, {
    description: `切换 ${site} 当前线程：/${site}-use <编号 | 名字>（编号见 /${site}-tasks）`,
    handler: async (args, ctx) => {
      if (!args.trim()) return ctx.ui.notify(`${site} 当前线程：${cur(site)}`, 'info');
      try { await setCurrent(pi, ctx, site, await resolveTarget(site, args), true); }
      catch (e) { ctx.ui.notify(`agent-bridge: ${(e as Error).message}`, 'error'); }
    },
  });
  pi.registerCommand(`${site}-cur`, {
    description: `查看 ${site} 当前线程`,
    handler: async (_args, ctx) => { ctx.ui.notify(`${site} 当前线程：${cur(site)}`, 'info'); },
  });
  pi.registerCommand(`${site}-main`, {
    description: `${site} 回到主对话`,
    handler: async (_args, ctx) => { await setCurrent(pi, ctx, site, 'Main chat', true); },
  });
}

export default async function (pi: Pi): Promise<void> {
  // Restore the current threads saved by earlier /<site>-use calls in this session.
  pi.on('session_start', async (_event, ctx) => {
    try {
      for (const entry of ctx.sessionManager?.getEntries() ?? []) {
        const e = entry as { type?: string; customType?: string; data?: { site?: Site; task?: string } };
        if (e.type === 'custom' && e.customType === STATE && e.data?.site && e.data.task) current[e.data.site] = e.data.task;
      }
    } catch { /* no session */ }
  });
  registerSite(pi, 'muse');
  registerSite(pi, 'hark');
}
