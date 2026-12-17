/**
 * muse.ai adapter.
 * Facts (verified 2026-12-07):
 *  - Needs `keepVisible` (SPA does not hydrate in hidden tabs).
 *  - Side chats live in a panel opened by the "Chats" button; list under `heading "Side chats"`.
 *  - Transcript: `[role=log]` textContent; user messages carry a "You:" label, assistant paragraphs have none.
 *  - innerText is 0 on this site; use textContent.
 */
import { refOf, sleep, tabHung, waitComposer } from '../browse.js';
import { RICH, cleanText, directLinks, hashId, parseDisplayTime, type Activity, type AdapterContext, type ApprovalRequest, type DownloadedFile, type PageState, type SiteAdapter, type SiteId, type Task, type Transcript, type TranscriptMessage } from './types.js';

const HOME = 'https://muse.ai/';

/**
 * muse offers "choices": quick-reply buttons at the end of an assistant message ("本地修 / 先放着"). They are plain
 * buttons (no test id, no aria-label) in a stretching column inside the agent bubble; picking one posts its label as
 * the user's message. Afterwards every button is disabled and the chosen one carries data-selected="true".
 * Inlined into page evals.
 */
const CHOICES = `
  const isChoice = (b) => b.tagName === 'BUTTON' && !b.getAttribute('aria-label') && /(^|\\s)rounded-10(\\s|$)/.test(b.className || '') && /(^|\\s)w-full(\\s|$)/.test(b.className || '') && /items-stretch/.test(b.parentElement ? b.parentElement.className : '');
  const choiceInfo = (group) => {
    const btns = [...group.querySelectorAll('button')].filter(isChoice);
    if (!btns.length) return null;
    const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
    const options = btns.map((b) => norm(b.textContent));
    const picked = btns.find((b) => b.getAttribute('data-selected') === 'true');
    const pending = !picked && btns.every((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    return { messageId: group.getAttribute('data-message-id') || '', options, selected: picked ? norm(picked.textContent) : undefined, pending };
  };
  // History-loaded bubbles carry a screen-reader copy ("Assistant message: <text>" in .sr-only) and may hold nothing
  // else: take the visible text, else that copy without its label.
  const textOf = (group) => {
    const w = document.createTreeWalker(group, NodeFilter.SHOW_TEXT);
    let vis = '';
    let sr = '';
    let n;
    while ((n = w.nextNode())) {
      const p = n.parentElement;
      if (!p) continue;
      // Delivery captions under a user bubble ("Still sending", "Sent", "Failed") are status, not message text.
      if (p.closest('.text-caption-1')) continue;
      if (p.closest('.sr-only')) sr += n.nodeValue; else vis += n.nodeValue;
    }
    const clean = (x) => x.replace(/\\s+/g, ' ').trim();
    return clean(vis) || clean(sr).replace(/(Assistant|User) message: /g, '');
  };
  const bubbleText = (group) => {
    const clone = group.cloneNode(true);
    for (const c of clone.querySelectorAll('[data-testid^="hatch-chat-file-card-"], button[aria-label], button')) c.remove();
    return textOf(clone);
  };
  const messageRows = () => {
    const log = document.querySelector('[role="log"]');
    const all = log ? [...log.children] : [];
    const hasRoles = all.some((k) => k.getAttribute('data-message-role') === 'user' || k.getAttribute('data-message-role') === 'assistant');
    return all.filter((k) => {
      if (/text-center/.test(k.className || '')) return false;
      const tid = k.getAttribute('data-testid') || '';
      if (tid === 'hatch-chat-typing-indicator' || tid === 'chat-pagination-spinner-slot') return false;
      const r = k.getAttribute('data-message-role');
      return hasRoles ? (r === 'user' || r === 'assistant') : true;
    });
  };
  const lastBubble = () => {
    const kids = messageRows();
    return kids[kids.length - 1] || null;
  };
  const openChoice = () => {
    const last = lastBubble();
    const info = last && last.getAttribute('data-message-role') === 'assistant' ? choiceInfo(last) : null;
    if (!info || !info.pending) return null;
    return { messageId: info.messageId, summary: bubbleText(last).slice(0, 1500), options: info.options, kind: 'choice', yesOption: info.options[0], noOption: info.options[info.options.length - 1] };
  };`;

/**
 * Injected into the page's main world (through a <script> element). When an element #ab-dl[data-state=armed]
 * exists, the next anchor download (blob:/data: URL or [download]) is swallowed instead: its bytes are written
 * base64-chunked as <i data-o="offset">children of that element, which the isolated world polls. Downloads the
 * user triggers by hand are untouched because the element only exists while we click Download ourselves.
 */
const DOWNLOAD_HOOK = `(() => {
  if (window.__abDlHook2) return;
  window.__abDlHook2 = true;
  const CH = 0xc000;
  const blobs = window.__abBlobs || new Map();
  window.__abBlobs = blobs;
  const oCreate = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (b) => { const u = oCreate(b); blobs.set(u, b); return u; };
  const wants = (a) => a instanceof HTMLAnchorElement && (!!a.download || /^blob:|^data:/.test(a.href));
  const grab = async (a, el) => {
    const name = a.download || (a.href || '').split('/').pop() || 'file';
    try {
      let blob = blobs.get(a.href);
      if (!blob) { const r = await fetch(a.href); blob = await r.blob(); }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      el.setAttribute('data-name', name);
      el.setAttribute('data-size', String(bytes.length));
      el.setAttribute('data-type', blob.type || '');
      el.setAttribute('data-state', 'streaming');
      for (let o = 0; o < bytes.length; o += CH) {
        let s = '';
        const end = Math.min(o + CH, bytes.length);
        for (let i = o; i < end; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 0x8000, end)));
        const c = document.createElement('i');
        c.setAttribute('data-o', String(o));
        c.textContent = btoa(s);
        el.appendChild(c);
      }
      el.setAttribute('data-state', 'done');
    } catch (e) {
      el.setAttribute('data-error', String(e));
      el.setAttribute('data-state', 'error');
    }
  };
  const take = () => {
    const el = document.getElementById('ab-dl');
    if (!el || el.getAttribute('data-state') !== 'armed') return null;
    return el;
  };
  const oClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    const el = wants(this) ? take() : null;
    if (el) { grab(this, el); return undefined; }
    return oClick.call(this);
  };
  const oDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (ev) {
    const el = ev && ev.type === 'click' && wants(this) ? take() : null;
    if (el) { grab(this, el); return true; }
    return oDispatch.call(this, ev);
  };
})();`;

export class MuseAdapter implements SiteAdapter {
  readonly site: SiteId;
  readonly tabId: string;
  /** Browser id this instance drives (undefined = the relay's default browser). */
  get browser(): string | undefined { return this.ctx.browser; }

  constructor(private readonly ctx: AdapterContext, tabId = 'muse', site: SiteId = 'muse') {
    this.tabId = tabId;
    this.site = site;
  }

  private get browse() {
    return this.ctx.browse;
  }

  private get tabOpts() { return { id: this.tabId, url: HOME, browser: this.ctx.browser, keepVisible: true, keepOpen: true, group: this.ctx.group  }; }

  private static readonly PROBE = `document.readyState + '|' + !!document.querySelector('[role="textbox"], textarea, [contenteditable="true"]')`;

