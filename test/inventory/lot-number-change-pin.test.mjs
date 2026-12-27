// US-J01.16, D172 (U3): `inventory.lot.number_change` came with the record of a lot, and its default
// (`before_first_movement`) is not what a book did until then: the number of a lot could always be changed. A book that
// exists when it migrates keeps `always` as a stored row; only a new book follows the new default. Before the repair an
// upgrade changed what an existing book does without a word. Invented data only. The book's day is 16.07.2026.

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SETTING_DEFAULT_CHANGES, settingDef } from '../../dist/core/settings/index.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { AT, book, stockItem } from '../sales/so-w0-support.mjs';
import { receive } from './lot-defects-support.mjs';

const KEY = 'inventory.lot.number_change';
const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);

/** A company in `store` with one lot that a movement names. */
function companyWithMovedLot(store, ids, name) {
  const w = book({ store, ids, name });
  const s = stockItem(w, 0, 'Kräutersalbe');
  w.must('item_set_tracking_mode', { itemId: s.itemId, mode: 'lot', idempotencyKey: w.key('mode') });
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot;
  receive(w, s, lot.id, 5);
  return { w, lotId: lot.id };
}

/** The same seat on a store that was opened again. */
function seat(store, workspaceId, ids) {
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock(AT), ids });
  return (verb, input) => getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId, ...input });
}

test('the ledger and the step: the default moved from always, and the step that pins it also carries the record of a lot', () => {
  assert.ok(change, `SETTING_DEFAULT_CHANGES names ${KEY}`);
  assert.deepEqual([change.from, change.to], ['always', 'before_first_movement']);
  assert.equal(settingDef(KEY).default, 'before_first_movement');
  assert.ok(SCHEMA_GENERATION >= change.generation);
  const step = DATA_MIGRATIONS.find((m) => m.generation === change.generation);
  assert.ok(step && step.name.startsWith(`u3-default-pin-${KEY}`), 'one step at the generation of the change, named after the key');
  for (const part of ['13 columns on lot', 'lot_field_change', 'lot_item_days', 'does not open the book']) assert.ok(step.name.includes(part), `the step says «${part}»`);
});

