// D236 generation 29 (area 06 Einkauf, 25.11.2026): row-level only. A book that exists when it migrates keeps
// today's purchasing behaviour as stored rows, and the over-receipt posture moves from the legacy
// `goods_receipt_config` table into the settings.
//
// - `goods_receipts.fx_rate_at = order` for every workspace (decision e8): a receipt keeps the order rate;
// - `purchasing.match_currency = base` where an order exists (decision e14);
// - `goods_receipts.over_receipt = refuse` from a legacy `allow_over_receipt = 0` row, which is then deleted;
// - a value a person already stored is kept; a second run changes nothing;
// - a workspace created after the migration follows the new defaults (no rows).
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

const AT = '2026-11-24T00:00:00.000Z';
const GEN = 29;

function settingsOf(db, ws) {
  return Object.fromEntries(
    db
      .prepare("SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? AND (key LIKE 'purchasing.%' OR key LIKE 'goods_receipts.%') ORDER BY key")
      .all(ws)
      .map((r) => [r.key, JSON.parse(r.value_json)]),
  );
}

/** A generation-26 book: two workspaces, one with an order and a legacy hard over-receipt ceiling, one empty. */
function makeOldFile() {
  const dir = mkdtempSync(join(tmpdir(), 'till-einkauf-g28-'));
  const file = join(dir, 'till.db');
  const fresh = new SqliteStore({ location: file });
  fresh.close();
  const db = new Database(file);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  const ws = db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)');
  ws.run('ws_buy', 'Werkstatt Sonnenhalde GmbH', 'CHF', '01-01', AT);
  ws.run('ws_quiet', 'Atelier Birkenweg', 'CHF', '01-01', AT);
  db.prepare("INSERT INTO contact (id, workspace_id, party_role, name, created_at) VALUES ('ct_1', 'ws_buy', 'vendor', 'Holzhandel Alpina AG', ?)").run(AT);
  db.prepare(
    "INSERT INTO purchase_order (id, workspace_id, number, supplier_contact_id, status, created_at, updated_at) VALUES ('po_1', 'ws_buy', 'PO-0001', 'ct_1', 'sent', ?, ?)",
  ).run(AT, AT);
  db.prepare("INSERT INTO goods_receipt_config (workspace_id, allow_over_receipt, over_receipt_pct, updated_at) VALUES ('ws_buy', 0, NULL, ?)").run(AT);
  // A person already chose the receipt-day rate in the quiet workspace: the pin keeps it.
  db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES ('ws_quiet', 'goods_receipts.fx_rate_at', '\"receipt_day\"', ?, 'owner')").run(AT);
  db.pragma('user_version = 26');
  db.close();
  return { dir, file };
}

test('gen 29: the migration exists and the shipped generation reaches it', () => {
  assert.ok(DATA_MIGRATIONS.some((m) => m.generation === GEN), 'no generation 29 data migration');
  assert.ok(SCHEMA_GENERATION >= GEN, `SCHEMA_GENERATION is ${SCHEMA_GENERATION}: the migration will never run`);
});

test('gen 29: existing books keep the order rate and CHF matching; the legacy over-receipt ceiling becomes a setting', () => {
  const { dir, file } = makeOldFile();
  try {
    const store = new SqliteStore({ location: file });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      assert.deepEqual(settingsOf(store.db, 'ws_buy'), {
        'goods_receipts.fx_rate_at': 'order',
        'goods_receipts.over_receipt': 'refuse',
        'purchasing.bill_project_split': 'common',
        'purchasing.match_currency': 'base',
        'purchasing.number_scheme': 'count',
        'purchasing.reverse_charge_default': 'off',
      });
      assert.deepEqual(
        settingsOf(store.db, 'ws_quiet'),
        { 'goods_receipts.fx_rate_at': 'receipt_day' },
        'a stored choice is kept; a workspace that never ordered gains no pin',
      );
      const quietHistory = store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE capability = 'migration' AND workspace_id = 'ws_quiet' AND (key LIKE 'purchasing.%' OR key LIKE 'goods_receipts.%')").get().n;
      assert.equal(quietHistory, 0, 'no pin, no history row, in a book without purchasing');
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM goods_receipt_config').get().n, 0, 'the legacy row is moved, not left to shadow');
      const history = store.db.prepare("SELECT COUNT(*) AS n FROM workspace_setting_change WHERE capability = 'migration' AND workspace_id = 'ws_buy' AND (key LIKE 'purchasing.%' OR key LIKE 'goods_receipts.%')").get().n;
      assert.equal(history, 6, 'one history row per pinned key');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gen 29: a second run of the step changes nothing (idempotent)', () => {
  const { dir, file } = makeOldFile();
  try {
    const store = new SqliteStore({ location: file });
    store.close();
    const db = new Database(file);
    registerAccessGate(db); // a raw connection to a store file: the access triggers call it
    const before = JSON.stringify(db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all());
    const changes = db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n;
    DATA_MIGRATIONS.find((m) => m.generation === GEN).apply(db);
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM workspace_setting ORDER BY workspace_id, key').all()), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change').get().n, changes);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gen 29: a workspace created on a migrated book stores no pin and follows the new defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-einkauf-g28-new-'));
  try {
    const store = new SqliteStore({ location: join(dir, 'till.db') });
    try {
      store.db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)').run('ws_new', 'Neu GmbH', 'CHF', '01-01', AT);
      assert.deepEqual(settingsOf(store.db, 'ws_new'), {});
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
