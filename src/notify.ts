/**
 * Proactive notices. While nobody is waiting for a reply, watch the conversation each site's tab shows and tell the
 * chats bound to it (IM) and the console when the agent speaks on its own, offers a choice or asks for authorization,
 * or when the composer gets blocked (quota). Deterministic: signature polling + transcript diff; no model.
 *
 * - observes only while the site lock is free (a send holds it for minutes and delivers its own reply); after a busy
 *   period the baseline is taken again silently, so a reply the hub already delivered is never repeated
 * - a change counts only once the page has been quiet for a poll (no typing indicator / stop button)
 * - a pending question is registered with the hub for every chat bound to the task, so "同意 / 拒绝 / 选项名" sent
 *   there is carried out exactly like after a hub-initiated wait
 */
import type { ApprovalRequest, SiteAdapter, SiteId, Task, Transcript, TranscriptMessage } from './adapters/types.js';
import { Hub } from './hub.js';
import type { Router } from './router.js';
import type { Channel } from './channels/types.js';
import { chunk } from './channels/types.js';
import { bus } from './bus.js';

export interface NotifyConfig {
  enabled?: boolean;
  /** Poll interval per site while idle. */
  pollMs?: number;
}

interface Watched {
  taskId: string;
  /** Signature at the last processed quiet state. */
  sig: string | null;
  /** Signature seen on the previous poll and when: a change is processed only on the poll after it stopped changing. */
  seenSig: string | null;
  seenAt: number;
  /** Transcript tail: ids plus role|time|text fingerprints (the page may drop older rows, so ids alone are not enough). */
  ids: string[];
  prints: Set<string>;
  /** Text of the newest user message: the marker to wait from after a question is answered. */
  lastUserText: string;
  approvalId?: string;
  blocked?: string;
  resync: boolean;
  lastAt?: number;
  lastNotice?: string;
}

const fp = (m: TranscriptMessage) => `${m.role}|${m.time}|${m.text.slice(0, 200)}`;
const TAIL = 60;

export class Notifier {
  private readonly watched = new Map<SiteId, Watched>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly log: (m: string) => void;

  constructor(
    private readonly deps: {
      adapters: Record<SiteId, SiteAdapter>;
      hub: Hub;
      router: Router;
      channelOf: (chatKey: string) => Channel | undefined;
      config: NotifyConfig;
      log?: (m: string) => void;
    },
  ) {
    this.log = deps.log ?? ((m) => bus.log('info', m));
  }

  get enabled(): boolean {
    return this.deps.config.enabled !== false;
  }

  start(): void {
    if (this.timer || !this.enabled) return;
    const ms = this.deps.config.pollMs ?? 20_000;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref?.();
    this.log(`notify: 空闲时每 ${ms / 1000}s 看一眼两个站点的当前对话`);
    // First pass right away: it only records the baseline.
    setTimeout(() => void this.tick(), 3_000).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): unknown {
    return {
      enabled: this.enabled,
      pollMs: this.deps.config.pollMs ?? 20_000,
      sites: Object.fromEntries(
        [...this.watched].map(([site, w]) => [
          site,
          { taskId: w.taskId || null, lastPollAt: w.lastAt ? new Date(w.lastAt).toISOString() : null, lastNotice: w.lastNotice ?? null, resync: w.resync },
        ]),
      ),
    };
  }

  private async tick(): Promise<void> {
    for (const site of Object.keys(this.deps.adapters) as SiteId[]) await this.poll(site);
  }

