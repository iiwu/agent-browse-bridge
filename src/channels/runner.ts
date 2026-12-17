/**
 * Runner (the local cockpit for CLI coding agents) as a channel.
 *
 * Runner has no inbox for processes outside a mission (`runner msg read` is members-only), but two things are open
 * to an external operator: `mission feed <id> --watch --since <offset>` streams a mission's messages as JSON lines,
 * and `msg post --mission <id>` appends to the same feed as the person. So this channel tails the feeds of the
 * configured missions and treats a message that mentions the bot as a command; replies and proactive notices go
 * back through `msg post`, addressed to the sender's handle when there is one.
 *
 * chatKey is `runner:<mission id>`: each mission binds its own task like a Feishu chat does.
 */
import { spawn } from 'node:child_process';
import type { Channel, ChannelStatus, InboundMessage } from './types.js';
import { allowed, chunk } from './types.js';

export interface RunnerConfig {
  /** Path to runner.exe; default: the sidecar path Runner installs, or `runner` on PATH. */
  cli?: string;
  /** Missions to follow (ids or unique id prefixes). Required: the channel never tails everything. */
  missions: string[];
  /** Handles to serve; empty = everyone in the followed missions. */
  allow?: string[];
  /** Mention that addresses the bot in a message (default `@agent-bridge`). Messages without it are ignored. */
  mention?: string;
}

interface FeedEvent { id: string; ts: string; mission_id: string; kind: string; from: string | null; to: string | null; payload?: { text?: string } }
interface FeedLine { events?: Array<{ next_offset: number; event: FeedEvent }>; next_offset?: number; error?: string }

const SIDECAR = process.env.APPDATA ? `${process.env.APPDATA}\\com.wycstudios.runner\\bin\\runner.exe` : '';
const isWin = process.platform === 'win32';

export class RunnerChannel implements Channel {
  readonly id = 'runner';
  private st: ChannelStatus = { state: 'stopped' };
  private procs = new Map<string, ReturnType<typeof spawn>>();
  private offsets = new Map<string, number>();
  private stopped = false;
  private log: (msg: string) => void = console.log;

  constructor(private readonly cfg: RunnerConfig) {}

  setLog(log: (msg: string) => void): void { this.log = log; }

  status(): ChannelStatus {
    return { ...this.st, detail: `${this.cfg.missions.length} mission(s)${this.cfg.allow?.length ? ` · allow ${this.cfg.allow.length}` : ''}${this.st.detail ? ` · ${this.st.detail}` : ''}` };
  }

  private get cli(): string { return this.cfg.cli || (SIDECAR && isWin ? SIDECAR : 'runner'); }

  private run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const p = spawn(this.cli, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`runner ${args[0]} exit ${code}: ${out.trim().slice(0, 200)}`))));
    });
  }

  async start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    if (!this.cfg.missions?.length) throw new Error('runner: no missions configured');
    this.st = { state: 'starting', since: Date.now() };
    // Resolve the latest offset of each mission first so history is not replayed as commands.
    for (const m of this.cfg.missions) await this.resolveOffset(m);
    this.st = { state: 'running', since: Date.now() };
    for (const m of this.cfg.missions) this.tail(m, onMessage);
  }

  /** Latest feed offset: messages before it are history and are never replayed as commands. */
  private async resolveOffset(mission: string): Promise<void> {
    const r = await this.run(['mission', 'feed', mission, '--json', '--types', 'message']).catch((e: Error) => { this.log(`runner feed ${mission}: ${e.message}`); return ''; });
    let off = 0;
    try { off = Number((JSON.parse(r) as FeedLine).next_offset || 0); } catch { /* no feed yet */ }
    this.offsets.set(mission, off);
  }

  private tail(mission: string, onMessage: (m: InboundMessage) => Promise<void>): void {
    if (this.stopped) return;
    const since = this.offsets.get(mission) ?? 0;
    const p = spawn(this.cli, ['mission', 'feed', mission, '--watch', '--since', String(since), '--types', 'message', '--json'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.procs.set(mission, p);
    let buf = '';
    p.stdout.on('data', async (d) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        let ev: FeedEvent;
        try { ev = JSON.parse(line) as FeedEvent; } catch { continue; }
        // A watch line is the bare event (no offset); the reconnect offset comes from a fresh fetch in start()/exit.
        this.offsets.set(mission, (this.offsets.get(mission) ?? 0) + 1);
        void this.onEvent(mission, ev, onMessage).catch((e: unknown) => this.log(`runner ${mission}: ${(e as Error).message}`));
      }
    });
    p.stderr.on('data', (d) => { const s = String(d).trim(); if (s && !/exit|EPIPE/i.test(s)) this.log(`runner feed ${mission}: ${s.slice(0, 200)}`); });
    p.on('exit', (code) => {
      this.procs.delete(mission);
      if (this.stopped) return;
      // A watch ends when the mission is archived/stopped (exit 0) or on an error; reconnect after a pause either way,
      // the person may start a new mission under the same id prefix later.
      this.st = { state: 'disconnected', detail: `feed ${mission} ended (exit ${code}); reconnecting`, since: Date.now() };
      setTimeout(() => { if (!this.stopped) void this.resolveOffset(mission).then(() => { if (!this.stopped) { this.st = { state: 'running', since: Date.now() }; this.tail(mission, onMessage); } }); }, 10_000).unref();
    });
    p.on('error', (e) => this.log(`runner feed ${mission}: ${e.message}`));
  }

  private async onEvent(mission: string, ev: FeedEvent, onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    if (ev.kind !== 'message') return;
    const text = (ev.payload?.text || '').trim();
    const from = ev.from || 'human';
    if (!this.allowed(from)) return;
    const mention = this.cfg.mention || '@agent-bridge';
    // Runner refuses a leading "@name" unless it is a roster handle, so the bot is addressed by a mid-text mention
    // (or an explicit "to" when the person routes a message to the bot handle after adding it to the crew).
    const addressed = text.includes(mention);
    if (!addressed) return;
    // The command is what follows the mention ("hey @agent-bridge /tasks" -> "/tasks"); a trailing mention keeps
    // what precedes it ("/tasks @agent-bridge" -> "/tasks").
    const i = text.indexOf(mention);
    const after = text.slice(i + mention.length).replace(/^[\s,:：，-]+/, '').trim();
    const body = after || text.slice(0, i).replace(/[\s,:：，-]+$/, '').trim();
    if (!body) return;
    this.log(`runner/${mission} <- ${from}: ${body.slice(0, 80)}`);
    this.lastFrom.set(mission, from);
    await onMessage({ channel: this.id, chatKey: `runner:${mission}`, userId: from, userName: from, text: body, addressed: true });
  }

  private readonly lastFrom = new Map<string, string>();
  private allowed(from: string): boolean { return allowed(this.cfg.allow, from); }

  async send(chatKey: string, text: string): Promise<void> {
    const mission = chatKey.replace(/^runner:/, '');
    const to = this.lastFrom.get(mission);
    // Replies go to the mission feed; addressing the sender's handle makes it their inbox message, else it is a
    // plain feed post visible to everyone in the mission.
    const args = ['msg', 'post', '--mission', mission];
    if (to && to !== 'human') args.push('--to', to);
    args.push(text);
    for (const part of chunk(text)) {
      const a = part === text ? args : [...args.slice(0, args.length - 1), part];
      await this.run(a);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const p of this.procs.values()) p.kill();
    this.procs.clear();
    this.st = { state: 'stopped' };
  }
}
