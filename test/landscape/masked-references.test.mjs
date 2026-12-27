/**
 * A MASKED COPY KEEPS EVERY REFERENCE. A column declared as a reference to an `id` is masked as that id, whatever its own
 * name says. Three were masked as free text or as a person (`cash_day_event.reopen_of`, `item_bulk_act.revert_of`,
 * `parallel_run_declaration.superseded_by`), so the copy of a book with a reopened Kassentag was refused
 * (`referential_integrity`). The whole way is held by `test/data/restore-chokepoint.test.mjs` (the conformance world).
 * Synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import Database from 'better-sqlite3';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { applyShapeMasking, tableClasses } from '../../dist/core/landscape/maskShape.js';
import { copyVocabulary } from '../../dist/core/landscape/engineVocabulary.js';
import { Pseudonyms } from '../../dist/core/landscape/pseudonyms.js';

const kindOf = (db, table, column) => tableClasses(db, table).find((x) => x.name === column)?.cls.kind;

test('every reference of the schema is masked as the column it points to', () => {
  const store = new SqliteStore({ location: ':memory:' });
  try {
    const db = store.db;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    const apart = [];
    let seen = 0;
    for (const table of tables) {
      for (const fk of db.pragma(`foreign_key_list("${table}")`)) {
        seen += 1;
        const own = kindOf(db, table, fk.from);
        const parent = kindOf(db, fk.table, fk.to ?? 'id');
        if (own !== parent) apart.push(`${table}.${fk.from} (${own}) points to ${fk.table}.${fk.to ?? 'id'} (${parent})`);
      }
    }
    assert.ok(seen > 900, `only ${seen} references read`);
    assert.deepEqual(apart, [], 'a reference masked in another way than its target points nowhere in the copy');
    for (const [table, column] of [['cash_day_event', 'reopen_of'], ['item_bulk_act', 'revert_of'], ['parallel_run_declaration', 'superseded_by']]) {
      assert.equal(kindOf(db, table, column), 'id', `${table}.${column}`);
    }
  } finally {
    store.close();
  }
});

const MINTED = (n) => `cash_day_event_0000000${n}-0000-4000-8000-000000000000`;
for (const [what, mode, id] of [
  ['an id the engine minted', 'value', MINTED],
  ['an id the engine minted, a new fake per row', 'row', MINTED],
  ['an id the engine never minted', 'value', (n) => `Frau Muster ${n}`],
]) {
  test(`a masked row still points to its row: ${what}`, () => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE workspace (id TEXT PRIMARY KEY);
        CREATE TABLE cash_day_event (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, reopen_of TEXT REFERENCES cash_day_event(id), reason TEXT);`);
      db.prepare('INSERT INTO workspace VALUES (?)').run('ws_1');
      const put = db.prepare('INSERT INTO cash_day_event VALUES (?, ?, ?, ?)');
      put.run(id(1), 'ws_1', null, null);
      put.run(id(2), 'ws_1', id(1), 'Frau Muster hat sich verzählt');
      applyShapeMasking(db, {
        level: 'pseudonymize', workspaceIds: [], pseudonyms: new Pseudonyms({ mode, salt: 'a-test-salt', ahvMode: 'blank' }), storedFiles: 'drop', amountFactor: 1,
        vocabulary: copyVocabulary(db), scopeOf: () => ({ clause: '1 = 1', params: [] }),
      });
      const rows = db.prepare('SELECT id, reopen_of, reason FROM cash_day_event ORDER BY rowid').all();
      assert.equal(rows[1].reopen_of, rows[0].id);
      assert.deepEqual(db.pragma('foreign_key_check'), []);
      assert.ok(!JSON.stringify(rows).includes('Muster'), JSON.stringify(rows));
    } finally {
      db.close();
    }
  });
}
