/**
 * MCP server over Streamable HTTP, served by the hub itself at `POST /mcp` (same Bearer token as the console API).
 *
 * Any agent that speaks MCP gets `list_tasks` / `chat` / `list_sessions` with one URL and the token: no per-agent
 * node child, no script to keep in sync. Stateless: every request carries the whole exchange, no `Mcp-Session-Id`,
 * JSON bodies (no SSE) — the transport the 2025-03-26 spec calls "streamable" and every client accepts.
 *
 * Protocol: JSON-RPC 2.0 (single or batched), methods initialize / notifications/* / ping / tools/list / tools/call /
 * prompts/list / prompts/get. The prompts are the "commands" other clients surface as slash commands
 * (Claude Code: /mcp__agent-bridge__<name>); pi does not read MCP prompts, it gets the same as prompt templates
 * in ~/.pi/agent/prompts/ (muse-list-tasks.md, muse-read.md, muse.md, muse-chat.md, muse-main.md).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SiteId } from './adapters/types.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Browse's own MCP tools (`status`, `tabs`, `execute`) re-exposed over HTTP so every agent session shares this one hub
 * instead of each spawning its own `browse mcp` child (stdio MCP is one process per client by design; this is not).
 * The input schemas are browse's, dumped from `browse mcp` 0.4.0 with `tools/list` into
 * `src/mcp-browse-tools.json` (re-dump after a browse upgrade). Calls go to the relay like every other hub call.
 */
const BROWSE_TOOLS_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'mcp-browse-tools.json');
const BROWSE_TOOLS: Tool[] = (() => {
  try {
    const raw = JSON.parse(readFileSync(BROWSE_TOOLS_FILE, 'utf8')) as Tool[];
    return raw.filter((t) => t.name !== 'execute').map((t) => ({ ...t, name: `browse_${t.name}` }));
  } catch {
    return [];
  }
})();

export interface McpDeps {
  tasks: (refresh: boolean) => Promise<unknown>;
  status: () => Promise<unknown>;
  /** Send `text` to a task and resolve with everything that came back ({ outcome: 'done' | 'timeout', text }). */
  ask: (site: SiteId, name: string, text: string, timeoutMs: number) => Promise<{ outcome: string; text: string }>;
  /** Show a task in the browser tab (navigating to it, like the console does) and return its latest messages. */
  /** Call a browse relay tool directly (status / tabs / execute / …), arguments as browse documents them. */
  browseCall?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  read: (site: SiteId, name: string, limit: number) => Promise<{ task: { name: string; url?: string }; messages: Array<{ role: string; date?: string; time?: string; text: string; attachments?: Array<{ name: string }> }> }>;
}

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
/** The one browse tool agents need for anything ad hoc; kept out of the dumped list because its description is long and version-specific. */
const BROWSE_EXECUTE: Tool = {
  name: 'browse_execute',
  description: "Run JavaScript that drives the user's real browser (Edge through the browse extension, Firefox through BiDi) via the browse relay — the same `browse mcp` execute tool, served over HTTP so no per-session process. `code` is an async function body with a Playwright-style `page` for `tab` (goto, url, title, evaluate, click, fill, press, locator, screenshot, …) and `browse.tabs.*`; return a value to get it back as JSON text. Open pages in a new tab with `page.goto` when no `tab` is given and close it when done; prefer `tab: 'hark' | 'muse'` only to read, the hub owns those tabs.",
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'JavaScript (an async function body). A single expression is returned; `return` a value to get it back.' },
      tab: { type: 'string', description: 'Tab id from browse_tabs (a name like work-mail or a numeric id). Without it the page opens a new tab on its first goto(url).' },
    },
    required: ['code'],
  },
};
const DEFAULT_TASK: Record<SiteId, string> = { hark: 'Main chat', muse: 'Main chat' };

type Json = Record<string, unknown>;
type Tool = { name: string; description: string; inputSchema: Json };

