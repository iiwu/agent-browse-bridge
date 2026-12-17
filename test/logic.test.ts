/**
 * Logic tests with no browser: run with `node --import tsx --test test/*.test.ts`.
 * Each case is a bug that actually happened; the test keeps it from coming back.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directLinks, RICH } from '../src/adapters/types.js';
import { Sessions } from '../src/session.js';
import type { SiteAdapter, SiteId, Task } from '../src/adapters/types.js';

const PR = 'https://github.com/o3ku/SongBird/pull/25';
const TRACKED = `https://l.meta.ai/?u=${encodeURIComponent(PR)}&h=AUCVXs52Hf7vD-fzaauGAfCA3ePhHzXhq3CehW4FEdrLh0-dmR7PLFawXpv6WlZu8yQ4jfbbnRKFTqHRWEJP_jpXpY9-NvtMahWfPvUggTwnw_KsyzcuVQ`;

test('directLinks: muse tracker links resolve to their destination', () => {
  assert.equal(directLinks(TRACKED), PR);
  // Rich-text HTML carries the tracker in the href attribute (and &amp; in the query separator).
  assert.equal(directLinks(`<a href="${TRACKED.replace('&', '&amp;')}">${TRACKED}</a>`), `<a href="${PR}">${PR}</a>`);
});

test('directLinks: plain links and non-links are left alone', () => {
  assert.equal(directLinks(PR), PR);
  assert.equal(directLinks('see https://example.com/a?b=1&c=2 please'), 'see https://example.com/a?b=1&c=2 please');
  assert.equal(directLinks(''), '');
  // Not a tracker: same host, different path.
  const other = 'https://l.meta.ai/something?u=https://example.com';
  assert.equal(directLinks(other), other);
});

test('directLinks: a destination that is not an http(s) URL keeps the original link', () => {
  const odd = 'https://l.meta.ai/?u=javascript%3Aalert(1)&h=x';
  assert.equal(directLinks(odd), odd);
});

test('RICH: the inlined page script parses and exposes its helpers', () => {
  // RICH is evaluated inside the page (it needs a DOM); here we only prove the string is valid JavaScript with the
  // two helpers the adapters call. The behaviour (sanitize / htmlToText) is covered by the console smoke test.
  const fn = new Function(`${RICH}; return { sanitize, htmlToText };`);
  const h = fn() as { sanitize: unknown; htmlToText: unknown };
  assert.equal(typeof h.sanitize, 'function');
  assert.equal(typeof h.htmlToText, 'function');
});

const task = (name: string, url?: string): Task => ({ id: name, name, kind: 'side', url });

function fakeHub() {
  return { withSite: async <T>(_site: SiteId, fn: () => Promise<T>) => fn() } as unknown as ConstructorParameters<typeof Sessions>[0]['hub'];
}

test('Sessions.tasks: concurrent refreshes of one site share a single page read', async () => {
  let release!: (t: Task[]) => void;
  let calls = 0;
  const slow = () => { calls++; return new Promise<Task[]>((r) => (release = r)); };
  const adapters = { muse: { listTasks: slow }, hark: { listTasks: async () => [task('one')] } } as unknown as Record<SiteId, SiteAdapter>;
  const s = new Sessions({ adapters, hub: fakeHub(), router: {} as never });
  const a = s.tasks('muse', true);
  const b = s.tasks('muse', true);
  assert.equal(calls, 1);
  assert.equal((await s.tasks('hark')).length, 1);
  assert.equal(s.cachedLists().hark.stale, false);
  assert.equal(s.cachedLists().muse.stale, true);
  release([task('ok')]);
  assert.deepEqual(await a, await b);
  assert.equal(s.cachedLists().muse.tasks[0].name, 'ok');
});

test('Sessions.taskList: a failing or slow site answers with the cached list plus the error', async () => {
  const adapters = { muse: { listTasks: async () => { throw new Error('tab hung'); } } } as unknown as Record<SiteId, SiteAdapter>;
  const s = new Sessions({ adapters, hub: fakeHub(), router: {} as never });
  const r = await s.taskList('muse');
  assert.deepEqual(r.tasks, []);
  assert.match(r.error ?? '', /tab hung/);
});

test('Sessions.resolve: a ref with a URL needs no listing', async () => {
  const listed: string[] = [];
  const adapters = { muse: { listTasks: async () => { listed.push('x'); return []; } } } as unknown as Record<SiteId, SiteAdapter>;
  const s = new Sessions({ adapters, hub: fakeHub(), router: {} as never });
  const { task: t } = await s.resolve({ site: 'muse', name: 'Set up mail #2', url: 'https://muse.ai/thread/abc' });
  assert.equal(t.kind, 'side');
  assert.equal(t.url, 'https://muse.ai/thread/abc');
  assert.deepEqual(listed, []);
});
