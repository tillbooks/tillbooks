// @ts-check
/**
 * D303 Insights, the STATIC half of "Insights changes nothing that posts" (D303, Defaults and settings): no write
 * SQL anywhere under `src/core/insights/`, every prepared statement a SELECT, and no ledger or payments module
 * reached. The only writes are the person's two preferences, and they go through `prefsSet` / `prefsReset`, the
 * registry's own door, never a statement of Insights' own. The dynamic half (a census around every read verb) is in
 * `insights.test.mjs`.
 *
 * The scan reads the TypeScript SOURCE with comments stripped, so a comment ABOUT a write cannot trip it and a real
 * write cannot hide in one (the `test/dashboards/read-only.test.mjs` method).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const DIR = fileURLToPath(new URL('../../src/core/insights', import.meta.url));

function sources() {
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const name of readdirSync(DIR)) {
    if (!name.endsWith('.ts')) continue;
    const raw = readFileSync(join(DIR, name), 'utf8');
    out.set(name, raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1'));
  }
  return out;
}

test('D303 read-only: no write SQL anywhere in src/core/insights/', () => {
  const writeSql = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|REPLACE\s+INTO)\b/i;
  const files = sources();
  assert.ok(files.size >= 5, 'the scan found the module');
  for (const [name, code] of files) assert.ok(!writeSql.test(code), `${name} contains write-shaped SQL`);
});

test('D303 read-only: every prepared statement is a SELECT', () => {
  let seen = 0;
  for (const [name, code] of sources()) {
    for (const m of code.matchAll(/\.prepare\(\s*[`'"]([\s\S]*?)[`'"]\s*\)/g)) {
      seen += 1;
      assert.match(String(m[1]).trim(), /^SELECT\b/i, `${name} prepares non-SELECT SQL`);
    }
  }
  assert.ok(seen > 0, 'the scan saw the statements');
});

test('D303 read-only: no posting path, and the only writes are the preference door', () => {
  for (const [name, code] of sources()) {
    assert.ok(!/\b(postEntry|recordPayment|reverseEntry|saveDraft)\b/.test(code), `${name} reaches a posting path`);
    assert.ok(!/from\s+'[^']*\/(ledger|payments)\//.test(code), `${name} imports a ledger or payments module`);
    assert.ok(!/\.run\(/.test(code), `${name} runs a statement`);
    if (name !== 'board.ts') assert.ok(!/\bprefs(Set|Reset)\b/.test(code), `${name} writes a preference; only board.ts may`);
  }
});
