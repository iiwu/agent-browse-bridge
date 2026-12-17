import type { SiteId, Task } from './adapters/types.js';

export interface Binding {
  site: SiteId;
  task: Task;
}

interface Listing {
  tasks: Task[];
}

/** Per-chat bindings: IM conversation -> (site, task). Pure data; no model. */
export class Router {
  private readonly bindings = new Map<string, Binding>();
  private readonly listings = new Map<string, Listing>();
  private readonly seen = new Set<string>();

  constructor(public fallback: () => Binding) {}

  get(chatKey: string): Binding {
    const b = this.bindings.get(chatKey);
    return b ?? this.fallback();
  }

  set(chatKey: string, b: Binding): void {
    this.bindings.set(chatKey, b);
  }

  /** Drop an explicit binding so the chat falls back to the default task on its next message. */
  clear(chatKey: string): void {
    this.bindings.delete(chatKey);
  }

  /** All explicit bindings (for the console's status page). */
  all(): Array<{ chatKey: string; binding: Binding }> {
    return [...this.bindings.entries()].map(([chatKey, binding]) => ({ chatKey, binding }));
  }

  /** Chats seen recently (bound or not), for the console's session picker. */
  touch(chatKey: string): void {
    this.seen.add(chatKey);
  }

  seenChats(): string[] {
    return [...this.seen];
  }

  rememberTasks(chatKey: string, tasks: Task[]): void {
    this.listings.set(chatKey, { tasks });
  }

  /** Resolve `/use <n>` against the last `/tasks` listing for this chat. */
  taskByIndex(chatKey: string, n: number): Task | null {
    return this.listings.get(chatKey)?.tasks[n - 1] ?? null;
  }

  /** Resolve `/use <site> <name>` (exact, then case-insensitive substring). */
  taskByName(site: SiteId, name: string, tasks: Task[]): Task | null {
    const exact = tasks.find((t) => t.name === name);
    if (exact) return exact;
    const needle = name.toLowerCase();
    return tasks.find((t) => t.name.toLowerCase().includes(needle)) ?? null;
  }
}
