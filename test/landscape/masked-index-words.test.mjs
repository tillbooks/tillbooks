/**
 * A MASKED COPY KEEPS THE WORDS THE DATABASE ITSELF READS. A partial unique index tells rows apart by a word in a column
 * (`WHERE status = 'active'`). Masked, that word changes on which side of the index a row stands: the autopilot's lock note
 * (`autobook_run.reason = 'period_locked'`) became a second decision on the line booked after the month reopened, and the
 * copy of that book was refused (`copy_mask_failed`). Synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import Database from 'better-sqlite3';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { applyShapeMasking, tableClasses } from '../../dist/core/landscape/maskShape.js';
import { copyVocabulary } from '../../dist/core/landscape/engineVocabulary.js';
import { Pseudonyms } from '../../dist/core/landscape/pseudonyms.js';

test('every word a unique index looks for survives the masking', () => {
  const store = new SqliteStore({ location: ':memory:' });
  try {
    const db = store.db;
    const words = copyVocabulary(db);
    const lost = [];
    let seen = 0;
    for (const { name, tbl_name: table, sql } of db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql LIKE 'CREATE UNIQUE%'").all()) {
      const where = /\bWHERE\b([\s\S]*)$/i.exec(sql)?.[1] ?? '';
      for (const [, column, right] of where.matchAll(/"?(\w+)"?\s*(?:=|<>|!=|IS NOT|IS|NOT IN|IN)\s*(\((?:\s*'[^']*'\s*,?)+\)|'[^']*')/gi)) {
        const cls = tableClasses(db, table).find((x) => x.name === column)?.cls;
        for (const [, word] of right.matchAll(/'([^']*)'/g)) {
          seen += 1;
          if (cls?.kind !== 'enum' || !(cls.literals ?? words).has(word)) lost.push(`${name}: ${table}.${column} = '${word}' (${cls?.kind})`);
        }
      }
    }
    assert.ok(seen >= 40, `only ${seen} words read`);
    assert.deepEqual(lost, [], 'masked, these rows change sides in a unique index');
  } finally {
    store.close();
  }
});

for (const level of ['pseudonymize', 'structure_synthetic']) {
  test(`a line noted while its month was locked, then booked, is copied masked (${level})`, () => {
    const db = new Database(':memory:');
    try {
      const real = new SqliteStore({ location: ':memory:' });
      const ddl = real.db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'autobook_run' AND type IN ('table', 'index') AND sql IS NOT NULL ORDER BY type DESC").all().map((r) => r.sql.replace(/REFERENCES \w+\(id\)/g, ''));
      real.close();
      db.pragma('foreign_keys = OFF');
      for (const sql of ['CREATE TABLE workspace (id TEXT PRIMARY KEY)', ...ddl]) db.exec(sql);
      db.prepare('INSERT INTO workspace VALUES (?)').run('ws_1');
      const put = db.prepare('INSERT INTO autobook_run (id, workspace_id, run_at, day, bank_txn_id, grant_id, outcome, entry_id, reason, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const run = (n, line, outcome, reason, detail) => put.run(`abrun_${n}`, 'ws_1', '2026-07-20T08:00:00.000Z', '2026-07-20', line, 'g_1', outcome, outcome === 'booked' ? `je_${n}` : null, reason, detail);
      run(1, 'txn_1', 'not_booked', 'period_locked', '2026-02-10');
      run(2, 'txn_1', 'booked', null, null);
      // An older book: the refusal kept the word in `detail`.
      run(3, 'txn_2', 'not_booked', 'refused', 'period_locked');
      run(4, 'txn_2', 'booked', null, null);
      run(5, 'txn_3', 'not_booked', 'refused', 'Frau Muster hat angerufen');
      applyShapeMasking(db, {
        level, workspaceIds: [], pseudonyms: new Pseudonyms({ mode: 'value', salt: 'a-test-salt', ahvMode: 'blank' }), storedFiles: 'drop', amountFactor: 1,
        vocabulary: copyVocabulary(db), scopeOf: () => ({ clause: '1 = 1', params: [] }),
      });
      const rows = db.prepare('SELECT outcome, reason, detail FROM autobook_run ORDER BY rowid').all();
      assert.deepEqual(rows.map((r) => r.reason), ['period_locked', null, 'refused', null, 'refused']);
      assert.equal(rows[2].detail, 'period_locked');
      assert.notEqual(rows[0].detail, '2026-02-10', 'any other detail is replaced, as before');
      assert.ok(!JSON.stringify(rows).includes('Muster'), JSON.stringify(rows));
    } finally {
      db.close();
    }
  });
}
