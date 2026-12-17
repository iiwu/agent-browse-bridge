/**
 * Task-centric sessions for the web console: the unit of work is a site task (hark project / muse thread),
 * not an IM chat. IM chats only appear as "bound to this task" tags.
 */
import { familyOf, stripStatusSuffix, type Activity, type DownloadedFile, type SiteAdapter, type SiteId, type Task, type Transcript } from './adapters/types.js';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Router } from './router.js';
import type { Hub } from './hub.js';

export interface TaskRef {
  site: SiteId;
  name: string;
  url?: string;
  /** Read the transcript even when the page signature is unchanged (the caller holds no messages for it yet). */
  full?: boolean;
}

/**
 * hark's limit card repeats its own sentence twice and ends in button labels; keep the sentence once and append the
 * reset time when there is one ("Monthly resets Dec 18, 2026 at 12:08 PM").
 */
export function dedupeBlocked(t: string): string {
  const head = t.slice(0, 40);
  const again = t.indexOf(head, 40);
  let body = again > 0 ? t.slice(0, again) : t;
  body = body.replace(/\s*hark pro\s*$/i, '').trim(); // trailing button label
  const m = /Monthly resets?\s*([A-Z][a-z]{2} \d{1,2}, \d{4}[\s\w:]*\d{1,2}:\d{2}\s*[AP]M)/i.exec(t);
  if (m) body += `（${m[0].replace(/Monthly resets?\s*/i, '重置于 ')}）`;
  return body.slice(0, 240);
}

export interface TaskList {
  hark: { tasks: Task[]; error?: string };
  muse: { tasks: Task[]; error?: string };
  /** Extra site keys such as `muse@firefox`. */
  [key: string]: { tasks: Task[]; error?: string };
}

export class Sessions {
  private readonly taskCache = new Map<SiteId, { at: number; tasks: Task[] }>();

  constructor(private readonly deps: { adapters: Record<SiteId, SiteAdapter>; hub: Hub; router: Router }) {}

  async tasks(site: SiteId, refresh = false): Promise<Task[]> {
    const c = this.taskCache.get(site);
    if (!refresh && c && Date.now() - c.at < 60_000) return c.tasks;
    // Refresh, status polling and opening a task can request the same sidebar concurrently.
    const pending = this.listing.get(site);
    if (pending) return pending;
    const request = this.deps.hub.withSite(site, () => this.deps.adapters[site].listTasks(), 15_000);
    this.listing.set(site, request);
    try {
      const tasks = await request;
      this.taskCache.set(site, { at: Date.now(), tasks });
      return tasks;
    } finally {
      this.listing.delete(site);
    }
  }

  private readonly listing = new Map<SiteId, Promise<Task[]>>();

  // The console paints cached groups immediately, then fetches only stale or explicitly refreshed sites.
  cachedLists() {
    return Object.fromEntries(Object.keys(this.deps.adapters).map((site) => {
      const cached = this.taskCache.get(site as SiteId);
      return [site, { tasks: cached?.tasks ?? [], stale: !cached || Date.now() - cached.at >= 60_000 }];
    }));
  }

