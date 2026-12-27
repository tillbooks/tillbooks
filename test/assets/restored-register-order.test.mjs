// A COMPANY THAT AN OLDER RELEASE RESTORED FROM A BACKUP DEPRECIATES LIKE ITS ORIGINAL.
//
// Up to 1.0.0-beta.11 a restore wrote the asset register of the new company sorted by the type of the row. Those
// releases never read the place of a row, so nothing was wrong there. This build reads the place as the time
// (`splitHistory.ts`, `depreciationSpan.ts`, `reversal.ts`, the reports), and without a repair it posted other
// depreciation on the restored company than on its original: in the second book below 363.85 instead of 372.86 a
// month on one asset and 129.97 instead of 120.95 on another.
//
// The books in `restored-books/` were written by the published 1.0.0-beta.11 itself (the npm package): an invented
// company with assets, runs, extra depreciation, splits and changes of method, then a backup and a restore by the
// same release. Every name and amount is invented, and the book plays in the years 2030 to 2033, so that no date in it
// can stand in anybody's real books. They are stored as SQL text, like the release books of
// `test/upgrade/books/`.
//
// What is asserted: the step to this build's generation puts the restored register into the order of the original,
// changes no column of any register row and nothing in the journal, leaves the original company, which was never
// restored, as it is, changes nothing when it is called again, and the next runs post the same amounts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import * as assets from '../../dist/core/assets/index.js';
import { orderRestoredRegisters } from '../../dist/core/assets/restoredOrder.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { bookDigest, restoreBook } from '../upgrade/lib/book-sql.mjs';

const BOOKS = new URL('./restored-books/', import.meta.url);
const NAMES = readdirSync(BOOKS).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length)).sort();

const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sqlOf = (url) => gunzipSync(readFileSync(url)).toString('utf8');

/** The register of a company as its readers meet it: asset number, type, date and both amounts, in the order of the rows. */
function register(db, workspaceId) {
  return db
    .prepare(
      `SELECT a.number, t.type, t.date, t.delta_cost_rappen AS cost, t.delta_accum_depr_rappen AS depr
         FROM asset_transaction t JOIN asset a ON a.id = t.asset_id WHERE t.workspace_id = ? ORDER BY t.rowid`,
    )
    .all(workspaceId)
    .map((r) => Object.values(r).join('|'));
}

const TABLES = ['asset_transaction', 'journal_entry', 'journal_line'];
/** The columns the release's own file has: read with these, a column a later step adds cannot hide or fake a change. */
const columnsOf = (db) => Object.fromEntries(TABLES.map((table) => [table, db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table).map((c) => `"${c.name}"`).join(', ')]));

/** Everything the step must leave alone, and the places it may change. */
function stateOf(db, cols) {
  const columns = (table) => cols[table];
  const all = (table) => sha(db.prepare(`SELECT ${columns(table)} FROM ${table} ORDER BY id`).all());
  return {
    registerRows: all('asset_transaction'),
    registerCount: db.prepare('SELECT count(*) AS n FROM asset_transaction').get().n,
    journalEntries: sha(db.prepare(`SELECT rowid, ${columns('journal_entry')} FROM journal_entry ORDER BY rowid`).all()),
    journalLines: sha(db.prepare(`SELECT rowid, ${columns('journal_line')} FROM journal_line ORDER BY rowid`).all()),
    guards: sha(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'asset_transaction' ORDER BY name").all()),
    places: db.prepare('SELECT rowid AS place, id, workspace_id AS workspaceId FROM asset_transaction ORDER BY rowid').all(),
  };
}

const placesOf = (state, workspaceId) => state.places.filter((p) => p.workspaceId === workspaceId).map((p) => `${p.place}:${p.id}`);
const placeNumbersOf = (state, workspaceId) => state.places.filter((p) => p.workspaceId === workspaceId).map((p) => p.place);

/** A book of `restored-books/`, rebuilt as a file: what it held before this build opened it, and the opened store. */
function opened(t, name) {
  const note = JSON.parse(readFileSync(new URL(`${name}.json`, BOOKS), 'utf8'));
  const sql = sqlOf(new URL(`${name}.sql.gz`, BOOKS));
  const dir = mkdtempSync(join(tmpdir(), 'till-restored-'));
  const file = join(dir, 'book.db');
  const raw = new Database(file);
  restoreBook(raw, sql);
  assert.equal(createHash('sha256').update(sql, 'utf8').digest('hex'), note.sqlSha256, 'the SQL export is not the one the note describes');
  assert.equal(bookDigest(raw), note.bookDigest, 'the rebuilt file is not the book the release wrote');
  const cols = columnsOf(raw);
  const before = { cols, generation: Number(raw.pragma('user_version', { simple: true })), state: stateOf(raw, cols), registers: Object.fromEntries([note.original, ...note.restored].map((w) => [w, register(raw, w)])) };
  raw.close();
  let at = Date.parse('2041-01-01T00:00:00Z');
  const clock = { now: () => new Date((at += 1000)).toISOString() };
  const store = new SqliteStore({ clock, location: file });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { note, before, store, clock };
}

/** Posts the depreciation run of one month in one company and gives the amount per asset number. */
function runMonth(store, clock, workspaceId, period, tag) {
  let n = 0;
  const ids = { next: (prefix) => `${prefix}_${tag}_${(n += 1)}` };
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const created = assets.assetDepreciationRunCreate(ctx, { period, idempotencyKey: `create-${tag}` });
  assert.equal(created.ok, true, JSON.stringify(created).slice(0, 400));
  assert.ok(created.run, `${period}: no run was made`);
  const posted = assets.assetDepreciationRunPost(ctx, { runId: created.run.id, idempotencyKey: `post-${tag}` });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 400));
  return store.db
    .prepare(
      `SELECT a.number, t.delta_accum_depr_rappen AS rappen
         FROM asset_transaction t JOIN asset a ON a.id = t.asset_id
         JOIN asset_depreciation_run r ON r.workspace_id = t.workspace_id AND r.journal_entry_id = t.journal_entry_id
        WHERE r.id = ? ORDER BY a.number`,
    )
    .all(created.run.id)
    .map((r) => `${r.number}:${r.rappen}`);
}