test('an existing book keeps changing the number of a lot that moved; a stored choice stays; a new company refuses; a second run changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-lot-pin-'));
  const file = join(dir, 'till.db');
  try {
    const clock = fixedClock(AT);
    const first = new SqliteStore({ location: file, clock });
    const follows = companyWithMovedLot(first, undefined, 'Atelier Feldmann GmbH');
    const ids = follows.w.ids;
    const chose = companyWithMovedLot(first, ids, 'Schreinerei Lindenhalde GmbH');
    // A row a person stored, as the precedent of generations 50 and 51 writes it (`settings_set` stores no row for a value
    // that is the default of the build that runs).
    first.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, '\"before_first_movement\"', '2026-07-16T00:00:00.000Z', 'owner')").run(chose.w.workspaceId, KEY);
    assert.equal(first.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE key = ? AND workspace_id = ?').get(KEY, follows.w.workspaceId).n, 0, 'the first company stored nothing of its own');
    first.close();

    // The book as a build before the change left it.
    const raw = new Database(file);
    registerAccessGate(raw);
    raw.pragma(`user_version = ${change.generation - 1}`);
    raw.close();

    const store = new SqliteStore({ location: file, clock });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      const rows = () => store.db.prepare('SELECT workspace_id, value_json, updated_by FROM workspace_setting WHERE key = ? ORDER BY workspace_id').raw().all(KEY);
      const history = () => store.db.prepare('SELECT workspace_id, kind, old_value_json, new_value_json, actor, seat, capability FROM workspace_setting_change WHERE key = ? ORDER BY workspace_id, rowid').raw().all(KEY);
      const pinned = rows();
      assert.deepEqual(
        pinned,
        [
          [follows.w.workspaceId, '"always"', 'system'],
          [chose.w.workspaceId, '"before_first_movement"', 'owner'],
        ].sort((a, b) => a[0].localeCompare(b[0])),
        'the company that followed the old behaviour keeps it as a stored row; the row a person stored is not touched',
      );
      const told = history();
      assert.deepEqual(told.filter((h) => h[0] === follows.w.workspaceId), [[follows.w.workspaceId, 'set', null, '"always"', 'system', 'system', 'migration']], 'one history row, written by the migration');
      assert.equal(told.filter((h) => h[0] === chose.w.workspaceId && h[4] === 'system').length, 0, 'none for the company that chose');

      // What the two companies do after the upgrade: exactly what they did before it.
      const a = seat(store, follows.w.workspaceId, ids);
      assert.equal(a('settings_get', { key: KEY }).setting.value, 'always');
      const renamed = a('lot_update', { lotId: follows.lotId, patch: { number: 'K-1a' }, idempotencyKey: 'after-upgrade-1' });
      assert.equal(renamed.ok && renamed.lot.number, 'K-1a', `the lot that moved still takes a new number: ${JSON.stringify(renamed)}`);
      const b = seat(store, chose.w.workspaceId, ids);
      const fixed = b('lot_update', { lotId: chose.lotId, patch: { number: 'K-1a' }, idempotencyKey: 'after-upgrade-2' });
      assert.deepEqual([fixed.error, fixed.setting], ['lot_number_fixed', KEY]);

      // A company made after the upgrade follows the new default, with no row of its own.
      const fresh = companyWithMovedLot(store, ids, 'Gärtnerei Sonnhalde AG');
      const refused = fresh.w.run('lot_update', { lotId: fresh.lotId, patch: { number: 'K-2' }, idempotencyKey: fresh.w.key('bad') });
      assert.deepEqual([refused.error, refused.setting], ['lot_number_fixed', KEY]);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE key = ? AND workspace_id = ?').get(KEY, fresh.w.workspaceId).n, 0);

      // The step run once more writes nothing for a company that holds a row; the open of the book does not run it again.
      const before = [rows(), history()];
      store.close();
      const again = new SqliteStore({ location: file, clock });
      try {
        const rowsAgain = again.db.prepare('SELECT workspace_id, value_json, updated_by FROM workspace_setting WHERE key = ? ORDER BY workspace_id').raw().all(KEY);
        const historyAgain = again.db.prepare('SELECT workspace_id, kind, old_value_json, new_value_json, actor, seat, capability FROM workspace_setting_change WHERE key = ? ORDER BY workspace_id, rowid').raw().all(KEY);
        assert.deepEqual([rowsAgain, historyAgain], before, 'a second open pins nothing: the new company stays on the new default');
        const held = [follows.w.workspaceId, chose.w.workspaceId];
        DATA_MIGRATIONS.find((m) => m.generation === change.generation).apply(again.db);
        const afterReplay = again.db.prepare(`SELECT workspace_id, value_json, updated_by FROM workspace_setting WHERE key = ? AND workspace_id IN (${held.map(() => '?').join(', ')}) ORDER BY workspace_id`).raw().all(KEY, ...held);
        assert.deepEqual(afterReplay, before[0], 'the step applied again changes no stored row');
        const historyHeld = again.db.prepare(`SELECT COUNT(*) AS n FROM workspace_setting_change WHERE key = ? AND actor = 'system' AND workspace_id IN (${held.map(() => '?').join(', ')})`).get(KEY, ...held).n;
        assert.equal(historyHeld, 1, 'and writes no second history row for them');
      } finally {
        again.close();
      }
    } finally {
      try {
        store.close();
      } catch {
        // closed above on the good path
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a new book: the number of a lot stays once a movement names it, and nothing is stored for the choice', () => {
  const { w, lotId } = companyWithMovedLot(undefined, undefined, 'Atelier Feldmann GmbH');
  const refused = w.run('lot_update', { lotId, patch: { number: 'K-2' }, idempotencyKey: w.key('bad') });
  assert.deepEqual([refused.error, refused.number, refused.setting], ['lot_number_fixed', 'K-1', KEY]);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE key = ?').get(KEY).n, 0);
});
