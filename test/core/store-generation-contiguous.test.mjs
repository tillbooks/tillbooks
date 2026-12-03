// @ts-check
// THE GENERATION GUARD (D232, 23.11.2026). Three slices (S3a's 20, S1a's 21 and 22) each took a store
// generation on its own branch; a stacked merge must keep them a gapless, duplicate-free run from 1, and the
// last one must be SCHEMA_GENERATION, or a book opens at a version whose data step never ran (or runs twice).

import test from 'node:test';
import assert from 'node:assert/strict';

import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';

test('DATA_MIGRATIONS generations run 1, 2, 3, ... with no gap and no duplicate', () => {
  const generations = DATA_MIGRATIONS.map((m) => m.generation);
  assert.deepEqual(
    generations,
    generations.map((_g, i) => i + 1),
    'renumber the newest migration so the generations stay contiguous',
  );
});

test('the last data migration is SCHEMA_GENERATION', () => {
  assert.ok(DATA_MIGRATIONS.length > 0);
  assert.equal(DATA_MIGRATIONS[DATA_MIGRATIONS.length - 1]?.generation, SCHEMA_GENERATION);
});

test('every data migration has a unique name and an apply function', () => {
  const names = DATA_MIGRATIONS.map((m) => m.name);
  assert.equal(new Set(names).size, names.length);
  for (const m of DATA_MIGRATIONS) assert.equal(typeof m.apply, 'function', `generation ${m.generation} applies nothing`);
});
