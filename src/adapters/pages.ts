/**
 * In-page scripts live as plain .js files under page/<family>/<name>.js and are read at startup (and re-read when a
 * file changes), so a site redesign is a file edit, not a release. Hub never runs them: they are sent as strings to the
 * browser through the relay (`BrowseClient.eval`), exactly like the template strings they replace.
 *
 * Placeholders: `{{name}}` is replaced by `JSON.stringify(value)` (a JS literal), so a value can never break out of
 * the script. Everything else is the file's own text, byte for byte.
 *
 * Escaping note: a file holds the script as the browser must see it. `/\s+/` is written `/\s+/` — no double escaping
 * like inside a TypeScript template string.
 */
import { readdirSync, readFileSync, statSync, watchFile, type StatWatcher } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Vars = Record<string, unknown>;

export class PageScripts {
  private readonly dir: string;
  private readonly cache = new Map<string, string>();
  private readonly watchers: StatWatcher[] = [];
  private readonly missing = new Set<string>();

  constructor(dir?: string, private readonly log?: (msg: string) => void) {
    this.dir = dir ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'page');
    this.loadAll();
  }

  /** Load every file now; a file that disappears keeps its last good copy. */
  loadAll(): void {
    for (const family of this.families()) {
      for (const f of readdirSync(join(this.dir, family))) {
        if (!f.endsWith('.js')) continue;
        const id = `${family}/${f.slice(0, -3)}`;
        const file = join(this.dir, family, f);
        try {
          const text = readFileSync(file, 'utf8');
          if (text.trim()) { this.cache.set(id, text); this.missing.delete(id); }
        } catch (e) {
          this.log?.(`page scripts: cannot read ${id}: ${(e as Error).message}`);
        }
      }
    }
  }

  /** Re-read a file on change (dev convenience; the supervisor restart picks it up too). */
  watch(): void {
    for (const family of this.families()) {
      for (const f of readdirSync(join(this.dir, family))) {
        if (!f.endsWith('.js')) continue;
        const file = join(this.dir, family, f);
        const w = watchFile(file, { interval: 2000 }, () => {
          try { this.cache.set(`${family}/${f.slice(0, -3)}`, readFileSync(file, 'utf8')); this.log?.(`page scripts: reloaded ${family}/${f}`); }
          catch { /* keep last good copy */ }
        });
        this.watchers.push(w);
      }
    }
  }

  ids(): string[] { return [...this.cache.keys()].sort(); }

  has(id: string): boolean { return this.cache.has(id); }

  /** The raw file text. */
  raw(id: string): string {
    const t = this.cache.get(id);
    if (t === undefined) throw new Error(`page script not found: ${id} (have: ${this.ids().join(', ') || 'none'})`);
    return t;
  }

  /** The script with `{{name}}` placeholders replaced by JSON literals of the given values. */
  render(id: string, vars: Vars = {}): string {
    let s = this.raw(id);
    // `{{=name}}` inserts String(value) as-is (code fragments such as RICH/CHOICES, precomputed expressions);
    // `{{name}}` inserts a JSON literal, so a value can never break out of the script.
    s = s.replace(/\{\{=?([A-Za-z0-9_]+)\}\}/g, (m, name: string) => {
      if (!(name in vars)) throw new Error(`page script ${id}: placeholder {{${name}}} has no value`);
      return m.startsWith('{{=') ? String(vars[name]) : JSON.stringify(vars[name]);
    });
    const left = s.match(/\{\{[^}]*\}\}/);
    if (left) throw new Error(`page script ${id}: unresolved placeholder ${left[0]}`);
    return s;
  }

  /** Reload everything (tests, or after a batch of edits). */
  reload(): void {
    this.cache.clear();
    this.loadAll();
  }

  private families(): string[] {
    try {
      return readdirSync(this.dir).filter((d) => { try { return statSync(join(this.dir, d)).isDirectory(); } catch { return false; } });
    } catch { return []; }
  }
}

/** The shared instance: page/ next to the project root, resolved from this file's location. */
export const pages = new PageScripts(undefined, (m) => console.error(m));
