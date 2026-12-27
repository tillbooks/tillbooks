// @ts-nocheck
// A new, empty book gets its tables with every column in one go (`freshSchemaSql`, sqlite-store.ts). A book that holds
// anything is widened column by column. Both must leave the identical schema, object by object, in the same order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { fixedClock } from '../../dist/core/clock.js';

/** Everything a file holds but for the table this test puts in: the objects in order, the columns, the rows, the generation. */
function shapeOf(file) {
  const db = new Database(file, { readonly: true });
  try {
    const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> 'zz_there_before' ORDER BY rowid").all();
    const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);
    return {
      objects,
      columns: tables.map((t) => [t, db.pragma(`table_xinfo("${t}")`)]),
      rows: tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]),
      generation: db.pragma('user_version', { simple: true }),
    };
  } finally {
    db.close();
  }
}

test('a new book set up in one go is the book that is widened column by column, object for object', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-fresh-'));
  try {
    const [fresh, widened] = [join(dir, 'fresh.db'), join(dir, 'widened.db')];
    const clock = fixedClock('2026-01-01T00:00:00.000Z');
    const before = new Database(widened);
    before.exec('CREATE TABLE zz_there_before (x TEXT)'); // not empty: the slow way
    before.close();
    new SqliteStore({ location: widened, clock }).close();
    new SqliteStore({ location: fresh, clock }).close();
    const [a, b] = [shapeOf(fresh), shapeOf(widened)];
    assert.ok(a.objects.length > 2000, 'control: the whole schema is there');
    assert.equal(a.generation, SCHEMA_GENERATION);
    assert.deepEqual(a.objects, b.objects);
    assert.deepEqual(a, b);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
