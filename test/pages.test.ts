import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PageScripts } from '../src/adapters/pages.js';

test('PageScripts: {{name}} is a JSON literal, {{=name}} is raw code, files are the browser-side text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pages-'));
  try {
    mkdirSync(join(dir, 'muse'));
    // Written as the browser must see it: single backslashes, no template-string doubling.
    writeFileSync(join(dir, 'muse', 'a.js'), 'JSON.stringify({ name: {{name}}, n: {{n}}, re: /\\s+/ })\n{{=CHOICES}}');
    const p = new PageScripts(dir);
    const js = p.render('muse/a', { name: 'a"b\\c', n: 3, CHOICES: 'const isChoice = (x) => true;' });
    assert.equal(js, 'JSON.stringify({ name: "a\\"b\\\\c", n: 3, re: /\\s+/ })\nconst isChoice = (x) => true;');
    assert.throws(() => p.render('muse/a', { name: 'x', n: 1 }), /no value/);
    assert.throws(() => p.render('muse/zzz'), /not found/);
    // A file edited on disk is picked up on reload().
    writeFileSync(join(dir, 'muse', 'a.js'), '1 + {{n}}');
    p.reload();
    assert.equal(p.render('muse/a', { n: 2 }), '1 + 2');
    assert.deepEqual(p.ids(), ['muse/a']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
