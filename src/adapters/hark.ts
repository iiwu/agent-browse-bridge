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
import { pages } from './pages.js';
import { cleanText, directLinks, fmtClock, fmtDate, hashId, parseDisplayTime, type Activity, type AdapterContext, type ApprovalRequest, type DownloadedFile, type PageState, type SiteAdapter, type SiteId, type Task, type Transcript, type TranscriptMessage } from './types.js';

const CHAT = 'https://hark.com/chat';
const MAIN: Task = { id: 'main', name: 'Main chat', kind: 'main', url: CHAT };

// Body text without <script>/<style>; yields a single spaced string in __raw.
/** Picks the transcript panel that is on screen (hark mounts recently opened projects side by side); leaves `s`. */
const PICK_SCROLLER = pages.raw('_shared/_pick_scroller');

const TEXT_WALK = pages.raw('_shared/_text_walk');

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

  /** In-page script from page/<family>/, placeholders bound to JS literals (see adapters/pages.ts). */
  private page(id: string, vars?: Record<string, unknown>): string { return pages.render(id, vars); }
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
        this.page('hark/activity'),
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
    const labels = JSON.parse(String(await this.browse.eval(this.tabId, this.page('hark/ask_labels', { messageId: messageId }))) || '[]') as string[];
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
          this.page('hark/ask_button', { messageId: messageId, want: want }),
        ),
      );
      if (!label) throw new Error(`hark: no button "${option}" on the request row`);
      ref = refOf(o, 'button', label) ?? (await (async () => { const o2 = await this.browse.snapshot(this.tabId, { within: 'body' }); return refOf(o2, 'button', label); })());
      if (!ref) {
        // Fallback: DOM click (React handles synthetic clicks on plain buttons).
        const clicked = String(await this.browse.eval(this.tabId, this.page('hark/ask_click', { messageId: messageId, want: want })));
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
          this.page('hark/signature', { PICK_SCROLLER: PICK_SCROLLER }),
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
          this.page('hark/last_row_id', { PICK_SCROLLER: PICK_SCROLLER }),
        )
        .catch(() => ''),
    );
  }

  async readTranscript(): Promise<Transcript> {
    const raw = String(
      await this.browse.eval(
        this.tabId,
        this.page('hark/read_transcript'),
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
        this.page('hark/open_preview', { PICK_SCROLLER: PICK_SCROLLER, attachmentName: attachmentName }),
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
      this.page('hark/download_hook', { PICK_SCROLLER: PICK_SCROLLER, attachmentName: attachmentName }),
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
    const tail = String(await this.browse.eval(this.tabId, this.page('hark/last_messages', { TEXT_WALK: TEXT_WALK, n_400: n * 400 })));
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
      this.page('hark/drawer_outline'),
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
      this.page('hark/project_name'),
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