const TOOLS: Tool[] = [
  {
    name: 'list_tasks',
    description: 'List the hark.com and muse.ai tasks the hub can chat with, numbered. Use the site + task name in `chat`.',
    inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: 'Re-read the sites (slower, ~15-45s); default returns the cached lists.' } } },
  },
  {
    name: 'chat',
    description: 'Send a message to a hark.com or muse.ai task through the user\'s logged-in browser and return the reply. Blocks until the site finished answering (or timeoutMs). The reply text is verbatim; forward it to the user unchanged.',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'The message to send, verbatim.' },
        site: { type: 'string', enum: ['hark', 'muse'], description: 'Site; defaults to muse.' },
        task: { type: 'string', description: 'Task name from list_tasks; defaults to the hub\'s default task for the site.' },
        timeoutMs: { type: 'number', description: 'Max wait, default 600000 (10 min). A long-running answer comes back as a partial reply with outcome=timeout.' },
      },
    },
  },
  {
    name: 'read_task',
    description: 'Open a task (a muse side chat, a hark project, or Main chat) in the browser and return its latest messages, oldest first. Use it to look up what a side chat is about or what was last said. Note: this switches the browser tab to that task; the next `chat` call navigates back to whatever task it names.',
    inputSchema: {
      type: 'object',
      required: ['task'],
      properties: {
        task: { type: 'string', description: 'Task name from list_tasks.' },
        site: { type: 'string', enum: ['hark', 'muse'], description: 'Site; defaults to muse.' },
        limit: { type: 'number', description: 'How many of the latest messages to return (default 12, max 60).' },
      },
    },
  },
  {
    name: 'list_sessions',
    description: 'Which IM/chat sessions are bound to which site task.',
    inputSchema: { type: 'object', properties: {} },
  },
];

interface TaskList { tasks?: Array<{ name: string; kind?: string }>; error?: string }

type PromptArg = { name: string; description?: string; required?: boolean };
type PromptDef = { name: string; description: string; arguments?: PromptArg[]; text: (a: Record<string, string>) => string };
const PROMPTS: PromptDef[] = [
  { name: 'list-tasks', description: 'List the hark.com and muse.ai tasks / side chats (read-only).', text: () => '列出 muse.ai 和 hark.com 上可对话的任务和 side chats，原样显示完整编号列表，不要省略、不要总结。' },
  { name: 'read-task', description: 'Show the latest messages of a muse side chat / hark project (read-only, sends nothing).', arguments: [{ name: 'task', description: 'Task name from list-tasks', required: true }, { name: 'limit', description: 'How many of the latest messages (default 12)' }],
    text: (a) => `读取 muse 任务「${a.task}」最近 ${a.limit || 12} 条消息并原样逐条显示（角色、时间、正文），不要总结、不要改写成要点，不要发送任何消息。如果任务名找不到，先列出所有任务再告诉我正确的名字。` },
  { name: 'chat', description: 'Send a message to muse (Main chat, or a named side chat) and return the reply verbatim.', arguments: [{ name: 'text', description: 'The message, verbatim', required: true }, { name: 'task', description: 'Side chat / task name; omit for Main chat' }],
    text: (a) => (a.task ? `在 muse 的「${a.task}」里问：${a.text}` : `在 muse 主对话里问：${a.text}`) },
  { name: 'back-to-main', description: 'Make Main chat the current task again.', text: () => '回到主对话。' },
];

function fmtTasks(lists: unknown): string {
  const out: string[] = [];
  let n = 0;
  for (const site of Object.keys((lists as Record<string, TaskList> | undefined) ?? { hark: 1, muse: 1 })) {
    const l = (lists as Record<string, TaskList> | undefined)?.[site] || { tasks: [] };
    if (l.error) out.push(`[${site}] error: ${l.error}`);
    for (const t of l.tasks || []) out.push(`${++n}. [${site}] ${t.name}${t.kind === 'main' ? '（主对话）' : t.kind === 'side' ? '（side chat）' : '（project）'}`);
  }
  return out.length ? out.join('\n') : '(no tasks)';
}

