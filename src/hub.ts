/**
 * Hub: deterministic message flow between IM channels and the two site adapters. No model involved.
 *   text      -> bound task -> send -> wait reply -> push back
 *   /tasks    -> list hark projects + muse side chats (numbered; `/use <n>` refers to this list)
 *   /use      -> /use <n> | /use <site> <name>
 *   /cur      -> current binding + recent messages
 *   /status   -> relay / extension / tabs
 */
import { familyOf, type ApprovalRequest, type SiteAdapter, type SiteId, type Task } from './adapters/types.js';
import { waitReply, type TrackerOptions } from './tracker.js';
import type { Router } from './router.js';
import type { InboundMessage } from './channels/types.js';
import { chunk } from './channels/types.js';
import { als, bus } from './bus.js';

const HELP = [
  '直接发文字 → 转发到当前绑定的任务并回传回复',
  '/tasks [hark|muse]  列出任务（带编号）',
  '/use <编号>  或  /use <hark|muse> <任务名>',
  '/cur   当前绑定 + 最近消息',
  '/status  Browse relay / 扩展 / 标签页',
  '/help',
].join('\n');

// Trailing UI strings that may follow the transcript on hark.
const TAIL_NOISE = /\s*(Message Hark|Message|Add attachment|Start dictation|New project)\s*$/;

export interface HubDeps {
  adapters: Record<SiteId, SiteAdapter>;
  router: Router;
  tracker: TrackerOptions;
  status: () => Promise<unknown>;
  log?: (msg: string) => void;
}

export class Hub {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly siteLocks = new Map<SiteId, Promise<void>>();
  /** Authorizations the agent is waiting for, per chat: the next message from that chat decides them. */
  private readonly approvals = new Map<string, { site: SiteId; task: Task; marker: string; approval: ApprovalRequest; asked: number }>();
  private static readonly YES = /^(同意|允许|批准|批准了?|同意了?|ok|okay|yes|y|approve|allow|accept)$/i;
  private static readonly NO = /^(拒绝|不同意|不允许|否决|no|deny|reject|decline|n)$/i;
  private readonly log: (msg: string) => void;

  constructor(private readonly deps: HubDeps) {
    this.log = deps.log ?? ((m) => bus.log('info', m));
  }

  /** Entry point for channels; serializes per chat so one task never gets interleaved input. */
  handle(m: InboundMessage, reply: (text: string) => Promise<void>): Promise<void> {
    this.deps.router.touch(m.chatKey);
    bus.inbound({ ts: Date.now(), channel: m.channel, chatKey: m.chatKey, text: m.text });
    const emit = async (text: string) => {
      await reply(text);
      bus.reply({ ts: Date.now(), channel: m.channel, chatKey: m.chatKey, text });
    };
    const prev = this.queues.get(m.chatKey) ?? Promise.resolve();
    const next = prev
      .then(() => als.run({ chatKey: m.chatKey }, () => this.process(m, emit)))
      .catch((e) => {
        this.log(`error: ${(e as Error).message}`);
        return emit(`⚠️ ${(e as Error).message}`);
      })
      .catch((e) => this.log(`reply failed: ${(e as Error).message}`));
    this.queues.set(m.chatKey, next);
    return next;
  }

  /** Record a pending question for the chat and tell the user once; returns false so the reply wait stops. */
  private askApproval(chatKey: string, site: SiteId, task: Task, marker: string, approval: ApprovalRequest, reply: (t: string) => Promise<void>): false {
    const prev = this.approvals.get(chatKey);
    if (!prev || prev.approval.messageId !== approval.messageId) {
      this.setApproval(chatKey, site, task, marker, approval);
      this.log(`${site}:${task.name} ${approval.kind === 'choice' ? 'offers a choice' : 'asks for authorization'}: ${approval.summary.slice(0, 120)}`);
      void reply(Hub.formatQuestion(site, task.name, approval)).catch(() => {});
    }
    return false;
  }

