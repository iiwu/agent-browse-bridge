/** An inbound IM message, normalized across channels. */
export interface InboundMessage {
  channel: string;
  /** Routing key: Feishu chat_id (+ root_id for topics), DingTalk conversationId, 'console' for the CLI. */
  chatKey: string;
  userId?: string;
  userName?: string;
  text: string;
  /** Local files (absolute paths readable by the relay) to attach before sending; text may be empty then. */
  files?: string[];
  messageId?: string;
  /** True when the bot was mentioned / addressed (group chats); always true for p2p and console. */
  addressed: boolean;
}

export interface Channel {
  readonly id: string;
  start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void>;
  send(chatKey: string, text: string): Promise<void>;
  stop(): Promise<void>;
  status(): ChannelStatus;
}

export interface ChannelStatus {
  state: 'stopped' | 'starting' | 'running' | 'connected' | 'disconnected' | 'error';
  detail?: string;
  since?: number;
}

/** Split long replies into chunks IMs accept (Feishu text limit ~150 KB but cards/practical limits are smaller). */
export function chunk(text: string, max = 3000): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

export function allowed(list: string[] | undefined, ...ids: Array<string | undefined>): boolean {
  if (!list || list.length === 0) return true;
  return ids.some((id) => !!id && list.includes(id));
}
