// M-3 generation 26 (Lager row lg-use-qty-unit, decision e2, 24.11.2026; critic M3): `item.reorder_point_qty`
// moves from thousandths to WHOLE units, the stock ledger's unit.
//
// The Studio's Artikel editor saved the Meldebestand through `parseQtyToMilli` (10 pieces stored as 10000)
// while `stock_low_stock` and J07's low-stock core compare it with whole-unit on-hand, but the MCP verbs and
// the API wrote whole units all along. The critic's safe rule: only a value >= 1000 that is an exact multiple
// of 1000 is divided; a value below 1000 stays; a value >= 1000 that is not a multiple rounds UP and raises
// one Pendenz with its old and new value for a person to confirm. Zero and NULL stay. Each converted item
// gets one audit row carrying the old and the new value, which is also the replay marker.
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
import { DATA_MIGRATIONS, REORDER_POINT_TASK_TITLE } from '../../dist/core/store/migrations.js';

const AT = '2026-11-24T00:00:00.000Z';
const GEN = 26;

function points(db) {
  return Object.fromEntries(
    db.prepare('SELECT id, reorder_point_qty AS q FROM item ORDER BY id').all().map((r) => [r.id, r.q]),
  );
}

/** A book at generation 22 holding Studio-era reorder points in thousandths. */
function makeOldFile() {
  const dir = mkdtempSync(join(tmpdir(), 'till-reorder-units-'));
  const file = join(dir, 'till.db');
  const fresh = new SqliteStore({ location: file });
  fresh.close();
  const db = new Database(file);
  db.prepare('INSERT INTO workspace (id, name, base_currency, fiscal_year_start, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'ws_1',
    'Atelier Feldmann GmbH',
    'CHF',
    '01-01',
    AT,
  );
  const insert = db.prepare(
    `INSERT INTO item (id, workspace_id, name, track_stock, reorder_point_qty, created_at) VALUES (?, 'ws_1', ?, 1, ?, ?)`,
  );
  insert.run('it_ten', 'Leinwand 40x50', 10000, AT); // the Studio's "10": an exact multiple, divided
  insert.run('it_half', 'Pinselset', 10500, AT); // the Studio's "10.5", or a whole 10500: rounded up, a Pendenz
  insert.run('it_small', 'Malkarton', 12, AT); // a whole-unit 12 written by a verb: below 1000, untouched
  insert.run('it_zero', 'Firnis', 0, AT); // a real zero threshold
  insert.run('it_none', 'Spachtel', null, AT); // no threshold at all
  db.pragma('user_version = 22');
  db.close();
  return { dir, file };
}

test('gen 26: the migration exists and the shipped generation reaches it', () => {
  assert.ok(
    DATA_MIGRATIONS.some((m) => m.generation === GEN),
    'no data migration lifts item.reorder_point_qty to whole units',
  );
  assert.ok(SCHEMA_GENERATION >= GEN, `SCHEMA_GENERATION is ${SCHEMA_GENERATION}: the migration will never run`);
});

function audits(db) {
  return db
    .prepare("SELECT entity_id, action FROM audit_log WHERE entity_kind = 'item' AND action LIKE 'reorder_point_whole_units%' ORDER BY entity_id")
    .all()
    .map((r) => [r.entity_id, r.action]);
}

function tasks(db) {
  return db.prepare("SELECT entity_id, title, notes, status FROM task WHERE entity_kind = 'item' ORDER BY entity_id").all();
}

test('gen 26: a multiple of 1000 divides, below 1000 stays, a non-multiple rounds up, zero and null stay', () => {
  const { dir, file } = makeOldFile();
  try {
    const store = new SqliteStore({ location: file });
    try {
      assert.equal(store.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
      assert.deepEqual(points(store.db), { it_half: 11, it_none: null, it_small: 12, it_ten: 10, it_zero: 0 });
      // The old value is kept in every converted item's audit row; the untouched ones have none.
      assert.deepEqual(audits(store.db), [
        ['it_half', 'reorder_point_whole_units old=10500 new=11'],
        ['it_ten', 'reorder_point_whole_units old=10000 new=10'],
      ]);
      // Only the rounded one raises a Pendenz, naming the old and the new value (de-CH, du).
      const raised = tasks(store.db);
      assert.equal(raised.length, 1);
      assert.equal(raised[0].entity_id, 'it_half');
      assert.equal(raised[0].status, 'open');
      assert.equal(raised[0].title, `${REORDER_POINT_TASK_TITLE} Pinselset`);
      assert.match(raised[0].notes, /10500/);
      assert.match(raised[0].notes, /11 Stück/);
      assert.doesNotMatch(raised[0].notes, /\bSie\b|ß/);
    } finally {
      store.close();
    }
    // A second open is at the new generation and touches nothing.
    const again = new SqliteStore({ location: file });
    try {
      assert.deepEqual(points(again.db), { it_half: 11, it_none: null, it_small: 12, it_ten: 10, it_zero: 0 });
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gen 26: the step is idempotent, a replay reads its own audit marker, divides nothing twice and raises no second Pendenz', () => {
  const { dir, file } = makeOldFile();
  try {
    const store = new SqliteStore({ location: file });
    try {
      const step = DATA_MIGRATIONS.find((m) => m.generation === GEN);
      assert.ok(step);
      store.db.transaction(() => step.apply(store.db))();
      store.db.transaction(() => step.apply(store.db))();
      assert.deepEqual(points(store.db), { it_half: 11, it_none: null, it_small: 12, it_ten: 10, it_zero: 0 });
      assert.equal(audits(store.db).length, 2);
      assert.equal(tasks(store.db).length, 1, 'a replay raises no second Pendenz');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gen 26: a large multiple divided once stays divided on a replay (10000000 -> 10000, not 10)', () => {
  const { dir, file } = makeOldFile();
  try {
    const db0 = new Database(file);
    db0.prepare('UPDATE item SET reorder_point_qty = 10000000 WHERE id = ?').run('it_ten');
    db0.close();
    const store = new SqliteStore({ location: file });
    try {
      assert.equal(points(store.db).it_ten, 10000);
      const step = DATA_MIGRATIONS.find((m) => m.generation === GEN);
      store.db.transaction(() => step.apply(store.db))();
      assert.equal(points(store.db).it_ten, 10000, 'the audit marker stops a second division');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gen 26 (round 2): a blank item name falls back to the id in the Pendenz title (display only)', () => {
  const { dir, file } = makeOldFile();
  try {
    const db0 = new Database(file);
    db0.prepare("INSERT INTO item (id, workspace_id, name, track_stock, reorder_point_qty, created_at) VALUES ('it_blank', 'ws_1', '  ', 1, 1001, ?)").run(AT);
    db0.close();
    const store = new SqliteStore({ location: file });
    try {
      assert.equal(points(store.db).it_blank, 2);
      const t = store.db.prepare("SELECT title FROM task WHERE entity_kind = 'item' AND entity_id = 'it_blank'").get();
      assert.equal(t.title, `${REORDER_POINT_TASK_TITLE} it_blank`);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
