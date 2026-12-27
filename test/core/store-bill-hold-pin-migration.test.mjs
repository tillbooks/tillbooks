// @ts-nocheck
/**
 * D172 (26.12.2026): the U3 pin of `bills.hold_stops`. A company from before keeps setting a credit note off against a held bill
 * (`payment`), a new one holds the bill against a set-off too, and what a company chose itself stays. The generation is read
 * from the record of moved defaults, because it is renumbered when lanes join. Every name here is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { SETTING_DEFAULT_CHANGES, getSetting, settingDef } from '../../dist/core/settings/index.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { makeContext } from '../../dist/core/context.js';
import { systemIdGen } from '../../dist/core/ids.js';

const KEY = 'bills.hold_stops';
const AT = '2026-07-19T00:00:00.000Z';
const change = SETTING_DEFAULT_CHANGES.find((c) => c.key === KEY);
const step = DATA_MIGRATIONS.find((m) => m.name.startsWith(`u3-default-pin-${KEY}`));

const addWorkspace = (db, id, name) => db.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', ?)").run(id, name, AT);
const valueIn = (store, workspaceId) => getSetting(makeContext(store, { workspaceId, actor: 'studio', clock: { now: () => AT }, ids: systemIdGen }), KEY);
const rows = (db) => ({
  settings: db.prepare('SELECT workspace_id AS ws, value_json AS value, updated_by AS who FROM workspace_setting WHERE key = ? ORDER BY workspace_id').all(KEY),
  history: db.prepare('SELECT workspace_id AS ws, old_value_json AS old, new_value_json AS value, seat FROM workspace_setting_change WHERE key = ? ORDER BY workspace_id').all(KEY),
});

test('the moved default is recorded once and pinned by the migration of its own generation', () => {
  assert.deepEqual([change.from, change.to], ['payment', 'payment_and_set_off']);
  assert.equal(settingDef(KEY).default, 'payment_and_set_off');
  assert.equal(step.generation, change.generation);
  assert.ok(SCHEMA_GENERATION >= change.generation);
});

test('an older book opens with payment, its own choice stays, a new company holds set-offs too, a second run changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-hold-pin-'));
  const file = join(dir, 'till.db');
  try {
    new SqliteStore({ location: file }).close();
    const raw = new Database(file);
    registerAccessGate(raw);
    addWorkspace(raw, 'ws_a_follows', 'Schreinerei Lindenhalde GmbH');
    addWorkspace(raw, 'ws_b_chose_new', 'Atelier Rebberg');
    addWorkspace(raw, 'ws_c_chose_old', 'Gärtnerei Musterhof');
    const own = raw.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'owner')");
    own.run('ws_b_chose_new', KEY, '"payment_and_set_off"', AT);
    own.run('ws_c_chose_old', KEY, '"payment"', AT);
    raw.pragma(`user_version = ${change.generation - 1}`);
    raw.close();

    const store = new SqliteStore({ location: file });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      const once = rows(store.db);
      assert.deepEqual(once, {
        settings: [
          { ws: 'ws_a_follows', value: '"payment"', who: 'system' },
          { ws: 'ws_b_chose_new', value: '"payment_and_set_off"', who: 'owner' },
          { ws: 'ws_c_chose_old', value: '"payment"', who: 'owner' },
        ],
        history: [{ ws: 'ws_a_follows', old: null, value: '"payment"', seat: 'system' }],
      });
      assert.deepEqual(['ws_a_follows', 'ws_b_chose_new', 'ws_c_chose_old'].map((ws) => valueIn(store, ws)), ['payment', 'payment_and_set_off', 'payment']);
      step.apply(store.db);
      assert.deepEqual(rows(store.db), once, 'a second run changes nothing');
      addWorkspace(store.db, 'ws_d_later', 'Neugründung Beispiel AG');
      assert.equal(valueIn(store, 'ws_d_later'), 'payment_and_set_off', 'a company made after the upgrade follows the new default');
    } finally {
      store.close();
    }
    const again = new SqliteStore({ location: file });
    try {
      assert.equal(rows(again.db).settings.length, 3, 'opening the book again pins nobody new');
      assert.equal(valueIn(again, 'ws_d_later'), 'payment_and_set_off');
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a new book has payment_and_set_off and no row of the setting', () => {
  const store = new SqliteStore({ location: ':memory:' });
  try {
    registerAccessGate(store.db);
    addWorkspace(store.db, 'ws_new', 'Neubuch Beispiel GmbH');
    assert.equal(valueIn(store, 'ws_new'), 'payment_and_set_off');
    assert.deepEqual(rows(store.db), { settings: [], history: [] });
  } finally {
    store.close();
  }
});