  async ensureReady(): Promise<void> {
    // `tabs new` with the same id re-opens the tab if the user closed it; otherwise it is a no-op.
    await this.browse.ensureTab(this.tabOpts);
    if (!(await waitComposer(this.browse, this.tabId, MuseAdapter.PROBE))) {
      // A thread that is archived (or otherwise read-only) renders without a composer, and a reload cannot fix that:
      // go back to Main chat so the next action has a usable page.
      if (/\/thread\//.test(await this.url())) {
        await this.browse.navigate(this.tabId, HOME);
        await this.waitComposer();
        return;
      }
      try {
        await this.browse.reload(this.tabId);
        if (!(await waitComposer(this.browse, this.tabId, MuseAdapter.PROBE, 30_000))) throw new Error('muse: composer not found after reload');
      } catch (e) {
        // Page not answering at all (renderer hung): a reload cannot get through, reopen the tab instead.
        if (!tabHung(e)) throw e;
        await this.browse.reopen(this.tabOpts);
        await waitComposer(this.browse, this.tabId, MuseAdapter.PROBE, 30_000);
      }
    }
  }

  /** muse only shows a typing indicator (plus a Stop button) while the agent works; tool calls appear as cards later. */
  async activity(): Promise<Activity> {
    const raw = String(
      await this.browse.eval(
        this.tabId,
        `(() => {
          ${CHOICES}
          const typing = !!document.querySelector('[data-testid="hatch-chat-typing-indicator"]');
          const stop = [...document.querySelectorAll('button')].some((b) => /^(stop|cancel)/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
          const st = [...document.querySelectorAll('[role="status"]')].filter((e) => e.getAttribute('data-hatch-connection-status-announcer') !== 'true').map((e) => e.textContent.replace(/\\s+/g, ' ').trim()).filter((t) => t && !/^loading (side chats|options|attachment|formatted message)/i.test(t));
          let blocked = '';
          const ta = document.querySelector('textarea[aria-label="Message"]');
          if (ta) {
            const r = ta.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (top && top !== ta && !ta.contains(top) && !top.contains(ta)) {
              const card = top.closest('[role="dialog"], [aria-modal="true"], [data-testid="hatch-typing-indicator"]') || top;
              const t = (card.textContent || '').replace(/\\s+/g, ' ').trim();
              if (/limit|upgrade|reset|quota|credit|out of|insufficient/i.test(t)) blocked = t.slice(0, 200);
            }
          }
          const choosing = !typing && !stop && !!openChoice();
          return JSON.stringify({ text: typing ? '正在输入' : choosing ? '等待你的选择' : (st.pop() || ''), busy: typing || stop, blocked, awaiting: choosing ? 'choice' : '' });
        })()`,
      ),
    );
    try {
      const a = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw);
      return { text: String(a.text || ''), busy: !!a.busy, blocked: a.blocked ? String(a.blocked) : undefined, awaiting: a.awaiting === 'choice' || a.awaiting === 'approval' ? a.awaiting : undefined };
    } catch {
      return { text: '', busy: false };
    }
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
    if (/\/thread\//.test(url)) {
      const name = await this.currentThreadName();
      return { id: name ?? url, name: name ?? url, kind: 'side', url };
    }
    return { id: 'main', name: 'Main chat', kind: 'main', url: HOME };
  }

  /** Thread name -> URL, remembered from the last time it was opened (rows carry no link). */
  private readonly threadUrls = new Map<string, string>();
  /** Ordinals belong only to duplicate labels generated by the latest confirmed list. */
  private readonly ordinals = new Map<string, { base: string; index: number }>();
  /** data-message-id of the newest user bubble before our last send or choice click: the reply we wait for follows the next user bubble after it. */
  private baseline: string = '';

  async listTasks(): Promise<Task[]> {
    // Listing also works on a read-only thread. Its missing composer must not trigger a reload or navigation.
    await this.browse.ensureTab(this.tabOpts);
    await this.panelOutline();
    const raw = String(await this.browse.eval(this.tabId, `(() => {
      const panel = document.querySelector('[data-testid="hatch-side-chats-panel-content"]') || document;
      const rows = [...panel.querySelectorAll('[data-testid="hatch-thread-row"]')].map(r => ({
        title: (r.querySelector('[title]')?.getAttribute('title') || '').trim(),
        active: r.getAttribute('aria-current') === 'page'
      }));
      const empty = [...panel.querySelectorAll('[data-slot="null-state"] h3, [data-slot="null-state"] [role="heading"]')]
        .some(h => h.textContent.trim() === 'Start a side chat');
      const filtered = !!panel.querySelector('input[type="search"]')?.value.trim();
      return JSON.stringify({ url: location.href, rows, empty, filtered });
    })()`));
    const { rows, url: curUrl, empty, filtered } = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw) as {
      url: string; rows: { title: string; active: boolean }[]; empty: boolean; filtered: boolean;
    };
    // Only a confirmed empty state clears old tasks. On incomplete reads Sessions serves its cache with a warning.
    if (filtered) throw new Error('Muse 侧栏正在搜索，请清空站点的搜索框后刷新');
    if (!empty && !rows.some(r => r.title && r.title !== 'Main chat')) throw new Error('Muse 侧栏尚未加载完成，请稍后刷新');
    const names = rows.map((r) => r.title);
    const tasks: Task[] = [{ id: 'main', name: 'Main chat', kind: 'main', url: HOME }];
    // Two side chats may share a name. The hub addresses tasks by name, so later rows get an ordinal label
    // ("Name #N"), never the row's time caption (that changes daily and would break bindings). The map records the
    // row each label referred to at listing time; page lookups use it (and URL/active-row checks for row actions)
    // rather than treating every " #N" suffix as an ordinal -- a real chat may be named "Foo #2" literally.
    this.ordinals.clear();
    const used = new Set<string>();
    const literal = new Set(names.filter((n) => !!n && n !== 'Main chat'));
    const seen = new Map<string, number>();
    const entries: Array<{ title: string; idx: number; task: Task }> = [];
    for (const n of names) {
      if (!n || n === 'Main chat') continue;
      const idx = seen.get(n) ?? 0;
      seen.set(n, idx + 1);
      let name = n;
      let ordinal = false;
      if (idx > 0) {
        let k = idx + 1;
        while (used.has(`${n} #${k}`) || literal.has(`${n} #${k}`)) k++;
        name = `${n} #${k}`;
        ordinal = true;
      }
      if (used.has(name)) continue;
      used.add(name);
      if (ordinal) this.ordinals.set(name, { base: n, index: idx });
      const task: Task = { id: name, name, kind: 'side', url: this.threadUrls.get(name) ?? (idx === 0 ? this.threadUrls.get(n) : undefined) };
      tasks.push(task);
      entries.push({ title: n, idx, task });
    }
    // Reconcile duplicate names with the URL of the row the page marks as active: the sidebar order changes with
    // activity, and renaming one duplicate to the other's name makes the labels collide. The active row is the one
    // fact the DOM gives us; the remaining known URLs then belong to the other same-named rows.
    const groups = new Map<string, Array<{ title: string; idx: number; task: Task }>>();
    for (const e of entries) { const g = groups.get(e.title); if (g) g.push(e); else groups.set(e.title, [e]); }
    for (const [base, group] of groups) {
      if (group.length < 2) continue;
      const pool: string[] = [];
      for (const e of group) { const u = this.threadUrls.get(e.task.name); if (u && !pool.includes(u)) pool.push(u); }
      const activeIdx = rows.filter((r) => r.title === base).findIndex((r) => r.active);
      if (activeIdx < 0 || !/\/thread\//.test(curUrl)) continue;
      const target = group.find((e) => e.idx === activeIdx);
      if (!target) continue;
      target.task.url = curUrl;
      const rest = pool.filter((u) => u !== curUrl);
      for (const e of group) {
        if (e === target) continue;
        e.task.url = rest.shift();
      }
      for (const e of group) { if (e.task.url) this.threadUrls.set(e.task.name, e.task.url); else this.threadUrls.delete(e.task.name); }
    }
    if (empty && tasks.length === 1) this.threadUrls.clear();
    return tasks;
  }

  async openTask(task: Task): Promise<void> {
    await this.ensureReady();
    if (task.kind === 'main') {
      if ((await this.url()) !== HOME) await this.browse.navigate(this.tabId, HOME);
      await this.waitComposer();
      return;
    }
    if (task.url) {
      // Known thread: go there directly (or stay), never through the panel.
      if (task.url !== (await this.url())) await this.browse.navigate(this.tabId, task.url);
      await this.waitComposer();
      // Do not wait for the transcript here: a slow/empty hydration used to trigger a full page reload (up to 26s),
      // holding the per-site lock and making rapid task switches queue behind it. The console reads as soon as open returns.
      this.threadUrls.set(task.name, task.url);
      return;
    }
    const o = await this.panelOutline();
    // Button names can carry a trailing status ("o3ku/SongBird Unread updates"): accept exact name or name + space.
    const ref = this.sideChatRef(o, task.name);
    if (!ref) throw new Error(`muse: side chat "${task.name}" not found`);
    // The panel's own content wrapper overlaps the lower part of each row, so a trusted click on the ref is refused as
    // "covered"; open the row with a full pointer sequence dispatched at its top edge instead (same as the row menu).
    const opened = String(await this.browse.eval(this.tabId, `(() => {
      const { base, index } = ${JSON.stringify(this.nameParts(task.name))};
      const title = (r) => { const t = r.querySelector('[title]'); return t ? (t.getAttribute('title') || '').trim() : ''; };
      const rows = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => title(r) === base);
      const r = rows[index] || rows[0]; if (!r) return 'none';
      r.scrollIntoView({ block: 'nearest' }); const b = r.getBoundingClientRect();
      const x = b.left + 30, y = b.top + 2;
      const o = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      r.dispatchEvent(new PointerEvent('pointerdown', o)); r.dispatchEvent(new MouseEvent('mousedown', o));
      const u = { ...o, buttons: 0 }; r.dispatchEvent(new PointerEvent('pointerup', u)); r.dispatchEvent(new MouseEvent('mouseup', u)); r.dispatchEvent(new MouseEvent('click', u));
      return 'ok';
    })()`));
    if (opened !== 'ok') throw new Error(`muse: side chat "${task.name}" not found`);
    void ref;
    await this.waitFor(async () => /\/thread\//.test(await this.url()), 15_000);
    task.url = await this.url();
    this.threadUrls.set(task.name, task.url);
    await this.waitComposer();
  }


  async send(text: string): Promise<void> {
    const act = await this.activity().catch(() => ({ text: '', busy: false } as Activity));
    if (act.blocked) throw new Error(`muse: 无法发送——${act.blocked}`);
    if (!text.trim()) {
      // Attachments only: muse shows a "Send" button once the composer has content.
      this.baseline = await this.lastUserId();
      const clicked = String(await this.evalJson<string>(`(() => { const b = document.querySelector('button[aria-label="Send"]'); if (!b || b.disabled) return 'no-send'; b.click(); return 'ok'; })()`));
      if (clicked !== 'ok') throw new Error('muse: "Send" button not available');
      await sleep(1500);
      return;
    }
    await this.waitComposer();
    const before = await this.signature();
    this.baseline = await this.lastUserId();
    for (let attempt = 0; attempt < 2; attempt++) {
      const o = await this.browse.snapshot(this.tabId);
      const ref = refOf(o, 'textbox', 'Message');
      if (!ref) throw new Error('muse: composer textbox "Message" not found');
      await this.browse.fillSubmit(this.tabId, ref, text, true);
      // Confirm the page took it (see hark).
      if (await this.waitFor(async () => (await this.signature()) !== before && (await this.readState(text)).sawUser, 8_000, true)) return;
      await sleep(1000);
      // A second fill would post the text a second time. Only retry when the page really lacks it (a read that timed
      // out behind another tab's call must not cost the user a duplicate).
      if (await this.readState(text).then((r) => r.sawUser, () => true)) return;
    }
    throw new Error(`muse: the page did not accept the message: ${text.slice(0, 60)}`);
  }

  async readState(userText: string): Promise<PageState> {
    // Only counts and the text after the user's message leave the page (see hark). The message is looked for among the
    // user bubbles after our baseline (the newest user bubble before we sent), so an earlier message with the same
    // words -- or a chosen option whose label was typed before -- cannot be mistaken for it.
    const js = `(() => {
      ${CHOICES}
      // Only rendered message rows: date/time separators (text-center), the typing indicator and non-message slots
      // (e.g. the pagination error box) carry no role and must not leak into the reply.
      const kids = messageRows();
      // Attachment names only exist as aria-labels on the user's upload cards: add them to that bubble's text (the
      // hover-rail buttons (React / Reply / ...) also carry aria-labels; those must not leak into the reply).
      const parts = kids.map((k) => { const t = textOf(k); const cards = k.getAttribute('data-message-role') === 'user' ? [...k.querySelectorAll('button[aria-label][class*="hatch-chat-groupable-bubble"]')] : []; const labels = cards.map((x) => x.getAttribute('aria-label') || '').filter(Boolean).join(' '); return labels ? t + ' ' + labels : t; });
      const raw = parts.join(' ');
      const tokens = ${JSON.stringify(userText)}.replace(/\\s+/g, ' ').trim().split(' ');
      const isUser = (k) => k.getAttribute('data-message-role') === 'user' || /(^|\\s)You:/.test(k.textContent || '');
      let start = 0;
      const base = ${JSON.stringify(this.baseline)};
      if (base) { const bi = kids.findIndex((k) => k.getAttribute('data-message-id') === base); start = bi >= 0 ? bi + 1 : 0; }
      let sawUser = false;
      let after = '';
      for (let i = kids.length - 1; i >= start; i--) {
        if (!isUser(kids[i])) continue;
        let pos = 0;
        let end = tokens.every((t) => !t) ? 0 : -1;
        for (const tk of tokens) {
          if (!tk) continue;
          const at = parts[i].indexOf(tk, pos);
          if (at < 0) { end = -1; break; }
          pos = at + tk.length;
          end = pos;
        }
        if (end < 0) continue;
        sawUser = true;
        // The reply is what the agent wrote after this user message; the user bubble's own tail (attachment labels)
        // and any later user message are not a reply.
        const rest = [];
        for (let j = i + 1; j < kids.length && !isUser(kids[j]); j++) rest.push(parts[j]);
        after = rest.filter((x) => x && x.trim()).join(' ');
        break;
      }
      const stop = [...document.querySelectorAll('button')].some(b => /^(stop|cancel|stop generating|stop response|stop streaming)\\b/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
      const typing = !!document.querySelector('[data-testid="hatch-chat-typing-indicator"]');
      // The connection announcer is a persistent screen-reader status ("MaoMao is idle"): never a sign of generation.
      const stEls = [...document.querySelectorAll('[role=status]')].filter((s) => s.getAttribute('data-hatch-connection-status-announcer') !== 'true');
      const statuses = stEls.map(s => (s.textContent || '').trim()).filter(t => t && !/^loading (side chats|options|attachment|formatted message)/i.test(t));
      // Choices render a moment after the text ("Loading options"): that is still the reply being written.
      const loadingOptions = stEls.some((s) => /^loading options/i.test((s.textContent || '').trim()));
      const approval = stop || typing || loadingOptions ? null : openChoice();
      return JSON.stringify({ url: location.href, len: raw.length, sawUser, after, stop, typing, statuses, approval });
    })()`;
    const r = JSON.parse((await this.evalJson<string>(js)) as string) as { url: string; len: number; sawUser: boolean; after: string; stop: boolean; typing?: boolean; statuses: string[]; approval?: ApprovalRequest };
    return {
      url: r.url,
      sawUser: r.sawUser,
      len: r.len + (r.stop ? 1 : 0) + r.statuses.length,
      afterUser: directLinks(r.after.replace(/\s+/g, ' ').trim()),
      busy: r.stop || !!r.typing || r.statuses.length > 0,
      approval: r.approval && r.approval.messageId ? r.approval : undefined,
    };
  }

  async signature(): Promise<string> {
    return String(
      await this.browse
        .eval(
          this.tabId,
          `(() => { const log = document.querySelector('[role=log]'); if (!log) return ''; const all = [...log.children]; const hasRoles = all.some((k) => k.getAttribute('data-message-role') === 'user' || k.getAttribute('data-message-role') === 'assistant'); const rows = all.filter((k) => { if (/text-center/.test(k.className || '')) return false; const tid = k.getAttribute('data-testid') || ''; if (tid === 'hatch-chat-typing-indicator' || tid === 'chat-pagination-spinner-slot') return false; const r = k.getAttribute('data-message-role'); return hasRoles ? (r === 'user' || r === 'assistant') : true; }); const h = (str) => { let x = 2166136261; for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; } return x.toString(36); }; const tail = rows.slice(-3).map((r) => (r.textContent || '').replace(/\\s+/g, ' ').trim()).join(String.fromCharCode(1)); const last = rows[rows.length - 1]; return rows.length + '|' + h(tail) + '|' + (last ? (last.getAttribute('data-message-id') || '') : ''); })()`,
        )
        .catch(() => ''),
    );
  }

  async readTranscript(): Promise<Transcript> {
    const raw = String(
      await this.browse.eval(
        this.tabId,
        `(() => {
          ${CHOICES}
          ${RICH}
          const log = document.querySelector('[role=log]');
          if (!log) return JSON.stringify({ messages: [], error: 'transcript not found' });
          const ACTIONS = new Set(['React', 'Reply', 'More options', 'Copy response', 'Copy', 'Edit', 'Retry', 'Stop generating', 'Stop']);
          const __all = [...log.children];
          const __hasRoles = __all.some((k) => k.getAttribute('data-message-role') === 'user' || k.getAttribute('data-message-role') === 'assistant');
          let time = ''; const msgs = [];
          for (const el of __all) {
            if (/text-center/.test(el.className || '')) { time = (el.textContent || '').replace(/\\s+/g, ' ').trim(); continue; }
            // The typing indicator is a transient child of the log, not a message.
            if (el.getAttribute('data-testid') === 'hatch-chat-typing-indicator') continue;
            // Non-message slots (e.g. the pagination error box) carry no role once roles are in use.
            if (__hasRoles && el.getAttribute('data-message-role') !== 'user' && el.getAttribute('data-message-role') !== 'assistant') continue;
            // Role comes from the message group's data-message-role; older layouts only had a "You:" label on user bubbles.
            const user = el.getAttribute('data-message-role') ? el.getAttribute('data-message-role') === 'user' : /(^|\s)You:/.test(el.textContent || '');
            // Message text without the file cards (their name/preview text is not part of the message).
            const clone = el.cloneNode(true);
            for (const c of clone.querySelectorAll('[data-testid^="hatch-chat-file-card-"], button[aria-label], button')) c.remove();
            let text = textOf(clone).replace(/^You:\\s*/, '');
            // Rendered markdown (assistant replies): keep it as sanitized HTML so the console shows the formatting;
            // the plain-text copy then keeps paragraph and list breaks instead of one run-on line.
            let html = '';
            if (!user) { const root = richRoot(el.querySelector('[class*="hatch-chat-groupable-bubble"]')); if (root) { const tmp = document.createElement('div'); tmp.innerHTML = root.innerHTML; html = sanitize(tmp); text = htmlToText(html); } }
            // Choices the agent offered at the end of this reply: still open, or already answered (selected).
            const info = el.getAttribute('data-message-role') === 'assistant' ? choiceInfo(el) : null;
            const approval = info && info.messageId ? { messageId: info.messageId, summary: text.slice(0, 1500), options: info.options, selected: info.selected, kind: 'choice', yesOption: info.options[0], noOption: info.options[info.options.length - 1] } : undefined;
            const attachments = [];
            const seen = new Set();
            const push = (a) => { if (a.name && !seen.has(a.name)) { seen.add(a.name); attachments.push(a); } };
            for (const a of el.querySelectorAll('a[href]')) { const h = a.getAttribute('href') || ''; if (/^https?:/.test(h)) push({ name: (a.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80) || h, kind: 'link', href: h }); }
            // Agent file cards: [data-testid^=hatch-chat-file-card-<hex path>], name in a [title] span.
            for (const c of el.querySelectorAll('[data-testid^="hatch-chat-file-card-"]')) { const t = c.querySelector('[title]'); push({ name: t ? t.getAttribute('title') : (c.textContent || '').trim().slice(-40), kind: 'card' }); }
            // User upload cards: button[aria-label="<name>, <kind>"].
            for (const b of el.querySelectorAll('button[aria-label]')) { const al = b.getAttribute('aria-label') || ''; const m = /^(.+),\\s*\\S+$/.exec(al); if (m && /hatch-chat-groupable-bubble/.test(b.className || '')) push({ name: m[1].trim(), kind: 'card' }); }
            for (const img of el.querySelectorAll('img[src^="http"]')) push({ name: img.getAttribute('alt') || 'image', kind: 'image', href: img.getAttribute('src') });
            msgs.push({ role: user ? 'user' : 'assistant', text, html, time, date: '', attachments, approval });
          }
          return JSON.stringify({ messages: msgs });
        })()`,
      ),
    );
    let parsed: { messages?: Array<Omit<TranscriptMessage, 'id'>> };
    try {
      parsed = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw);
    } catch {
      parsed = {};
    }
    const messages = (parsed.messages ?? []).map((m) => {
      const attachments = m.attachments.map((a) => ({ ...a, name: directLinks(a.name), href: a.href ? directLinks(a.href) : a.href }));
      const text = directLinks(m.text);
      const html = m.html ? directLinks(m.html) : m.html;
      // The separators read "7:38 AM" today and "Dec 11, 9:32 PM" later: resolve both to date + time + ts, so ids and
      // the console's day headers stay the same however the page happens to print them.
      const when = parseDisplayTime(m.time || '');
      return { ...m, text, html, attachments, time: when.time, date: when.date, ts: when.ts, id: hashId(`${m.role}|${when.date}|${when.time}|${text}|${attachments.map((a) => a.name).join(',')}`) };
    });
    return { messages, hasMoreOlder: true };
  }

  async loadOlder(): Promise<void> {
    await this.browse.eval(
      this.tabId,
      `(() => { const log = document.querySelector('[role=log]'); if (!log) return 'none'; let s = log; while (s && s !== document.body) { const oy = getComputedStyle(s).overflowY; if ((oy === 'auto' || oy === 'scroll') && s.scrollHeight > s.clientHeight) break; s = s.parentElement; } s = s && s !== document.body ? s : log; s.scrollTop = 0; s.dispatchEvent(new Event('scroll', { bubbles: true })); return 'ok'; })()`,
    );
    await sleep(2500);
  }

  async showsTask(task: Task): Promise<boolean> {
    const url = await this.url();
    if (task.url) return url === task.url;
    return task.kind === 'main' ? url === HOME : /\/thread\//.test(url);
  }

  /**
   * muse file cards open an in-page file editor whose Download action is a blob: anchor click performed in the
   * page's main world (no HTTP request to replay). A hook injected into the main world captures the blob of the
   * next armed anchor download and streams it base64-chunked through postMessage to this world, which hands
   * the chunks to the relay sandbox and writes the file.
   */
  async downloadAttachment(task: Task, attachmentName: string): Promise<DownloadedFile> {
    await this.ensureReady();
    if (!(await this.showsTask(task))) await this.openTask(task);
    const fileName = attachmentName.replace(/[\\/:*?"<>|]+/g, '_');
    // Phase 1 (sandbox): install the main-world hook, open the card's file editor.
    await this.browse.execute(
      `const hook = ${JSON.stringify(DOWNLOAD_HOOK)}; const name = ${JSON.stringify(attachmentName)};
       await page.evaluate((src) => {
         const s = document.createElement('script');
         s.textContent = src;
         document.documentElement.appendChild(s);
         s.remove();
       }, hook);
       const hex = [...name].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
       const opened = await page.evaluate(async (a) => {
         const nm = a.name;
         const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
         const log = document.querySelector('[role=log]');
         const inLog = (el) => !!el && (!log || log.contains(el));
         let card = null;
         for (const t of document.querySelectorAll('[title]')) {
           if (t.getAttribute('title') !== nm) continue;
           const c = t.closest('[data-testid^="hatch-chat-file-card-"], button[aria-label]');
           if (inLog(c)) { card = c; break; }
         }
         if (!card) {
           card = [...document.querySelectorAll('button[aria-label]')].find((b) => (b.getAttribute('aria-label') || '').split(',')[0].trim() === nm && inLog(b)) || null;
         }
         if (!card) {
           const c = document.querySelector('[data-testid$="' + a.hex + '"]');
           if (inLog(c)) card = c;
         }
         if (!card) return 'not-found';
         card.scrollIntoView({ block: 'center' });
         card.click();
         for (let i = 0; i < 15; i++) {
           await sleepMs(300);
           if (document.querySelector('[data-testid="hatch-file-editor-more-actions"]')) return 'ok';
         }
         return 'no-editor';
       }, { name, hex });
       if (opened !== 'ok') throw new Error(opened === 'not-found' ? 'muse: file card "' + name + '" not found in the current transcript' : 'muse: file editor did not open');
       return { opened };`,
      this.tabId,
      60_000,
    );
    // Phase 2: the editor's "More actions" trigger is a Radix menu (opens on pointerdown) -> a real click.
    const o = await this.browse.snapshot(this.tabId);
    const more = refOf(o, 'button', 'More actions');
    if (!more) throw new Error('muse: file editor "More actions" not found');
    await this.browse.click(this.tabId, more);
    // Phase 3 (sandbox): arm the capture element, click Download, poll the streamed chunks, close the editor.
    const r = await this.browse.execute(
      `const outName = ${JSON.stringify(fileName)};
       const armed = await page.evaluate(async () => {
         const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
         let item = null;
         for (let i = 0; i < 15 && !item; i++) {
           item = document.querySelector('[data-testid="hatch-file-editor-download"]');
           if (!item) await sleepMs(200);
         }
         if (!item) return 'no-download-item';
         const old = document.getElementById('ab-dl');
         if (old) old.remove();
         const el = document.createElement('div');
         el.id = 'ab-dl';
         el.style.display = 'none';
         el.setAttribute('data-state', 'armed');
         document.documentElement.appendChild(el);
         item.click();
         return 'ok';
       });
       if (armed !== 'ok') throw new Error('muse: file editor download action unavailable (' + armed + ')');
       let st = null;
       const t0 = Date.now();
       for (let i = 0; i < 1500 && Date.now() - t0 < 90000; i++) {
         st = await page.evaluate(() => {
           const el = document.getElementById('ab-dl');
           if (!el) return null;
           return { state: el.getAttribute('data-state'), n: el.querySelectorAll('i').length, size: Number(el.getAttribute('data-size') || 0), error: el.getAttribute('data-error'), name: el.getAttribute('data-name') || '', type: el.getAttribute('data-type') || '' };
         });
         if (!st || st.state === 'done' || st.state === 'error') break;
         await page.waitForTimeout(200);
       }
       await page.evaluate(() => {
         const c = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.textContent || '').trim() === 'Close');
         if (c) c.click();
       });
       if (!st || st.state !== 'done') throw new Error('muse: download capture failed: ' + (st ? (st.error || st.state || 'timeout') : 'no capture element'));
       const out = new Uint8Array(st.size);
       let pos = 0;
       for (let i = 0; i < st.n; i++) {
         const c = await page.evaluate((i) => {
           const el = document.getElementById('ab-dl');
           const node = el.querySelectorAll('i')[i];
           return node ? { o: Number(node.getAttribute('data-o')), b64: node.textContent } : null;
         }, i);
         if (!c) throw new Error('muse: chunk ' + i + ' missing');
         const bin = atob(c.b64);
         if (pos !== c.o) throw new Error('muse: chunk order mismatch at ' + pos + ' (expected ' + c.o + ')');
         for (let j = 0; j < bin.length; j++) out[pos++] = bin.charCodeAt(j);
       }
       await page.evaluate(() => { const el = document.getElementById('ab-dl'); if (el) el.remove(); });
       if (pos !== st.size) throw new Error('muse: short capture (' + pos + '/' + st.size + ' bytes)');
       const fname = 'agent-bridge-' + Date.now() + '-' + outName;
       files.write(fname, out);
       return { path: files.path(fname), size: out.length, mime: st.type, name: st.name || outName };`,
      this.tabId,
      180_000,
    );
    if (typeof r.path !== 'string') throw new Error(`muse: download failed: ${JSON.stringify(r).slice(0, 200)}`);
    return { path: r.path, fileName, size: Number(r.size ?? 0), mime: typeof r.mime === 'string' && r.mime ? r.mime : undefined };
  }

  /** Pending muse attachments render with a "Remove attachment" button each. */
  async uploadFiles(task: Task, paths: string[]): Promise<void> {
    await this.ensureReady();
    if (!(await this.showsTask(task))) await this.openTask(task);
    const count = () => this.evalJson<number>(`[...document.querySelectorAll('button[aria-label="Remove attachment"]')].length`);
    const before = Number(await count()) || 0;
    await this.browse.upload(this.tabId, paths, 'input[type=file]');
    await this.waitFor(async () => (Number(await count()) || 0) >= before + paths.length, 30_000);
  }

  /**
   * Pick one of the choices an assistant message offers. muse posts the label as the user's own message, so the caller
   * waits for the reply that follows it: the label is returned as that marker.
   */
  /**
   * Row menu of a side chat in the side-chats panel: Pin / Rename / Archive / Delete (Restore from archive on an
   * archived row). The menu is a Radix context menu: a synthetic contextmenu event does not open it reliably, the
   * ContextMenu key on the focused row does. Rename is an inline input (hatch-thread-rename-input) + Enter; Archive
   * is immediate (no confirmation, "Successfully archived"); Delete asks "Delete side chat?" with Cancel / Delete.
   */
  private async openRowMenu(task: Task): Promise<void> {
    await this.ensureReady();
    if (task.kind === 'side') await this.prepareRowTarget(task);
    await this.panelOutline();
    // Rows exist twice: in the nav rail (under the opened panel) and inside the panel; the panel's copy is the one
    // that is on top. Pick a row that is both the wanted chat and not covered. For duplicate names the active row
    // (aria-current, after navigating to the thread URL) is authoritative; the recorded row index is a fallback.
    const parts = this.nameParts(task.name);
    const marked = String(await this.browse.eval(this.tabId, `(() => {
      const { base, index, ordinal } = ${JSON.stringify(parts)};
      const title = (r) => { const t = r.querySelector('[title]'); return t ? (t.getAttribute('title') || '').trim() : ''; };
      const visible = (r) => { r.scrollIntoView({ block: 'nearest' }); const b = r.getBoundingClientRect(); if (!b.width || !b.height) return false; const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!top && (top === r || r.contains(top) || top.contains(r)); };
      const panel = document.querySelector('[data-testid="hatch-side-chats-panel-content"]');
      const scoped = panel ? [...panel.querySelectorAll('[data-testid="hatch-thread-row"]')] : [];
      const rows = [...scoped, ...[...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => !scoped.includes(r))];
      const nth = rows.filter((r) => title(r) === base);
      const active = rows.find((r) => r.getAttribute('aria-current') === 'page' && title(r) === base);
      let row = null;
      if (!ordinal) row = nth[0] || rows.find((r) => title(r) === base) || null;
      else if (active) row = active;
      else if (nth.length === 1) row = nth[0];
      else return 'ambiguous';
      if (row && !visible(row)) row = nth.find(visible) || row;
      if (!row && !ordinal) { const m = /^(.*) #\\d+$/.exec(base); if (m) row = rows.find((r) => r.getAttribute('aria-current') === 'page' && title(r) === m[1]) || null; }
      if (!row) row = rows.find((r) => title(r) === base) || rows.find((r) => (r.textContent || '').trim().startsWith(base));
      if (!row) return 'none';
      document.querySelectorAll('[data-ab-row]').forEach((x) => x.removeAttribute('data-ab-row'));
      row.setAttribute('data-ab-row', '1');
      return row.textContent.replace(/\\s+/g, ' ').trim().slice(0, 60);
    })()`));
    if (marked === 'ambiguous') throw new Error(`muse: 有两个同名会话「${parts.base}」，无法确认是哪一条（先打开该会话再操作）`);
    if (marked === 'none') throw new Error(`muse: 侧边栏里没有「${task.name}」`);
    // Radix opens its context menu on the pointer sequence (a synthetic contextmenu alone is not enough), dispatched
    // at the row's top edge where nothing of the panel's own chrome overlaps it. No focus, no hit-testing needed.
    await this.browse.eval(this.tabId, `(() => {
      const r = document.querySelector('[data-ab-row="1"]'); if (!r) return 'no';
      r.scrollIntoView({ block: 'nearest' });
      const b = r.getBoundingClientRect(); const x = b.left + 30, y = b.top + 2;
      const o = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      r.dispatchEvent(new PointerEvent('pointerdown', o)); r.dispatchEvent(new MouseEvent('mousedown', o));
      const u = { ...o, buttons: 0 }; r.dispatchEvent(new PointerEvent('pointerup', u)); r.dispatchEvent(new MouseEvent('mouseup', u));
      r.dispatchEvent(new MouseEvent('contextmenu', o)); return 'ok';
    })()`);
    const opened = await this.waitFor(async () => /menuitem/.test(await this.browse.snapshot(this.tabId)), 5_000, true);
    if (!opened) throw new Error('muse: 右键菜单没有打开');
  }

  private async clickMenuItem(re: RegExp): Promise<void> {
    const src = JSON.stringify(re.source);
    const ok = String(await this.browse.eval(this.tabId, `(() => { const rx = new RegExp(${src}, 'i'); const it = [...document.querySelectorAll('[role="menuitem"]')].find((e) => rx.test((e.textContent || '').trim())); if (!it) return 'no'; it.click(); return 'ok'; })()`));
    if (ok !== 'ok') {
      await this.browse.press(this.tabId, 'body', 'Escape');
      throw new Error(`muse: 菜单里没有「${re.source}」`);
    }
  }

  async renameTask(task: Task, name: string): Promise<void> {
    const want = name.trim();
    if (!want) throw new Error('muse: 新名字不能为空');
    await this.prepareRowTarget(task);
    await this.openRowMenu(task);
    await this.clickMenuItem(/^Rename/i);
    const ok = await this.waitFor(async () => String(await this.browse.eval(this.tabId, `!!document.querySelector('[data-testid="hatch-thread-rename-input"]')`)) === 'true', 5_000, true);
    if (!ok) throw new Error('muse: 重命名输入框没有出现');
    await this.browse.eval(this.tabId, `(() => { const i = document.querySelector('[data-testid="hatch-thread-rename-input"]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(want)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.focus(); return i.value; })()`);
    // Enter as a DOM keydown on the input (React's handler); the row's own chrome overlaps the input, so a trusted
    // press is refused as "covered".
    await this.browse.eval(this.tabId, `(() => { const i = document.querySelector('[data-testid="hatch-thread-rename-input"]'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })); return 'ok'; })()`);
    const renamed = await this.waitFor(async () => {
      const raw = String(await this.browse.eval(this.tabId, `JSON.stringify([...document.querySelectorAll('[data-testid="hatch-thread-row"] [title]')].map((t) => (t.getAttribute('title') || '').trim()))`));
      let names: string[] = [];
      try { names = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw); } catch { names = []; }
      return names.includes(want);
    }, 8_000, true);
    if (!renamed) throw new Error(`muse: 改名后列表里没看到「${want}」`);
    const url = this.threadUrls.get(task.name);
    // Renaming to a name another chat already uses: do not overwrite that chat's URL. The next listTasks sees the
    // active row (this renamed thread) and re-assigns URLs to the right labels.
    if (url) { this.threadUrls.delete(task.name); if (!this.threadUrls.has(want)) this.threadUrls.set(want, url); }
  }

  async archiveTask(task: Task): Promise<void> {
    await this.prepareRowTarget(task);
    await this.openRowMenu(task);
    await this.clickMenuItem(/^Archive/i);
    await this.waitFor(async () => /Successfully archived/i.test(String(await this.browse.eval(this.tabId, `document.body.innerText`))), 6_000, true);
    this.threadUrls.delete(task.name);
    // The archived thread stays open but loses its composer (read-only); leave the tab on a working page.
    if (/\/thread\//.test(await this.url())) {
      await this.browse.navigate(this.tabId, HOME);
      await this.waitComposer();
    }
  }

  /** Archived rows are only listed with "Side chat options" → "Show archived chats" (a per-session view toggle). */
  async unarchiveTask(task: Task): Promise<void> {
    await this.ensureReady();
    await this.panelOutline();
    // The options button is a Radix trigger: open it with a trusted click, then toggle "Show archived chats".
    await this.browse.eval(this.tabId, `(() => { const b = [...document.querySelectorAll('button')].find((x) => /^Side chat options$/i.test(x.getAttribute('aria-label') || '')); b.setAttribute('data-ab-opt', '1'); return 'ok'; })()`);
    await this.browse.click(this.tabId, '[data-ab-opt="1"]');
    const on = String(await this.browse.eval(this.tabId, `(() => { const it = [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menu"] button')].find((e) => /Show archived chats/i.test(e.textContent || '')); if (!it) return 'no'; const checked = it.getAttribute('aria-checked') === 'true' || it.getAttribute('data-state') === 'checked'; if (!checked) it.click(); return checked ? 'already' : 'toggled'; })()`));
    if (on === 'no') throw new Error('muse: 没有「Show archived chats」');
    await this.browse.press(this.tabId, 'body', 'Escape');
    const marked = String(await this.browse.eval(this.tabId, `(() => {
      const h = [...document.querySelectorAll('h1,h2,h3,h4,[role="heading"]')].find((x) => /^Archived chats/i.test(x.textContent));
      if (!h) return 'no-section';
      const { base, index } = ${JSON.stringify(this.nameParts(task.name))};
      const title = (r) => { const t = r.querySelector('[title]'); return t ? (t.getAttribute('title') || '').trim() : ''; };
      const inArea = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => r.getBoundingClientRect().top > h.getBoundingClientRect().top && r.getBoundingClientRect().top < h.getBoundingClientRect().top + 400);
      const matches = inArea.filter((r) => title(r) === base);
      // The restore prompt may carry the hub's ordinal label ("Name #2") for a row whose title is the plain name.
      const alt = base.replace(/ #\d+$/, '');
      if (!matches.length && alt !== base) matches.push(...inArea.filter((r) => title(r) === alt));
      const row = matches[index] || matches[0] || inArea.find((r) => (r.textContent || '').trim().startsWith(base));
      if (!row) return 'none';
      document.querySelectorAll('[data-ab-row]').forEach((x) => x.removeAttribute('data-ab-row'));
      row.setAttribute('data-ab-row', '1');
      const b = row.getBoundingClientRect(); const o = { bubbles: true, cancelable: true, clientX: b.left + 30, clientY: b.top + 2, button: 2, buttons: 2, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      row.dispatchEvent(new PointerEvent('pointerdown', o)); row.dispatchEvent(new MouseEvent('mousedown', o));
      const u = { ...o, buttons: 0 }; row.dispatchEvent(new PointerEvent('pointerup', u)); row.dispatchEvent(new MouseEvent('mouseup', u));
      row.dispatchEvent(new MouseEvent('contextmenu', o)); return 'ok';
    })()`));
    if (marked !== 'ok') throw new Error(`muse: 归档列表里没有「${task.name}」`);
    await this.clickMenuItem(/^Restore from archive/i);
    await this.waitFor(async () => /Successfully restored/i.test(String(await this.browse.eval(this.tabId, `document.body.innerText`))), 6_000, true);
    // The archived view is a per-session toggle with no reliable way back from the page script (its "Back to chat
    // list" button comes and goes with the panel's slide state); a reload returns the sidebar to the normal list.
    await this.browse.reload(this.tabId);
    await this.waitComposer();
  }

  async deleteTask(task: Task): Promise<void> {
    await this.prepareRowTarget(task);
    const { base } = this.nameParts(task.name);
    const before = await this.rowTitleCount(base);
    await this.openRowMenu(task);
    await this.clickMenuItem(/^Delete/i);
    const asked = await this.waitFor(async () => /Delete side chat/i.test(String(await this.browse.eval(this.tabId, `(document.querySelector('[role="dialog"], [role="alertdialog"]') || {}).textContent || ''`))), 5_000, true);
    if (!asked) throw new Error('muse: 删除确认框没有出现');
    await this.browse.eval(this.tabId, `(() => { const b = [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find((x) => /^Delete$/i.test((x.textContent || '').trim())); if (!b) return 'no'; b.click(); return 'ok'; })()`);
    const gone = await this.waitFor(async () => (await this.rowTitleCount(base)) < before, 8_000, true);
    if (!gone) throw new Error(`muse: 删除后列表里还有「${task.name}」`);
    this.threadUrls.delete(task.name);
  }

  async decide(task: Task, messageId: string, option: string): Promise<string> {
    await this.ensureReady();
    if (!(await this.showsTask(task))) await this.openTask(task);
    const mid = messageId.replace(/[^A-Za-z0-9_-]/g, '');
    const inGroup = (body: string) => `(() => { ${CHOICES} const g = document.querySelector('[data-message-id="${mid}"]'); if (!g) return 'gone'; ${body} })()`;
    const info = JSON.parse(String(await this.browse.eval(this.tabId, inGroup(`const i = choiceInfo(g); return JSON.stringify(i ? { options: i.options, selected: i.selected || '', pending: i.pending } : null);`)))) as { options: string[]; selected: string; pending: boolean } | null;
    if (!info) throw new Error('muse: 这条消息里没有可选的选项');
    if (!info.pending) throw new Error(info.selected ? `muse: 已经选过「${info.selected}」了` : 'muse: 这些选项现在不能点');
    const lower = option.trim().toLowerCase();
    const label = lower === 'approve' ? info.options[0] : lower === 'deny' ? info.options[info.options.length - 1] : info.options.find((o) => o.toLowerCase() === lower);
    if (!label) throw new Error(`muse: 没有「${option}」这个选项（可选：${info.options.join(' / ')}）`);
    this.baseline = await this.lastUserId();
    const state = async () => String(await this.browse.eval(this.tabId, inGroup(`const i = choiceInfo(g); return i ? (i.selected || '') + '|' + i.pending : 'gone';`)));
    const took = async (ms = 4_000) => this.waitFor(async () => (await state()).startsWith(label + '|false'), ms, true);
    // Since 2026-12-15 muse no longer posts a picked choice: the click only fills the composer with the label and the
    // user is expected to press Enter. So: click, and when the page did not post it by itself, submit the composer.
    const composer = async () => String(await this.browse.eval(this.tabId, `(() => { const tb = document.querySelector('[role="textbox"], textarea, [contenteditable="true"]'); return tb ? (tb.value ?? tb.innerText ?? '').replace(/\\s+/g, ' ').trim() : ''; })()`));
    // Enter on the composer as it is (the page filled it): `fill` would replace the text, so press instead.
    const submit = async () => {
      const o = await this.browse.snapshot(this.tabId);
      const ref = refOf(o, 'textbox', 'Message');
      if (!ref) throw new Error('muse: composer textbox "Message" not found');
      await this.browse.press(this.tabId, ref, 'Enter');
    };
    // Plain React buttons take a DOM click; a trusted click through a snapshot ref is the fallback.
    const clicked = String(await this.browse.eval(this.tabId, inGroup(`const b = [...g.querySelectorAll('button')].find((x) => isChoice(x) && (x.textContent || '').replace(/\\s+/g, ' ').trim() === ${JSON.stringify(label)}); if (!b) return 'no'; b.scrollIntoView({ block: 'center' }); b.click(); return 'ok';`)));
    if (clicked === 'ok') {
      if (await took()) return label;
      const filled = await composer();
      if (filled && filled.toLowerCase() === label.toLowerCase()) {
        await submit();
        if (await took(9_000)) return label;
        throw new Error(`muse: 已回车提交「${label}」，但页面没有把它发出去`);
      }
    }
    const o = await this.browse.snapshot(this.tabId);
    let ref: string | null = null;
    for (const line of o.split('\n')) {
      const m = /^\s*- button "([^"]+)"(?: \[[^\]]*\])? \[ref=(e\d+)/.exec(line);
      if (m && m[1].trim() === label) {
        ref = m[2];
        break;
      }
    }
    if (!ref) throw new Error(`muse: 页面上找不到「${label}」按钮`);
    await this.browse.click(this.tabId, ref);
    if (await took()) return label;
    const filled = await composer();
    if (filled && filled.toLowerCase() === label.toLowerCase()) {
      await submit();
      if (await took(9_000)) return label;
    }
    throw new Error(`muse: 点了「${label}」但页面没有反应（输入框：${filled ? '「' + filled.slice(0, 40) + '」未发出' : '空'}）`);
  }

  async lastMessages(n: number): Promise<string[]> {
    const tail = await this.evalJson<string>(`(() => { const l = document.querySelector('[role=log]'); return (l ? l.textContent : '').replace(/\\\s+/g, ' ').slice(-${n * 400}); })()`);
    return [directLinks(cleanText(String(tail ?? '')))];
  }

  // ---- helpers ----

  /** Label -> base title + row index (only labels listTasks generated for duplicate names; literal names stay literal). */
  private nameParts(name: string): { base: string; index: number; ordinal: boolean } {
    const o = this.ordinals.get(name);
    return o ? { ...o, ordinal: true } : { base: name, index: 0, ordinal: false };
  }

  private async rowTitleCount(base: string): Promise<number> {
    return Number(
      await this.browse.eval(this.tabId, `(() => { const t = (r) => { const x = r.querySelector('[title]'); return x ? (x.getAttribute('title') || '').trim() : ''; }; return [...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => t(r) === ${JSON.stringify(base)}).length; })()`),
    );
  }

  /** Row actions on a duplicate-named chat need its URL resolved and its row active first (order changes with activity). */
  private async prepareRowTarget(task: Task): Promise<void> {
    await this.ensureReady();
    if (!this.ordinals.has(task.name) && / #\d+$/.test(task.name)) await this.listTasks().catch(() => []);
    if (task.url) {
      if ((await this.url()) !== task.url) await this.openTask(task);
      return;
    }
    await this.panelOutline();
    const { base } = this.nameParts(task.name);
    if ((await this.rowTitleCount(base)) > 1) await this.openTask(task); // resolves + caches its URL, makes the row active
  }

  /** Ref of the side-chat button whose accessible name equals `name` or starts with `name + ' '` (status suffix). */
  private sideChatRef(outline: string, name: string): string | null {
    const { base, index } = this.nameParts(name);
    let k = 0;
    for (const line of outline.split('\n')) {
      const m = /^\s*- button "([^"]+)"(?: \[[^\]]*\])? \[ref=(e\d+)[^\]]*\]/.exec(line);
      if (!m) continue;
      if (m[1] === base || m[1].startsWith(base + ' ')) { if (k === index) return m[2]; k++; }
    }
    return null;
  }
  private async panelOutline(): Promise<string> {
    let outline = await this.browse.snapshot(this.tabId);
    const open = /heading "(?:Side chats|Start a side chat)"|button "(?:Side chat options|Main chat)"|status "Loading side chats"/;
    if (!open.test(outline)) {
      const ref = refOf(outline, 'button', /Chats/) ?? refOf(outline, 'link', 'Chat');
      if (!ref) throw new Error('muse: "Chats" control not found (is the page rendered?)');
      await this.browse.click(this.tabId, ref);
      outline = await this.browse.snapshot(this.tabId);
    }
    // The options button can appear before rows. Empty accounts only have the start prompt.
    const ready = (s: string) => /heading "(?:Side chats|Start a side chat)"/.test(s) && !/status "Loading side chats"/.test(s);
    if (!ready(outline)) {
      await this.waitFor(async () => {
        outline = await this.browse.snapshot(this.tabId);
        return ready(outline) || (!/status "Loading side chats"/.test(outline) &&
          Number(await this.browse.eval(this.tabId, `document.querySelectorAll('[data-testid="hatch-thread-row"]').length`)) > 0);
      }, 8_000);
    }
    return outline;
  }

  private async waitComposer(): Promise<void> {
    await this.waitFor(async () => refOf(await this.browse.snapshot(this.tabId), 'textbox', 'Message') !== null, 30_000);
  }

  private async currentThreadName(): Promise<string | null> {
    // The open thread's row in the side-chat list carries aria-current="page" (name in a [title] span).
    const row = String(
      await this.browse
        .eval(this.tabId, `(() => { const r = document.querySelector('[data-testid="hatch-thread-row"][aria-current="page"], [data-testid="hatch-thread-row"][current="page"]'); if (!r) return ''; const t = r.querySelector('[title]'); return t ? (t.getAttribute('title') || '') : ''; })()`)
        .catch(() => ''),
    ).trim();
    if (row) return row;
    const o = await this.browse.snapshot(this.tabId);
    const url = await this.url();
    // The side-chat panel marks the current thread with `current=page`/`expanded`; fall back to matching by name order is unreliable, so read the header.
    const m = /heading "([^"]+)" \[level=1\]/.exec(o) ?? /heading "([^"]+)" \[level=2\]/.exec(o);
    return m?.[1] ?? url;
  }

  /** data-message-id of the newest user bubble in the transcript ("" when there is none). */
  private async lastUserId(): Promise<string> {
    return String(await this.browse.eval(this.tabId, `(() => { const u = [...document.querySelectorAll('[role="log"] [data-message-role="user"]')]; const l = u[u.length - 1]; return l ? (l.getAttribute('data-message-id') || '') : ''; })()`).catch(() => ''));
  }

  private async url(): Promise<string> {
    return String(await this.evalJson<string>('location.href'));
  }

  private async evalJson<T>(expression: string): Promise<T> {
    return (await this.browse.eval(this.tabId, expression)) as T;
  }

  /** Resolves true when pred() holds; on timeout throws, or resolves false when `soft`. */
  private async waitFor(pred: () => Promise<boolean>, timeoutMs: number, soft = false): Promise<boolean> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        if (await pred()) return true;
      } catch {
        /* page may still be loading */
      }
      await sleep(1500);
    }
    if (soft) return false;
    throw new Error(`muse: timed out after ${timeoutMs} ms waiting for page`);
  }
}