async function callTool(deps: McpDeps, name: string, args: Json): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const text = (t: string): { content: Array<{ type: 'text'; text: string }> } => ({ content: [{ type: 'text', text: t }] });
  switch (name) {
    case 'list_tasks': return text(fmtTasks(await deps.tasks(args.refresh === true)));
    case 'read_task': {
      const site = (args.site === 'hark' ? 'hark' : 'muse') as SiteId;
      const limit = Math.min(Math.max(typeof args.limit === 'number' ? args.limit : 12, 1), 60);
      const r = await deps.read(site, String(args.task ?? ''), limit);
      const msgs = r.messages.slice(-limit).map((m) => {
        const head = `[${m.role === 'user' ? '你' : m.role === 'assistant' ? 'muse' : m.role}${m.date && m.time ? ` ${m.date} ${m.time}` : m.time ? ` ${m.time}` : ''}]`;
        const atts = m.attachments?.length ? ` ${m.attachments.map((a) => `[附件 ${a.name}]`).join('')}` : '';
        const body = m.text.length > 600 ? m.text.slice(0, 600) + '…（截断）' : m.text;
        return `${head} ${body}${atts}`.trim();
      });
      return text(`${r.task.name}${r.task.url ? ` <${r.task.url}>` : ''}\n\n` + (msgs.length ? msgs.join('\n\n') : '（暂无消息）'));
    }
    case 'list_sessions': { const s = (await deps.status()) as { bindings?: unknown; current?: unknown }; return text(JSON.stringify({ bindings: s.bindings || [], current: s.current || {} }, null, 1)); }
    case 'chat': {
      const site = (args.site === 'hark' ? 'hark' : 'muse') as SiteId;
      const task = typeof args.task === 'string' && args.task ? args.task : DEFAULT_TASK[site];
      const timeoutMs = Math.min(Math.max(typeof args.timeoutMs === 'number' ? args.timeoutMs : 600_000, 5_000), 15 * 60_000);
      const r = await deps.ask(site, task, String(args.text ?? ''), timeoutMs);
      const prefix = r.outcome === 'timeout' ? '(超时，部分回复)\n' : '';
      return { ...text(r.text ? prefix + r.text : '(no reply — see the hub console)'), isError: !r.text };
    }
    default: throw new Error(`unknown tool ${name}`);
  }
}

/** Handle one JSON-RPC request object; undefined = notification (no response). */
async function handle(deps: McpDeps, msg: Json): Promise<Json | undefined> {
  const id = (msg as { id?: unknown }).id;
  const hasId = id !== undefined && id !== null;
  const method = String(msg.method ?? '');
  const params = (msg.params || {}) as Json;
  const ok = (result: unknown): Json => ({ jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string): Json => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (!hasId) return undefined; // notifications (initialized, cancelled, …) need no reply
  switch (method) {
    case 'initialize': {
      const requested = String(params.protocolVersion ?? '');
      return ok({ protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0], capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } }, serverInfo: { name: 'agent-bridge', version: '1.0.0' } });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: deps.browseCall ? [...TOOLS, ...BROWSE_TOOLS, BROWSE_EXECUTE] : TOOLS });
    case 'prompts/list': return ok({ prompts: PROMPTS.map(({ name, description, arguments: args }) => ({ name, description, ...(args?.length ? { arguments: args } : {}) })) });
    case 'prompts/get': {
      const def = PROMPTS.find((p) => p.name === String(params.name ?? ''));
      if (!def) return fail(-32602, `unknown prompt ${String(params.name ?? '')}`);
      const args: Record<string, string> = {};
      for (const [k, v] of Object.entries((params.arguments as Record<string, string> | undefined) || {})) args[k] = String(v);
      return ok({ description: def.description, messages: [{ role: 'user', content: { type: 'text', text: def.text(args) } }] });
    }
    case 'tools/call': {
      const name = String(params.name ?? '');
      try {
        if (name.startsWith('browse_')) {
          if (!deps.browseCall) return ok({ content: [{ type: 'text', text: 'error: browse tools are not available' }], isError: true });
          const r = await deps.browseCall(name.slice('browse_'.length), (params.arguments || {}) as Json);
          // Browse's relay answers MCP-shaped ({ content, isError? }) or a plain value; pass the first through, stringify the second.
          const shaped = r && typeof r === 'object' && Array.isArray((r as Json).content) ? (r as Json) : { content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }] };
          return ok(shaped);
        }
        return ok(await callTool(deps, name, (params.arguments || {}) as Json));
      }
      catch (e) { return ok({ content: [{ type: 'text', text: `error: ${(e as Error).message}` }], isError: true }); }
    }
    default: return fail(-32601, `method not found: ${method}`);
  }
}

/** Route handler for `POST /mcp`. Auth is the caller's job (same check as /api/*). */
export async function handleMcp(deps: McpDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return; }
  const ct = String(req.headers['content-type'] ?? '');
  if (!/json/i.test(ct)) { res.writeHead(415, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'content-type must be application/json' } })); return; }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })); return; }
  const batch = Array.isArray(body) ? (body as Json[]) : [body as Json];
  const out = (await Promise.all(batch.map((m) => handle(deps, m)))).filter((r): r is Json => r !== undefined);
  if (!out.length) { res.writeHead(202); res.end(); return; } // notifications only: 202, no body (spec)
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(Array.isArray(body) ? out : out[0]));
}