  async taskList(site: SiteId, refresh = false): Promise<TaskList[string]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const tasks = await Promise.race([this.tasks(site, refresh), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('站点会话列表读取超时（45s）')), 45_000);
      })]);
      return { tasks };
    } catch (e) {
      return { tasks: this.taskCache.get(site)?.tasks ?? [], error: (e as Error).message };
    } finally {
      clearTimeout(timer);
    }
  }

  async taskLists(refresh = false): Promise<TaskList> {
    const keys = Object.keys(this.deps.adapters) as SiteId[];
    const out: TaskList = { hark: { tasks: [] }, muse: { tasks: [] } };
    await Promise.all(keys.map(async (k) => { out[k] = await this.taskList(k, refresh); }));
    return out;
  }

  /**
   * The task each site's tab currently shows (for the console's highlight). Read-only page evals, deliberately
   * not under the site lock: a send may hold that lock for minutes while it waits for the reply.
   */
  private readonly activityCache = new Map<SiteId, { at: number; act: Activity | null }>();
  /**
   * What each site instance is doing right now (busy / awaiting a decision / blocked), read-only page evals cached
   * 5s per instance (the console polls status every 5s): a reply that takes a few seconds must still light up.
   */
  async activities(): Promise<Record<SiteId, Activity | null>> {
    const keys = Object.keys(this.deps.adapters) as SiteId[];
    const out = {} as Record<SiteId, Activity | null>;
    await Promise.all(keys.map(async (k) => {
      const c = this.activityCache.get(k);
      if (c && Date.now() - c.at < 5_000) { out[k] = c.act; return; }
      let act: Activity | null = null;
      try { act = (await Promise.race([this.deps.adapters[k].activity?.() ?? Promise.resolve(null), new Promise<null>((r) => setTimeout(() => r(null), 4_000))])) ?? null; } catch { act = c?.act ?? null; }
      // hark renders the limit card twice (corner card + dialog): keep the first sentence once.
      if (act?.blocked) act.blocked = dedupeBlocked(act.blocked);
      this.activityCache.set(k, { at: Date.now(), act });
      out[k] = act;
    }));
    return out;
  }

  async blocked(): Promise<Record<SiteId, string>> {
    const a = await this.activities();
    return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v?.blocked || ''])) as Record<SiteId, string>;
  }

  async current(): Promise<Record<SiteId, Task | null>> {
    const one = async (site: SiteId) => {
      const a = this.deps.adapters[site];
      // hark maps a project uuid to its name only after a listing (a cheap DOM read, no navigation).
      if (familyOf(site) === 'hark') await Promise.race([this.tasks(site).catch(() => []), new Promise<null>((r) => setTimeout(() => r(null), 3_000))]);
      try {
        return await Promise.race([a.currentTask(), new Promise<null>((r) => setTimeout(() => r(null), 6_000))]);
      } catch {
        return null;
      }
    };
    const keys = Object.keys(this.deps.adapters) as SiteId[];
    const cur = await Promise.all(keys.map((k) => one(k)));
    return Object.fromEntries(keys.map((k, i) => [k, cur[i]])) as Record<SiteId, Task | null>;
  }

  async resolve(ref: TaskRef): Promise<{ task: Task; adapter: SiteAdapter }> {
    // A ref that carries its URL (the console's task entries do) needs no task listing at all: listing opens
    // hark's drawer / muse's side panel in the user's tab.
    if (ref.url) {
      const cached = this.taskCache.get(ref.site)?.tasks.find((t) => t.url === ref.url);
      const task: Task = cached ?? { id: ref.url, name: ref.name, kind: familyOf(ref.site) === 'muse' ? (/\/thread\//.test(ref.url) ? 'side' : 'main') : 'project', url: ref.url };
      return { task, adapter: this.deps.adapters[ref.site] };
    }
    const tasks = await this.tasks(ref.site);
    let task = tasks.find((t) => t.name === ref.name) ?? tasks.find((t) => t.name.toLowerCase() === ref.name.toLowerCase());
    // Lenient match: the console may hold an older listing of the same task ("o3ku/RdpBox 15m" vs "o3ku/RdpBox").
    if (!task) {
      const want = ref.name.trim().toLowerCase();
      const strip = (x: string) => stripStatusSuffix(x).toLowerCase();
      task = tasks.find((t) => strip(t.name) === strip(want)) ?? tasks.find((t) => strip(t.name).startsWith(want) || want.startsWith(strip(t.name)));
    }
    if (!task && ref.url) task = { id: ref.url, name: ref.name, kind: familyOf(ref.site) === 'muse' ? 'side' : 'project', url: ref.url };
    if (!task) throw new Error(`[${ref.site}] 没有任务 "${ref.name}"`);
    return { task, adapter: this.deps.adapters[ref.site] };
  }

  private readonly openSeq: Partial<Record<SiteId, number>> = {};
  /** Last transcript signature per task: an unchanged page is not read in full again. */
  private readonly sig = new Map<string, string>();

  /**
   * Open the task in its site tab (switch page if needed) and return what `read` would. Two quick selections of
   * the same site: the older one is dropped before it drives the tab, so the page loads once, not twice.
   */
  async open(ref: TaskRef): Promise<Transcript & { task: Task; url: string; showing: boolean; activity?: Activity; superseded?: boolean }> {
    const my = (this.openSeq[ref.site] ?? 0) + 1;
    this.openSeq[ref.site] = my;
    const { task } = await this.resolve(ref);
    await this.deps.hub.withSite(ref.site, async () => {
      if (my !== this.openSeq[ref.site]) return;
      await this.deps.adapters[ref.site].openTask(task);
      const url = (await this.deps.adapters[ref.site].currentTask().catch(() => null))?.url ?? task.url ?? '';
      const cached = this.taskCache.get(ref.site)?.tasks.find((t) => t.name === task.name);
      if (cached) cached.url = task.url || url;
    });
    if (my !== this.openSeq[ref.site]) return { messages: [], hasMoreOlder: true, task, url: task.url ?? '', showing: false, superseded: true };
    return this.read(ref);
  }

  /**
   * Read the transcript the tab currently shows. `showing=false` means the tab is on another task right now.
   * Deliberately not under the site lock: a send holds that lock for minutes while it waits for the reply, and the
   * console's polling (transcript + activity) must keep flowing meanwhile. Reading is a page eval only.
   */
  async read(ref: TaskRef): Promise<Transcript & { task: Task; url: string; showing: boolean; activity?: Activity; unchanged?: boolean }> {
    const { task, adapter } = await this.resolve(ref);
    return (async () => {
      const url = (await adapter.currentTask().catch(() => null))?.url ?? task.url ?? '';
      const showing = await adapter.showsTask(task);
      if (!showing) return { messages: [], hasMoreOlder: true, task, url, showing: false };
      const activity = adapter.activity ? await adapter.activity().catch(() => ({ text: '', busy: false })) : { text: '', busy: false };
      const key = `${ref.site}:${task.name}`;
      const sig = adapter.signature ? await adapter.signature().catch(() => '') : '';
      if (!ref.full && sig && this.sig.get(key) === sig && !activity.busy) return { messages: [], hasMoreOlder: true, task, url, showing: true, activity, unchanged: true };
      const t = await adapter.readTranscript();
      if (sig) this.sig.set(key, sig);
      return { ...t, task, url, showing: true, activity };
    })();
  }

  /** Ask the page to load older history, then re-read. hasMoreOlder=false once a scroll yields nothing new. */
  async older(ref: TaskRef): Promise<Transcript & { task: Task; showing: boolean }> {
    const { task, adapter } = await this.resolve(ref);
    return this.deps.hub.withSite(ref.site, async () => {
      await adapter.ensureReady();
      if (!(await adapter.showsTask(task))) await adapter.openTask(task);
      const before = (await adapter.readTranscript()).messages.length;
      await adapter.loadOlder();
      const t = await adapter.readTranscript();
      this.sig.delete(`${ref.site}:${task.name}`);
      return { ...t, hasMoreOlder: t.messages.length > before, task, showing: true };
    });
  }

  /** Download a transcript attachment through the page's own session into a temp file on this machine. */
  async download(ref: TaskRef, file: string): Promise<DownloadedFile> {
    const { task, adapter } = await this.resolve(ref);
    return this.deps.hub.withSite(ref.site, () => adapter.downloadAttachment(task, file));
  }

  /** Answer a pending authorization shown in the task's transcript (console buttons). */
  /** Rename / archive / delete a thread on the site itself (no hub copy); the task cache for that site is dropped. */
  async rename(ref: TaskRef, name: string): Promise<void> {
    const { task, adapter } = await this.resolve(ref);
    if (!adapter.renameTask) throw new Error(`[${ref.site}] 不支持重命名`);
    if (task.kind === 'main') throw new Error('Main chat 不能重命名');
    await this.deps.hub.withSite(ref.site, () => adapter.renameTask!(task, name));
    this.taskCache.delete(ref.site);
  }
  async archive(ref: TaskRef): Promise<void> {
    const { task, adapter } = await this.resolve(ref);
    if (!adapter.archiveTask) throw new Error(`[${ref.site}] 不支持归档`);
    if (task.kind === 'main') throw new Error('Main chat 不能归档');
    await this.deps.hub.withSite(ref.site, () => adapter.archiveTask!(task));
    this.taskCache.delete(ref.site);
  }
  async unarchive(ref: TaskRef): Promise<void> {
    const adapter = this.deps.adapters[ref.site];
    if (!adapter.unarchiveTask) throw new Error(`[${ref.site}] 不支持恢复归档`);
    // An archived chat is not in the normal task list, so resolve would fail: address it by name/URL directly.
    let task: Task;
    try {
      task = (await this.resolve(ref)).task;
    } catch {
      task = { id: ref.url ?? ref.name, name: ref.name, kind: 'side', url: ref.url };
    }
    await this.deps.hub.withSite(ref.site, () => adapter.unarchiveTask!(task));
    this.taskCache.delete(ref.site);
  }
  async remove(ref: TaskRef): Promise<void> {
    const { task, adapter } = await this.resolve(ref);
    if (!adapter.deleteTask) throw new Error(`[${ref.site}] 不支持删除`);
    if (task.kind === 'main') throw new Error('Main chat 不能删除');
    await this.deps.hub.withSite(ref.site, () => adapter.deleteTask!(task));
    this.taskCache.delete(ref.site);
    // A chat bound to the deleted task falls back to the default binding on its next message.
    for (const b of this.deps.router.all()) if (b.binding.site === ref.site && b.binding.task.name === task.name) this.deps.router.clear(b.chatKey);
  }

  async decide(ref: TaskRef, messageId: string, option: string): Promise<void> {
    const { task, adapter } = await this.resolve(ref);
    if (!adapter.decide) throw new Error(`[${ref.site}] 不支持代为授权`);
    await this.deps.hub.withSite(ref.site, () => adapter.decide!(task, messageId, option));
    this.deps.hub.resolveApprovals(ref.site, task.name, messageId);
  }

  /** Send text into the task; replies are published on the bus under chatKey web:<site>:<task>. */
  async send(ref: TaskRef, text: string, files: string[] = []): Promise<{ chatKey: string }> {
    const { task } = await this.resolve(ref);
    const chatKey = `web:${ref.site}:${task.name}`;
    this.deps.router.set(chatKey, { site: ref.site, task });
    const done = this.deps.hub.handle({ channel: 'web', chatKey, text, files, userName: 'web', addressed: true }, async () => {});
    // Uploaded files live in one staging directory per request; remove it once the send finished.
    if (files.length) void done.finally(() => rm(dirname(files[0]), { recursive: true, force: true })).catch(() => {});
    return { chatKey };
  }
}
