// @ts-nocheck
/**
 * D00 US-D00.71 (owner, 23.12.2026): automatic item numbers. What a critic should attack, one test each:
 *  - off (the default) nothing changes; on, no item that exists changes;
 *  - the range: category, category above, kind, every item; a typed number stays, autoNumber false leaves none;
 *  - A NUMBER IS NEVER GIVEN TWICE: not after a delete, a renumbering, a range changed and changed back, a length changed,
 *    two ranges with one prefix, or two processes creating at once;
 *  - a refused create and a rolled-back batch give none, a replayed key gives the first again;
 *  - company fence: one company's numbers never move another's; the register takes no change and no delete.
 *
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { itemNumberRangesText, parseItemNumberRanges } from '../../dist/core/sales/itemNumberRanges.js';
import { book } from '../sales/so-w0-support.mjs';

const RANGES = 'items.number.ranges';

function numbered(ranges, w = book({ registered: false })) {
  w.must('settings_set', { key: 'items.number.auto', value: 'on', idempotencyKey: w.key('auto') });
  if (ranges !== undefined) setRanges(w, ranges);
  return w;
}
const setRanges = (w, value) => w.must('settings_set', { key: RANGES, value, idempotencyKey: w.key('ranges') });
const make = (w, more = {}) => w.must('create_item', { name: 'Pumpe', defaultUnitPriceMinor: 10000, idempotencyKey: w.key('item'), ...more }).item;
const given = (w) => w.store.db.prepare('SELECT number FROM item_number_given WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => r.number);

test('off is the default: an item without a number has none, and nothing is written down', () => {
  const w = book({ registered: false });
  setRanges(w, '*=A-####');
  assert.equal(make(w).sku, null);
  assert.deepEqual(given(w), []);
  const read = w.must('item_number_ranges', {});
  assert.equal(read.auto, false);
  assert.equal(read.nextNumber, null);
  assert.equal(read.ranges[0].nextNumber, 'A-0001', 'the range still shows what it would give');
});

test('the switch alone is enough: 0001 onwards, or after the highest short number in the book', () => {
  const w = numbered();
  assert.equal(make(w).sku, '0001');
  const old = book({ registered: false });
  make(old, { sku: '1041' });
  make(old, { sku: '7612345678900' });
  assert.equal(make(numbered(undefined, old)).sku, '1042');
});

test('no range fits: the item has no number, as before', () => {
  const w = numbered('service=D-####');
  assert.equal(make(w).sku, null);
  assert.equal(make(w, { kind: 'product' }).sku, null);
  assert.equal(make(w, { kind: 'service' }).sku, 'D-0001');
});

test('the next number, one after the other; a typed number stays and is stepped past; autoNumber false leaves none', () => {
  const w = numbered('*=A-####');
  assert.equal(make(w).sku, 'A-0001');
  assert.equal(make(w, { sku: 'A-0002' }).sku, 'A-0002');
  assert.equal(make(w, { sku: 'EIGEN 7' }).sku, 'EIGEN 7');
  assert.equal(make(w, { autoNumber: false }).sku, null);
  assert.equal(make(w, { sku: '  ' }).sku, 'A-0003', 'a blank number is no number');
  assert.deepEqual(given(w), ['A-0001', 'A-0003'], 'only what TILL gave is written down');
  assert.equal(w.run('create_item', { name: 'X', defaultUnitPriceMinor: 1, autoNumber: 'no', idempotencyKey: w.key('x') }).error, 'invalid_input');
});

test('the category wins, then the category above, then the kind, then every item', () => {
  const w = book({ registered: false });
  const cat = (name, parentId) => w.must('item_categories_upsert', { name, ...(parentId ? { parentId } : {}), idempotencyKey: w.key(name) }).category.id;
  const tools = cat('Werkzeug');
  const drills = cat('Bohrer', tools);
  const saws = cat('Sägen', tools);
  numbered(`*=A-####,service=D-###@100,category:${tools}=W####,category:${drills}=B####`, w);
  assert.equal(make(w).sku, 'A-0001');
  assert.equal(make(w, { kind: 'product' }).sku, 'A-0002');
  assert.equal(make(w, { kind: 'service' }).sku, 'D-100');
  assert.equal(make(w, { kind: 'service', categoryId: tools }).sku, 'W0001', 'the category goes before the kind');
  assert.equal(make(w, { categoryId: drills }).sku, 'B0001');
  assert.equal(make(w, { categoryId: saws }).sku, 'W0002');
});

test('without a start a range follows the highest number its prefix carries; a longer number is not the range’s', () => {
  const w = book({ registered: false });
  make(w, { sku: 'A-0412' });
  make(w, { sku: 'A-0007' });
  make(w, { sku: 'A-7612345678900' });
  make(w, { sku: 'A-12x' });
  numbered('*=A-####', w);
  assert.equal(make(w).sku, 'A-0413');
});

test('a range that is full grows by a digit', () => {
  const w = numbered('*=A-##@99');
  assert.equal(make(w).sku, 'A-99');
  assert.equal(make(w).sku, 'A-100');
  assert.equal(make(w).sku, 'A-101');
});

test('never twice: a deleted item, a renumbered item, a range changed and changed back', () => {
  const w = numbered('*=A-####');
  const first = make(w);
  w.must('delete_item', { itemId: first.id, idempotencyKey: w.key('del') });
  const second = make(w);
  assert.equal(second.sku, 'A-0002');
  w.must('update_item', { itemId: second.id, patch: { sku: 'NEU' } });
  assert.equal(make(w).sku, 'A-0003');
  setRanges(w, '*=B-####');
  assert.equal(make(w).sku, 'B-0001');
  setRanges(w, '*=A-####');
  assert.equal(make(w).sku, 'A-0004');
  setRanges(w, '*=A-####@1');
  assert.equal(make(w).sku, 'A-0005', 'a start below what was given gives nothing again');
  setRanges(w, '*=A-####@1000');
  assert.equal(make(w).sku, 'A-1000');
  setRanges(w, '*=A-######');
  assert.equal(new Set(given(w)).size, given(w).length);
});

test('two ranges with one prefix count apart and never meet in one number', () => {
  const w = numbered('product=####@8,service=####@10');
  const got = [];
  for (let i = 0; i < 4; i += 1) got.push(make(w, { kind: 'product' }).sku, make(w, { kind: 'service' }).sku);
  assert.equal(new Set(got).size, 8);
  assert.deepEqual(got.slice(0, 4), ['0008', '0010', '0009', '0011']);
});

test('switching on numbers no item that exists, and an update never gives a number', () => {
  const w = book({ registered: false });
  const old = make(w);
  numbered('*=A-####', w);
  w.must('update_item', { itemId: old.id, patch: { name: 'Pumpe neu' } });
  assert.equal(w.must('get_item', { itemId: old.id }).item.sku, null);
  const own = make(w);
  assert.equal(w.must('update_item', { itemId: own.id, patch: { sku: null } }).item.sku, null);
  assert.deepEqual(given(w), ['A-0001']);
});

test('a replayed key answers the first item and gives one number; a refused create gives none', () => {
  const w = numbered('*=A-####');
  const input = { name: 'Pumpe', defaultUnitPriceMinor: 10000, idempotencyKey: 'same' };
  const a = w.must('create_item', input).item;
  const b = w.must('create_item', input).item;
  assert.equal(a.id, b.id);
  assert.equal(b.sku, 'A-0001');
  assert.equal(w.run('create_item', { name: '', defaultUnitPriceMinor: 1, idempotencyKey: 'bad' }).ok, false);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM item WHERE workspace_id = ?').get(w.workspaceId).n, 1);
  assert.deepEqual(given(w), ['A-0001']);
});

test('a file import: a row without a number gets one, never the one a later row states', () => {
  const w = numbered('*=A-####');
  const csv = 'Artikelnummer;Bezeichnung;Verkaufspreis\n;Eins;10.00\nA-0001;Zwei;20.00\n;Drei;30.00';
  const preview = w.must('items_import_preview', { csv, idempotencyKey: 'p' });
  assert.deepEqual(given(w), [], 'the preview gives none');
  const input = { previewId: preview.previewId, idempotencyKey: 'c' };
  const done = w.must('items_import_commit', input);
  assert.deepEqual(done.results.map((r) => [r.index, r.ok, r.sku]), [[0, true, 'A-0002'], [1, true, 'A-0001'], [2, true, 'A-0003']]);
  w.must('items_import_commit', input);
  assert.deepEqual(given(w), ['A-0002', 'A-0003']);
});

test('a file’s numbers are spoken for on a refused row too, or the corrected file would change the wrong item', () => {
  const w = numbered('*=A-####');
  const preview = w.must('items_import_preview', { csv: 'Artikelnummer;Bezeichnung;Verkaufspreis\n;Eins;10.00\nA-0001;Zwei;abc', idempotencyKey: 'p' });
  const done = w.must('items_import_commit', { previewId: preview.previewId, idempotencyKey: 'c' });
  assert.deepEqual(done.results.map((r) => [r.ok, r.sku]), [[true, 'A-0002'], [false, 'A-0001']]);
  assert.equal(make(w).sku, 'A-0003', 'the next one follows the highest given');
});

test('the activity import: a line without a number before the one that states it, with numbers on and off', () => {
  for (const on of [true, false]) {
    const w = on ? numbered() : book({ registered: false });
    const csv = 'Name;Nummer;Preis\nBeratung;;10\nMontage;0001;10\nFahrt;0002;abc';
    const preview = w.must('project_import_preview', { csv, kind: 'activities' });
    const done = w.must('project_import_commit', { csv, kind: 'activities', expectPreviewSha256: preview.previewSha256, idempotencyKey: 'c' });
    assert.equal(done.importedCount, 2);
    assert.deepEqual(done.ids.map((itemId) => w.must('get_item', { itemId }).item.sku), [on ? '0003' : null, '0001']);
  }
});

test('items_upsert names an item by its number, as before, and a batch that rolls back spends none', () => {
  const w = numbered('*=A-####');
  w.must('items_upsert', { items: [{ sku: 'A-0001', name: 'Eins', defaultUnitPriceMinor: 100 }], idempotencyKey: 'u' });
  assert.throws(() =>
    w.store.tx(() => {
      assert.equal(make(w).sku, 'A-0002');
      throw new Error('back');
    }),
  );
  assert.deepEqual(given(w), []);
  assert.equal(make(w).sku, 'A-0002');
});

test('the coming number reads as it is then given, for a kind, a category and a variant, and holds nothing back', () => {
  const w = numbered('*=A-####,service=D-####');
  const parent = make(w, { kind: 'service' });
  const read = (input) => w.must('item_number_ranges', input).nextNumber;
  assert.equal(read({}), 'A-0001');
  assert.equal(read({}), 'A-0001');
  assert.equal(read({ variantOfId: parent.id }), 'D-0002');
  assert.equal(make(w, { variantOfId: parent.id }).sku, 'D-0002');
  assert.equal(read({ kind: 'product' }), 'A-0001');
  assert.equal(w.run('item_number_ranges', { variantOfId: 'none' }).error, 'parent_not_found');
  assert.equal(w.run('item_number_ranges', { kind: 'ware' }).error, 'invalid_kind');
});

test('a range that cannot hold is refused with its reason and nothing is stored', () => {
  const w = numbered('*=A-####');
  const reason = (value) => {
    const res = w.run('settings_set', { key: RANGES, value, idempotencyKey: w.key('bad') });
    assert.equal(res.ok, false, value);
    assert.equal(res.error, 'invalid_setting_value', value);
    return res.reason;
  };
  assert.equal(reason('A-####'), 'range_unreadable');
  assert.equal(reason('*=A-'), 'range_unreadable');
  assert.equal(reason('ware=A-####'), 'range_for_unknown');
  assert.equal(reason('*=A-####,*=B-####'), 'range_twice');
  assert.equal(reason('*=ABCDEFGHIJKLM####'), 'range_prefix');
  assert.equal(reason('*=A;####'), 'range_prefix');
  assert.equal(reason('*=A##########'), 'range_digits');
  assert.equal(reason('*=A####@0'), 'range_start');
  assert.equal(reason('category:none=A####'), 'range_category_unknown');
  assert.equal(w.must('item_number_ranges', {}).ranges.length, 1);
  const text = '*=####,product=A ###@7,category:c1=Ü/#';
  assert.equal(itemNumberRangesText(parseItemNumberRanges(text)), text, 'what is written reads back');
  assert.deepEqual(parseItemNumberRanges('*=####'), [{ for: 'all', prefix: '', digits: 4, start: null }]);
});

test('a range whose category was deleted gives nothing and never blocks a change to another range', () => {
  const w = book({ registered: false });
  const cat = w.must('item_categories_upsert', { name: 'Werkzeug', idempotencyKey: 'cat' }).category.id;
  numbered(`category:${cat}=W####,*=A-####`, w);
  w.must('item_categories_delete', { categoryId: cat, idempotencyKey: 'del' });
  setRanges(w, `category:${cat}=W####,*=B-####`);
  assert.equal(w.must('item_number_ranges', {}).ranges[0].categoryName, null);
  assert.equal(make(w).sku, 'B-0001');
  setRanges(w, '*=B-####');
  assert.equal(w.run('settings_set', { key: RANGES, value: `category:${cat}=W####`, idempotencyKey: 'again' }).reason, 'range_category_unknown');
});

test('company fence: a category, a number and a count of one company mean nothing in another', () => {
  const a = numbered('*=A-####');
  const b = numbered('*=A-####', book({ registered: false, store: a.store, ids: a.ids }));
  assert.notEqual(a.workspaceId, b.workspaceId);
  make(a);
  make(a);
  assert.equal(make(b).sku, 'A-0001');
  const cat = a.must('item_categories_upsert', { name: 'Werkzeug', idempotencyKey: a.key('c') }).category.id;
  assert.equal(b.run('item_number_ranges', { categoryId: cat }).error, 'category_not_found');
  assert.equal(b.run('item_number_ranges', { variantOfId: make(a).id }).error, 'parent_not_found');
  assert.equal(b.run('settings_set', { key: RANGES, value: `category:${cat}=W####`, idempotencyKey: b.key('r') }).reason, 'range_category_unknown');
});

test('a typed number that went to another item between the check and the lock is refused as taken', () => {
  const w = numbered('*=A-####');
  const real = w.store.rememberIdempotent.bind(w.store);
  w.store.rememberIdempotent = (...args) => {
    w.store.rememberIdempotent = real;
    assert.equal(make(w).sku, 'A-0001');
    return real(...args);
  };
  assert.equal(w.run('create_item', { name: 'Zwei', sku: 'A-0001', defaultUnitPriceMinor: 1, idempotencyKey: 'late' }).error, 'sku_taken');
});

test('the register takes no change and no delete', () => {
  const w = numbered('*=A-####');
  make(w);
  assert.throws(() => w.store.db.prepare("UPDATE item_number_given SET number = 'X'").run(), /item_number_given_immutable/);
  assert.throws(() => w.store.db.prepare('DELETE FROM item_number_given').run(), /item_number_given_immutable/);
});

test('two processes creating at once never give one number twice, and leave no hole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-item-numbers-'));
  try {
    const path = join(dir, 'book.db');
    const worker = new URL('../fixtures/item-number-worker.mjs', import.meta.url).pathname;
    const run = (...args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [worker, path, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let bad = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (bad += d));
        child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(bad))));
      });
    const { workspaceId } = await run('setup');
    const got = (await Promise.all([run('make', workspaceId, 'p1', '40'), run('make', workspaceId, 'p2', '40')])).flat();
    assert.equal(new Set(got).size, 80);
    assert.deepEqual([...got].sort(), Array.from({ length: 80 }, (_, i) => `A-${String(i + 1).padStart(4, '0')}`));
    const store = new SqliteStore({ location: path });
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM item_number_given').get().n, 80);
    store.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
