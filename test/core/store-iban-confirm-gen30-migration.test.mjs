// D237 generation 30 (area 07 Kreditoren): the U3 pin of `vendors.iban_change_confirm`. A book that exists when it
// migrates keeps paying a changed supplier IBAN at once (`direct`) as a stored row; a value a person already stored
// is kept; a second run of the step changes nothing (no second row, no second history row); a workspace created
// after the migration stores nothing and follows the new default (`confirm`).
//
// The fixture is a real file on disk opened by the real store, synthetic by construction.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

const AT = '2026-11-25T00:00:00.000Z';
const GEN = 30;
const KEY = 'vendors.iban_change_confirm';

const valueOf = (db, ws) => {
  const row = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, KEY);
  return row === undefined ? undefined : JSON.parse(row.value_json);
};
const historyOf = (db, ws) =>
  db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ? AND key = ? AND capability = 'migration'").get(ws, KEY).n;

/** A generation-29 book: one workspace that follows the default, one where a person chose `confirm`. */
function makeOldFile() {
  const dir = mkdtempSync(join(tmpdir(), 'till-iban-g30-'));
  const file = join(dir, 'till.db');
  const fresh = new SqliteStore({ location: file });
  fresh.close();
  const db = new Database(file);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  const ws = db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)');
  ws.run('ws_follow', 'Werkstatt Sonnenhalde GmbH', 'CHF', '01-01', AT);
  ws.run('ws_chosen', 'Atelier Birkenweg', 'CHF', '01-01', AT);
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_chosen', ?, '\"confirm\"', ?, 'owner')").run(KEY, AT);
  db.pragma('user_version = 29');
  db.close();
  return { dir, file };
}

test('gen 30: the migration exists, pins the key, and the shipped generation reaches it', () => {
  const step = DATA_MIGRATIONS.find((m) => m.generation === GEN);
  assert.ok(step, 'no generation 30 data migration');
  assert.ok(step.name.startsWith(`u3-default-pin-${KEY}`));
  assert.ok(SCHEMA_GENERATION >= GEN, `SCHEMA_GENERATION is ${SCHEMA_GENERATION}: the migration will never run`);
});

test('gen 30: an existing book keeps direct; a stored choice is kept; a replay changes nothing', () => {
  const { dir, file } = makeOldFile();
  try {
    const store = new SqliteStore({ location: file });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      assert.equal(valueOf(store.db, 'ws_follow'), 'direct');
      assert.equal(historyOf(store.db, 'ws_follow'), 1);
      assert.equal(valueOf(store.db, 'ws_chosen'), 'confirm', 'a person\'s choice is never overwritten');
      assert.equal(historyOf(store.db, 'ws_chosen'), 0);
    } finally {
      store.close();
    }
    // Replay: the step run again on the migrated book, then the store reopened.
    const db = new Database(file);
    registerAccessGate(db); // a raw connection to a store file: the access triggers call it
    const before = JSON.stringify(db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all());
    const changes = db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n;
    DATA_MIGRATIONS.find((m) => m.generation === GEN).apply(db);
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all()), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n, changes, 'no second history row');
    db.close();
    const again = new SqliteStore({ location: file });
    try {
      assert.equal(again.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n, changes, 'reopening runs nothing twice');
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gen 30: a workspace created on a migrated book stores no pin and follows confirm', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-iban-g30-new-'));
  try {
    const store = new SqliteStore({ location: join(dir, 'till.db') });
    try {
      store.db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)').run('ws_new', 'Neu GmbH', 'CHF', '01-01', AT);
      assert.equal(valueOf(store.db, 'ws_new'), undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
