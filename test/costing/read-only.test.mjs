// @ts-check
/**
 * B03's P5 tripwire, the STATIC half: the costing engine is read-only BY CONSTRUCTION.
 *
 * "B03 posts nothing and owns no tables" is a claim about code that does not exist, and the only
 * honest tests for absence are (1) looking for its effect, which `costing.test.mjs` does with a
 * full row census around every verb, and (2) looking for its MEANS, which this suite does by
 * scanning the source: no INSERT/UPDATE/DELETE/CREATE TABLE anywhere under `src/core/costing/`,
 * no import of `postEntry` (A02) or `recordPayment` (A14), no import of any ledger or payments
 * module at all, and no `.prepare(...)` whose SQL is anything but a SELECT. A read model that
 * quietly grew a memoisation table or a posting path would redden here even if its tests forgot
 * to census it.
 *
 * The scan reads the TypeScript SOURCE (not dist/) with comments stripped, so a comment ABOUT a
 * write cannot trip it and a real write cannot hide in one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const COSTING_DIR = fileURLToPath(new URL('../../src/core/costing', import.meta.url));

/** Comment-stripped source of every costing module, keyed by filename. */
function sources() {
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const name of readdirSync(COSTING_DIR)) {
    if (!name.endsWith('.ts')) continue;
    const raw = readFileSync(join(COSTING_DIR, name), 'utf8');
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    out.set(name, stripped);
  }
  return out;
}

test('B03 read-only: no write SQL anywhere in src/core/costing/', () => {
  const writeSql = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|REPLACE\s+INTO)\b/i;
  for (const [name, code] of sources()) {
    assert.ok(
      !writeSql.test(code),
      `${name} contains write-shaped SQL; B03 is a pure read model (P5) and may only SELECT.`,
    );
  }
});

test('B03 read-only: every prepared statement is a SELECT', () => {
  for (const [name, code] of sources()) {
    for (const m of code.matchAll(/\.prepare\(\s*[`'"]([\s\S]*?)[`'"]\s*\)/g)) {
      const sql = String(m[1]).trim();
      assert.match(
        sql,
        /^SELECT\b/i,
        `${name} prepares non-SELECT SQL: ${sql.slice(0, 60)}...`,
      );
    }
  }
});

test('B03 read-only: no postEntry / recordPayment import, no ledger or payments module reached', () => {
  const forbiddenSymbols = /\b(postEntry|recordPayment|reverseEntry|saveDraft)\b/;
  const forbiddenModules = /from\s+'[^']*\/(ledger|payments)\//;
  for (const [name, code] of sources()) {
    assert.ok(
      !forbiddenSymbols.test(code),
      `${name} names a posting/settlement verb; B03 has no financial effect (spec §3 out-of-scope).`,
    );
    assert.ok(
      !forbiddenModules.test(code),
      `${name} imports from the ledger or payments module; B03 reads B00/B01/B02/A11 rows only.`,
    );
  }
});

test('B03 owns no schema: no costing DDL module exists and no schema is exported', () => {
  const names = [...sources().keys()];
  assert.ok(!names.includes('schema.ts'), 'src/core/costing/schema.ts exists; B03 owns zero tables (P5).');
  for (const [name, code] of sources()) {
    // The barrel re-exports the PLANNING schema of `./plan/` (D239), the one writing corner, by name; no read-model
    // file may reference any DDL.
    if (name === 'index.ts') {
      const refs = code.match(/\b\w*SCHEMA_SQL\b/g) ?? [];
      assert.deepEqual([...new Set(refs)], ['COSTING_PLAN_SCHEMA_SQL'], 'the barrel may re-export the planning DDL only');
      assert.match(code, /from '\.\/plan\/schema\.js'/);
      continue;
    }
    assert.ok(!/SCHEMA_SQL/.test(code), `${name} references SCHEMA_SQL; a read model concatenates no DDL.`);
  }
});

/** Comment-stripped source of the planning corner, `src/core/costing/plan/`. */
function planSources() {
  /** @type {Map<string, string>} */
  const out = new Map();
  const dir = join(COSTING_DIR, 'plan');
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.ts')) continue;
    const raw = readFileSync(join(dir, name), 'utf8');
    out.set(name, raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1'));
  }
  return out;
}

test('D239 planning corner: writes only its own three planning tables, never a ledger or payments path', () => {
  const own = new Set(['project_budget_policy', 'project_budget_split', 'person_capacity']);
  for (const [name, code] of planSources()) {
    for (const m of code.matchAll(/\b(?:INSERT\s+INTO|DELETE\s+FROM|UPDATE)\s+(\w+)/gi)) {
      assert.ok(own.has(String(m[1])), `${name} writes ${m[1]}; the planning corner writes its own tables only`);
    }
    assert.ok(!/\b(postEntry|recordPayment|reverseEntry|saveDraft)\b/.test(code), `${name} names a posting verb`);
    assert.ok(!/from\s+'[^']*\/(ledger|payments)\//.test(code), `${name} imports the ledger or payments module`);
  }
});