  private async poll(site: SiteId): Promise<void> {
    const a = this.deps.adapters[site];
    const w: Watched = this.watched.get(site) ?? { taskId: '', sig: null, seenSig: null, seenAt: 0, ids: [], prints: new Set(), lastUserText: '', resync: false };
    this.watched.set(site, w);
    const release = await this.deps.hub.trySite(site);
    if (!release) {
      w.resync = true;
      return;
    }
    try {
      w.lastAt = Date.now();
      const sig = await a.signature?.().catch(() => null);
      if (!sig) return; // no tab / page not answering: nothing to watch
      const task = await a.currentTask().catch(() => null);
      if (!task) return;
      const act = await a.activity?.().catch(() => null);
      const question = (await a.readState('').catch(() => null))?.approval;
      if (w.sig === null || w.resync || task.id !== w.taskId) {
        const tx = await a.readTranscript().catch(() => null);
        this.remember(w, tx);
        w.taskId = task.id;
        w.sig = sig;
        w.seenSig = sig;
        w.seenAt = Date.now();
        w.approvalId = question?.messageId;
        w.blocked = act?.blocked;
        w.resync = false;
        return;
      }
      if (act?.busy) return; // still generating: wait for quiet
      if (sig !== w.seenSig) {
        w.seenSig = sig;
        w.seenAt = Date.now();
        return;
      }
      if (Date.now() - w.seenAt < 5_000) return;
      if (sig !== w.sig) {
        // Quiet, and different from what was last processed: what did the agent say since?
        const knownIds = w.ids;
        const knownPrints = w.prints;
        const tx = await a.readTranscript().catch(() => null);
        w.sig = sig;
        const msgs = tx?.messages ?? [];
        let cut = -1;
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (knownIds.includes(msgs[i].id)) {
            cut = i;
            break;
          }
        }
        const said = msgs.slice(cut + 1).filter((m) => m.role === 'assistant' && m.text.trim() && !knownPrints.has(fp(m))).map((m) => m.text.trim());
        this.remember(w, tx);
        // A reply that ends in a question is announced once, as that question (it carries the text).
        const asksNow = !!question && question.messageId !== w.approvalId;
        if (said.length && !asksNow) await this.emit(site, task, 'reply', `💬 ${site}:${task.name} 新回复：\n${said.join('\n\n').slice(0, 1500)}`);
      }
      await this.checks(site, task, w, act, question);
    } catch (e) {
      this.log(`notify ${site}: ${(e as Error).message}`);
    } finally {
      release();
    }
  }

  /** Transcript tail into the watch: ids, fingerprints, newest user text. */
  private remember(w: Watched, tx: Transcript | null): void {
    const msgs = tx?.messages ?? [];
    w.ids = msgs.slice(-TAIL).map((m) => m.id);
    for (const m of msgs.slice(-TAIL)) w.prints.add(fp(m));
    if (w.prints.size > 4 * TAIL) w.prints = new Set([...w.prints].slice(-2 * TAIL));
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && msgs[i].text.trim()) {
        w.lastUserText = msgs[i].text.trim();
        break;
      }
    }
  }

  /** A question on the newest message (offered choices, an authorization gate) and a blocked composer. */
  private async checks(site: SiteId, task: Task, w: Watched, act: { blocked?: string } | null | undefined, ap: ApprovalRequest | undefined): Promise<void> {
    if (ap && ap.messageId !== w.approvalId) {
      w.approvalId = ap.messageId;
      // Register for every chat that cares, so an answer there is carried out (the hub's decision path).
      for (const chatKey of this.audience(site, task)) this.deps.hub.setApproval(chatKey, site, task, w.lastUserText, ap);
      await this.emit(site, task, ap.kind === 'choice' ? 'choice' : 'approval', Hub.formatQuestion(site, task.name, ap));
    } else if (!ap) {
      w.approvalId = undefined;
    }
    const blocked = act?.blocked;
    if (blocked && blocked !== w.blocked) {
      w.blocked = blocked;
      await this.emit(site, task, 'blocked', `⚠️ ${site}:${task.name} 暂时无法发送：${blocked.slice(0, 200)}`);
    } else if (!blocked) {
      w.blocked = undefined;
    }
  }

  /** The console's chat for this task plus every IM chat bound to it. */
  private audience(site: SiteId, task: Task): string[] {
    const keys = [`web:${site}:${task.name}`];
    for (const { chatKey, binding } of this.deps.router.all()) {
      if (binding.site === site && binding.task.name === task.name && !keys.includes(chatKey)) keys.push(chatKey);
    }
    return keys;
  }

  private async emit(site: SiteId, task: Task, kind: 'reply' | 'choice' | 'approval' | 'blocked', text: string): Promise<void> {
    const w = this.watched.get(site);
    if (w) w.lastNotice = `${kind}: ${text.replace(/\s+/g, ' ').slice(0, 140)}`;
    this.log(`notify ${kind} ${site}:${task.name}`);
    for (const chatKey of this.audience(site, task)) {
      if (chatKey.startsWith('web:')) {
        bus.reply({ ts: Date.now(), channel: 'notify', chatKey, text });
        continue;
      }
      const ch = this.deps.channelOf(chatKey);
      if (!ch) continue;
      for (const part of chunk(text)) await ch.send(chatKey, part).catch((e: unknown) => this.log(`notify → ${chatKey}: ${(e as Error).message}`));
    }
  }
}
