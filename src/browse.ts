/**
 * Thin client for the OpenCode Browse relay HTTP API.
 * `POST /tools/call {name, arguments}` with `Authorization: Bearer <relay-token>`.
 * Errors come back as HTTP 200 + `isError: true` (or `error`), so both are checked.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

interface TabOpts { id: string; url: string; keepVisible?: boolean; keepOpen?: boolean; group?: string }

export interface BrowseClientOptions {
  relay?: string;
  token?: string;
  timeoutMs?: number;
  /** Observes every relay call (used by the web console's trace panel). */
  onCall?: (e: { tool: string; args: string; ms: number; ok: boolean; error?: string }) => void;
  /** `browse` executable (default: ~/.local/bin/browse.exe when present, else `browse` on PATH). */
  cli?: string;
  /** Spawn `browse serve` when the relay is unreachable (default true). */
  autoStart?: boolean;
  log?: (msg: string) => void;
  /** Called after the relay was restarted by this client: tabs may have been hung, adapters should recover them. */
  onRelayUp?: () => void;
}

/** True for errors that mean "the relay is not reachable" (it exited or is still starting). */
export function relayDown(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /fetch failed|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|socket hang up/i.test(m);
}

/** True when a page call failed because the tab's renderer stopped answering (as opposed to the tab being gone). */
export function tabHung(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  if (/No tab has the id/i.test(m)) return false;
  return /did not answer|not responding|could not stop the script|timed out/i.test(m);
}

export function describeError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return relayDown(e) ? 'Browse relay 不可达（127.0.0.1:19988）——relay 进程已退出或正在启动' : m;
}

/** Short, readable summary of a tool call's arguments for the trace panel. */
function summarizeArgs(name: string, args: Record<string, unknown>): string {
  const a: Record<string, unknown> = { ...args };
  for (const k of ['expression', 'code']) if (typeof a[k] === 'string') a[k] = (a[k] as string).replace(/\s+/g, ' ').slice(0, 80) + '…';
  const s = JSON.stringify(a);
  return s.length > 160 ? s.slice(0, 160) + '…' : s;
}

export class BrowseError extends Error {
  constructor(public readonly tool: string, message: string) {
    super(`browse.${tool}: ${message}`);
  }
}

export class BrowseClient {
  readonly relay: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly onCall?: (e: { tool: string; args: string; ms: number; ok: boolean; error?: string }) => void;
  private readonly cli: string;
  private readonly autoStart: boolean;
  private readonly log?: (msg: string) => void;
  private readonly onRelayUp?: () => void;
  /** Tail of the per-tab call chain (see call()). */
  private readonly tabChains = new Map<string, Promise<unknown>>();
  /** When a tab first answered "busy" in the current streak of busy answers; a tab stuck that long is closed and reopened. */
  private readonly stuck = new Map<string, number>();
  /** Last options each tab id was opened with, to reopen it after unsticking. */
  private readonly tabOpts = new Map<string, TabOpts>();
  /** Browser id each tab id lives in (the relay routes per tab once it exists; only `new` needs it). */
  private readonly tabBrowser = new Map<string, string | undefined>();
  /** How long "busy" answers may last before the tab is treated as wedged (the relay itself has no way out of that state). */
  private static readonly STUCK_MS = 90_000;
  /** How long one call waits out a busy tab before failing. */
  private static readonly BUSY_MS = 20_000;
  private starting: Promise<void> | null = null;

