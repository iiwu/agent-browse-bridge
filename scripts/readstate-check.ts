// Runs the adapter's page JS against the live muse tab without sending anything: readState / readTranscript / activity.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { MuseAdapter } from '../src/adapters/muse.js';

const token = readFileSync(`${homedir()}/.local/share/browse/relay-token`, 'utf8').trim();
const browse = {
  async eval(tab: string, expression: string) {
    const r = await fetch('http://127.0.0.1:19988/tools/call', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'eval', arguments: { tab, expression } }),
    });
    const d = (await r.json()) as { error?: string; structuredContent?: { value?: unknown }; content?: Array<{ text?: string }> };
    if (d.error) throw new Error(String(d.error));
    if (d.structuredContent && 'value' in d.structuredContent) return d.structuredContent.value;
    const t = d.content?.[0]?.text ?? '';
    try { return JSON.parse(t); } catch { return t; }
  },
} as any;

const a = new MuseAdapter({ browse, group: 'g' });
const marker = process.argv[2] ?? '甲';
(a as any).baseline = process.argv[3] ?? '';
console.log('activity:', JSON.stringify(await a.activity()));
const ids = String(await browse.eval('muse', `JSON.stringify([...document.querySelectorAll('[role="log"] [data-message-role="user"]')].slice(-2).map((u) => u.getAttribute('data-message-id') + ' ' + (u.textContent || '').slice(0, 12)))`));
console.log('last user ids:', ids);
console.log('readState:', JSON.stringify(await a.readState(marker)));
const t = await a.readTranscript();
for (const m of t.messages.slice(-4)) console.log(JSON.stringify({ role: m.role, text: m.text.slice(0, 60), approval: m.approval && { options: m.approval.options, selected: m.approval.selected, kind: m.approval.kind } }));
