// Generation 35 (G22 §11.2): a book from before «Schritte neu beginnen» carries a unique index over EVERY checklist run,
// so a period whose run was abandoned could hold no second one. The migration drops it, keeps every row as it was, and
// one LIVE run per period stays unique. The generation is what keeps an older build out: it would re-create the index.
//
// The fixture is a real file on disk opened by the real store, synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';

const clock = fixedClock('2026-12-22T09:00:00.000Z');
const OLD_INDEX = 'CREATE UNIQUE INDEX checklist_run_one_per_period ON checklist_run (workspace_id, template_id, period_start)';
const indexes = (db) => db.pragma('index_list(checklist_run)').map((i) => i.name);
const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);

test('gen 35: an old book with an abandoned run opens, keeps its rows, loses the old index, and can start over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-restart-g35-'));
  const file = join(dir, 'till.db');
  const ids = sequenceIdGen();
  const START = { templateId: 'month_close', period: '2026-10' };
  try {
    let store = new SqliteStore({ location: file, clock });
    const call = (name, input) => getAction(name).run({ store, clock, ids, actor: 'studio' }, input);
    const workspaceId = must(call('create_workspace', { name: 'Tannhof Beispiel GmbH', idempotencyKey: 'ws' })).workspaceId;
    const run = must(call('checklist_start', { workspaceId, ...START, idempotencyKey: 'a' }));
    must(call('checklist_abandon', { workspaceId, runId: run.runId, idempotencyKey: 'b' }));
    store.close();

    const raw = new Database(file);
    registerAccessGate(raw); // a raw connection to a store file: the access triggers call it
    raw.exec('DROP INDEX checklist_run_one_live_per_period');
    raw.exec(OLD_INDEX);
    raw.pragma('user_version = 34');
    const before = JSON.stringify(raw.prepare('SELECT * FROM checklist_run').all());
    raw.close();

    store = new SqliteStore({ location: file, clock });
    assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    assert.ok(SCHEMA_GENERATION >= 35, 'the old build is kept out by the generation');
    assert.ok(!indexes(store.db).includes('checklist_run_one_per_period'), 'the old index is gone');
    assert.ok(indexes(store.db).includes('checklist_run_one_live_per_period'));
    assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM checklist_run').all()), before, 'no row is rewritten');

    const fresh = must(call('checklist_start', { workspaceId, ...START, restart: true, idempotencyKey: 'c' }));
    assert.equal(fresh.created, true);
    assert.notEqual(fresh.runId, run.runId);
    const twin = store.db.prepare(
      `INSERT INTO checklist_run (id, workspace_id, template_id, period_label, period_start, period_end, status, created_by, created_key, created_at)
       SELECT 'twin', workspace_id, template_id, period_label, period_start, period_end, 'open', created_by, 'twin', created_at FROM checklist_run WHERE id = ?`,
    );
    assert.throws(() => twin.run(fresh.runId), /UNIQUE constraint failed/, 'a second live run is refused by the table itself');

    DATA_MIGRATIONS.find((m) => m.generation === 35).apply(store.db); // a second run changes nothing
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM checklist_run').get().n, 2);
    // What an older build would do on this book, had the generation not refused it: its own index no longer fits.
    assert.throws(() => store.db.exec(OLD_INDEX), /UNIQUE constraint failed/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
