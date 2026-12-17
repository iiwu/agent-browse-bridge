/**
 * Page-script acceptance for `npm test`: every page/<family>/*.js rendered with the recorded variables must equal the
 * committed baseline (test/fixtures/page-<family>.json) byte for byte. The baselines were captured from the ORIGINAL
 * template literals via the real adapter method drives (scripts/page-baseline.ts); this check re-renders each file
 * with the same values the adapter binds at runtime (shared constants + the recorded sample literals).
 *
 * A changed page script is a deliberate edit: re-record with `npx tsx scripts/page-baseline.ts <family>` is only
 * possible against templates, so after migration update the baseline by running the adapter drives against the live
 * page (manual) or edit the fixture when the change is intended.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PageScripts } from '../src/adapters/pages.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pages = new PageScripts(join(root, 'page'));

/** Per-script overrides: a variable name may mean different things at different call sites (want = the new name in rename_fill, the chosen option elsewhere). */
const PER_SCRIPT: Record<string, Record<string, unknown>> = {
  'muse/rename_fill': { want: 'New name' },
};

/** The values the adapters bind for the sample inputs the baselines were recorded with. */
function varsFor(family: string): Record<string, unknown> {
  const v: Record<string, unknown> = {
    CHOICES: pages.raw('_shared/_choices'), RICH: pages.raw('_shared/_rich'),
    PICK_SCROLLER: pages.raw('_shared/_pick_scroller'), TEXT_WALK: pages.raw('_shared/_text_walk'),
    messageId: 'msg_17-AbC', want: 'approve "it"', src: JSON.stringify('^Rename'), n_400: 1200, attachmentName: 'report.pdf',
    base: 'Set up Muse.ai mail',
  };
  if (family === 'muse') {
    // nameParts() for the duplicate label "Set up Muse.ai mail #2" after listTasks with two same-named rows.
    const np = { base: 'Set up Muse.ai mail', index: 1, ordinal: true };
    v.parts = { ...np }; v.nameParts_task_name = { ...np };
  }
  return v;
}

for (const family of ['muse', 'hark'] as const) {
  test(`page scripts (${family}): render byte-identical to the recorded baselines`, () => {
    const fixture = JSON.parse(readFileSync(join(root, 'test', 'fixtures', `page-${family}.json`), 'utf8')) as Array<{ id: string; js: string | null }>;
    const vars = varsFor(family);
    for (const e of fixture) {
      assert.ok(e.js !== null, `${e.id}: baseline missing`);
      const now = pages.render(e.id, { ...vars, ...(PER_SCRIPT[e.id] ?? {}) });
      if (now !== e.js) {
        let i = 0; while (i < Math.max(now.length, e.js.length) && now[i] === e.js[i]) i++;
        assert.fail(`${e.id} differs at ${i}:\n  baseline: ${JSON.stringify(e.js.slice(Math.max(0, i - 40), i + 40))}\n  rendered: ${JSON.stringify(now.slice(Math.max(0, i - 40), i + 40))}`);
      }
    }
    const files = readdirSync(join(root, 'page', family)).filter((f) => f.endsWith('.js')).map((f) => `${family}/${f.slice(0, -3)}`);
    assert.deepEqual(files.sort(), fixture.map((e) => e.id).sort(), 'page files and baseline entries must match');
  });
}
