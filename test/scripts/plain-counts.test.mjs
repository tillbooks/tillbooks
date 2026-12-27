// @ts-check
/**
 * The plain-text tool and verb counts follow the registry (`scripts/lib/plain-counts.mjs`, `scripts/fix-facts.mjs`).
 * That the numbers are RIGHT is `test/web/positioning-claims.test.mjs`; here: that the fixer sets every one of them, only
 * them, and that no file states the count without being on the list.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { ESSENTIALS_TOOLS } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { gitEnv } from '../../scripts/lib/git-env.mjs';
import { PLAIN_COUNT_FILES, listedCounts, setPlainCounts, verbCounts } from '../../scripts/lib/plain-counts.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (/** @type {string} */ rel) => readFileSync(join(ROOT, rel), 'utf8');

test('every listed file, made stale, is set back to the registry and nothing else in it moves', () => {
  for (const file of PLAIN_COUNT_FILES) {
    const now = read(file);
    const listed = listedCounts(now)[0];
    assert.ok(listed !== undefined && verbCounts(now).length > 0, `${file} does not state both counts: take it off the list`);
    const stale = setPlainCounts(now, { verbs: 7, listed: 3 });
    assert.deepEqual([...new Set(verbCounts(stale))], [7], `${file}: every verb count was reached`);
    assert.deepEqual([...new Set(listedCounts(stale))], [3], `${file}: every tool count was reached`);
    assert.equal(setPlainCounts(stale, { verbs: ACTIONS.length, listed }), now, `${file}: back to the same bytes`);
  }
});

test('only a wrong number is written, and a number that counts something else stays', () => {
  const text = "TILL 1.0.0 lists 51 MCP tools by default, 1'226 in all; all 1216 verbs, 26 cantons, about 1.2 MB, port 8790.";
  assert.equal(
    setPlainCounts(text, { verbs: 1226, listed: 52 }),
    "TILL 1.0.0 lists 52 MCP tools by default, 1'226 in all; all 1226 verbs, 26 cantons, about 1.2 MB, port 8790.",
  );
});

test('the page that names the default tools one by one names exactly the listed ones', () => {
  // The fixer sets the number above the table, never the table: without this a new default tool would be counted and not named.
  const page = read('site-docs/mcp/tool-profiles.mdx');
  const table = page.slice(page.indexOf('| Area | Tools |'), page.indexOf('`schemas/tools.json`'));
  assert.deepEqual([...table.matchAll(/`([a-z_0-9]+)`/g)].map((m) => m[1]).sort(), [...ESSENTIALS_TOOLS].sort());
});

test('no shipped page or manifest states the verb count without being on the list', () => {
  const tracked = execFileSync('git', ['ls-files', 'README.md', '*.json', 'packaging', 'site-docs'], { cwd: ROOT, env: gitEnv(), encoding: 'utf8' }).trim().split('\n');
  const shipped = tracked.filter((f) => /^(README\.md|[^/]+\.json|packaging\/.*|site-docs\/.*)$/.test(f) && /\.(md|mdx|json|txt)$/.test(f) && !f.endsWith('package-lock.json'));
  assert.ok(shipped.length > 20, `only ${shipped.length} files read: the listing is wrong`);
  // A claim about the whole registry has four digits today; "3 verbs" in a sentence is not one.
  const missing = shipped.filter((f) => !PLAIN_COUNT_FILES.includes(f) && verbCounts(read(f)).some((n) => n >= 1000 && n < 10_000));
  assert.deepEqual(missing, [], 'add the file to PLAIN_COUNT_FILES, so a merge cannot leave its number behind');
});