  constructor(opts: BrowseClientOptions = {}) {
    this.relay = opts.relay ?? process.env.BROWSE_RELAY ?? 'http://127.0.0.1:19988';
    this.token =
      opts.token ??
      process.env.BROWSE_RELAY_TOKEN ??
      readFileSync(join(homedir(), '.local', 'share', 'browse', 'relay-token'), 'utf8').trim();
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.onCall = opts.onCall;
    const local = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'browse.exe' : 'browse');
    this.cli = opts.cli ?? process.env.BROWSE_CLI ?? (existsSync(local) ? local : 'browse');
    this.autoStart = opts.autoStart !== false;
    this.log = opts.log;
    this.onRelayUp = opts.onRelayUp;
  }

  /**
   * The relay is a separate process that exits when its runtime gets stuck (a hung tab can do that). Any
   * connection-level failure spawns `browse serve` once, waits for it, retries the call and then lets the
   * adapters reopen tabs that may have been the cause.
   */
  async call<T = unknown>(name: string, args: Record<string, unknown> = {}, timeoutMs = this.timeoutMs): Promise<T> {
    const t0 = Date.now();
    const argsSummary = summarizeArgs(name, args);
    // One call at a time per tab: the relay refuses a second call on a busy tab outright, and reads (console polling)
    // deliberately run outside the hub's site lock.
    const tab = typeof args.tab === 'string' ? args.tab : '';
    // Tabs of a directly driven browser (Firefox over WebDriver BiDi) share one command connection: a second tab's
    // call would queue behind the first inside the driver and a timed read (the send confirmation) would time out
    // unread. Chain those per browser as well, so a muse send and a hark read in the same Firefox never overlap.
    const browser = tab ? this.tabBrowser.get(tab) : undefined;
    const browserKey = browser ? `browser:${browser}` : '';
    const prevTab = tab ? (this.tabChains.get(tab) ?? Promise.resolve()) : Promise.resolve();
    const prevBrowser = browserKey ? (this.tabChains.get(browserKey) ?? Promise.resolve()) : Promise.resolve();
    const prev = Promise.all([prevTab, prevBrowser]).then(() => undefined);
    let release: () => void = () => undefined;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    if (tab) this.tabChains.set(tab, tail);
    if (browserKey) this.tabChains.set(browserKey, tail);
    try {
      await prev.catch(() => undefined);
      let r: T;
      try {
        r = await this.callRetry<T>(name, args, timeoutMs, t0, tab);
      } catch (e) {
        if (!this.autoStart || !relayDown(e)) throw e;
        await this.ensureRelay();
        r = await this.callRetry<T>(name, args, timeoutMs, t0, tab);
      }
      if (tab) this.stuck.delete(tab);
      this.onCall?.({ tool: name, args: argsSummary, ms: Date.now() - t0, ok: true });
      return r;
    } catch (e) {
      this.onCall?.({ tool: name, args: argsSummary, ms: Date.now() - t0, ok: false, error: describeError(e) });
      throw e;
    } finally {
      release();
      if (tab && this.tabChains.get(tab) === tail) this.tabChains.delete(tab);
      if (browserKey && this.tabChains.get(browserKey) === tail) this.tabChains.delete(browserKey);
    }
  }

  /** "<tab> is busy: another call is running in that tab" is the relay refusing to interleave (a caller outside our chain, or the extension): wait that call out. */
  private async callRetry<T>(name: string, args: Record<string, unknown>, timeoutMs: number, t0: number, tab: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.callInner<T>(name, args, timeoutMs);
      } catch (e) {
        const busy = /is busy: another call is running/i.test(describeError(e));
        if (!busy || Date.now() - t0 > BrowseClient.BUSY_MS || attempt >= 25) {
          if (busy) await this.noteBusy(tab);
          throw e;
        }
        await sleep(Math.min(200 + attempt * 150, 1_000));
      }
    }
  }

  /**
   * A tab that keeps answering "busy" long after any of our calls could still be running holds a relay-side operation
   * that never finished (seen after the browser reconnected: busy for a whole night). The relay refuses `close` on a
   * busy alias but takes the numeric tab id: close it and reopen it with its last options, so the next call finds a
   * live page instead of queueing behind the dead one.
   */
  private async noteBusy(tab: string): Promise<void> {
    if (!tab) return;
    const since = this.stuck.get(tab) ?? Date.now();
    this.stuck.set(tab, since);
    if (Date.now() - since < BrowseClient.STUCK_MS) return;
    this.stuck.set(tab, Date.now());
    try {
      const list = await this.callInner<{ tabs?: Array<{ id?: string; tab?: number }> }>('tabs', {}, 15_000);
      const hit = (list?.tabs ?? []).find((t) => t.id === tab);
      if (!hit || typeof hit.tab !== 'number') {
        this.log?.(`browse: 标签页 ${tab} 一直 busy，但它已经不存在了`);
        return;
      }
      this.log?.(`browse: 标签页 ${tab} 已经 busy ${Math.round((Date.now() - since) / 1000)}s，关闭后重开`);
      await this.callInner('tabs', { action: 'close', tab: hit.tab }, 15_000);
      const opts = this.tabOpts.get(tab);
      if (opts) await this.callInner('tabs', { action: 'new', ...opts, keepVisible: !!opts.keepVisible, keepOpen: opts.keepOpen ?? true, browser: this.tabBrowser.get(tab) }, 60_000);
    } catch (e) {
      this.log?.(`browse: 处理卡死的标签页 ${tab} 失败：${describeError(e)}`);
    }
  }

  /** Resolve once the relay answers; spawn it first if needed. Concurrent callers share one attempt. */
  async ensureRelay(): Promise<void> {
    try {
      await this.callInner('status', {}, 5_000);
      return;
    } catch (e) {
      if (!relayDown(e)) throw e;
    }
    if (!this.starting) {
      this.starting = this.startRelay().finally(() => {
        setTimeout(() => (this.starting = null), 10_000).unref?.();
      });
    }
    await this.starting;
  }

  private async startRelay(): Promise<void> {
    this.log?.('Browse relay 不可达，正在启动 `browse serve` …');
    // On Windows the relay is started through `cmd /c start /b`: a directly spawned child would still sit in this
    // process's tree, so restarting the hub with taskkill /t would take the relay down with it.
    const child =
      process.platform === 'win32'
        ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/c', 'start', '""', '/b', this.cli, 'serve'], { detached: true, stdio: 'ignore', windowsHide: true })
        : spawn(this.cli, ['serve'], { detached: true, stdio: 'ignore' });
    child.unref();
    const t0 = Date.now();
    while (Date.now() - t0 < 40_000) {
      await sleep(1_000);
      try {
        if ((await this.callInner<{ running?: boolean }>('status', {}, 5_000)) && true) {
          this.log?.(`Browse relay 已就绪（${Math.round((Date.now() - t0) / 1000)}s）`);
          setTimeout(() => this.onRelayUp?.(), 0).unref?.();
          return;
        }
      } catch {
        /* still starting */
      }
    }
    throw new BrowseError('relay', 'Browse relay 启动超时：请手动运行 `browse serve`');
  }

  /** Close the tab (even if its page is hung) and open it fresh; the next ensureReady() waits for the page. */
  async reopen(opts: { id: string; url: string; keepVisible?: boolean; keepOpen?: boolean; group?: string }): Promise<void> {
    await this.call('tabs', { action: 'close', tab: opts.id }, 15_000).catch(() => {});
    await sleep(500);
    await this.ensureTab(opts);
  }

  private async callInner<T>(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.relay}/tools/call`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name, arguments: args }),
        signal: ac.signal,
      });
      const data = (await res.json()) as {
        content?: Array<{ type: string; text: string }>;
        structuredContent?: unknown;
        isError?: boolean;
        error?: unknown;
      };
      const text = data.content?.[0]?.text ?? '';
      if (!res.ok || data.error || data.isError) {
        const msg = typeof data.error === 'string' ? data.error : (data.error as { message?: string } | undefined)?.message ?? text ?? `HTTP ${res.status}`;
        throw new BrowseError(name, msg);
      }
      if (data.structuredContent !== undefined) return data.structuredContent as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as unknown as T;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Compact outline of the page (text). */
  snapshot(tab: string, opts: Record<string, unknown> = {}): Promise<string> {
    return this.call<string>('snapshot', { tab, maxItems: 200, ...opts });
  }

  click(tab: string, target: string): Promise<Record<string, unknown>> {
    // A snapshot ref (e12 / a12 / f1a3) goes to `ref`; anything else is a CSS or Playwright selector.
    const ref = /^(e\d+|a\d+|f[0-9a-f]+)$/.test(target) ? { ref: target } : { selector: target };
    return this.call('click', { tab, ...ref });
  }

  /** Press a key ("Enter", "Escape", a shortcut) on the element a snapshot ref points at. */
  press(tab: string, target: string, key: string): Promise<Record<string, unknown>> {
    // A snapshot ref (e12 / a12 / f1a3) goes to `ref`; anything else is a CSS or Playwright selector.
    const ref = /^(e\d+|a\d+|f[0-9a-f]+)$/.test(target) ? { ref: target } : { selector: target };
    return this.call('press', { tab, ...ref, key });
  }

  /** Put local files (absolute paths inside the relay's file roots) on the page's file input. */
  upload(tab: string, files: string[], selector = 'input[type=file]'): Promise<Record<string, unknown>> {
    return this.call('upload', { tab, files, selector }, 180_000);
  }

  /** `force` types into the field even if the page draws a tooltip/popover over it (the site's own UI). */
  fillSubmit(tab: string, ref: string, value: string, force = false): Promise<Record<string, unknown>> {
    return this.call('fill', { tab, ref, value, submit: true, force });
  }

  async eval(tab: string, expression: string): Promise<unknown> {
    const r = (await this.call('eval', { tab, expression })) as { value?: unknown } | string | number | null;
    if (r && typeof r === 'object' && 'value' in (r as object)) return (r as { value: unknown }).value;
    return r;
  }

  async navigate(tab: string, url: string): Promise<Record<string, unknown>> {
    return this.call('navigate', { tab, url, waitUntil: 'settle', timeout: 60_000 }, 90_000);
  }

  async reload(tab: string): Promise<Record<string, unknown>> {
    return this.call('navigate', { tab, action: 'reload', ignoreCache: true, waitUntil: 'settle', timeout: 60_000 }, 90_000);
  }

  /** Open (or re-use) a named tab. Opening an existing id returns it without navigating. */
  async ensureTab(opts: TabOpts & { browser?: string }): Promise<Record<string, unknown>> {
    this.tabOpts.set(opts.id, opts);
    this.tabBrowser.set(opts.id, opts.browser);
    try {
      return await this.call('tabs', {
        action: 'new',
        id: opts.id,
        url: opts.url,
        keepVisible: !!opts.keepVisible,
        keepOpen: opts.keepOpen ?? true,
        group: opts.group,
        ...(opts.browser ? { browser: opts.browser } : {}),
      });
    } catch (e) {
      // A named tab may exist in another browser (the user re-paired, ids are per relay): relay says "in a browser that
      // isn't connected"; nothing to do here but surface it.
      throw e;
    }
  }

  /** Browsers the relay currently has connected (id, name, driver, connected); [] when the relay is down. */
  async browsers(): Promise<Array<{ id: string; name: string; driver: string; connected: boolean }>> {
    const st = await this.call<{ extension?: { browsers?: Array<Record<string, unknown>> } }>('status', {}, 10_000).catch(() => null);
    return ((st?.extension?.browsers ?? []) as Array<Record<string, unknown>>).map((b) => ({ id: String(b.id ?? ''), name: String(b.name ?? b.id ?? ''), driver: String(b.driver ?? ''), connected: b.connected !== false }));
  }

  async listTabs(): Promise<Array<Record<string, unknown>>> {
    const r = await this.call<{ tabs?: Array<Record<string, unknown>> }>('tabs', { action: 'list' });
    return r?.tabs ?? [];
  }

  /** Close a tab by its numeric id. Named (hub-managed) tabs are refused by the API layer, not here. */
  async closeTab(tab: number): Promise<unknown> {
    return this.call('tabs', { action: 'close', tab }, 30_000);
  }

  status(): Promise<Record<string, unknown>> {
    return this.call('status', {});
  }

  /** Run a Playwright-style script in the relay's sandbox (page.evaluate, files.write, ...). */
  async execute(code: string, tab?: string, timeoutMs = 120_000): Promise<Record<string, unknown>> {
    const r = await this.call('execute', { code, tab, timeoutMs }, timeoutMs + 30_000);
    const text = typeof r === 'string' ? r : JSON.stringify(r);
    // The result is a JSON object followed by free-form text; take the first JSON value.
    const m = /\{[\s\S]*\}/.exec(text);
    return m ? (JSON.parse(m[0]) as Record<string, unknown>) : { text };
  }
}

/** Find a snapshot ref for a line like `- <role> "<name>" [ref=e12]`. */
export function refOf(outline: string, role: string, name: string | RegExp): string | null {
  const nameRe = typeof name === 'string' ? name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : `(?:${name.source})`;
  const m = new RegExp(`^\\s*- ${role} "${nameRe}"(?: \\[[^\\]]*\\])? \\[ref=(e\\d+)[^\\]]*\\]`, 'm').exec(outline);
  return m?.[1] ?? null;
}

/**
 * Wait for the page to show its composer. `probeJs` must return `"<readyState>|<composer?>". Patient with a
 * navigation still in flight and with a busy relay ("another call is running"): neither is a reason to reload.
 * Returns false only when the page has been complete without a composer for ~15 s, or after `timeoutMs`.
 */
export async function waitComposer(browse: BrowseClient, tab: string, probeJs: string, timeoutMs = 45_000): Promise<boolean> {
  const t0 = Date.now();
  let completeWithout = 0;
  while (Date.now() - t0 < timeoutMs) {
    let state = 'busy|';
    try {
      const r = (await browse.call('eval', { tab, expression: probeJs }, 8_000)) as { value?: unknown } | string | null;
      state = String(r && typeof r === 'object' && 'value' in r ? r.value : r); // the raw eval result is { value }
    } catch {
      state = 'busy|';
    }
    if (state.endsWith('|true')) return true;
    const loading = state === 'busy|' || !state.startsWith('complete');
    if (loading) completeWithout = 0;
    else completeWithout += 1500;
    if (completeWithout >= 15_000) return false;
    await sleep(1500);
  }
  return false;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
