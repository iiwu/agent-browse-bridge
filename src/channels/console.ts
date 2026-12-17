import { createInterface } from 'node:readline';
import type { Channel, ChannelStatus, InboundMessage } from './types.js';

/** Local CLI channel for testing without IM credentials. chatKey is always 'console'. */
export class ConsoleChannel implements Channel {
  readonly id = 'console';
  private rl: ReturnType<typeof createInterface> | null = null;
  private since?: number;
  /** When true, stdin closing does not end the process (the web console keeps it alive). */
  constructor(private readonly keepAlive = false) {}

  async start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    this.since = Date.now();
    this.rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'you> ' });
    this.rl.on('line', (line) => {
      const text = line.trim();
      if (!text) {
        this.rl?.prompt();
        return;
      }
      if (text === '/quit' || text === '/exit') {
        this.rl?.close();
        process.exit(0);
      }
      void onMessage({ channel: this.id, chatKey: 'console', userName: process.env.USERNAME, text, addressed: true }).finally(() => this.rl?.prompt());
    });
    this.rl.on('close', () => {
      this.rl = null;
      if (!this.keepAlive) process.exit(0);
    });
    this.rl.prompt();
  }

  async send(_chatKey: string, text: string): Promise<void> {
    process.stdout.write(`\n${text}\n`);
  }

  async stop(): Promise<void> {
    this.rl?.close();
  }

  status(): ChannelStatus {
    return { state: this.rl ? 'running' : 'stopped', detail: 'stdin REPL (chatKey: console)', since: this.since };
  }
}
