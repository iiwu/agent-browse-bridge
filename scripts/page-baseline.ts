/**
 * Stage-0 baseline recorder: produces, for each extracted template, the exact browser-side string the ORIGINAL
 * adapter would send, so the file-based rendering can be diffed against it byte for byte.
 *
 * How: copies the adapter to a temp .mts with every hit template wrapped as `__capture(N, <template>)` (a function
 * that records its argument and returns it), compiles it with tsx, imports it, and drives the adapter's methods with
 * a fake browse client whose eval() returns plausible values. Every template that gets evaluated during the drive is
 * captured; the ones that do not are captured by evaluating the wrapper directly is not possible, so we report them.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { pathToFileURL } from 'node:url';

export function makeDummy(family: string = 'muse') {
const URL = family === 'hark' ? 'https://hark.com/project/f7669dc6-c102-4636-9664-b37549b94c93' : 'https://muse.ai/thread/09e3cc14-5d86-4555-bc1c-55dc978157d7';
return {
  eval: async (_tab: string, e: string) => {
    if (/readyState/.test(e)) return 'complete|true';
    if (/url: location\.href, rows/.test(e)) return JSON.stringify({ url: 'https://muse.ai/thread/09e3cc14-5d86-4555-bc1c-55dc978157d7', rows: [{ title: 'Main chat', active: false }, { title: 'Set up Muse.ai mail', active: false }, { title: 'Set up Muse.ai mail', active: true }] });
    if (/location\.href/.test(e)) return JSON.stringify(URL);
    if (/text: typing/.test(e)) return JSON.stringify({ text: '', busy: false, blocked: '', awaiting: '' });
    if (/return JSON\.stringify\(\{ messages/.test(e)) return JSON.stringify({ messages: [{ role: 'user', text: 'hi', html: '', time: '7:38 AM', attachments: [] }] });
    if (/\.filter\(\(r\) => t\(r\) ===/.test(e)) return 2; // rowTitleCount
    if (/hatch-thread-row"\]'\)\.length|querySelectorAll\('\[data-testid="hatch-thread-row"\]'\)\.length/.test(e)) return 2;
    if (/hatch-thread-row"\] \[title\]/.test(e)) return JSON.stringify(['Main chat', 'Set up Muse.ai mail', 'Set up Muse.ai mail']);
    if (/data-message-id/.test(e) && /user/.test(e)) return JSON.stringify('msg_17-AbC');
    if (/textContent \|\| ''\)\.slice\(-|innerText/.test(e)) return 'Successfully archived';
    if (/^\s*!!document\.querySelector/.test(e)) return true;
    if (/choiceInfo/.test(e)) return e.includes('JSON.stringify(i') ? JSON.stringify({ options: ['Approve "it"', 'Deny'], selected: '', pending: true }) : 'Approve "it"|false';
    if (/return 'ok'|return 'no'|return 'none'/.test(e)) { if (/contextmenu/.test(e)) (globalThis as any).__menuOpen = true; return 'ok'; }
    if (/return 'no-section'|Archived chats/.test(e)) return 'no-section';
    if (/return 'gone'/.test(e)) return 'gone';
    if (/value \?\? tb\.innerText/.test(e)) return 'Approve "it"';
    if (/openChoice/.test(e)) return JSON.stringify({ text: '', busy: false, blocked: '', awaiting: '' });
    // hark
    if (/\._1rkfhlb2'\)\]; if \(!all\.length\)/.test(e)) return 'none';
    if (/__raw|lastIndexOf\('Message Hark'\)/.test(e)) return 'Message Hark\nAssistant message: done\nUser message: hi';
    if (/^JSON\.stringify\(\[\.\.\.\(document\.querySelector\('\[data-message-id=/.test(e)) return JSON.stringify(['Approve "it"', 'Deny']);
    if (/JSON\.stringify\(\{ url: location\.href, len/.test(e)) return JSON.stringify({ url: 'https://hark.com/chat', len: 3, sawUser: true, after: 'done', stop: false });
    if (/message-text|_1rkfhlbf/.test(e)) return JSON.stringify({ messages: [{ role: 'user', text: 'hi', time: '10:00 AM', attachments: [] }] });
    if (/composer|textarea/.test(e) && /getBoundingClientRect/.test(e)) return '';
    if (/heading "|project/.test(e) && /textContent/.test(e)) return 'SongBird';
    return '0';
  },
  call: async (name: string, args: { expression?: string } = {}) => (name === 'eval' ? { value: await (globalThis as any).__dummyEval('', args.expression ?? '') } : {}),
  snapshot: async () => (globalThis as any).__menuOpen ? '- menu [ref=m1]\n- menuitem "Rename" [ref=m2]\n- menuitem "Archive" [ref=m3]' : '- link "Chat" [ref=e0 current=page]\n- button "Side chat options" [ref=e2 expanded=false]\n- heading "Start a side chat" [level=3]\n- button "New side chat" [ref=e3]\n- button "Main chat" [ref=e5]\n- button "Set up Muse.ai mail" [ref=e6]\n- button "Set up Muse.ai mail" [ref=e7 current=page]\n- button "More actions" [ref=e4]\n- textbox ' + (family === 'hark' ? '"Message input" [ref=e9]\n- link "Projects" [ref=e10]\n- button "Projects" [ref=e11]\n- link "SongBird 启动性能与内存分析" [ref=e12 current=page]' : '"Message" [ref=e9]'),
  click: async () => ({}), press: async () => ({}), fillSubmit: async () => ({}),
  navigate: async () => ({}), reload: async () => ({}), ensureTab: async () => ({}), reopen: async () => ({}),
};
}
const captured: Map<number, string> = (globalThis as any).__captured ??= new Map();
const isMain = process.argv[1] && /page-baseline\.ts$/.test(process.argv[1]);
if (isMain) void main();
export async function runDrives(Adaptor: new (ctx: unknown, tab: string, site: string) => Record<string, (...a: unknown[]) => Promise<unknown>>, family: string) {
// A fake page: every expression gets the shape of answer the adapter expects at that step, so each method runs
// far enough to evaluate its template(s).
const dummy = makeDummy(family);
(globalThis as any).__dummyEval = dummy.eval;
const a = new Adaptor({ browse: dummy, group: 'g', browser: 'b' }, 'tab', family);
const anyA = (m: string) => (a as Record<string, (...x: unknown[]) => unknown>)[m]?.();
const SAMPLE_TASK = { id: 'x', name: 'Set up Muse.ai mail #2', kind: 'side', url: 'https://muse.ai/thread/09e3cc14-5d86-4555-bc1c-55dc978157d7' };
const drives: Array<[string, () => Promise<unknown>]> = family === 'muse' ? [
  ['listTasks', () => a.listTasks()],
  ['activity', () => a.activity()],
  ['readState', () => a.readState('hello')],
  ['readTranscript', () => a.readTranscript()],
  ['signature', () => a.signature()],
  ['openTask', () => a.openTask(SAMPLE_TASK)],
  ['openTask(no url)', () => a.openTask({ ...SAMPLE_TASK, url: undefined })],
  ['currentThreadName', () => (a as Record<string, (...x: unknown[]) => unknown>).currentThreadName?.()],
  ['prepareRowTarget', () => (a as Record<string, (...x: unknown[]) => unknown>).prepareRowTarget?.(SAMPLE_TASK)],
  ['openRowMenu', () => (a as Record<string, (...x: unknown[]) => unknown>).openRowMenu?.(SAMPLE_TASK)],
  ['archiveTask', () => a.archiveTask?.(SAMPLE_TASK)],
  ['unarchiveTask', () => a.unarchiveTask?.({ ...SAMPLE_TASK, url: undefined })],
  ['openRowMenu', () => (a as Record<string, (...x: unknown[]) => unknown>).openRowMenu?.({ ...SAMPLE_TASK, name: 'Set up Muse.ai mail #2', url: undefined })],
  ['deleteTask', () => a.deleteTask?.(SAMPLE_TASK)],
  ['decide', () => a.decide?.(SAMPLE_TASK, 'msg_17-AbC', 'Approve "it"')],
  ['rowTitleCount', () => (a as Record<string, (...x: unknown[]) => unknown>).rowTitleCount?.('o3ku/RdpBox')],
  ['lastUserId', () => (a as Record<string, (...x: unknown[]) => unknown>).lastUserId?.()],
  ['url', () => (a as Record<string, (...x: unknown[]) => unknown>).url?.()],
  ['panelOutline', () => (a as Record<string, (...x: unknown[]) => unknown>).panelOutline?.()],
  ['lastMessages', () => a.lastMessages(3)],
  ['loadOlder', () => a.loadOlder()],
  ['renameTask', () => a.renameTask?.({ ...SAMPLE_TASK, name: 'Set up Muse.ai mail #2', url: undefined }, 'New name')],
] : [];
if (family === 'hark') {
  const H = { id: 'p', name: 'SongBird 启动性能与内存分析', kind: 'project', url: 'https://hark.com/project/f7669dc6-c102-4636-9664-b37549b94c93' } as never;
  drives.splice(0, drives.length,
    ['listTasks', () => a.listTasks()], ['activity', () => a.activity()], ['readState', () => a.readState('hello')], ['readTranscript', () => a.readTranscript()],
    ['signature', () => a.signature()], ['lastRowId', () => anyA('lastRowId')], ['composerRef', () => anyA('composerRef')], ['drawerOutline', () => anyA('drawerOutline')],
    ['currentProjectName', () => anyA('currentProjectName')], ['openTask', () => a.openTask(H)], ['openTask(main)', () => a.openTask({ id: 'main', name: 'Main chat', kind: 'main', url: 'https://hark.com/chat' } as never)],
    ['decide(approve)', () => a.decide(H, 'msg_17-AbC', 'approve')], ['decide(option)', () => a.decide(H, 'msg_17-AbC', 'Approve "it"')],
    ['downloadAttachment', () => a.downloadAttachment(H, 'report.pdf')], ['fetchThroughPage', () => anyA('fetchThroughPage', 'https://x/y', 'report.pdf')],
    ['lastMessages', () => a.lastMessages(3)], ['loadOlder', () => a.loadOlder()],
  );
}
for (const [name, run] of drives) { (globalThis as any).__menuOpen = false; const before = new Set(captured.keys()); try { await Promise.race([run(), new Promise((r) => setTimeout(r, 12_000))]); } catch (e) { if (process.env.DEBUG_DRIVE) console.log(`  ${name}: ${String(e).slice(0, 160)}`); } const got = [...captured.keys()].filter((k) => !before.has(k)); if (got.length) console.log(`  ${name}: captured lines ${got.join(',')}`); }
}

async function main() {
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const family = process.argv[2];
const file = join(root, 'src', 'adapters', `${family}.ts`);
const src = readFileSync(file, 'utf8');
const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

const hits: Array<{ start: number; end: number; line: number; text: string }> = [];
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'eval') {
    const t = node.arguments[1];
    if (t && (ts.isTemplateExpression(t) || ts.isNoSubstitutionTemplateLiteral(t))) {
      const line = sf.getLineAndCharacterOfPosition(t.getStart()).line + 1;
      const end = sf.getLineAndCharacterOfPosition(t.getEnd()).line + 1;
      if (end > line || (ts.isTemplateExpression(t) && t.templateSpans.length)) hits.push({ start: t.getStart(), end: t.getEnd(), line, text: t.getText() });
    }
  }
  ts.forEachChild(node, visit);
}
visit(sf);

// Rewrite: wrap each template in __capture(line, ...) — applied from the end so offsets stay valid.
let out = src;
for (const h of [...hits].reverse()) out = out.slice(0, h.start) + `__capture(${h.line}, ${h.text})` + out.slice(h.end);
(globalThis as Record<string, unknown>).__capture = (line: number, s: string) => { captured.set(line, s); return s; };

const tmp = join(root, 'scripts', `_probe_${family}.mts`);
writeFileSync(tmp, out.replace(/from '\.\.\//g, "from '../src/").replace(/from '\.\//g, "from '../src/adapters/"));
const mod = await import(pathToFileURL(tmp).href);
const Adaptor = Object.values(mod).find((v) => typeof v === 'function' && /^[A-Z]/.test(v.name) && v.name.endsWith('Adapter')) as new (ctx: unknown, tab: string, site: string) => Record<string, (...a: unknown[]) => Promise<unknown>>;
await runDrives(Adaptor, family);
const { unlinkSync } = await import('node:fs');
try { unlinkSync(tmp); } catch { /* ignore */ }

const fixture = join(root, 'test', 'fixtures', `page-${family}.json`);
mkdirSync(dirname(fixture), { recursive: true });
const entries = hits.map((h) => ({ id: `${family}/auto_${String(h.line).padStart(3, '0')}`, line: h.line, js: captured.get(h.line) ?? null }));
writeFileSync(fixture, JSON.stringify(entries, null, 1));
const got = entries.filter((e) => e.js !== null).length;
console.log(`captured ${got}/${hits.length} templates`);
for (const e of entries.filter((e) => e.js === null)) console.log(`  not reached during drive: line ${e.line}`);
return process.exit(got === hits.length ? 0 : 1);
}
