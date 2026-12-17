import type { BrowseClient } from '../browse.js';

/**
 * A site is addressed per browser: `hark` / `muse` (the default browser) or `hark@firefox` / `muse@firefox` when the
 * same site is also driven in a second browser. The part before `@` picks the adapter's DOM logic; the whole key is
 * what bindings, locks, tabs and the console use, so two browsers never share a tab or a lock.
 */
export type SiteId = 'hark' | 'muse' | `${'hark' | 'muse'}@${string}`;
/** The adapter family (which site's DOM rules apply). */
export function familyOf(site: SiteId): 'hark' | 'muse' {
  return (site.split('@')[0] as 'hark' | 'muse');
}
/** The browser id a site key is bound to; undefined = the relay's default browser. */
export function browserOf(site: SiteId): string | undefined {
  const i = site.indexOf('@');
  return i < 0 ? undefined : site.slice(i + 1);
}
/** Valid site key (a family, optionally @browser with slug characters). */
export function isSiteKey(s: unknown): s is SiteId {
  return typeof s === 'string' && /^(hark|muse)(@[a-z0-9][a-z0-9-]{0,63})?$/.test(s);
}

export interface Task {
  /** Stable id within the site (project name, side-chat name or 'main'). */
  id: string;
  name: string;
  kind: 'main' | 'project' | 'side';
  /** Known URL (used for direct navigation when available). */
  url?: string;
}

/** Page state sampled while waiting for a reply. */
export interface PageState {
  url: string;
  /** True when the user's text is on the page (the tracker only needs to know that, not the whole transcript). */
  sawUser: boolean;
  len: number;
  /** Text that appeared after the user's message (timestamps stripped). */
  afterUser: string;
  /** A pending authorization on the page (only while the agent waits for the user). */
  approval?: ApprovalRequest;
  /** True while the site signals "generating". */
  busy: boolean;
}

/** A structured transcript read from the page (what the console renders). */
export interface TranscriptAttachment {
  name: string;
  kind: 'file' | 'link' | 'image' | 'card';
  href?: string;
}

export interface TranscriptMessage {
  /** Stable within a transcript (hash of role + ts + text). */
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  /** Sanitized HTML of the message body when the page renders it as rich text (hark summary cards); text stays the plain version. */
  html?: string;
  /** This message is an authorization request with actionable buttons. */
  approval?: ApprovalRequest;
  /** Clock time as shown on the page ("9:32 PM"); empty when the page shows none. */
  time?: string;
  /** Short date ("Dec 11", with the year when it is not the current one); empty when unknown. */
  date?: string;
  /** When the message was sent, when the page lets us tell (epoch ms). */
  ts?: number;
  attachments: TranscriptAttachment[];
}

export interface Transcript {
  messages: TranscriptMessage[];
  /** True when scrolling the page up yielded older messages last time (unknown until tried). */
  hasMoreOlder: boolean;
}

export interface SiteAdapter {
  readonly site: SiteId;
  readonly tabId: string;
  /** Browser id this instance drives (undefined = the relay's default browser). */
  readonly browser?: string;
  /** Make sure the tab exists and the site is loaded (and logged in). */
  ensureReady(): Promise<void>;
  listTasks(): Promise<Task[]>;
  openTask(task: Task): Promise<void>;
  currentTask(): Promise<Task | null>;
  send(text: string): Promise<void>;
  readState(userText: string): Promise<PageState>;
  /** Last n messages as plain text (for /cur). */
  lastMessages(n: number): Promise<string[]>;
  /** Structured transcript of the task currently shown in the tab. */
  readTranscript(): Promise<Transcript>;
  /** Scroll the page's transcript to the top to trigger older-history loading, then wait for it. */
  loadOlder(): Promise<void>;
  /** True when the tab currently shows `task` (or its URL). */
  showsTask(task: Task): Promise<boolean>;
  /** Fetch an attachment shown in the task's transcript into a local temp file (page-authenticated). */
  downloadAttachment(task: Task, attachmentName: string): Promise<DownloadedFile>;
  /** Put local files (absolute paths readable by the relay) into the composer; the next send('') submits them. */
  uploadFiles(task: Task, paths: string[]): Promise<void>;
  /**
   * Answer the question on message `messageId` by clicking its button labelled `option` ("approve"/"deny" mean the
   * page's yes/no button). Resolves to the label when the site posts the decision as the user's own message (muse
   * choices): the caller then waits for the reply that follows that text.
   */
  decide?(task: Task, messageId: string, option: string): Promise<string | void>;
  /**
   * Manage the site's own threads through its UI (the hub keeps no copy of the list): rename a side chat / project,
   * archive it (recoverable on the site), delete it (irreversible; the adapter may confirm on the page's dialog).
   * `name` for rename must be unique on the site. Not every site offers these (hark has no project rename/delete in
   * its web UI); those leave the methods undefined and the console hides the actions.
   */
  renameTask?(task: Task, name: string): Promise<void>;
  archiveTask?(task: Task): Promise<void>
  /** Bring an archived thread back into the list. */
  unarchiveTask?(task: Task): Promise<void>;
  deleteTask?(task: Task): Promise<void>;
  /** Cheap change signature of the visible transcript (row count + last row length/id); empty when unavailable. */
  signature?(): Promise<string>;
  /** What the agent is doing right now (hark's activity bar, muse's typing indicator); empty text when idle. */
  activity?(): Promise<Activity>;
  /** After a relay restart: probe the tab and reopen it if the page stopped responding. */
  recover(): Promise<void>;
}

