// @ts-check
/**
 * No kind of record is missing from «what still waits in a year being closed» (G22 §11.6, D334).
 *
 * Two versions of that guard were refused because a kind was missing from a list written by hand. So the list is not
 * trusted here: the schema of a new book is read, and every table with a status or a link to a journal entry needs an
 * answer in `YEAR_RECORDS` (`src/core/checklists/yearDrafts.ts`). A new table without one fails, and so does an answer
 * whose table is gone. What the answers claim is acted out in `year-drafts-kinds.test.mjs`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { HOLDING_RECORDS, YEAR_DRAFT_KINDS, YEAR_RECORDS, YEAR_RECORD_REASONS } from '../../dist/core/checklists/yearDrafts.js';

/** Every table that can hold something waiting to be booked: a status or state of its own, or a link to a journal entry. */
export function tablesToAnswer(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name);
  return tables.filter((name) => {
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
    const linked = db.prepare(`PRAGMA foreign_key_list("${name}")`).all().some((f) => f.table === 'journal_entry');
    return linked || columns.some((c) => /(^|_)(status|state)$/.test(c) || /(^|_)entry_id$/.test(c));
  });
}

test('every table with a status or a link to a journal entry has an answer, and every answer has its table', () => {
  const { db } = new SqliteStore();
  const tables = tablesToAnswer(db);
  assert.ok(tables.length > 100, `the scan found ${tables.length} tables`);
  assert.deepEqual(tables.filter((t) => !YEAR_RECORDS.has(t)), [], 'answer for these in src/core/checklists/yearDrafts.ts: do they hold a year being closed, and if not, why?');
  // The sales a payout source showed carry neither: they are named by hand (D358), and their table exists.
  assert.deepEqual([...YEAR_RECORDS.keys()].filter((t) => !tables.includes(t)), ['settlement_feed_event'], 'these answers have no table with a status or an entry any more');
  assert.equal(/** @type {{ n: number }} */ (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'settlement_feed_event'").get()).n, 1);
});

test('the scan sees a new table by its status, by its state and by its link', () => {
  const { db } = new SqliteStore();
  const before = tablesToAnswer(db);
  db.exec(`CREATE TABLE new_a (id TEXT, status TEXT); CREATE TABLE new_b (id TEXT, review_state TEXT); CREATE TABLE new_c (id TEXT, booked TEXT REFERENCES journal_entry(id));
    CREATE TABLE new_d (id TEXT, storno_entry_id TEXT); CREATE TABLE new_e (id TEXT, statuses TEXT, entry TEXT);`);
  assert.deepEqual(tablesToAnswer(db).filter((t) => !before.includes(t)), ['new_a', 'new_b', 'new_c', 'new_d']);
});

test('each answer is whole: a holding kind has a reader and a registered way out, every other table one of the four reasons', () => {
  for (const [table, a] of YEAR_RECORDS) {
    if (a.holds) {
      assert.ok(a.wayOut.length > 0, `${table} has no way out`);
      for (const verb of a.wayOut) assert.ok(ACTIONS.some((x) => x.name === verb && x.kind === 'write'), `${table}: ${verb} is no registered write`);
    } else assert.ok(YEAR_RECORD_REASONS.includes(a.reason), `${table}: ${a.reason}`);
  }
  assert.deepEqual([...YEAR_RECORDS].filter(([, a]) => a.holds).map(([t]) => t), [...YEAR_DRAFT_KINDS]);
  assert.deepEqual(Object.keys(HOLDING_RECORDS), [...YEAR_DRAFT_KINDS]);
});