test('the books are what the note says: written by the release, restored there, and the restored register is out of order', () => {
  assert.ok(NAMES.length >= 3, 'three restored books are kept');
  for (const name of NAMES) {
    const note = JSON.parse(readFileSync(new URL(`${name}.json`, BOOKS), 'utf8'));
    assert.equal(note.release, '1.0.0-beta.11');
    const raw = new Database(':memory:');
    restoreBook(raw, sqlOf(new URL(`${name}.sql.gz`, BOOKS)));
    assert.ok(Number(raw.pragma('user_version', { simple: true })) < SCHEMA_GENERATION);
    const original = register(raw, note.original);
    assert.equal(original.length, note.registerRows);
    for (const restored of note.restored) {
      const copy = register(raw, restored);
      assert.deepEqual([...copy].sort(), [...original].sort(), `${name}: the restored company holds the rows of the original`);
      assert.notDeepEqual(copy, original, `${name}: the release restored the rows in another order, which is the case under test`);
      const marked = raw.prepare(`SELECT count(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'workspace' AND action = 'import' AND entity_id LIKE '{"restoredFrom":%'`).get(restored).n;
      assert.equal(marked, 1, `${name}: the audit log records the restore`);
    }
    raw.close();
  }
});

for (const name of NAMES) {
  test(`${name}: the upgrade puts the restored register into the order of the original and changes no row`, (t) => {
    const { note, before, store } = opened(t, name);
    const db = store.db;
    assert.equal(Number(db.pragma('user_version', { simple: true })), SCHEMA_GENERATION);
    const after = stateOf(db, before.cols);

    assert.equal(after.registerRows, before.state.registerRows, 'no column of any register row changed');
    assert.equal(after.registerCount, before.state.registerCount, 'no register row was added or removed');
    assert.equal(after.journalEntries, before.state.journalEntries, 'no journal entry changed, and none changed its place');
    assert.equal(after.journalLines, before.state.journalLines, 'no journal line changed, and none changed its place');
    assert.equal(after.guards, before.state.guards, 'the guards of the register stand as they stood');
    assert.throws(() => db.prepare("UPDATE asset_transaction SET date = '2020-01-01'").run(), 'the register still refuses an update');

    assert.deepEqual(placesOf(after, note.original), placesOf(before.state, note.original), 'the original company was never restored and is untouched');
    assert.deepEqual(register(db, note.original), before.registers[note.original]);
    for (const restored of note.restored) {
      assert.deepEqual(register(db, restored), before.registers[note.original], 'the restored register reads in the order of the original');
      assert.deepEqual(placeNumbersOf(after, restored), placeNumbersOf(before.state, restored), 'the rows only changed places among themselves');
    }

    orderRestoredRegisters(db);
    assert.deepEqual(stateOf(db, before.cols), after, 'a second call changes nothing');
  });

  test(`${name}: the next three runs post the same depreciation on the restored company as on the original`, (t) => {
    const { note, store, clock } = opened(t, name);
    for (const period of note.nextPeriods) {
      const original = runMonth(store, clock, note.original, period, `o${period}`);
      assert.ok(original.length > 0, `${period}: the run charges assets`);
      note.restored.forEach((restored, i) => {
        assert.deepEqual(runMonth(store, clock, restored, period, `r${i}${period}`), original, `${period}: the same amounts per asset`);
      });
    }
  });
}
