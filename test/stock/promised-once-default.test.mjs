/**
 * D01 §13: goods are promised once in a new book (`stock.oversell` = warn, `sales_orders.backorder_after_reserved` on); a book
 * from before keeps what it did (generations 50 and 51). Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SETTING_DEFAULT_CHANGES } from '../../dist/core/settings/index.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { book } from '../sales/so-w0-support.mjs';

const KEYS = ['sales_orders.backorder_after_reserved', 'stock.oversell'];

test('a new book says when more is promised than is free, and counts goods once', () => {
  const w = book();
  assert.deepEqual(KEYS.map((key) => w.must('settings_get', { key }).setting.value), [true, 'warn']);
  assert.equal(w.store.db.prepare(`SELECT COUNT(*) AS n FROM workspace_setting WHERE key IN ('${KEYS.join("','")}')`).get().n, 0);
});

test('generations 50 and 51: an existing book keeps both off, a stored choice stays, a replay changes nothing', () => {
  assert.deepEqual(SETTING_DEFAULT_CHANGES.filter((c) => KEYS.includes(c.key)).map((c) => [c.key, c.from, c.to, c.generation]).sort(), [
    ['sales_orders.backorder_after_reserved', false, true, 51],
    ['stock.oversell', 'off', 'warn', 50],
  ]);
  const steps = DATA_MIGRATIONS.filter((m) => m.generation === 50 || m.generation === 51);
  assert.ok(SCHEMA_GENERATION >= 51);
  const dir = mkdtempSync(join(tmpdir(), 'till-once-'));
  const file = join(dir, 'till.db');
  try {
    new SqliteStore({ location: file }).close();
    const raw = new Database(file);
    registerAccessGate(raw);
    const ws = raw.prepare("INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, 'CHF', '01-01', '2026-07-19T00:00:00.000Z')");
    ws.run('ws_follow', 'Schreinerei Lindenhalde GmbH');
    ws.run('ws_chosen', 'Atelier Rebberg');
    raw.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_chosen', 'stock.oversell', '\"refuse\"', '2026-07-19T00:00:00.000Z', 'owner')").run();
    raw.pragma('user_version = 45');
    raw.close();
    const store = new SqliteStore({ location: file });
    try {
      const rows = () => store.db.prepare(`SELECT workspace_id, key, value_json FROM workspace_setting WHERE key IN ('${KEYS.join("','")}') ORDER BY workspace_id, key`).raw().all();
      const once = rows();
      assert.deepEqual(once, [
        ['ws_chosen', KEYS[0], 'false'],
        ['ws_chosen', KEYS[1], '"refuse"'],
        ['ws_follow', KEYS[0], 'false'],
        ['ws_follow', KEYS[1], '"off"'],
      ]);
      for (const step of steps) step.apply(store.db);
      assert.deepEqual(rows(), once);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
