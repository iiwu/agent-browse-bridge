/**
 * hark.com adapter.
 * Facts (verified 2026-12-07):
 *  - Main chat at /chat; projects at /project/<uuid>. Project buttons live in a drawer that is in the DOM but
 *    hidden until "Projects" is clicked (clicking it also navigates to the last project).
 *  - innerText does not include messages; body text nodes (minus <script>) do.
 *  - Composer: textbox "Message input".
 */
import { writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refOf, sleep, tabHung, waitComposer } from '../browse.js';
import { cleanText, directLinks, fmtClock, fmtDate, hashId, parseDisplayTime, type Activity, type AdapterContext, type ApprovalRequest, type DownloadedFile, type PageState, type SiteAdapter, type SiteId, type Task, type Transcript, type TranscriptMessage } from './types.js';

const CHAT = 'https://hark.com/chat';
const MAIN: Task = { id: 'main', name: 'Main chat', kind: 'main', url: CHAT };

// Body text without <script>/<style>; yields a single spaced string in __raw.
/** Picks the transcript panel that is on screen (hark mounts recently opened projects side by side); leaves `s`. */
const PICK_SCROLLER = `const all = [...document.querySelectorAll('._1rkfhlb2')];
  let s = all[0];
  if (all.length > 1) { const r = all[0].getBoundingClientRect(); const el = document.elementFromPoint(Math.min(innerWidth - 5, r.left + r.width / 2), Math.min(innerHeight - 5, r.top + r.height / 2)); s = (el && el.closest('._1rkfhlb2')) || all[all.length - 1]; }`;

const TEXT_WALK = `
  const __walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(n) { const t = n.parentElement && n.parentElement.tagName; return (t === 'SCRIPT' || t === 'STYLE' || t === 'NOSCRIPT') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; }
  });
  const __all = [...document.querySelectorAll('._1rkfhlb2')];
  let __sc = null;
  if (__all.length === 1) __sc = __all[0];
  else if (__all.length > 1) { const r = __all[0].getBoundingClientRect(); const el = document.elementFromPoint(Math.min(innerWidth - 5, r.left + r.width / 2), Math.min(innerHeight - 5, r.top + r.height / 2)); __sc = (el && el.closest('._1rkfhlb2')) || __all[__all.length - 1]; }
  let __raw = ''; let __n; while ((__n = __walker.nextNode())) { if (__sc ? !__sc.contains(__n) : false) continue; __raw += __n.nodeValue; } __raw = __raw.replace(/\\s+/g, ' ');`;

export class HarkAdapter implements SiteAdapter {
  readonly site: SiteId;
  readonly tabId: string;
  /** Browser id this instance drives (undefined = the relay's default browser). */
  get browser(): string | undefined { return this.ctx.browser; }

  /** data-message-id of the last transcript row before our last send (readState starts after it). */
  private baseline = '';
  constructor(private readonly ctx: AdapterContext, tabId = 'hark', site: SiteId = 'hark') {
    this.tabId = tabId;
    this.site = site;
  }

  private get browse() {
    return this.ctx.browse;
  }

  private get tabOpts() { return { id: this.tabId, url: CHAT, browser: this.ctx.browser, keepOpen: true, group: this.ctx.group  }; }

  private static readonly PROBE = `document.readyState + '|' + !!document.querySelector('[data-testid="chat-input"]')`;

  async ensureReady(): Promise<void> {
    await this.browse.ensureTab(this.tabOpts);
    // The SPA occasionally lands in a half-rendered state (no composer): one reload fixes it. A page that is
    // still loading (a navigation we just started) is left alone.
    if (!(await waitComposer(this.browse, this.tabId, HarkAdapter.PROBE))) {
      try {
        await this.browse.reload(this.tabId);
        if (!(await waitComposer(this.browse, this.tabId, HarkAdapter.PROBE, 30_000))) throw new Error('hark: composer not found after reload');
      } catch (e) {
        // Page not answering at all (renderer hung): a reload cannot get through, reopen the tab instead.
        if (!tabHung(e)) throw e;
        await this.browse.reopen(this.tabOpts);
        await waitComposer(this.browse, this.tabId, HarkAdapter.PROBE, 30_000);
      }
    }
  }