/** Trailing status a listing may have glued onto a task name: read state, relative time, weekday or date. */
export function stripStatusSuffix(name: string): string {
  return name
    .replace(/\s+(Unread updates|Unread|Muted|Typing|Updating|Online|just now|yesterday)$/i, '')
    .replace(/\s+\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|w)(?:\s+ago)?$/i, '')
    .replace(/\s+(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)(?:day|s)?$/i, '')
    .replace(/\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}(?:,? \d{4})?$/i, '')
    .replace(/\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/, '')
    .trim();
}

export interface Activity {
  /** Shown verbatim, e.g. "Using my computer" / "Waiting for your task to finish" / "正在输入". */
  text: string;
  /** The page is generating (stop button / typing indicator / activity bar present). */
  busy: boolean;
  /** The composer cannot be used (quota exhausted, paywall, dialog on top): the reason, shown instead of sending. */
  blocked?: string;
  /** The page waits on the user: muse offered choices, hark asks for a decision (ask row with enabled buttons). */
  awaiting?: 'choice' | 'approval';
}

/** A question the agent put to the user and waits behind (hark "ask" rows, muse choices). */
export interface ApprovalRequest {
  /** Message id of the row holding the buttons. */
  messageId: string;
  /** What is being asked, as shown on the page (button labels stripped). */
  summary: string;
  /** Button labels, e.g. ["Allow", "Decline"]. */
  options: string[];
  /** The option already chosen, when the page shows the question as answered. */
  selected?: string;
  /** `approval`: a gate the agent cannot pass (hark: allow/deny, pick a secret). `choice`: quick replies the agent offers; a typed answer is just as valid (muse). */
  kind?: 'approval' | 'choice';
  /** What "yes"/"no" mean here when the wording is unambiguous (hark "Allow"/"Decline"; muse: first/last option). */
  yesOption?: string;
  noOption?: string;
}

export interface DownloadedFile {
  /** Absolute path on this machine (relay temp dir); the hub serves and then deletes it. */
  path: string;
  fileName: string;
  size: number;
  mime?: string;
}

