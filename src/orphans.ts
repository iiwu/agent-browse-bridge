// Edge's session restore brings back every tab the user had, including hark/muse pages the hub opened in an
// earlier session. Browse does not know those (new tab ids, no debugger attached) and refuses to touch tabs it
// did not open; the hub opens its own, and the restored ones stay as orphans: ~250 MB each and a second live
// session on the site. Edge's UI shows neither tab ids nor URLs, so a restored page and the hub's own page are
// indistinguishable to a script; this watcher only counts and asks the user to close the extras.
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'count-site-tabs.mjs');
/** Tab titles of the hub's site pages: hark "Chat · Hark", muse "Chat — 豆包". */
/** Edge tab strip appends group / memory / browser suffixes; Firefox tab titles are bare (or "… — Mozilla Firefox" on the active one). */
const TITLE_RE = '^Chat . (Hark|[^ ]+)$|^Chat . (Hark|.*) - (Part of tab group|Memory usage|Microsoft Edge)';
const TITLE_RE_FF = '^Chat . (Hark|[^ ]+)( . Mozilla Firefox)?$|^(Muse|Hark)( . Mozilla Firefox)?$';
/** Per-browser strip counting: [browser label, counter arg, title regex, which managed tabs belong to it]. */
const BROWSERS: Array<{ label: string; arg: 'edge' | 'firefox'; re: string; isMine: (t: Record<string, unknown>) => boolean }> = [
  { label: 'Edge', arg: 'edge', re: TITLE_RE, isMine: (t) => !String(t.browser ?? '').startsWith('firefox') },
  { label: 'Firefox', arg: 'firefox', re: TITLE_RE_FF, isMine: (t) => String(t.browser ?? '').startsWith('firefox') },
];

export interface OrphanWatchDeps {
  managedTabs: () => Promise<Array<Record<string, unknown>>>;
  /** Browse status; `.extension.browserConnected` tells whether Edge (with the extension) is reachable. */
  browserStatus?: () => Promise<Record<string, unknown>>;
  log: (m: string) => void;
  /** Edge / the extension is unreachable (edge down, extension not paired, relay up but no browser). */
  onBrowserDown?: (why: string) => void;
  /** Called once per excess round (not per check) with the number of extra tabs. */
  onExcess: (extra: number, titles: string[], browser: string) => void;
  intervalMs?: number;
  /** First check is delayed so the hub's own tabs exist (and Edge has finished restoring). */
  initialDelayMs?: number;
}

export class OrphanWatch {
  private timer?: ReturnType<typeof setInterval>;
  private lastReported = new Map<string, number>();
  private browserDownReported = false;

  constructor(private readonly deps: OrphanWatchDeps) {}

  start(): void {
    const t = setTimeout(() => { void this.check(); }, this.deps.initialDelayMs ?? 45_000);
    t.unref();
    this.timer = setInterval(() => { void this.check(); }, this.deps.intervalMs ?? 10 * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Edge not running / extension not connected: the hub can send nothing until it is. Reported once per outage. */
  async checkBrowser(): Promise<boolean> {
    if (!this.deps.browserStatus) return true;
    const st = await this.deps.browserStatus().catch((e: unknown) => ({ error: (e as Error).message })) as { connected?: boolean; error?: string; extension?: { browserConnected?: boolean; reconnecting?: boolean } };
    const ok = !!(st.connected && st.extension?.browserConnected);
    if (!ok && !this.browserDownReported) {
      this.browserDownReported = true;
      const why = !st.connected ? `relay 未连接${st.error ? '：' + st.error : ''}` : '扩展未连接（Edge 没开，或扩展未配对）';
      this.deps.log(`browser watch: down (${why})`);
      this.deps.onBrowserDown?.(why);
    } else if (ok && this.browserDownReported) {
      this.browserDownReported = false;
      this.deps.log('browser watch: back');
    }
    return ok;
  }

  /** Count one browser's tab strip (null: no window, or the counter failed). */
  private async strip(browser: 'edge' | 'firefox', re: string): Promise<{ count: number; titles: string[] } | null> {
    try {
      return await new Promise((ok, fail) => {
        execFile(process.execPath, [SCRIPT, '--browser', browser, '--match', re], { windowsHide: true, timeout: 60_000 }, (err, stdout) => {
          if (err) return fail(new Error(err.message));
          try { ok(JSON.parse(stdout.trim().split('\n').pop() || '{}')); } catch (e) { fail(e as Error); }
        });
      });
    } catch (e) {
      this.deps.log(`orphan watch (${browser}): ${(e as Error).message}`);
      return null;
    }
  }

  /** One round; returns the per-browser numbers, or null when the relay/browser check failed. */
  async check(): Promise<Array<{ browser: string; strip: number; managed: number; extra: number }> | null> {
    if (!(await this.checkBrowser())) return null;
    const managed = await this.deps.managedTabs().catch(() => []);
    const out: Array<{ browser: string; strip: number; managed: number; extra: number }> = [];
    for (const b of BROWSERS) {
      const s = await this.strip(b.arg, b.re);
      if (!s) continue; // that browser has no window (closed, minimized to Edge's tray): nothing to say
      const mine = managed.filter(b.isMine).length;
      const extra = Math.max(0, s.count - mine);
      const last = this.lastReported.get(b.label) ?? 0;
      if (extra > 0 && extra !== last) {
        this.lastReported.set(b.label, extra);
        this.deps.log(`orphan watch: ${b.label} shows ${s.count} site tabs, browse manages ${mine}`);
        this.deps.onExcess(extra, s.titles, b.label);
      } else if (extra === 0 && last) {
        this.lastReported.set(b.label, 0);
      }
      out.push({ browser: b.label, strip: s.count, managed: mine, extra });
    }
    return out;
  }
}
