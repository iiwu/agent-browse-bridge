/**
 * In-process event bus: log lines, Browse call traces (tagged with the chat that caused them) and replies.
 * The web console subscribes via SSE; nothing here leaves the machine.
 */
import { EventEmitter } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';

export interface TraceEvent {
  ts: number;
  chatKey?: string;
  tool: string;
  args: string;
  ms: number;
  ok: boolean;
  error?: string;
}

export interface LogEvent {
  ts: number;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface ReplyEvent {
  ts: number;
  channel: string;
  chatKey: string;
  text: string;
}

export interface InboundEvent {
  ts: number;
  channel: string;
  chatKey: string;
  text: string;
}

type Events = { trace: [TraceEvent]; log: [LogEvent]; reply: [ReplyEvent]; inbound: [InboundEvent] };

class Bus extends EventEmitter<Events> {
  readonly traces: TraceEvent[] = [];
  readonly logs: LogEvent[] = [];
  readonly replies: ReplyEvent[] = [];
  readonly inbounds: InboundEvent[] = [];
  /** Process-level sink (supervisor pipes stdout to logs/hub-<date>.log); the console's own copy is the SSE stream. */
  sink: ((line: string) => void) | null = null;

  private push<T>(arr: T[], e: T, max = 400): void {
    arr.push(e);
    if (arr.length > max) arr.shift();
  }

  trace(e: TraceEvent): void {
    e.chatKey ??= als.getStore()?.chatKey;
    this.push(this.traces, e);
    this.emit('trace', e);
  }

  log(level: LogEvent['level'], message: string): void {
    const e: LogEvent = { ts: Date.now(), level, message };
    this.push(this.logs, e);
    this.emit('log', e);
    if (this.sink) { const t = new Date(e.ts).toISOString().slice(11, 19); this.sink(`${t} ${level === 'info' ? '' : level.toUpperCase() + ' '}${message}`); }
  }

  reply(e: ReplyEvent): void {
    this.push(this.replies, e);
    this.emit('reply', e);
  }

  inbound(e: InboundEvent): void {
    this.push(this.inbounds, e);
    this.emit('inbound', e);
  }
}

export const bus = new Bus();

/** Identifies which chat a piece of async work (and its Browse calls) belongs to. */
export const als = new AsyncLocalStorage<{ chatKey: string }>();