  /** A question the agent waits behind: the next "同意 / 拒绝 / 选项名" from this chat is carried out (process). The notifier registers proactive ones. */
  setApproval(chatKey: string, site: SiteId, task: Task, marker: string, approval: ApprovalRequest): void {
    this.approvals.set(chatKey, { site, task, marker, approval, asked: Date.now() });
  }

  /** The one message a chat gets about a question, whichever path found it. */
  static formatQuestion(site: SiteId, taskName: string, approval: ApprovalRequest): string {
    const how = approval.yesOption && approval.noOption && approval.yesOption !== approval.noOption
      ? `回复选项名，或「同意」＝「${approval.yesOption}」/「拒绝」＝「${approval.noOption}」`
      : `回复「同意」或「拒绝」${approval.options.length > 2 ? '，或直接回复选项名' : ''}`;
    return `🔔 ${site}:${taskName} ${approval.kind === 'choice' ? '请你选择' : '请求授权'}：\n${approval.summary}\n选项：${approval.options.join(' / ')}\n${how}`;
  }

  /** Take the site lock only when it is free this instant (null otherwise): for background observers that must never queue. */
  async trySite(site: SiteId): Promise<(() => void) | null> {
    const prev = this.siteLocks.get(site) ?? Promise.resolve();
    const free = await Promise.race([prev.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 0))]);
    if (!free) return null;
    let settle!: () => void;
    const mine = new Promise<void>((r) => (settle = r));
    this.siteLocks.set(site, prev.then(() => mine));
    return () => settle();
  }

  /** The question was answered elsewhere (the console clicked it): no chat owes a decision any more. */
  resolveApprovals(site: SiteId, taskName: string, messageId?: string): void {
    for (const [k, p] of this.approvals) {
      if (p.site === site && p.task.name === taskName && (!messageId || p.approval.messageId === messageId)) this.approvals.delete(k);
    }
  }

  /** One site = one browser tab: never let two chats drive the same tab at once. */
  async withSite<T>(site: SiteId, fn: () => Promise<T>, maxWaitMs?: number): Promise<T> {
    const prev = this.siteLocks.get(site) ?? Promise.resolve();
    let released = false;
    let settle!: () => void;
    const mine = new Promise<void>((r) => (settle = r));
    const release = () => {
      if (released) return;
      released = true;
      settle();
    };
    this.siteLocks.set(site, prev.then(() => mine));
    if (maxWaitMs === undefined) {
      await prev.catch(() => undefined);
    } else {
      // Console reads must answer: fail instead of queueing behind an operation that may hold the tab for minutes.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = Promise.race([prev, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${site} 正忙：正在发送或等待回复（或页面卡住），先显示上次的任务列表`)), maxWaitMs);
      })]).finally(() => clearTimeout(timer));
      try {
        await waited;
      } catch (e) {
        release();
        throw e;
      }
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async process(m: InboundMessage, reply: (text: string) => Promise<void>): Promise<void> {
    const text = m.text.trim();
    const files = m.files ?? [];
    if (!text && !files.length) return;
    if (text.startsWith('/')) return this.command(m, text, reply);

    const pending = this.approvals.get(m.chatKey);
    const optionHit = pending ? pending.approval.options.find((o) => o.toLowerCase() === text.toLowerCase()) : undefined;
    if (pending && (Hub.YES.test(text) || Hub.NO.test(text) || optionHit)) {
      // The agent asked this chat something (a permission gate on hark, offered choices on muse): this message is the answer.
      const approval = pending.approval;
      const yes = !!optionHit || Hub.YES.test(text);
      const option = optionHit ?? (yes ? approval.yesOption ?? 'approve' : approval.noOption ?? 'deny');
      const adapter = this.deps.adapters[pending.site];
      let posted: string | void = undefined;
      try {
        posted = await this.withSite(pending.site, async () => adapter.decide?.(pending.task, approval.messageId, option));
      } catch (e) {
        this.approvals.delete(m.chatKey);
        return reply(`⚠️ 没能替你选择「${option}」：${(e as Error).message}`);
      }
      this.approvals.delete(m.chatKey);
      const chosen = optionHit ?? (approval.kind === 'choice' && typeof posted === 'string' && posted ? posted : '');
      await reply(chosen ? `✅ 已选择「${chosen}」，继续等待回复…` : yes ? '✅ 已同意，继续等待回复…' : '🚫 已拒绝，继续等待回复…');
      // muse posts the chosen option as the user's message: the reply is whatever follows that text.
      const marker = typeof posted === 'string' && posted.trim() ? posted : pending.marker;
      const result = await waitReply(adapter, marker, this.deps.tracker, (s) => {
        if (s.approval && s.approval.messageId !== approval.messageId) return this.askApproval(m.chatKey, pending.site, pending.task, marker, s.approval, reply);
      });
      const body = result.interrupted ? '' : polish(result.text);
      this.log(`${pending.site}:${pending.task.name} ${result.timedOut ? 'timed out' : result.interrupted ? 'waiting for the user' : 'done'} in ${Math.round(result.elapsedMs / 1000)}s · ${body.length} chars`);
      if (result.interrupted) return;
      if (!body) return reply(`⚠️ ${pending.site}:${pending.task.name} 没有返回内容（超时 ${Math.round(result.elapsedMs / 1000)}s）`);
      for (const part of chunk(body)) await reply(part);
      return;
    }
    if (pending && !Hub.YES.test(text) && !Hub.NO.test(text)) {
      if (pending.approval.kind !== 'choice') {
        return reply(`⏸ ${pending.site}:${pending.task.name} 正在等待你的授权，先处理它：
${pending.approval.summary}
回复「同意」或「拒绝」${pending.approval.options.length > 2 ? `（可选：${pending.approval.options.join(' / ')}，直接回复选项名）` : ''}`);
      }
      // An offered choice is a shortcut, not a gate: a typed answer goes to the agent as usual.
      this.approvals.delete(m.chatKey);
    }
    const binding = this.deps.router.get(m.chatKey);
    const adapter = this.deps.adapters[binding.site];
    const label = `${binding.site}:${binding.task.name}`;
    this.log(`${m.channel}/${m.chatKey} -> ${label}: ${files.length ? `[${files.length} 文件] ` : ''}${text.slice(0, 80)}`);
    const t0 = Date.now();
    let acked = false;
    return this.withSite(binding.site, async () => {
      await adapter.ensureReady();
      await adapter.openTask(binding.task);
      if (files.length) await adapter.uploadFiles(binding.task, files);
      await adapter.send(text);
      // For attachment-only sends the file name is the marker whose following text is the reply.
      const marker = text || files.map((f) => f.split(/[\\/]/).pop()).join(' ');
      const result = await waitReply(adapter, marker, this.deps.tracker, (s) => {
        if (s.approval) return this.askApproval(m.chatKey, binding.site, binding.task, marker, s.approval, reply);
        if (!acked && !s.afterUser && Date.now() - t0 > 20_000) {
          acked = true;
          void reply(`⏳ ${label} 仍在处理中（或排队中）…`).catch(() => {});
        }
      });
      const body = result.interrupted ? '' : polish(result.text);
      this.log(`${label} ${result.timedOut ? 'timed out' : result.interrupted ? 'waiting for the user' : 'done'} in ${Math.round(result.elapsedMs / 1000)}s · ${body.length} chars`);
      if (result.interrupted) return;
      if (!body) return reply(`⚠️ ${label} 没有返回内容（超时 ${Math.round(result.elapsedMs / 1000)}s）`);
      const prefix = result.timedOut ? `（超时，部分回复）\n` : '';
      for (const part of chunk(prefix + body)) await reply(part);
    });
  }

  private async command(m: InboundMessage, text: string, reply: (t: string) => Promise<void>): Promise<void> {
    const [cmd, ...args] = text.slice(1).split(/\s+/);
    switch (cmd) {
      case 'help':
        return reply(HELP);
      case 'status':
        return reply('```' + JSON.stringify(await this.deps.status(), null, 1).slice(0, 3000) + '```');
      case 'cur': {
        const b = this.deps.router.get(m.chatKey);
        const adapter = this.deps.adapters[b.site];
        const [cur, recent] = await this.withSite(b.site, async () => [await adapter.currentTask().catch(() => null), await adapter.lastMessages(3).catch((e) => [`(读取失败: ${(e as Error).message})`])] as const);
        return reply(`绑定: ${b.site}:${b.task.name}\n页面: ${cur?.name ?? '?'} ${cur?.url ?? ''}\n最近: ${recent.join('\n').slice(-600)}`);
      }
      case 'tasks': {
        const keys = Object.keys(this.deps.adapters) as SiteId[];
        const sites: SiteId[] = keys.includes(args[0] as SiteId) ? [args[0] as SiteId] : keys;
        const all: Array<Task & { site: SiteId }> = [];
        for (const site of sites) {
          const adapter = this.deps.adapters[site];
          const tasks = await this.withSite(site, () => adapter.listTasks()).catch((e) => [{ id: '!', name: `(读取失败: ${(e as Error).message})`, kind: 'main' } as Task]);
          for (const t of tasks) all.push({ ...t, site });
        }
        this.deps.router.rememberTasks(m.chatKey, all);
        const lines = all.map((t, i) => `${i + 1}. [${t.site}] ${t.name}${t.kind === 'main' ? '（主对话）' : ''}`);
        const b = this.deps.router.get(m.chatKey);
        return reply(`任务列表（/use <编号> 切换）\n${lines.join('\n')}\n当前绑定: ${b.site}:${b.task.name}`);
      }
      case 'use': {
        if (!args.length) return reply('用法: /use <编号>  或  /use <hark|muse> <任务名>');
        let pick: (Task & { site: SiteId }) | null = null;
        if (args.length === 1 && /^\d+$/.test(args[0])) {
          pick = (this.deps.router.taskByIndex(m.chatKey, Number(args[0])) as (Task & { site: SiteId }) | null) ?? null;
          if (!pick) return reply(`没有编号 ${args[0]}，先发 /tasks`);
        } else {
          const site = args[0] as SiteId;
          if (!(site in this.deps.adapters)) return reply('站点只能是 ' + Object.keys(this.deps.adapters).join(' / '));
          const rest = args.slice(1).join(' ').trim();
          if (/^https?:\/\//i.test(rest)) {
            // Deep link: /use muse https://muse.ai/thread/<id> | /use hark https://hark.com/project/<id>
            pick = { id: rest, name: rest, kind: familyOf(site) === 'muse' ? 'side' : 'project', site, url: rest };
          } else {
            const tasks = await this.withSite(site, () => this.deps.adapters[site].listTasks());
            const t = this.deps.router.taskByName(site, rest, tasks);
            if (!t) return reply(`[${site}] 没有叫 "${rest}" 的任务：\n` + tasks.map((x) => ' - ' + x.name).join('\n'));
            pick = { ...t, site };
          }
        }
        // Validate by opening it now so the next message goes straight out.
        await this.withSite(pick.site, () => this.deps.adapters[pick.site].openTask(pick));
        this.deps.router.set(m.chatKey, { site: pick.site, task: pick });
        return reply(`✅ 已切换到 [${pick.site}] ${pick.name}`);
      }
      case 'stop':
        return reply('（/stop 尚未实现：两站的 Stop 按钮会在 v0.2 接入）');
      default:
        return reply(`未知命令 /${cmd}\n${HELP}`);
    }
  }
}

function polish(text: string): string {
  return text.replace(TAIL_NOISE, '').trim();
}
