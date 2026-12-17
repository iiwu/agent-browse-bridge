/**
 * Feishu (Lark) channel via the official SDK's WS long-connection client (no public IP needed).
 * Events: im.message.receive_v1 (p2p / group @bot / topics). Send: im.v1.message.create / reply.
 * The SDK is loaded lazily so the hub runs without it when Feishu is disabled.
 */
import type { Channel, ChannelStatus, InboundMessage } from './types.js';
import { allowed, chunk } from './types.js';

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  /** Optional verification token / encrypt key from the app's Event Subscription page. */
  encryptKey?: string;
  verificationToken?: string;
  /** When non-empty, only these open_id / chat_id values are served. */
  allow?: string[];
}

type Lark = any;

export class FeishuChannel implements Channel {
  readonly id = 'feishu';
  private client!: Lark;
  private ws!: Lark;
  private readonly seen = new Set<string>();
  private readonly targets = new Map<string, { chatId: string; rootId?: string; messageId: string }>();
  private st: ChannelStatus = { state: 'stopped' };
  private log: (msg: string) => void = console.log;

  constructor(private readonly cfg: FeishuConfig) {}

  status(): ChannelStatus {
    return { ...this.st, detail: `${this.cfg.appId}${this.cfg.allow?.length ? ` · allow ${this.cfg.allow.length}` : ''}` };
  }

  async start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    this.st = { state: 'starting', since: Date.now() };
    const lark: Lark = await import('@larksuiteoapi/node-sdk');
    this.client = new lark.Client({ appId: this.cfg.appId, appSecret: this.cfg.appSecret, appType: lark.AppType.SelfBuild, larkConfig: { requestTimeout: 30_000 } });
    const dispatcher = new lark.EventDispatcher({ encryptKey: this.cfg.encryptKey, verificationToken: this.cfg.verificationToken }).register({
      'im.message.receive_v1': async (data: any) => {
        try {
          await this.onEvent(data, onMessage);
        } catch (e) {
          this.log(`feishu: handler error: ${(e as Error).message}`);
        }
        return { success: true };
      },
    });
    this.ws = new lark.WSClient({ appId: this.cfg.appId, appSecret: this.cfg.appSecret, eventDispatcher: dispatcher, autoReconnect: true,
      // The SDK exposes reconnect hooks through the client instance; keep state honest where we can observe it.
    });
    try {
      await this.ws.start();
    } catch (e) {
      this.st = { state: 'error', detail: (e as Error).message, since: Date.now() };
      throw e;
    }
    this.st = { state: 'connected', since: Date.now() };
    this.log('feishu: WS long connection started');
  }


  private async onEvent(data: any, onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    const msg = data?.message;
    if (!msg) return;
    const sender = data?.sender;
    // Only human users (bot messages and our own echoes are skipped).
    if (sender?.sender_type && sender.sender_type !== 'user') return;
    const messageId: string = msg.message_id;
    if (!messageId || this.seen.has(messageId)) return;
    this.seen.add(messageId);
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value as string);

    const chatId: string = msg.chat_id;
    const openId: string | undefined = sender?.sender_id?.open_id;
    const unionId: string | undefined = sender?.sender_id?.union_id;
    if (!allowed(this.cfg.allow, openId, unionId, chatId)) return;

    const text = this.extractText(msg);
    if (!text) return;
    const chatKey = msg.root_id ? `${chatId}#${msg.root_id}` : chatId;
    this.targets.set(chatKey, { chatId, rootId: msg.root_id || undefined, messageId });
    await onMessage({
      channel: this.id,
      chatKey,
      userId: openId ?? unionId,
      userName: sender?.sender_id?.user_id ?? openId,
      text,
      messageId,
      addressed: true,
    });
  }

  private extractText(msg: any): string {
    let content: any = {};
    try {
      content = JSON.parse(msg.content ?? '{}');
    } catch {
      return '';
    }
    let text = '';
    if (msg.message_type === 'text') text = content.text ?? '';
    else if (msg.message_type === 'post') {
      text = (content.content ?? [])
        .flatMap((line: any[]) => line.map((run: any) => run.text ?? ''))
        .join('');
    } else {
      return ''; // images / files etc. are not forwarded in v0
    }
    for (const m of msg.mentions ?? []) text = text.split(m.key ?? '').join('');
    text = text.replace(/@_user_\d+/g, '').trim();
    return text;
  }

  async send(chatKey: string, text: string): Promise<void> {
    const target = this.targets.get(chatKey);
    if (!target) throw new Error(`feishu: no target for ${chatKey}`);
    for (const part of chunk(text)) {
      const data = { msg_type: 'text' as const, content: JSON.stringify({ text: part }) };
      if (target.rootId) {
        await this.client.im.message.reply({ path: { message_id: target.messageId }, data });
      } else {
        await this.client.im.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: target.chatId, ...data } });
      }
    }
  }

  async stop(): Promise<void> {
    try {
      await this.ws?.close?.();
    } catch {
      /* ignore */
    }
    this.st = { state: 'stopped' };
  }

  /** Called by the hub when an event arrives, so the status page shows live activity. */
  noteActivity(): void {
    if (this.st.state !== 'connected') this.st = { state: 'connected', since: Date.now() };
  }
}