  /**
   * hark shows what the agent does in the "live run" pill above the composer ("Using my computer", "<task>:
   * Waiting for the build to finish"); a message that could not be sent yet carries role=status "Waiting for connection".
   */
  async activity(): Promise<Activity> {
    const raw = String(
      await this.browse.eval(
        this.tabId,
        `(() => {
          // The live-run pill ("run narration") sits above the composer: "<task>: Waiting for the build to finish".
          // Its previous label stays in the DOM with aria-hidden, so hidden subtrees are dropped before reading.
          let text = '';
          const narr0 = document.querySelector('[data-testid="run-narration"]') || document.querySelector('[data-testid="live-run-pill"]');
          if (narr0) { const narr = narr0.cloneNode(true); for (const h of narr.querySelectorAll('[aria-hidden="true"]')) h.remove(); text = narr.textContent.replace(/\\s+/g, ' ').trim(); }
          if (!text) { const st = [...document.querySelectorAll('[data-testid="message-bubble"] [role="status"]')].map((e) => e.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean); text = st.pop() || ''; }
          const stop = [...document.querySelectorAll('button')].some((b) => /^(stop|cancel)/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
          let blocked = '';
          const ta = document.querySelector('[data-testid="chat-input"]');
          if (ta) {
            const r = ta.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (top && top !== ta && !ta.contains(top) && !top.contains(ta)) {
              const card = top.closest('[data-corner-path], [role="dialog"], [aria-modal="true"]') || top;
              const t = (card.textContent || '').replace(/\\s+/g, ' ').trim();
              if (/limit|upgrade|reset|quota|credits|out of/i.test(t)) blocked = t.slice(0, 200);
            }
          }
          const asking = [...document.querySelectorAll('[data-entry-kind="ask"], [data-entry-kind="window"]')].some((row) => [...row.querySelectorAll('button')].some((b) => !b.disabled && (b.getAttribute('aria-label') || b.textContent || '').trim()));
          return JSON.stringify({ text: text.slice(0, 160), busy: !!text || stop, blocked, awaiting: asking ? 'approval' : '' });
        })()`,
      ),
    );
    try {
      const a = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw);
      return { text: String(a.text || ''), busy: !!a.busy, blocked: a.blocked ? String(a.blocked) : undefined, awaiting: a.awaiting === 'approval' || a.awaiting === 'choice' ? a.awaiting : undefined };
    } catch {
      return { text: '', busy: false };
    }
  }

  /** Click the answer button on an "ask" row (a trusted click through a snapshot ref; DOM click as fallback). */
  async decide(task: Task, messageId: string, option: string): Promise<void> {
    await this.ensureReady();
    if (!(await this.showsTask(task))) await this.openTask(task);
    // "approve"/"deny" are generic: pick the row's button whose label reads that way; anything else is a label.
    const labels = JSON.parse(String(await this.browse.eval(this.tabId, `JSON.stringify([...(document.querySelector('[data-message-id="${messageId}"]') || document).querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim()).filter(Boolean))`)) || '[]') as string[];
    const lower = option.trim().toLowerCase();
    const pick = lower === 'approve' ? labels.find((l) => /allow|approve|accept|yes|同意|允许|批准/i.test(l)) : lower === 'deny' ? labels.find((l) => /deny|decline|reject|\bno\b|拒绝|不同意/i.test(l)) : undefined;
    const want = (pick || option).trim().toLowerCase();
    const find = (o: string) => {
      for (const line of o.split('\n')) {
        const m = /^\s*- button "([^"]+)"(?: \[[^\]]*\])? \[ref=(e\d+)/.exec(line);
        if (m && m[1].trim().toLowerCase().startsWith(want)) return m[2];
      }
      return null;
    };
    let o = await this.browse.snapshot(this.tabId);
    let ref = find(o);
    if (!ref) {
      // Buttons of an ask row may not be in the default snapshot scope: look them up in the DOM.
      const label = String(
        await this.browse.eval(
          this.tabId,
          `(() => { const row = document.querySelector('[data-message-id="${messageId}"]'); if (!row) return ''; const b = [...row.querySelectorAll('button')].find((x) => { const l = (x.getAttribute('aria-label') || x.textContent || '').trim().toLowerCase(); return l === ${JSON.stringify(want)} || l.startsWith(${JSON.stringify(want)}); }); return b ? (b.getAttribute('aria-label') || b.textContent || '').trim() : ''; })()`,
        ),
      );
      if (!label) throw new Error(`hark: no button "${option}" on the request row`);
      ref = refOf(o, 'button', label) ?? (await (async () => { const o2 = await this.browse.snapshot(this.tabId, { within: 'body' }); return refOf(o2, 'button', label); })());
      if (!ref) {
        // Fallback: DOM click (React handles synthetic clicks on plain buttons).
        const clicked = String(await this.browse.eval(this.tabId, `(() => { const row = document.querySelector('[data-message-id="${messageId}"]'); const b = row && [...row.querySelectorAll('button')].find((x) => { const l = (x.getAttribute('aria-label') || x.textContent || '').trim().toLowerCase(); return l === ${JSON.stringify(want)} || l.startsWith(${JSON.stringify(want)}); }); if (!b) return 'no'; b.scrollIntoView({ block: 'center' }); b.click(); return 'ok'; })()`));
        if (clicked !== 'ok') throw new Error(`hark: could not click "${option}"`);
        await sleep(1500);
        return;
      }
    }
    await this.browse.click(this.tabId, ref);
    await sleep(1500);
  }

  /** Probe the page with a tiny eval; anything but a prompt answer reopens the tab. */
  async recover(): Promise<void> {
    try {
      await this.browse.call('eval', { tab: this.tabId, expression: 'document.readyState' }, 8_000);
    } catch (e) {
      // Only a renderer that stopped answering is reopened; a tab the user closed stays closed until needed.
      if (tabHung(e)) await this.browse.reopen(this.tabOpts);
    }
  }

  async currentTask(): Promise<Task | null> {
    const url = await this.url();
    if (!/\/project\//.test(url)) return MAIN;
    const id = /\/project\/([^/?#]+)/.exec(url)?.[1] ?? '';
    const name = this.projects.get(id) ?? (await this.currentProjectName());
    return name ? { id: name, name, kind: 'project', url } : { id: url, name: url, kind: 'project', url };
  }

  /** project uuid -> name, learned from the drawer's `data-project-id` rows (the page itself never shows the name). */
  private readonly projects = new Map<string, string>();

  async listTasks(): Promise<Task[]> {
    await this.ensureReady();
    const before = await this.url();
    const readRows = async () => {
      const raw = String(
        await this.browse.eval(
          this.tabId,
          `JSON.stringify([...document.querySelectorAll('[data-project-id]')].map((d) => ({ id: d.getAttribute('data-project-id'), name: (d.querySelector('button') ? d.querySelector('button').textContent : '').trim() })))`,
        ),
      );
      let rows: Array<{ id?: string; name?: string }> = [];
      try {
        rows = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw);
      } catch {
        rows = [];
      }
      return rows.filter((r) => r.id && r.name);
    };
    let rows = await readRows();
    if (!rows.length) {
      // Panel not rendered (older layout): open the drawer through "Projects", which also navigates to the last
      // project, then read and navigate back.
      const o = await this.drawerOutline();
      rows = await readRows();
      const lines = o.split('\n');
      const start = lines.findIndex((l) => /- button "New project"/.test(l));
      if (start >= 0) {
        for (let i = start + 1; i < lines.length; i++) {
          const m = /^\s*- (button|link) "([^"]+)" \[ref=e\d+/.exec(lines[i]);
          if (!m) continue;
          if (m[2] === 'Close') break;
          if (!rows.some((r) => r.name === m[2])) rows.push({ name: m[2] });
        }
      }
      if (before !== (await this.url())) await this.browse.navigate(this.tabId, before);
    }
    const tasks: Task[] = [MAIN];
    for (const r of rows) {
      if (r.id) this.projects.set(r.id, r.name as string);
      const hit = r.id ? r.id : [...this.projects].find(([, name]) => name === r.name)?.[0];
      tasks.push({ id: r.name as string, name: r.name as string, kind: 'project', url: hit ? `https://hark.com/project/${hit}` : undefined });
    }
    return tasks;
  }

  async openTask(task: Task): Promise<void> {
    await this.ensureReady();
    if (task.kind === 'main' || task.url === CHAT) {
      if ((await this.url()) !== CHAT) await this.browse.navigate(this.tabId, CHAT);
      await this.waitFor(async () => (await this.composerRef()) !== null, 30_000, 'composer');
      return;
    }
    if (task.url) {
      // Known project page: go there directly (or stay), never through the drawer.
      if (task.url !== (await this.url())) await this.browse.navigate(this.tabId, task.url);
      await this.waitFor(async () => (await this.composerRef()) !== null, 30_000, 'composer');
      return;
    }
    const o = await this.drawerOutline();
    let ref = refOf(o, 'button', task.name);
    if (!ref) throw new Error(`hark: project "${task.name}" not found in drawer`);
    try {
      await this.browse.click(this.tabId, ref);
    } catch (e) {
      if (!/hidden/i.test(String(e))) throw e;
      // Drawer slid away between listing and clicking: reopen via "Projects" and retry once.
      const projects = refOf(o, 'button', 'Projects');
      if (!projects) throw e;
      await this.browse.click(this.tabId, projects);
      await sleep(3000);
      const o2 = await this.browse.snapshot(this.tabId);
      ref = refOf(o2, 'button', task.name);
      if (!ref) throw new Error(`hark: project "${task.name}" not found after reopening drawer`);
      await this.browse.click(this.tabId, ref);
    }
    await this.waitFor(async () => /\/project\//.test(await this.url()), 15_000, 'project page');
    task.url = await this.url();
    await this.waitFor(async () => (await this.composerRef()) !== null, 30_000, 'composer');
  }

  async send(text: string): Promise<void> {
    const act = await this.activity().catch(() => ({ text: '', busy: false } as Activity));
    if (act.blocked) throw new Error(`hark: 无法发送——${act.blocked}`);
    if (!text.trim()) {
      // Attachments only: the "Send message" button is enabled once a pending attachment exists.
      const clicked = String(await this.browse.eval(this.tabId, `(() => { const b = document.querySelector('button[aria-label="Send message"]'); if (!b || b.disabled) return 'no-send'; b.click(); return 'ok'; })()`));
      if (clicked !== 'ok') throw new Error('hark: "Send message" button not available');
      await sleep(1500);
      return;
    }
    const before = await this.signature();
    this.baseline = await this.lastRowId();
    for (let attempt = 0; attempt < 2; attempt++) {
      const ref = await this.composerRef();
      if (!ref) throw new Error('hark: composer "Message input" not found');
      await this.browse.fillSubmit(this.tabId, ref, text, true);
      // Confirm the page took it: a new row carrying the text must appear (a page still settling after a
      // navigation can drop the keystrokes, and we would otherwise wait minutes for a reply that never comes).
      if (await this.waitFor(async () => (await this.signature()) !== before && (await this.readState(text)).sawUser, 8_000, 'message on page', true)) return;
      await sleep(1000);
      // A second fill would post the text a second time. Only retry when the page really lacks it (a read that timed
      // out behind another tab's call must not cost the user a duplicate).
      if (await this.readState(text).then((r) => r.sawUser, () => true)) return;
    }
    throw new Error(`hark: the page did not accept the message: ${text.slice(0, 60)}`);
  }

  /** Pending hark attachments render as `Remove <name>` buttons above the composer. */
  async uploadFiles(task: Task, paths: string[]): Promise<void> {
    await this.ensureReady();
    if (!(await this.showsTask(task))) await this.openTask(task);
    const before = await this.pendingCount();
    await this.browse.upload(this.tabId, paths, 'input[type=file]');
    await this.waitFor(async () => (await this.pendingCount()) >= before + paths.length, 30_000, 'hark attachments');
  }

  private pendingCount(): Promise<number> {
    return this.evalInt(`[...document.querySelectorAll('button[aria-label^="Remove "]')].length`);
  }

  async readState(userText: string): Promise<PageState> {
    // Structured rows instead of raw body text: raw text mixes in hover timestamps ("1:25 PM") and duplicated
    // bubbles, and stripping timestamps used to delete times that are part of the agent's reply.
    const js = `(() => {
      ${PICK_SCROLLER}
      const content = s && (s.querySelector('._1rkfhlb4') || s);
      const rows = [];
      if (content) {
        const isUser = (bubble, el) => {
          if (!el) return false;
          const al = (getComputedStyle(el).textAlign || '').toLowerCase();
          if (al === 'right' || al === 'end') return true;
          const rb = bubble.getBoundingClientRect(), re = el.getBoundingClientRect();
          return (rb.right - re.right) < 4 && (re.left - rb.left) > 4;
        };
        for (const row of content.children) {
          if (!row.classList.contains('_1rkfhlb6')) continue;
          const msgEl = row.querySelector('._1rkfhlbf');
          if (!msgEl) continue;
          const entryKind = msgEl.getAttribute('data-entry-kind');
          const approvalRow = entryKind === 'ask' || entryKind === 'window';
          const textEl = msgEl.querySelector('[data-testid="message-text"]');
          let txt = '';
          if (textEl) txt = (textEl.textContent || '').replace(/\\s+/g, ' ').trim();
          else {
            const clone = msgEl.cloneNode(true);
            for (const x of clone.querySelectorAll('[data-testid="message-hover-timestamp"], button, svg, [aria-hidden="true"]')) x.remove();
            txt = (clone.textContent || '').replace(/\\s+/g, ' ').trim();
          }
          const bubble = msgEl.querySelector('[data-testid="message-bubble"]');
          const probe = textEl || msgEl.querySelector('button, a');
          const user = !approvalRow && isUser(bubble || msgEl, probe);
          rows.push({ id: msgEl.getAttribute('data-message-id') || '', user, text: txt });
        }
      }
      const needle = ${JSON.stringify(userText)};
      const tokens = needle.replace(/\\s+/g, ' ').trim().split(' ').filter((t) => t);
      let start = 0;
      const base = ${JSON.stringify(this.baseline)};
      if (base) { const bi = rows.findIndex((r) => r.id === base); start = bi >= 0 ? bi + 1 : 0; }
      let sawUser = false;
      let after = '';
      for (let i = rows.length - 1; i >= start; i--) {
        if (!rows[i].user || !tokens.length) continue;
        let pos = 0, end = -1;
        for (const tk of tokens) {
          const at = rows[i].text.indexOf(tk, pos);
          if (at < 0) { end = -1; break; }
          pos = at + tk.length;
          end = pos;
        }
        if (end < 0) continue;
        sawUser = true;
        // The reply is what the agent wrote after this user message; user rows (attachment labels, later sends) are not.
        const rest = [];
        for (let j = i + 1; j < rows.length && !rows[j].user; j++) if (rows[j].text) rest.push(rows[j].text);
        after = rest.join(' ');
        break;
      }
      let len = 0;
      for (const r of rows) len += r.text.length;
      const stop = [...document.querySelectorAll('button')].some(b => /^(stop|cancel|stop generating|stop response|stop streaming)\\b/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
      const __sc = content || s || document;
      const __askRow = (() => {
        const askRows = [...__sc.querySelectorAll('[data-entry-kind="ask"], [data-entry-kind="window"]')];
        for (const row of askRows) {
          const btns = [...row.querySelectorAll('button')].filter((b) => !b.disabled && (b.getAttribute('aria-label') || b.textContent || '').trim());
          if (!btns.length) continue;
          const holder = row.closest('[data-message-id]') || row.querySelector('[data-message-id]');
          const labels = btns.map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim());
          const clone = row.cloneNode(true);
          for (const b of clone.querySelectorAll('button, svg')) b.remove();
          const summary = (clone.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
          return { messageId: holder ? holder.getAttribute('data-message-id') : '', summary, options: labels, kind: 'approval', yesOption: labels.find((l) => /allow|approve|accept|yes|同意|允许|批准/i.test(l)), noOption: labels.find((l) => /deny|decline|reject|\\bno\\b|拒绝|不同意/i.test(l)) };
        }
        return null;
      })();
      return JSON.stringify({ url: location.href, len, sawUser, after, stop, approval: __askRow });
    })()`;
    const r = JSON.parse(String(await this.browse.eval(this.tabId, js))) as { url: string; len: number; sawUser: boolean; after: string; stop: boolean; approval?: ApprovalRequest };
    return { url: r.url, sawUser: r.sawUser, len: r.len + (r.stop ? 1 : 0), afterUser: directLinks(r.after.replace(/\s+/g, ' ').trim()), busy: r.stop, approval: r.approval && r.approval.messageId ? r.approval : undefined };
  }

  async signature(): Promise<string> {
    return String(
      await this.browse
        .eval(
          this.tabId,
          `(() => { ${PICK_SCROLLER}
            if (!s) return '';
            const content = s.querySelector('._1rkfhlb4') || s;
            const rows = [...content.children].filter((r) => r.classList.contains('_1rkfhlb6') && r.querySelector('._1rkfhlbf'));
            const h = (str) => { let x = 2166136261; for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; } return x.toString(36); };
            const tail = rows.slice(-3).map((r) => (r.textContent || '').replace(/\\s+/g, ' ').trim()).join('\\u0001');
            const last = rows[rows.length - 1];
            return rows.length + '|' + h(tail) + '|' + (last ? (last.getAttribute('data-message-id') || '') : '');
          })()`,
        )
        .catch(() => ''),
    );
  }

  /** data-message-id of the last transcript row currently rendered (baseline for the next readState). */
  private async lastRowId(): Promise<string> {
    return String(
      await this.browse
        .eval(
          this.tabId,
          `(() => { ${PICK_SCROLLER}
            const content = s && (s.querySelector('._1rkfhlb4') || s); if (!content) return '';
            const rows = [...content.children].filter((r) => r.classList.contains('_1rkfhlb6') && r.querySelector('._1rkfhlbf'));
            const m = rows.length ? rows[rows.length - 1].querySelector('._1rkfhlbf') : null;
            return m ? (m.getAttribute('data-message-id') || '') : '';
          })()`,
        )
        .catch(() => ''),
    );
  }

  async readTranscript(): Promise<Transcript> {
    const raw = String(
      await this.browse.eval(
        this.tabId,
        `(() => {
          // Project pages keep several transcript panes mounted (main chat + other projects) with identical
          // rectangles; the active one is whatever is hit at the centre of that rectangle.
          const pickScroller = () => {
            const all = [...document.querySelectorAll('._1rkfhlb2')];
            if (all.length <= 1) return all[0] || null;
            const r = all[0].getBoundingClientRect();
            const el = document.elementFromPoint(Math.min(innerWidth - 5, r.left + r.width / 2), Math.min(innerHeight - 5, r.top + r.height / 2));
            return (el && el.closest('._1rkfhlb2')) || all[all.length - 1];
          };
          const scroller = pickScroller();
          const content = scroller && (scroller.querySelector('._1rkfhlb4') || scroller);
          if (!content) return JSON.stringify({ messages: [], error: 'transcript not found' });
          // Role: user bubbles are right-aligned (the text block hugs the right edge); assistant text is left-aligned.
          const isUser = (bubble, el) => {
            if (!el) return false;
            const al = (getComputedStyle(el).textAlign || '').toLowerCase();
            if (al === 'right' || al === 'end') return true;
            const rb = bubble.getBoundingClientRect(), re = el.getBoundingClientRect();
            return (rb.right - re.right) < 4 && (re.left - rb.left) > 4;
          };
          // Timestamp markup is <span>Nov 21</span><span>1:49 PM</span> (concatenated text is ambiguous: "Nov 211:49 PM").
          const parseTs = (el) => {
            if (!el) return {};
            const iso = el.getAttribute('datetime') || '';
            const parts = [...el.querySelectorAll('span')].map(x => (x.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
            if (parts.length >= 2) return { date: parts[0], time: parts[parts.length - 1], iso };
            const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
            const m = /^(\\d{1,2}:\\d{2} [AP]PM)$/.exec(t);
            return m ? { time: m[1], iso } : t ? { time: t, iso } : {};
          };
          const msgs = []; let date = '';
          for (const row of content.children) {
            if (!row.classList.contains('_1rkfhlb6')) continue;
            const msgEl = row.querySelector('._1rkfhlbf');
            if (!msgEl) continue;
            const first = row.firstElementChild;
            if (first && first !== msgEl && row.children.length > 1) { const d = (first.textContent || '').replace(/\\s+/g, ' ').trim(); if (/^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|^[A-Z][a-z]{2} \\d{1,2}$/.test(d)) date = d; }
            const bubble = msgEl.querySelector('[data-testid="message-bubble"]');
            const textEl = msgEl.querySelector('[data-testid="message-text"]');
            const tsEl = msgEl.querySelector('[data-testid="message-hover-timestamp"]');
            const ts = parseTs(tsEl);
            const attachments = [];
            for (const b of msgEl.querySelectorAll('button')) { const l = (b.getAttribute('aria-label') || b.textContent || '').trim(); const mm = /^Open preview for (.+)$/.exec(l); if (mm) attachments.push({ name: mm[1], kind: 'file' }); }
            for (const a of msgEl.querySelectorAll('a[href]')) attachments.push({ name: (a.textContent || '').trim() || a.getAttribute('href'), kind: 'link', href: a.getAttribute('href') });
            // Summary cards (artifact: title + markdown preview) carry no message-text; the preview is the message.
            // Summary cards (artifact: title + markdown preview) carry no message-text; the preview is the message.
            // Its rendered markdown is kept as sanitized HTML (whitelisted tags only) so the console can show it formatted.
            let summaryText = '';
            let summaryHtml = '';
            const drop = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'NOSCRIPT', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO', 'IMG']);
            const allow = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'UL', 'OL', 'LI', 'STRONG', 'EM', 'B', 'I', 'U', 'S', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BR', 'HR', 'A', 'SPAN']);
            const sanitize = (root) => {
              const walk = (el) => {
                for (const child of Array.from(el.children)) {
                  if (drop.has(child.tagName)) { child.remove(); continue; }
                  if (!allow.has(child.tagName)) { child.replaceWith(...Array.from(child.childNodes)); walk(el); return; }
                  for (const attr of Array.from(child.attributes)) {
                    const n = attr.name.toLowerCase();
                    if (n === 'href') { if (!(attr.value.startsWith('http://') || attr.value.startsWith('https://'))) child.removeAttribute('href'); }
                    else if (n === 'class' && (child.tagName === 'CODE' || child.tagName === 'PRE')) { const keep = attr.value.split(/\\s+/).filter((x) => x.startsWith('language-') || x.startsWith('lang-')).join(' '); if (keep) child.setAttribute('class', keep); else child.removeAttribute('class'); }
                    else if (n === 'title' || n === 'start') { /* keep */ }
                    else child.removeAttribute(attr.name);
                  }
                  walk(child);
                }
              };
              walk(root);
              return root.innerHTML;
            };
            // Table cards ("16 封未读邮件"): the body is a CSS grid of spans, not a <table>; rebuild one so the
            // console shows rows and columns. Cells carry data-column, in row-major order; the column count is in the
            // grid's style (--x: repeat(N, auto)); the first row is the header.
            const tableCardHtml = (card) => {
              const grid = card.querySelector('[data-testid="table-grid"]');
              if (!grid) return '';
              const cells = [...grid.querySelectorAll('[data-column]')];
              if (!cells.length) return '';
              const ncols = Math.max(...cells.map((c) => Number(c.getAttribute('data-column')))) + 1;
              const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
              const cap = esc((card.querySelector('[data-testid="card-title-stack"]') ? card.querySelector('[data-testid="card-title-stack"]').textContent : '').trim());
              const rows = []; let row = [];
              for (const cell of cells) { row.push('<td>' + esc((cell.textContent || '').replace(/\\s+/g, ' ').trim()) + '</td>'); if (row.length === ncols) { rows.push(row); row = []; } }
              if (row.length) rows.push(row);
              const head = rows.length > 1 ? '<thead><tr>' + rows.shift().map((c) => c.replace('<td>', '<th>').replace('</td>', '</th>')).join('') + '</tr></thead>' : '';
              return (cap ? '<p><strong>' + cap + '</strong></p>' : '') + '<table>' + head + '<tbody>' + rows.map((r) => '<tr>' + r.join('') + '</tr>').join('') + '</tbody></table>';
            };
            for (const c of msgEl.querySelectorAll('[data-testid="summary-card"], [data-artifact-card="true"]')) {
              const title = (c.querySelector('[data-testid="card-title-stack"]') ? c.querySelector('[data-testid="card-title-stack"]').textContent : c.querySelector('p') ? c.querySelector('p').textContent : '').trim();
              const tc = c.matches('[data-testid="table-card"]') ? c : c.querySelector('[data-testid="table-card"]');
              if (tc) {
                const tmp = document.createElement('div'); tmp.innerHTML = tableCardHtml(tc);
                summaryHtml = sanitize(tmp);
                const txt = document.createElement('div'); txt.innerHTML = summaryHtml;
                summaryText = txt.innerHTML.replace(/<\\/(t[dh])>/gi, '\\t').replace(/<\\/tr>/gi, '\\n').replace(/<\\/(p|h[1-6]|li|pre|blockquote|div)>/gi, '\\n').replace(/<br\\s*\\/?>/gi, '\\n');
                const holder = document.createElement('div'); holder.innerHTML = summaryText; summaryText = holder.textContent.replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
              }
              const pv = c.querySelector('[data-testid="summary-preview"]');
              if (pv) {
                const tmp = document.createElement('div'); tmp.innerHTML = pv.innerHTML;
                summaryHtml = sanitize(tmp);
                const txt = document.createElement('div'); txt.innerHTML = summaryHtml;
                summaryText = txt.innerHTML.replace(/<\\/(td|th)>/gi, '\\t').replace(/<\\/(p|h[1-6]|li|pre|blockquote|tr|div)>/gi, '\\n').replace(/<br\\s*\\/?>/gi, '\\n');
                const holder = document.createElement('div'); holder.innerHTML = summaryText; summaryText = holder.textContent.replace(/\\n{3,}/g, '\\n\\n').trim();
              }
              attachments.push({ name: title, kind: 'card', href: '/api/messages/' + (msgEl.getAttribute('data-message-id') || '') + '/pdf' });
            }
            // "ask" rows are authorization requests: the row text is the question, its buttons the answers.
            let approval;
            if (msgEl.getAttribute('data-entry-kind') === 'ask' || msgEl.getAttribute('data-entry-kind') === 'window') {
              const btns = [...msgEl.querySelectorAll('button')].filter((b) => (b.getAttribute('aria-label') || b.textContent || '').trim());
              const clone = msgEl.cloneNode(true);
              for (const b of clone.querySelectorAll('button, svg')) b.remove();
              const labels = btns.map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim());
              approval = { messageId: msgEl.getAttribute('data-message-id') || '', summary: (clone.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300), options: labels, kind: 'approval', yesOption: labels.find((l) => /allow|approve|accept|yes|同意|允许|批准/i.test(l)), noOption: labels.find((l) => /deny|decline|reject|\bno\b|拒绝|不同意/i.test(l)) };
              if (!approval.options.length) approval = undefined;
            }
            const probe = textEl || msgEl.querySelector('button, a');
            const user = !approval && isUser(bubble || msgEl, probe);
            msgs.push({ role: user ? 'user' : 'assistant', text: textEl ? textEl.textContent.trim() : (approval ? approval.summary || '请求授权' : summaryText), html: textEl || !summaryHtml ? undefined : summaryHtml, time: ts.time || '', date: date || ts.date || '', epoch: ts.iso ? Date.parse(ts.iso) : undefined, attachments, approval });
          }
          return JSON.stringify({ messages: msgs });
        })()`,
      ),
    );
    let parsed: { messages?: Array<Omit<TranscriptMessage, 'id'> & { epoch?: number }> };
    try {
      parsed = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw);
    } catch {
      parsed = {};
    }
    const messages = (parsed.messages ?? []).map((m) => {
      const attachments = m.attachments.map((a) => ({ ...a, name: directLinks(a.name), href: a.href ? directLinks(a.href) : a.href }));
      const text = directLinks(m.text);
      // hark stamps every message with an ISO datetime: the real date even when the header only says "Yesterday".
      const html = m.html ? directLinks(m.html) : m.html;
      const epoch = typeof m.epoch === 'number' && Number.isFinite(m.epoch) ? m.epoch : undefined;
      const when = epoch !== undefined ? { date: fmtDate(new Date(epoch)), time: m.time || fmtClock(new Date(epoch)), ts: epoch } : parseDisplayTime(m.time || '', m.date || '');
      return { ...m, text, html, attachments, time: when.time, date: when.date, ts: when.ts, epoch: undefined, id: hashId(`${m.role}|${when.date}|${when.time}|${text}|${attachments.map((a) => a.name).join(',')}`) };
    });
    return { messages, hasMoreOlder: true };
  }

  async loadOlder(): Promise<void> {
    await this.browse.eval(this.tabId, `(() => { const all = [...document.querySelectorAll('._1rkfhlb2')]; if (!all.length) return 'none'; let s = all[0]; if (all.length > 1) { const r = all[0].getBoundingClientRect(); const el = document.elementFromPoint(Math.min(innerWidth - 5, r.left + r.width / 2), Math.min(innerHeight - 5, r.top + r.height / 2)); s = (el && el.closest('._1rkfhlb2')) || all[all.length - 1]; } s.scrollTop = 0; s.dispatchEvent(new Event('scroll', { bubbles: true })); return 'ok'; })()`);
    await sleep(2500);
  }

  async showsTask(task: Task): Promise<boolean> {
    const url = await this.url();
    if (task.url) return url === task.url;
    if (task.kind === 'main') return url === CHAT;
    if (!/\/project\//.test(url)) return false;
    return (await this.currentProjectName()) === task.name;
  }

  /**
   * hark attachments: document cards ("Open preview for X" opens a dialog with an authenticated /api/files/… link)
   * and summary cards (title + markdown preview; "Download" is GET /api/messages/<id>/pdf, which answers 422
   * when no PDF was generated — then the preview text is served as .md instead).
   */
  async downloadAttachment(task: Task, attachmentName: string): Promise<DownloadedFile> {
    await this.ensureReady();
    if (!(await this.showsTask(task))) await this.openTask(task);
    const fileName = attachmentName.replace(/[\\/:*?"<>|]+/g, '_');

    // Summary card?
    const summaryRaw = String(
      await this.browse.eval(
        this.tabId,
        `(() => { ${PICK_SCROLLER}
          const card = [...document.querySelectorAll('[data-testid="summary-card"], [data-artifact-card="true"]')].find((c) => (c.querySelector('p') ? c.querySelector('p').textContent.trim() : '') === ${JSON.stringify(attachmentName)} && (!s || s.contains(c)));
          if (!card) return '';
          const row = card.closest('[data-message-id]');
          const pv = card.querySelector('[data-testid="summary-preview"]');
          let text = '';
          if (pv) { const tmp = document.createElement('div'); tmp.innerHTML = pv.innerHTML.replace(/<\\/(td|th)>/gi, '\\t').replace(/<\\/(p|h[1-6]|li|pre|blockquote|tr|div)>/gi, '\\n').replace(/<br\\s*\\/?>/gi, '\\n'); text = tmp.textContent.replace(/\\n{3,}/g, '\\n\\n').trim(); }
          return JSON.stringify({ id: row ? row.getAttribute('data-message-id') : '', preview: text });
        })()`,
      ),
    ).trim();
    if (summaryRaw && summaryRaw.startsWith('{')) {
      const summary = JSON.parse(summaryRaw) as { id: string; preview: string };
      if (summary.id) {
        try {
          return await this.fetchThroughPage(`/api/messages/${summary.id}/pdf`, `${fileName}.pdf`);
        } catch (e) {
          if (!/HTTP 4\d\d/.test((e as Error).message)) throw e;
        }
      }
      // No PDF: serve the summary text itself as markdown.
      const name = `agent-bridge-${Date.now()}-${fileName}.md`;
      const path = join(tmpdir(), name);
      await writeFile(path, `# ${attachmentName}\n\n${summary.preview}\n`, 'utf8');
      return { path, fileName: `${fileName}.md`, size: statSync(path).size, mime: 'text/markdown; charset=utf-8' };
    }

    // Document card: "Open preview for X" -> dialog with the download link.
    // Leave no stale preview dialog behind.
    await this.browse.call('press', { tab: this.tabId, key: 'Escape' }).catch(() => {});
    await sleep(400);
    const opened = await this.browse.eval(
      this.tabId,
      `(() => { ${PICK_SCROLLER}
        const label = 'Open preview for ' + ${JSON.stringify(attachmentName)};
        const btn = [...s.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.textContent || '').trim() === label);
        if (!btn) return 'not-found';
        btn.scrollIntoView({ block: 'center' });
        btn.click();
        return 'clicked';
      })()`,
    );
    if (opened !== 'clicked') throw new Error(`hark: attachment "${attachmentName}" not found in the current transcript`);
    let href = '';
    for (let i = 0; i < 12 && !href; i++) {
      await sleep(500);
      href = String(
        await this.browse.eval(this.tabId, `(() => { const a = [...document.querySelectorAll('[role="dialog"] a[href], [aria-modal="true"] a[href]')].find(a => /\\/api\\/files\\//.test(a.href)); return a ? a.href : ''; })()`),
      );
    }
    if (!href) throw new Error('hark: download link did not appear in the preview dialog');
    // Close the dialog (Escape) before fetching so the page is left as it was.
    await this.browse.call('press', { tab: this.tabId, key: 'Escape' }).catch(() => {});
    return this.fetchThroughPage(href, fileName);
  }

  /** Fetch a same-origin URL with the page's session and hand the bytes to the hub through a relay temp file. */
  private async fetchThroughPage(href: string, fileName: string): Promise<DownloadedFile> {
    const r = await this.browse.execute(
      `const url = ${JSON.stringify(href)}; const name = 'agent-bridge-' + Date.now() + '-' + ${JSON.stringify(fileName)};
       // page.evaluate results are capped (~100k chars) and the sandbox has a 64 MB heap: fetch once into a
       // page-global buffer, then move it in 64 KB base64 chunks straight into a preallocated byte array.
       const res = await page.evaluate(async (u) => {
         const r = await fetch(u, { credentials: 'include' });
         const bytes = new Uint8Array(await r.arrayBuffer());
         window.__agentBridgeDl = bytes;
         return { status: r.status, ct: r.headers.get('content-type'), size: bytes.length };
       }, url);
       if (res.status !== 200) { await page.evaluate(() => { delete window.__agentBridgeDl; }); throw new Error('download HTTP ' + res.status); }
       const out = new Uint8Array(res.size); let pos = 0;
       for (let off = 0; off < res.size; off += 65535) {
         const c = await page.evaluate(([o, n]) => {
           const u = window.__agentBridgeDl.subarray(o, o + n); let s = '';
           for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
           return btoa(s);
         }, [off, 65535]);
         const bin = atob(c);
         for (let i = 0; i < bin.length; i++) out[pos++] = bin.charCodeAt(i);
       }
       await page.evaluate(() => { delete window.__agentBridgeDl; });
       files.write(name, out);
       return { path: files.path(name), size: out.length, mime: res.ct };`,
      this.tabId,
      180_000,
    );
    if (typeof r.path !== 'string') throw new Error(`hark: download failed: ${JSON.stringify(r).slice(0, 200)}`);
    return { path: r.path, fileName, size: Number(r.size ?? 0), mime: typeof r.mime === 'string' && r.mime ? r.mime : undefined };
  }

  async lastMessages(n: number): Promise<string[]> {
    const tail = String(await this.browse.eval(this.tabId, `(() => { ${TEXT_WALK} const cut = __raw.lastIndexOf('Message Hark'); const text = cut >= 0 ? __raw.slice(0, cut) : __raw; return text.slice(-${n * 400}); })()`));
    return [directLinks(cleanText(tail))];
  }

  // ---- helpers ----

  private async evalInt(expression: string): Promise<number> {
    return Number(await this.browse.eval(this.tabId, expression)) || 0;
  }
  private async composerRef(): Promise<string | null> {
    return refOf(await this.browse.snapshot(this.tabId), 'textbox', 'Message input');
  }

  /** Outline with the projects drawer open. Clicking "Projects" also navigates to the last project (side effect). */
  private async drawerOutline(): Promise<string> {
    // "Visible" = inside the viewport and not transparent/hidden (the drawer slides in with a transform, so
    // hidden items still have layout boxes).
    const visible = await this.browse.eval(
      this.tabId,
      `(() => {
        const b = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'New project');
        if (!b) return false;
        const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
        return !!(r.width && r.height && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && cs.visibility === 'visible' && cs.opacity !== '0' && cs.pointerEvents !== 'none');
      })()`,
    );
    let o = await this.browse.snapshot(this.tabId);
    if (visible === true && /- button "New project"/.test(o)) return o;
    const projects = refOf(o, 'button', 'Projects');
    if (!projects) throw new Error('hark: "Projects" button not found');
    await this.browse.click(this.tabId, projects);
    await sleep(3000);
    o = await this.browse.snapshot(this.tabId);
    if (!/- button "New project"/.test(o)) throw new Error('hark: projects drawer did not open');
    return o;
  }

  /** On a project page the project name is a visible non-button label in the header (drawer items are buttons). */
  private async currentProjectName(): Promise<string | null> {
    const name = await this.browse.eval(
      this.tabId,
      `(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          const t = n.nodeValue.trim();
          if (!t || t.length > 60) continue;
          if (!((/^[A-Za-z0-9_-]+\\/[A-Za-z0-9_.-]+$/.test(t) && !/hark\\.com/.test(t)) || /#\\d+$/.test(t) || (/^[^\\s，。？！,.;:：]+$/.test(t) && /[A-Za-z]{3,}-[A-Za-z]{3,}/.test(t)))) continue;
          const el = n.parentElement;
          if (!el || el.closest('button, a, [role=button]')) continue;
          const r = el.getBoundingClientRect();
          if (!(r.width && r.height)) continue;
          // Message texts live inside the transcript scroller (overflow auto/scroll); the header label does not.
          let anc = el, inScroller = false;
          for (let i = 0; i < 12 && anc && anc !== document.body; i++) { const oy = getComputedStyle(anc).overflowY; if (oy === 'auto' || oy === 'scroll') { inScroller = true; break; } anc = anc.parentElement; }
          if (inScroller) continue;
          return t;
        }
        return null;
      })()`,
    );
    return (name as string | null) ?? null;
  }

  private async url(): Promise<string> {
    return String(await this.browse.eval(this.tabId, 'location.href'));
  }

  /** Resolves true when pred() holds; throws on timeout unless `soft`, which resolves false instead. */
  private async waitFor(pred: () => Promise<boolean>, timeoutMs: number, what: string, soft = false): Promise<boolean> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        if (await pred()) return true;
      } catch {
        /* not yet */
      }
      await sleep(1500);
    }
    if (soft) return false;
    throw new Error(`hark: timed out waiting for ${what}`);
  }
}
