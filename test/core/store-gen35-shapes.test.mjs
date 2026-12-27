// Two different books are at generation 35: the one `develop` writes, and the one the asset register wrote before it met
// the closing page. Both must arrive at the tables of a fresh book. What tells them apart is shape only (a table, some
// columns), which an open adds at any generation; the table that generation 36 rebuilds is the same in both.
//
// Real files opened by the real store, empty of anyone's data.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';

/** Every table (columns, references and unique constraints, in no order), index, trigger and view of a book. */
function shapeOf(file) {
  const db = new Database(file, { readonly: true });
  const shape = {};
  for (const o of db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()) {
    shape[`${o.type} ${o.name}`] = o.type === 'table'
      ? [db.pragma(`table_info("${o.name}")`).map((c) => `${c.name} ${c.type} ${c.notnull} ${c.dflt_value} ${c.pk}`).sort(),
        db.pragma(`foreign_key_list("${o.name}")`).map((c) => `${c.from} ${c.table} ${c.to} ${c.on_delete}`).sort(),
        db.pragma(`index_list("${o.name}")`).filter((i) => i.origin !== 'c')
          .map((i) => `${i.origin} ${db.pragma(`index_info("${i.name}")`).map((c) => c.name).join(',')}`).sort()]
      : (o.sql ?? '').replace(/\s+/g, ' ');
  }
  db.close();
  return shape;
}

const CLOSING = ['DROP TABLE closing_assignment', 'DROP TABLE year_close_exception', 'DROP TABLE exchange_rate_change'];
const TURNOVER = ['DROP TABLE turnover_start'];
const ASSETS = ['DROP TABLE asset_depreciation_run_input', 'ALTER TABLE asset DROP COLUMN unit_name', 'ALTER TABLE report_runs DROP COLUMN names_payers', 'ALTER TABLE stored_file_blob DROP COLUMN names_payers'];

/** Put `fx_revaluation` back to what generation 35 had: one row per period end, by a table constraint. */
function oldRevaluation(raw) {
  const { sql } = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fx_revaluation'").get();
  const rest = raw.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'fx_revaluation' AND type IN ('index', 'trigger') AND sql IS NOT NULL AND name <> 'fx_revaluation_one_unreversed'").all();
  raw.exec('DROP TABLE fx_revaluation');
  raw.exec(sql.replace(/\)\s*$/, ', UNIQUE (workspace_id, period_end))'));
  for (const o of rest) raw.exec(o.sql);
}

for (const [who, missing] of [['develop', [...CLOSING, ...TURNOVER, ...ASSETS]], ['the asset register', [...CLOSING, ...TURNOVER]]]) {
  test(`gen 36: a book at 35 written by ${who} arrives at the tables of a fresh one`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-gen35-'));
    try {
      const [fresh, old] = [join(dir, 'fresh.db'), join(dir, 'old.db')];
      for (const location of [fresh, old]) new SqliteStore({ location }).close();
      const raw = new Database(old);
      registerAccessGate(raw);
      raw.pragma('foreign_keys = OFF');
      for (const sql of missing) raw.exec(sql);
      oldRevaluation(raw);
      raw.pragma('user_version = 35');
      raw.close();
      assert.notDeepEqual(shapeOf(old), shapeOf(fresh), 'the fixture is an older book');

      const store = new SqliteStore({ location: old });
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      store.close();
      assert.deepEqual(shapeOf(old), shapeOf(fresh));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