export function hashId(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export interface AdapterContext {
  browse: BrowseClient;
  group: string;
  /** Browser id for `tabs new` (the relay's `--browser`); undefined = the default browser. */
  browser?: string;
}

/** Strip clock stamps like "12:21 PM" / "09:01" and collapse whitespace. */
export function cleanText(s: string): string {
  return s
    // A date header glued to the text before it in the page's raw text ("pongDec 11 …"): give it its own word back.
    .replace(/(?<=[a-z,;:)])(?=(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day?\b|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d))/g, ' ')
    .replace(/\d{1,2}:\d{2}(:\d{2})?\s?(AM|PM)?/gi, ' ')
    // Date separators like "Thursday, December 3" / "Dec 3" / "December 3"
    .replace(/\b(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day?,?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(st|nd|rd|th)?\b/gi, ' ')
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(st|nd|rd|th)?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * muse wraps outgoing links in a tracker (https://l.meta.ai/?u=<url>&h=…): show and follow the destination instead.
 * Applied to all returned text, rich HTML, attachment names/hrefs and reply text.
 */
const REDIRECT_LINK = /https?:\/\/l\.meta\.ai\/\?u=([^&\s<>"')]+)(?:&[^\s<>"')]*)?/gi;
/**
 * Inlined into page evals: a site's rendered markdown (muse reply bodies, hark summary cards) as sanitized HTML for the
 * console. Whitelisted tags only; every attribute dropped except http(s) href, title/start and language-* on code.
 * Also derives a plain-text version that keeps paragraph / list / line breaks (the sites' textContent does not).
 */
export const RICH = `
  const __drop = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'NOSCRIPT', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO', 'IMG']);
  const __allow = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'UL', 'OL', 'LI', 'STRONG', 'EM', 'B', 'I', 'U', 'S', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BR', 'HR', 'A', 'SPAN']);
  const sanitize = (root) => {
    const walk = (el) => {
      for (const child of Array.from(el.children)) {
        if (__drop.has(child.tagName)) { child.remove(); continue; }
        if (!__allow.has(child.tagName)) { child.replaceWith(...Array.from(child.childNodes)); walk(el); return; }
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
  const htmlToText = (html) => {
    const h = document.createElement('div'); h.innerHTML = html;
    return h.innerHTML.replace(/<\\/(td|th)>/gi, '\\t').replace(/<\\/(p|h[1-6]|li|pre|blockquote|tr|div)>/gi, '\\n').replace(/<br\\s*\\/?>/gi, '\\n').replace(/<[^>]+>/g, '').replace(/\\n{3,}/g, '\\n\\n').trim();
  };
  // The element whose direct children are the markdown blocks of a bubble (lowest common ancestor of p/ul/…):
  // muse renders replies as <div class="… flex flex-col gap-5"><p>…</p><ul>…</ul></div>. null for plain-text bubbles.
  const richRoot = (bubble) => {
    if (!bubble) return null;
    const blocks = [...bubble.querySelectorAll('p, ul, ol, h1, h2, h3, h4, h5, h6, pre, blockquote, table')];
    if (!blocks.length) return null;
    let anc = blocks[0];
    const others = blocks.slice(1);
    outer: while (anc && anc.parentElement) {
      anc = anc.parentElement;
      for (const n of others) if (!anc.contains(n)) continue outer;
      break;
    }
    return anc && anc !== bubble ? anc : null;
  };
`;

export function directLinks(text: string): string {
    if (!text || !/l\.meta\.ai\/?\?u=/i.test(text)) return text;
    return text.replace(REDIRECT_LINK, (m, u: string) => {
        let d: string;
        try {
            d = decodeURIComponent(u);
        } catch {
            return m;
        }
        return /^https?:\/\/\S+$/i.test(d) ? d : m;
    });
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function fmtClock(d: Date): string {
  const h = d.getHours();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** "Dec 11", or "Dec 11, 2025" when the year is not the current one. */
export function fmtDate(d: Date, now = Date.now()): string {
  const s = `${MONTH_ABBR[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === new Date(now).getFullYear() ? s : `${s}, ${d.getFullYear()}`;
}

/**
 * The times the pages print, resolved to a real date: "7:38 AM" (today; yesterday when that would be in the future),
 * "Dec 11, 9:32 PM" / "Dec 11" + "9:32 PM" (this year, last year when that would be in the future). Anything it
 * cannot read comes back unchanged with no timestamp. Without this, a conversation picked up days later shows bare
 * clock times that could be from any day.
 */
export function parseDisplayTime(text: string, dateText = '', now = Date.now()): { date: string; time: string; ts?: number } {
  const nowD = new Date(now);
  let month = -1;
  let day = -1;
  let hour = -1;
  let minute = 0;
  let pm: boolean | null = null;
  for (const part of `${dateText} ${text}`.split(/[\s,]+/)) {
    if (!part) continue;
    const mi = MONTH_ABBR.findIndex((m) => m.toLowerCase() === part.slice(0, 3).toLowerCase() && !/^(mon|tue|wed|thu|fri|sat|sun)/i.test(part));
    if (mi >= 0) {
      month = mi;
      continue;
    }
    const t = /^(\d{1,2}):(\d{2})(?::\d{2})?([AP]M)?$/i.exec(part);
    if (t) {
      hour = Number(t[1]) % 12;
      minute = Number(t[2]);
      pm = /pm/i.test(t[3] || '');
      continue;
    }
    if (/^[AP]M$/i.test(part)) {
      if (hour >= 0) pm = /pm/i.test(part);
      continue;
    }
    const d = /^(\d{1,2})(?:st|nd|rd|th)?$/i.exec(part);
    if (d && day < 0 && month >= 0 && Number(d[1]) >= 1 && Number(d[1]) <= 31) day = Number(d[1]);
  }
  if (hour < 0) return { date: dateText, time: text, ts: undefined };
  if (pm) hour += 12;
  const dt = new Date(nowD.getFullYear(), month >= 0 ? month : nowD.getMonth(), day >= 0 ? day : nowD.getDate(), hour, minute);
  if (month >= 0 && dt.getTime() > now + 86_400_000) dt.setFullYear(dt.getFullYear() - 1);
  if (month < 0 && dt.getTime() > now + 60 * 60_000) dt.setDate(dt.getDate() - 1);
  return { date: fmtDate(dt, now), time: fmtClock(dt), ts: dt.getTime() };
}
