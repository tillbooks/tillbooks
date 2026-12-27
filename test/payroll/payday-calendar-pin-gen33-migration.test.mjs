// D273, generation 33: the U3 pin of `payroll.pay_day_calendar`. A book that exists when it migrates keeps moving the
// salary pay day off the weekend and its own list only (`own_list`) as a stored row; a value a person already stored
// is kept; a second run changes nothing; a workspace created after the migration stores nothing and follows the new
// default (`sic`: the SIC closing days are skipped too).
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
import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';

const AT = '2026-12-14T00:00:00.000Z';
const GEN = 33;
const KEY = 'payroll.pay_day_calendar';

const valueOf = (db, ws) => {
  const row = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, KEY);
  return row === undefined ? undefined : JSON.parse(row.value_json);
};
const historyOf = (db, ws) =>
  db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND key = ? AND capability = 'migration'").get(ws, KEY).n;

/** A generation-32 book: one workspace that follows the default, one where a person chose `sic`. */
function makeOldFile() {
  const dir = mkdtempSync(join(tmpdir(), 'till-payday-g33-'));
  const file = join(dir, 'till.db');
  new SqliteStore({ location: file }).close();
  const db = new Database(file);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  const ws = db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)');
  ws.run('ws_follow', 'Schreinerei Lindenhalde GmbH', 'CHF', '01-01', AT);
  ws.run('ws_chosen', 'Atelier Rebberg', 'CHF', '01-01', AT);
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_chosen', ?, '\"sic\"', ?, 'owner')").run(KEY, AT);
  db.pragma('user_version = 32');
  db.close();
  return { dir, file };
}

test('gen 33: the change is recorded, the migration pins it, the shipped generation reaches it', () => {
  const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);
  assert.deepEqual(change && { from: change.from, to: change.to, generation: change.generation }, { from: 'own_list', to: 'sic', generation: GEN });
  assert.equal(settingDef(KEY).default, 'sic');
  const step = DATA_MIGRATIONS.find((m) => m.generation === GEN);
  assert.ok(step, 'no generation 33 data migration');
  assert.ok(step.name.startsWith(`u3-default-pin-${KEY}`));
  assert.equal(DATA_MIGRATIONS.filter((m) => m.generation === GEN).length, 1, 'one step per generation');
  assert.ok(SCHEMA_GENERATION >= GEN, `SCHEMA_GENERATION is ${SCHEMA_GENERATION}: the migration will never run`);
});

test('gen 33: an existing book keeps own_list, a stored choice is kept, a replay changes nothing, a new workspace follows sic', () => {
  const { dir, file } = makeOldFile();
  try {
    const store = new SqliteStore({ location: file, clock: fixedClock(AT) });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      assert.equal(valueOf(store.db, 'ws_follow'), 'own_list', 'an existing book keeps today\'s pay day');
      assert.equal(historyOf(store.db, 'ws_follow'), 1);
      assert.equal(valueOf(store.db, 'ws_chosen'), 'sic', 'a person\'s choice is never overwritten');
      assert.equal(historyOf(store.db, 'ws_chosen'), 0);

      const before = JSON.stringify(store.db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all());
      const changes = store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n;
      DATA_MIGRATIONS.find((m) => m.generation === GEN).apply(store.db);
      assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all()), before);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n, changes, 'no second history row');

      // Through the verb: the migrated workspace reads own_list, a workspace created after the migration reads sic.
      const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio' };
      const fresh = getAction('create_workspace').run(deps, { name: 'Neu Gegründet AG', idempotencyKey: 'ws-new' }).workspaceId;
      assert.equal(valueOf(store.db, fresh), undefined, 'a new workspace stores no pin');
      for (const [ws, expect] of [['ws_follow', 'own_list'], [fresh, 'sic']]) {
        const got = getAction('settings_get').run(deps, { workspaceId: ws, key: KEY });
        assert.equal(got.ok, true, JSON.stringify(got).slice(0, 300));
        assert.equal(got.setting.value, expect, ws);
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
