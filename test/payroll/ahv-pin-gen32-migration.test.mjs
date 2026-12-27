// D253 item 5, generation 32 (renumbered from 31 at integration: D257 took 31): the U3 pin of `payroll.export_missing_ahv`. A book that exists when it migrates keeps
// handing off a person without an AHV number with an empty field (`allow`) as a stored row; a value a person already
// stored is kept; a second run changes nothing; a workspace created after the migration stores nothing and follows
// the new default (`refuse`), which the hand-off itself proves by refusing on the new workspace and exporting on the
// migrated one.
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

const AT = '2026-11-27T00:00:00.000Z';
const GEN = 32;
const KEY = 'payroll.export_missing_ahv';

const valueOf = (db, ws) => {
  const row = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, KEY);
  return row === undefined ? undefined : JSON.parse(row.value_json);
};
const historyOf = (db, ws) =>
  db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND key = ? AND capability = 'migration'").get(ws, KEY).n;

/** A generation-31 book: one workspace that follows the default, one where a person chose `refuse`. */
function makeOldFile() {
  const dir = mkdtempSync(join(tmpdir(), 'till-ahv-g32-'));
  const file = join(dir, 'till.db');
  new SqliteStore({ location: file }).close();
  const db = new Database(file);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  const ws = db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)');
  ws.run('ws_follow', 'Schreinerei Lindenhalde GmbH', 'CHF', '01-01', AT);
  ws.run('ws_chosen', 'Atelier Rebberg', 'CHF', '01-01', AT);
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_chosen', ?, '\"refuse\"', ?, 'owner')").run(KEY, AT);
  db.pragma('user_version = 31');
  db.close();
  return { dir, file };
}

test('gen 32: the change is recorded, the migration pins it, the shipped generation reaches it', () => {
  const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);
  assert.deepEqual(change && { from: change.from, to: change.to, generation: change.generation }, { from: 'allow', to: 'refuse', generation: GEN });
  assert.equal(settingDef(KEY).default, 'refuse');
  const step = DATA_MIGRATIONS.find((m) => m.generation === GEN);
  assert.ok(step, 'no generation 32 data migration');
  assert.ok(step.name.startsWith(`u3-default-pin-${KEY}`));
  assert.equal(DATA_MIGRATIONS.filter((m) => m.generation === GEN).length, 1, 'one step per generation');
  assert.ok(SCHEMA_GENERATION >= GEN, `SCHEMA_GENERATION is ${SCHEMA_GENERATION}: the migration will never run`);
});

test('gen 32: an existing book keeps allow, a stored choice is kept, a replay changes nothing, a new workspace refuses', () => {
  const { dir, file } = makeOldFile();
  try {
    const store = new SqliteStore({ location: file, clock: fixedClock(AT) });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      assert.equal(valueOf(store.db, 'ws_follow'), 'allow', 'an existing book keeps today\'s behaviour');
      assert.equal(historyOf(store.db, 'ws_follow'), 1);
      assert.equal(valueOf(store.db, 'ws_chosen'), 'refuse', 'a person\'s choice is never overwritten');
      assert.equal(historyOf(store.db, 'ws_chosen'), 0);

      // Replay: the step run again on the migrated book changes nothing (no second row, no second history row).
      const before = JSON.stringify(store.db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all());
      const changes = store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n;
      DATA_MIGRATIONS.find((m) => m.generation === GEN).apply(store.db);
      assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all()), before);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n, changes, 'no second history row');

      // Through the hand-off: a person without an AHV number goes out empty on the migrated workspace; a workspace
      // created after the migration refuses and names the person.
      const deps = { store, clock: fixedClock(AT), ids: sequenceIdGen(), actor: 'studio' };
      const fresh = getAction('create_workspace').run(deps, { name: 'Neu Gegründet AG', idempotencyKey: 'ws-new' }).workspaceId;
      assert.equal(valueOf(store.db, fresh), undefined, 'a new workspace stores no pin');
      for (const [ws, expect] of [['ws_follow', 'ok'], [fresh, 'needs_ahv_number']]) {
        const emp = getAction('hr_employee_upsert').run(deps, { workspaceId: ws, employee: { firstName: 'Erfunden', lastName: 'Ohnenummer', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: `e-${ws}` });
        assert.equal(emp.ok, true, JSON.stringify(emp));
        const out = getAction('payroll_handoff_export').run(deps, { workspaceId: ws, format: 'json', idempotencyKey: `h-${ws}` });
        if (expect === 'ok') assert.equal(out.ok, true, `${ws}: ${JSON.stringify(out).slice(0, 300)}`);
        else assert.equal(out.error, expect, `${ws}: ${JSON.stringify(out).slice(0, 300)}`);
      }
    } finally {
      store.close();
    }
    // Reopening runs nothing twice: the new workspace still follows refuse.
    const again = new SqliteStore({ location: file });
    try {
      assert.equal(again.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting WHERE key = ? AND workspace_id NOT IN ('ws_follow', 'ws_chosen')").get(KEY).n, 0);
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
