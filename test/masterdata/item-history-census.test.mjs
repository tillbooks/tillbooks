// @ts-nocheck
/**
 * D00 US-D00.25: no writer of `item` bypasses the item history, and no column of `item` is left without a name.
 *
 * The history is written by triggers every store connection carries, so a writer cannot forget it. What could still
 * lose who and through what is a writer outside every act, and what could still write around the triggers is a
 * connection that is not the store's. So:
 *  1. Every source statement that writes `item` stands in WRITERS with how its act is named. A new one fails here.
 *  2. The store installs the triggers on both of its paths, and each trigger names every recorded column.
 *  3. Every column of `item` is recorded, or waived with a reason.
 *  4. Every recorded column has a group and words in both languages. A new column fails here until it has them (it is
 *     recorded and readable in the meantime, under `other`).
 *  5. The registry opens the act around every write verb.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { ITEM_HISTORY_WAIVED, itemHistoryColumns } from '../../dist/core/sales/itemHistoryLedger.js';
import { ITEM_HISTORY_GROUPS, itemHistoryField, itemHistoryGroupOf } from '../../dist/core/sales/itemHistory.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Every file that writes a row of `item`, and how its writes get their act. */
const WRITERS = {
  'src/core/sales/item.ts': 'joinItemAct in createItem, updateItem, archiveItem, unarchiveItem and deleteItem',
  'src/core/sales/itemBulk.ts': 'joinItemAct around the commit of itemsBulkUpdate (the set, the archive and the way back)',
  'src/core/sales/itemSiteSchema.ts': 'the triggers that keep track_stock and stock_type one pair; they run inside the write that fired them',
  'src/core/procurement/swissForms.ts': 'item_set_margin_scheme: the act the registry opens around the verb',
  'src/core/inventory/tracking.ts': 'item_set_tracking_mode: the act the registry opens around the verb',
  'src/core/purchase/itemCostFollow.ts': 'the exact cost behind the cost price it hands to updateItem, inside the act of the receipt, the bill or the order',
  'src/core/store/migrations.ts': 'a data migration runs before the triggers exist: it carries a book, nobody changes an item',
};

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** `item` as the written table, not `item_unit` and not a word of a sentence. */
const WRITES_ITEM = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:main\.)?["'`]?item["'`]?(?=\s+(?:SET\b|WHERE\b|SELECT\b|VALUES\b)|\s*\(|\s*[`'";]|\s*$)/gm;

const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*(?:\/\/|--).*$/gm, '');

test('1. every writer of `item` is known, and every known one still writes', () => {
  const found = new Set();
  for (const file of sourceFiles(join(ROOT, 'src'))) if (code(readFileSync(file, 'utf8')).match(WRITES_ITEM)) found.add(relative(ROOT, file).split('\\').join('/'));
  assert.deepEqual([...found].sort(), Object.keys(WRITERS).sort(), 'a new writer: call updateItem or createItem, or name its act here');
});

test('1b. the walk sees each kind of statement and leaves the neighbours alone', () => {
  for (const sql of ["UPDATE item SET x = 1", 'INSERT INTO item (id)', 'INSERT OR IGNORE INTO item (id)', 'DELETE FROM item WHERE id = ?', 'UPDATE main.item SET x = 1', '`DELETE FROM item`']) assert.ok(sql.match(WRITES_ITEM), sql);
  for (const sql of ['UPDATE item_unit SET x = 1', 'INSERT INTO item_category (id)', 'BEFORE UPDATE ON item', 'update item prices']) assert.equal(sql.match(WRITES_ITEM), null, sql);
});

test('2. every connection of the store carries the three triggers, over every recorded column', () => {
  const { db } = new SqliteStore();
  const sql = Object.fromEntries(db.prepare("SELECT name, sql FROM temp.sqlite_master WHERE type = 'trigger' AND name LIKE 'item_history_on_%'").all().map((r) => [r.name, r.sql]));
  assert.deepEqual(Object.keys(sql).sort(), ['item_history_on_delete', 'item_history_on_insert', 'item_history_on_update']);
  for (const { name } of itemHistoryColumns(db)) assert.ok(sql.item_history_on_update.includes(`'${name}'`), name);
  const store = readFileSync(join(ROOT, 'src/core/store/sqlite-store.ts'), 'utf8');
  assert.equal(store.match(/installItemHistory\(this\.db\)/g).length, 2, 'the in-memory path and the file path');
});

test('3. every column of `item` is recorded or waived with a reason, and no waiver is stale', () => {
  const { db } = new SqliteStore();
  const all = db.pragma('table_info(item)').map((c) => c.name);
  const recorded = itemHistoryColumns(db).map((c) => c.name);
  assert.deepEqual([...recorded, ...Object.keys(ITEM_HISTORY_WAIVED)].sort(), [...all].sort());
  for (const why of Object.values(ITEM_HISTORY_WAIVED)) assert.ok(why.length > 10);
});

test('4. every recorded column has a group and words in both languages', () => {
  const { db } = new SqliteStore();
  const columns = itemHistoryColumns(db).map((c) => c.name);
  for (const column of columns) assert.notEqual(itemHistoryGroupOf(column), 'other', `${column}: give it a group in ITEM_HISTORY_GROUPS (src/core/sales/itemHistory.ts)`);
  assert.deepEqual(Object.values(ITEM_HISTORY_GROUPS).flat().filter((c) => !columns.includes(c)), [], 'a grouped column that is gone');
  for (const locale of ['de-CH', 'en']) {
    const words = JSON.parse(readFileSync(join(ROOT, `app/src/surfaces/Items/messages.${locale}.json`), 'utf8')).item.history.field;
    assert.deepEqual(columns.map(itemHistoryField).filter((f) => typeof words[f] !== 'string'), [], `item.history.field in messages.${locale}.json`);
  }
});

test('5. the registry opens an act around every write verb', () => {
  const registry = readFileSync(join(ROOT, 'src/api/registry.ts'), 'utf8');
  assert.match(registry, /kind === 'write' \? withReadyReturnAct\(ctx, \(\) => withItemAct\(ctx, name,/);
});
