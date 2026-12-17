#!/usr/bin/env node
// stdio -> Streamable-HTTP proxy for the hub's MCP server (POST /mcp). For agents that only speak stdio MCP
// (the hub itself serves HTTP at http://127.0.0.1:3220/mcp; pi / Claude Code / Codex can use that URL directly).
// Each JSON-RPC line from stdin is POSTed to the hub as-is; the hub's JSON-RPC reply is written to stdout.
// Env: AGENT_BRIDGE_URL (default http://127.0.0.1:3220), AGENT_BRIDGE_TOKEN (required).
import { createInterface } from 'node:readline';

const URL_ = (process.env.AGENT_BRIDGE_URL || 'http://127.0.0.1:3220').replace(/\/$/, '') + '/mcp';
const TOKEN = process.env.AGENT_BRIDGE_TOKEN || '';
if (!TOKEN) { process.stderr.write('agent-bridge mcp proxy: AGENT_BRIDGE_TOKEN is required\n'); process.exit(2); }

let inflight = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (obj) => { let s = JSON.stringify(obj) + '\n'; if (process.stdout.write(s)) return; return new Promise((ok) => process.stdout.once('drain', ok)); };

rl.on('line', async (line) => {
  line = line.trim();
  if (!line.startsWith('{')) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const isNotification = msg.id === undefined || msg.id === null;
  inflight++;
  try {
    const ac = new AbortController();
    // A `chat` tool call can run for many minutes: no client-side cap, the hub enforces its own (<= 15 min).
    const r = await fetch(URL_, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(msg), signal: ac.signal });
    if (isNotification) { await r.arrayBuffer(); return; } // 202, nothing to forward
    const text = await r.text();
    if (!text) return;
    let reply; try { reply = JSON.parse(text); } catch { reply = { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -3200, message: `hub returned HTTP ${r.status}: ${text.slice(0, 200)}` } }; }
    await write(reply);
  } catch (e) {
    if (!isNotification) await write({ jsonrpc: '2.0', id: msg.id, error: { code: -3200, message: `agent-bridge proxy: ${e.message}` } });
  } finally { inflight--; }
});
// stdin EOF: let in-flight calls finish, then exit.
rl.on('close', () => { const wait = () => (inflight ? setTimeout(wait, 200) : process.exit(0)); wait(); });
