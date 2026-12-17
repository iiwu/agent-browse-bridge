/**
 * DingTalk channel via the official `dingtalk-stream` SDK (Stream mode = WebSocket, no public IP needed).
 * Replies go through the inbound message's sessionWebhook (valid ~2 h after the user's message);
 * long-running agents that outlive it should be served via the robot API (TODO v0.2).
 */
import type { Channel, ChannelStatus, InboundMessage } from './types.js';
import { allowed, chunk } from './types.js';

export interface DingtalkConfig {
  clientId: string; // AppKey
  clientSecret: string; // AppSecret
  /** Optional robotCode (usually == clientId) for proactive sends. */
  robotCode?: string;
  /** When non-empty, only these staffIds / conversationIds are served. */
  allow?: string[];
}

type DT = any;

export class DingtalkChannel implements Channel {
  readonly id = 'dingtalk';
  private client!: DT;
  private readonly targets = new Map<string, { sessionWebhook: string; expiresAt?: number }>();
  private log: (msg: string) => void = console.log;
  private st: ChannelStatus = { state: 'stopped' };

  constructor(private readonly cfg: DingtalkConfig) {}

  status(): ChannelStatus {
    return { ...this.st, detail: `${this.cfg.clientId}${this.cfg.allow?.length ? ` · allow ${this.cfg.allow.length}` : ''}` };
  }

  async start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    this.st = { state: 'starting', since: Date.now() };
    try {
      const mod: DT = await import('dingtalk-stream');
      const DingTalkStream = mod.DingTalkStream ?? mod.default?.DingTalkStream ?? mod.default;
      this.client = new DingTalkStream({ clientId: this.cfg.clientId, clientSecret: this.cfg.clientSecret });
      this.client.registerChatBotCallback(async (msg: DT) => {
        try {
          await this.onEvent(msg, onMessage);
        } catch (e) {
          this.log(`dingtalk: handler error: ${(e as Error).message}`);
        }
      });
      await this.client.start();
    } catch (e) {
      this.st = { state: 'error', detail: (e as Error).message, since: Date.now() };
      throw e;
    }
    this.st = { state: 'connected', since: Date.now() };
    this.log('dingtalk: stream started');
  }

  private async onEvent(msg: DT, onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    const conversationId: string | undefined = msg?.conversationId;
    const staffId: string | undefined = msg?.senderStaffId;
    const text: string = (msg?.text?.content ?? '').trim();
    if (!conversationId || !text) return;
    if (!allowed(this.cfg.allow, staffId, conversationId)) return;
    // In groups the bot only receives @messages; strip the leading mention if present.
    const clean = text.replace(/^@\S+\s*/, '').trim();
    if (!clean) return;
    const expiresAt = msg.sessionWebhookExpiredTime ? Number(msg.sessionWebhookExpiredTime) : undefined;
    this.targets.set(conversationId, { sessionWebhook: msg.sessionWebhook, expiresAt });
    await onMessage({
      channel: this.id,
      chatKey: conversationId,
      userId: staffId,
      userName: msg.senderNick,
      text: clean,
      messageId: msg.msgId,
      addressed: true,
    });
  }

  async send(chatKey: string, text: string): Promise<void> {
    const t = this.targets.get(chatKey);
    if (!t?.sessionWebhook) throw new Error(`dingtalk: no sessionWebhook for ${chatKey}`);
    if (t.expiresAt && Date.now() > t.expiresAt) throw new Error('dingtalk: sessionWebhook expired (agent took too long); proactive robot send not implemented yet');
    for (const part of chunk(text)) {
      const res = await fetch(t.sessionWebhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: part } }),
      });
      if (!res.ok) throw new Error(`dingtalk: webhook HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
  }

  async stop(): Promise<void> {
    try {
      await this.client?.stop?.();
    } catch {
      /* ignore */
    }
    this.st = { state: 'stopped' };
  }
}
