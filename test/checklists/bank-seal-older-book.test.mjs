/**
 * G22 §12, D359: `period_lock.sealed_answer` came without a generation of its own. It is a nullable column, and the store
 * widens every book it opens, one of the same generation too: a book a build without the column wrote gains it on its
 * next open, keeps the lock as it was, and the next seal stores its answer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

test('a book of this very generation without the column gains it on the next open, and the next seal stores its answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-sealed-answer-'));
  try {
    const location = join(dir, 'book.db');
    const clock = { now: () => '2028-02-15T09:00:00.000Z' };
    let n = 0;
    const ids = { next: (prefix) => `${prefix}_${(n += 1)}` };
    const run = (store, verb, input) => {
      const res = getAction(verb).run({ store, clock, ids, actor: 'studio', embedder: true }, { idempotencyKey: `k${(n += 1)}`, ...input });
      assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res).slice(0, 300)}`);
      return res;
    };
    const locks = (store) => store.db.prepare('SELECT period, sealed_answer AS answer FROM period_lock ORDER BY period').all();

    const first = new SqliteStore({ location, clock });
    const { workspaceId } = run(first, 'create_workspace', { name: 'Altbuch Muster GmbH' });
    run(first, 'close_year', { workspaceId, year: '2026' });
    first.close();

    const raw = new Database(location);
    registerAccessGate(raw);
    raw.exec('ALTER TABLE period_lock DROP COLUMN sealed_answer');
    assert.equal(raw.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    raw.close();

    const again = new SqliteStore({ location, clock });
    assert.deepEqual(locks(again), [{ period: '2026', answer: null }], 'the lock stands and says that no answer was stored');
    run(again, 'close_year', { workspaceId, year: '2027' });
    const [before, after] = locks(again);
    assert.equal(before.answer, null);
    assert.equal(JSON.parse(after.answer).result, 'pass');
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
