// @ts-nocheck
/**
 * D00 US-D00.25 (item plan row A05): the item master's change history and the way back.
 *
 *  1. What is recorded, through every writer: one row per changed field, one change set per act, who and through what.
 *  2. The table refuses UPDATE and DELETE; a replay writes no row; another workspace reads and restores nothing.
 *  3. The read: newest first, paged, by field and group; the cost price withheld without the item-cost right.
 *  4. The way back runs through the field's own writer, is recorded, asks before it overwrites a later change
 *     (`items.history.restore_changed`), and a refusal is neither half-written nor remembered.
 *  5. An older book gets the table and records from its next change; a new `item` column is recorded without an edit.
 * No journal entry moves anywhere here. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { book } from '../sales/so-w0-support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { updateItem } from '../../dist/core/sales/index.js';

function world(opts) {
  const w = book(opts);
  const item = (more = {}) => w.must('create_item', { name: 'Werkbank Eiche', defaultUnitPriceMinor: 39000, idempotencyKey: w.key('it'), ...more }).item.id;
  const patch = (itemId, p) => w.must('update_item', { itemId, patch: p });
  const history = (itemId, more = {}) => w.must('item_history', { itemId, ...more }).entries;
  const count = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM item_history').get().n;
  const journal = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const put = (itemId, entryId, more = {}) => w.run('item_history_restore', { itemId, entryId, idempotencyKey: w.key('put'), ...more });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  return { ...w, item, patch, history, count, journal, put, set };
}

const short = (e) => [e.field, e.oldValue, e.newValue];

test('one row per changed field, one change set per act, who and through what; an unchanged field writes none', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { defaultUnitPriceMinor: 42000, note: 'Neue Lieferung', name: 'Werkbank Eiche' });
  const [a, b, c, ...rest] = w.history(id);
  assert.equal(rest.length, 0);
  assert.deepEqual([a, b].map(short).sort(), [['defaultUnitPriceMinor', 39000, 42000], ['note', null, 'Neue Lieferung']]);
  assert.equal(a.changeSet, b.changeSet);
  assert.deepEqual([a.actor, a.verb, a.origin, a.kind], ['user_1', 'update_item', 'seat', 'changed']);
  assert.deepEqual([c.kind, c.field, c.verb], ['created', null, 'create_item']);
  assert.notEqual(c.changeSet, a.changeSet);
  const n = w.count();
  w.patch(id, { note: 'Neue Lieferung' });
  assert.equal(w.count(), n, 'the same value is no change');
});

test('a cost learned from an order is one row under the order\'s verb; the value put back ends the exact cost behind it', () => {
  const w = world();
  w.set('purchasing.update_item_cost', 'on_send');
  const id = w.item({ costPriceMinor: 70 });
  const supplierContactId = w.must('create_contact', { name: 'Muster Holz AG', partyRole: 'vendor', idempotencyKey: w.key('v') }).contact.id;
  const poId = w.must('po_upsert', { supplierContactId, lines: [{ itemId: id, qty: 3, unitPriceMicro: 833333, taxCode: 'none' }], idempotencyKey: w.key('po') }).poId;
  w.must('po_send', { poId, idempotencyKey: w.key('send') });
  const exact = () => Object.values(w.store.db.prepare('SELECT cost_price_minor, cost_exact_minor, cost_exact_milli FROM item WHERE id = ?').get(id));
  assert.deepEqual(exact(), [83, 250, 3000]);
  const [learned, ...rest] = w.history(id);
  assert.deepEqual([short(learned), learned.verb, rest.map((e) => e.kind)], [['costPriceMinor', 70, 83], 'po_send', ['created']]);
  assert.equal(w.put(id, learned.id).ok, true);
  assert.deepEqual(exact(), [70, null, null]);
  assert.deepEqual(short(w.history(id)[0]), ['costPriceMinor', 83, 70]);
});

test('an item that takes its number from the range has one row: its creation', () => {
  const w = world();
  w.set('items.number.auto', 'on');
  const made = w.must('create_item', { name: 'Hobel', defaultUnitPriceMinor: 100, idempotencyKey: w.key('n') }).item;
  assert.ok(typeof made.sku === 'string' && made.sku.length > 0, JSON.stringify(made));
  assert.deepEqual(w.history(made.id).map((e) => [e.kind, e.verb]), [['created', 'create_item']]);
});

test('every writer is recorded under its own verb', () => {
  const w = world();
  const id = w.item({ sku: 'WB-1', kind: 'product' });
  const last = () => w.history(id)[0];
  w.must('archive_item', { itemId: id });
  assert.deepEqual([last().verb, ...short(last())], ['archive_item', 'archived', false, true]);
  w.must('unarchive_item', { itemId: id });
  assert.deepEqual([last().verb, ...short(last())], ['unarchive_item', 'archived', true, false]);
  const bulk = { itemIds: [id], set: { defaultTaxCode: 'UST26' }, idempotencyKey: 'b' };
  const { digest } = w.must('items_bulk_update', { ...bulk, dryRun: true });
  w.must('items_bulk_update', { ...bulk, digest });
  assert.equal(last().verb, 'items_bulk_update');
  assert.equal(last().field, 'defaultTaxCode');
  w.must('items_upsert', { items: [{ sku: 'WB-1', note: 'aus dem Katalog' }], idempotencyKey: 'u' });
  assert.deepEqual([last().verb, ...short(last())], ['items_upsert', 'note', null, 'aus dem Katalog']);
  w.patch(id, { stockType: 'stocked' });
  assert.deepEqual(w.history(id, { limit: 1 }).map(short), [['stockType', 'not_stocked', 'stocked']], 'track_stock follows and is not a second row');
  w.must('item_set_tracking_mode', { itemId: id, mode: 'lot', idempotencyKey: 't' });
  assert.deepEqual([last().verb, ...short(last())], ['item_set_tracking_mode', 'trackingMode', 'none', 'lot']);
  // The lots page reads the mode from the item list: without it every item says «Nicht verfolgt» and no lot can be reached.
  assert.equal(w.must('list_items', {}).items.find((i) => i.id === id).trackingMode, 'lot');
  assert.equal(w.must('get_item', { itemId: id }).item.trackingMode, 'lot');
  w.set('purchasing.margin_scheme', true);
  w.must('item_set_margin_scheme', { itemId: id, marginScheme: true, idempotencyKey: 'm' });
  assert.deepEqual([last().verb, ...short(last())], ['item_set_margin_scheme', 'marginScheme', false, true]);
});

test('an import is one change set, and what it writes to an item it created belongs to the creation', () => {
  const w = world();
  w.item({ sku: 'A-1' });
  w.must('items_upsert', { items: [{ sku: 'A-1', name: 'Hobelbank' }, { sku: 'A-2', name: 'Säge', defaultUnitPriceMinor: 5000, description: 'mit Koffer' }], idempotencyKey: 'u' });
  const rows = w.store.db.prepare("SELECT kind, change_set FROM item_history WHERE verb = 'items_upsert'").all();
  assert.deepEqual(rows.map((r) => r.kind).sort(), ['changed', 'created']);
  assert.equal(new Set(rows.map((r) => r.change_set)).size, 1);
});

test('a delete is recorded, keeps the name, does not hold the delete back, and the history stays readable', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'x' });
  w.must('delete_item', { itemId: id, idempotencyKey: 'd' });
  const h = w.history(id);
  assert.deepEqual([h[0].kind, h[0].oldValue, h[0].restorable], ['deleted', 'Werkbank Eiche', false]);
  assert.equal(h[1].restorable, false, 'nothing to put back into');
  assert.equal(w.put(id, h[1].id).error, 'not_found');
});

test('a direct engine call and a raw write are recorded too; the raw one with nobody named', () => {
  const w = world();
  const id = w.item();
  assert.ok(updateItem(w.ctx, { itemId: id, patch: { note: 'direkt' } }).ok);
  assert.deepEqual([w.history(id)[0].verb, w.history(id)[0].actor], ['update_item', 'user_1']);
  w.store.db.prepare("UPDATE item SET note = 'roh' WHERE id = ?").run(id);
  const raw = w.history(id)[0];
  assert.deepEqual([raw.verb, raw.actor, ...short(raw)], [null, null, 'note', 'direkt', 'roh']);
});

test('a refused or rolled back write leaves no row', () => {
  const w = world();
  w.item({ sku: 'X-1' });
  const id = w.item({ sku: 'X-2' });
  const n = w.count();
  assert.equal(w.run('update_item', { itemId: id, patch: { note: 'neu', sku: 'X-1' } }).ok, false);
  assert.throws(() => w.store.tx(() => { updateItem(w.ctx, { itemId: id, patch: { note: 'weg' } }); throw new Error('stop'); }));
  assert.equal(w.count(), n);
});

test('append-only: UPDATE, DELETE and REPLACE are refused by the database', () => {
  const w = world();
  w.item();
  for (const sql of ["UPDATE item_history SET actor = 'x'", 'DELETE FROM item_history', 'INSERT OR REPLACE INTO item_history SELECT * FROM item_history']) {
    assert.throws(() => w.store.db.exec(sql), /item_history_immutable/, sql);
  }
});

test('the read: paged newest first, by field, by group, and refused by name on a wrong filter', () => {
  const w = world();
  const id = w.item();
  for (let i = 1; i <= 5; i += 1) w.patch(id, { defaultUnitPriceMinor: 39000 + i });
  w.patch(id, { note: 'n' });
  const seen = [];
  let before;
  do {
    const page = w.must('item_history', { itemId: id, limit: 3, before });
    seen.push(...page.entries.map((e) => e.id));
    before = page.nextBefore ?? undefined;
  } while (before !== undefined);
  assert.equal(seen.length, 7);
  assert.deepEqual(seen, w.history(id).map((e) => e.id));
  assert.equal(w.history(id, { group: 'prices' }).length, 5);
  assert.deepEqual(w.history(id, { field: 'note' }).map(short), [['note', null, 'n']]);
  assert.equal(w.run('item_history', { itemId: id, field: 'default_unit_price_minor' }).error, 'invalid_input');
  assert.equal(w.run('item_history', { itemId: id, group: 'alles' }).error, 'invalid_input');
  assert.equal(w.run('item_history', { itemId: id, limit: 0 }).error, 'invalid_input');
  assert.equal(w.run('item_history', { itemId: id, before: 'ih_fremd' }).error, 'invalid_input');
  assert.equal(w.run('item_history', { itemId: 'it_gibt_es_nicht' }).error, 'not_found');
});

test('put back: through the writer, recorded, itself put back; an already held value writes nothing; nothing posts', () => {
  const w = world();
  const id = w.item();
  const posted = w.journal();
  w.patch(id, { defaultUnitPriceMinor: 3900 });
  const typo = w.history(id)[0];
  const back = w.put(id, typo.id, { reason: 'Komma vergessen' });
  assert.deepEqual([back.ok, back.changed, back.value, back.previousValue], [true, true, 39000, 3900]);
  assert.equal(w.must('get_item', { itemId: id }).item.defaultUnitPriceMinor, 39000);
  const row = w.history(id)[0];
  assert.deepEqual([row.verb, row.restores, row.reason, ...short(row)], ['item_history_restore', typo.id, 'Komma vergessen', 'defaultUnitPriceMinor', 3900, 39000]);
  assert.equal(w.history(id)[1].restorable, false, 'it holds the old value again');
  const n = w.count();
  assert.equal(w.put(id, typo.id).changed, false);
  assert.equal(w.count(), n);
  assert.equal(w.put(id, row.id).value, 3900, 'the way back is put back the same way');
  assert.equal(w.journal(), posted);
});

test('put back: archived, tracking mode, margin scheme and a cleared field go through their own writers', () => {
  const w = world();
  const id = w.item({ kind: 'product', stockType: 'stocked' });
  const last = () => w.history(id)[0];
  w.must('archive_item', { itemId: id });
  assert.equal(w.put(id, last().id).value, false);
  w.must('item_set_tracking_mode', { itemId: id, mode: 'serial', idempotencyKey: 't' });
  assert.equal(w.put(id, last().id).value, 'none');
  w.set('purchasing.margin_scheme', true);
  w.must('item_set_margin_scheme', { itemId: id, marginScheme: true, idempotencyKey: 'm' });
  assert.equal(w.put(id, last().id).value, false);
  w.patch(id, { description: 'Buche' });
  assert.equal(w.put(id, last().id).value, null);
  assert.equal(w.must('get_item', { itemId: id }).item.description, null);
});

test('put back meets the guard of the field: a number taken meanwhile is refused by the writer, not remembered', () => {
  const w = world();
  const id = w.item({ sku: 'WB-1' });
  w.patch(id, { sku: 'WB-2' });
  const entry = w.history(id)[0];
  const other = w.item({ sku: 'WB-1' });
  const n = w.count();
  const refused = w.run('item_history_restore', { itemId: id, entryId: entry.id, idempotencyKey: 'same' });
  assert.equal(refused.error, 'sku_taken');
  assert.equal(w.count(), n);
  w.patch(other, { sku: 'WB-9' });
  assert.equal(w.must('item_history_restore', { itemId: id, entryId: entry.id, idempotencyKey: 'same' }).value, 'WB-1', 'the same key, asked again');
});

test('a later change is not overwritten unseen; the setting decides what a yes needs', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'eins' });
  w.patch(id, { note: 'zwei' });
  w.patch(id, { note: 'drei' });
  const second = w.history(id)[1];
  const asked = w.put(id, second.id);
  assert.deepEqual([asked.error, asked.field, asked.current, asked.expected], ['history_field_changed', 'note', 'drei', 'zwei']);
  w.set('items.history.restore_changed', 'confirm_reason');
  const yes = { confirmChanged: asked.latestEntryId };
  assert.equal(w.put(id, second.id, yes).error, 'reason_required');
  w.set('items.history.restore_changed', 'refuse');
  const never = w.put(id, second.id, { ...yes, reason: 'x' });
  assert.deepEqual([never.setting, never.latestEntryId], ['items.history.restore_changed', undefined]);
  w.set('items.history.restore_changed', 'confirm');
  assert.equal(w.put(id, second.id, { confirmChanged: true }).error, 'invalid_input', 'a bare yes says not to what');
  const done = w.put(id, second.id, yes);
  assert.deepEqual([done.value, done.previousValue, done.changed], ['eins', 'drei', true]);
});

test('a price is not put back into another currency or price unit unseen', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { defaultUnitPriceMinor: 41000, currency: 'EUR' });
  const price = w.history(id, { field: 'defaultUnitPriceMinor' })[0];
  const asked = w.put(id, price.id);
  assert.deepEqual([asked.error, asked.alsoChanged], ['history_field_changed', ['currency']]);
  const currency = w.history(id, { field: 'currency' })[0].id;
  w.must('item_history_restore', { itemId: id, entryId: currency, idempotencyKey: 'c', confirmChanged: w.put(id, currency).latestEntryId });
  assert.equal(w.put(id, price.id).value, 39000, 'the currency is back, nothing left to ask');
});

test('a reorder point carries the main unit it counted in, and the one it would count in now', () => {
  const w = world();
  const id = w.item({ unit: 'piece' });
  const other = w.item({ unit: 'kg' });
  w.patch(id, { reorderPointQty: 50 });
  w.patch(other, { unit: 'hour', reorderPointQty: 9 });
  w.patch(id, { reorderPointQty: 60, unit: 'm' });
  w.patch(id, { name: 'Anders' });
  w.patch(id, { reorderPointQty: 70 });
  w.patch(id, { unit: 'kg' });
  const all = w.must('item_history', { itemId: id }).entries;
  const said = all.filter((e) => e.field === 'reorderPointQty').map((e) => [e.oldValue, e.oldUnit, e.newValue, e.newUnit, e.unitNow]);
  assert.deepEqual(said, [[60, 'm', 70, 'm', 'kg'], [50, 'piece', 60, 'm', 'kg'], [null, 'piece', 50, 'piece', 'kg']]);
  assert.ok(all.every((e) => e.field === 'reorderPointQty' || (e.oldUnit === null && e.newUnit === null && e.unitNow === null)));
  const asked = w.put(id, all.find((e) => e.oldValue === 50).id);
  assert.deepEqual([asked.error, asked.unit, asked.alsoChanged, asked.currency], ['history_field_changed', 'kg', ['unit'], undefined]);
});

test('a credit price carries the currency of the item, as its price does', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { creditPriceMinor: 500 });
  w.patch(id, { creditPriceMinor: 600, currency: 'EUR' });
  const said = w.must('item_history', { itemId: id, field: 'creditPriceMinor' }).entries.map((e) => [e.oldCurrency, e.newCurrency, e.currencyNow]);
  assert.deepEqual(said, [['CHF', 'EUR', 'EUR'], ['CHF', 'CHF', 'EUR']]);
});

test('every amount carries the currency it stood in, whatever page it is read on, and the one it would stand in now', () => {
  const w = world();
  const id = w.item({ costPriceMinor: 100 });
  // Another item of the book changes its own in between: none of its currencies may show here.
  const other = w.item({ currency: 'USD' });
  // Drawn saves: price, cost and currency, alone or together; what is true is kept beside.
  const draw = (() => { let x = 7; return (n) => (x = (x * 48271) % 2147483647) % n; })();
  const at = { currency: 'CHF', defaultUnitPriceMinor: 39000, costPriceMinor: 100 };
  const truth = [];
  // More currency changes than one page of 200 holds.
  for (let i = 0; i < 1100; i += 1) {
    const patch = {};
    if (draw(2) === 0) patch.currency = draw(2) === 0 ? 'CHF' : 'EUR';
    if (draw(2) === 0) patch.defaultUnitPriceMinor = 1000 + i;
    if (draw(3) === 0) patch.costPriceMinor = 500 + i;
    const was = { ...at };
    Object.assign(at, patch);
    if (Object.keys(patch).length > 0) w.patch(id, patch);
    for (const field of ['defaultUnitPriceMinor', 'costPriceMinor']) if (at[field] !== was[field]) truth.push([field, was[field], at[field], ...(field === 'costPriceMinor' ? ['CHF', 'CHF'] : [was.currency, at.currency])].join());
    if (i % 5 === 0) w.patch(other, { currency: i % 2 === 0 ? 'EUR' : 'USD', defaultUnitPriceMinor: 5000 + i });
  }
  const all = (more) => {
    const rows = [];
    for (let before; ; ) {
      const page = w.must('item_history', { itemId: id, ...more, ...(before === undefined ? {} : { before }) });
      for (const e of page.entries) assert.equal(e.currencyNow, e.field === 'defaultUnitPriceMinor' ? at.currency : e.field === 'costPriceMinor' ? 'CHF' : null);
      rows.push(...page.entries);
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    assert.ok(rows.every((e, i) => i === 0 || e.seq < rows[i - 1].seq), 'seq falls, newest first');
    return rows;
  };
  assert.ok(all({ field: 'currency', limit: 200 }).length > 200);
  const said = (rows) => rows.filter((e) => /Minor$/.test(e.field ?? '')).map((e) => [e.field, e.oldValue, e.newValue, e.oldCurrency, e.newCurrency].join()).sort();
  for (const limit of [7, 200]) assert.deepEqual(said(all({ limit })), [...truth].sort(), `pages of ${limit}`);
  assert.deepEqual(said(all({ field: 'costPriceMinor', limit: 9 })), truth.filter((x) => x.startsWith('cost')).sort());
  assert.ok(all({ limit: 200 }).every((e) => /Minor$/.test(e.field ?? '') || (e.oldCurrency === null && e.newCurrency === null)));
  const theirs = w.must('item_history', { itemId: other, field: 'defaultUnitPriceMinor', limit: 200 }).entries;
  assert.ok(theirs.length > 100 && theirs.every((e) => ['EUR', 'USD'].includes(e.oldCurrency) && ['EUR', 'USD'].includes(e.newCurrency)));
  // The question names the currency the amount would stand in; a cost stands in the company's, whatever the item is sold in.
  w.patch(id, { currency: (at.currency = 'EUR') });
  const cost = all({ field: 'costPriceMinor', limit: 200 }).at(-1);
  assert.deepEqual([w.put(id, cost.id).error, w.put(id, cost.id).currency], ['history_field_changed', 'CHF']);
  const oldest = all({ field: 'defaultUnitPriceMinor', limit: 200 }).at(-1);
  assert.deepEqual([w.put(id, oldest.id).error, w.put(id, oldest.id).currency], ['history_field_changed', at.currency]);
  // A deleted item keeps them.
  w.store.db.prepare('DELETE FROM item WHERE id = ?').run(id);
  assert.deepEqual(said(all2()), [...truth].sort());
  function all2() {
    const rows = [];
    for (let before; ; ) {
      const page = w.must('item_history', { itemId: id, limit: 200, ...(before === undefined ? {} : { before }) });
      rows.push(...page.entries);
      if (page.nextBefore === null) return rows;
      before = page.nextBefore;
    }
  }
});

test('several fields in one list: the state of an item is its status and whether it is archived', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'eins' });
  w.must('archive_item', { itemId: id });
  w.must('unarchive_item', { itemId: id });
  assert.deepEqual(w.history(id, { fields: ['status', 'archived'] }).map(short), [['archived', true, false], ['archived', false, true]]);
  assert.deepEqual(w.history(id, { fields: ['note', 'archived'], field: 'note' }).map(short), [['note', null, 'eins']]);
  for (const fields of [[], ['note', 'nichts'], 'note', [3]]) assert.deepEqual([w.run('item_history', { itemId: id, fields }).error, w.run('item_history', { itemId: id, fields }).field], ['invalid_input', 'fields'], JSON.stringify(fields));
});

test('created, deleted and foreign entries are not put back', () => {
  const w = world();
  const id = w.item();
  const other = w.item();
  assert.equal(w.put(id, w.history(id)[0].id).error, 'history_not_restorable');
  w.patch(other, { note: 'x' });
  assert.equal(w.put(id, w.history(other)[0].id).error, 'not_found');
  assert.equal(w.run('item_history_restore', { itemId: id, entryId: 'x' }).error, 'invalid_input', 'idempotencyKey is required');
});

test('replay: the same key answers the first result and writes no second row', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { note: 'x' });
  const call = { itemId: id, entryId: w.history(id)[0].id, idempotencyKey: 'r' };
  const first = w.must('item_history_restore', call);
  const n = w.count();
  w.patch(id, { note: 'danach' });
  assert.deepEqual(w.must('item_history_restore', call), first);
  assert.equal(w.count(), n + 1, 'only the later patch');
  assert.equal(w.must('get_item', { itemId: id }).item.note, 'danach');
});

test('tenant: another workspace neither reads nor restores, and each workspace counts its own order', () => {
  const w = world();
  const b = world({ name: 'Schreinerei Beispiel GmbH', store: w.store, ids: w.ids });
  const id = w.item();
  const mine = b.item();
  w.patch(id, { note: 'geheim' });
  const entry = w.history(id)[0];
  assert.equal(b.run('item_history', { itemId: id }).error, 'not_found');
  assert.equal(b.put(id, entry.id).error, 'not_found');
  assert.equal(b.put(mine, entry.id).error, 'not_found');
  assert.equal(b.run('item_history', { itemId: mine, before: entry.id }).error, 'invalid_input');
  assert.equal(w.must('get_item', { itemId: id }).item.note, 'geheim');
  assert.deepEqual(w.store.db.prepare('SELECT seq FROM item_history WHERE workspace_id = ? ORDER BY seq').all(b.workspaceId).map((r) => r.seq), [1]);
});

test('rights: the cost price is withheld and not put back without the item-cost right; each write asks its own', () => {
  const w = world();
  const id = w.item({ costPriceMinor: 20000 });
  w.patch(id, { costPriceMinor: 21000, note: 'x' });
  const cost = w.history(id, { group: 'costs' })[0];
  assert.deepEqual(w.must('item_history', { itemId: id }).withheld, []);
  // The agent's seat under a role: the capabilities come from the role, the dial lets its writes run.
  w.must('set_agent_dial', { capability: 'catalog', level: 'auto', idempotencyKey: 'dial' });
  w.must('invite_member', { email: 'katalog@beispiel.ch', role: w.must('define_role', { name: 'Leer', capabilities: ['read_master_data'], idempotencyKey: 'l' }).roleId, idempotencyKey: 'inv' });
  const seat = w.must('list_members', {}).members.find((m) => m.actorId === 'agent');
  const as = (name, capabilities) => {
    const role = w.must('define_role', { name, capabilities, idempotencyKey: `role-${name}` });
    w.must('set_role', { memberId: seat.memberId, role: role.roleId });
    return (verb, input) => getAction(verb).run({ ...w.ctx, actor: 'agent', origin: undefined }, { workspaceId: w.workspaceId, ...input });
  };
  const catalog = as('Katalog', ['read_master_data', 'manage_master_data']);
  const seen = catalog('item_history', { itemId: id });
  assert.deepEqual(seen.withheld, ['costPriceMinor']);
  assert.ok(!JSON.stringify(seen.entries).includes('21000') && !seen.entries.some((e) => e.field === 'costPriceMinor'));
  assert.deepEqual(catalog('item_history', { itemId: id, field: 'costPriceMinor' }).entries, []);
  const refused = catalog('item_history_restore', { itemId: id, entryId: cost.id, idempotencyKey: 'c' });
  assert.deepEqual([refused.error, refused.field], ['permission_denied', 'costPriceMinor']);
  assert.equal(catalog('item_history_restore', { itemId: id, entryId: seen.entries[0].id, idempotencyKey: 'n' }).ok, true, 'a field without costs goes through');
  const reader = as('Lesen', ['read_master_data', 'read_books']);
  assert.equal(reader('item_history', { itemId: id }).ok, true);
  assert.equal(reader('item_history_restore', { itemId: id, entryId: cost.id, idempotencyKey: 'd' }).error, 'permission_denied');
  assert.equal(as('Fremd', ['read_sales'])('item_history', { itemId: id }).error, 'permission_denied');
});

test('an approved Vorschlag names the person who released it and the agent who drafted it', () => {
  const w = world();
  const id = w.item();
  w.must('set_agent_dial', { capability: 'catalog', level: 'ask', idempotencyKey: 'dial' });
  const agent = { ...w.ctx, actor: 'agent', origin: undefined };
  const drafted = handleRest('update_item', { workspaceId: w.workspaceId, itemId: id, patch: { note: 'vom Agenten' }, idempotencyKey: 'ag' }, agent).body;
  assert.ok(drafted.actionId, JSON.stringify(drafted));
  const n = w.count();
  assert.equal(n, 1, 'a draft changes no item');
  w.must('approve_drafted_action', { actionId: drafted.actionId, idempotencyKey: 'ok' });
  const row = w.history(id)[0];
  assert.deepEqual([row.origin, row.originRef, row.proposedBy, row.verb, row.newValue], ['release', drafted.actionId, 'agent', 'update_item', 'vom Agenten']);
});

test('an older book gets the table and records from its next change; a new item column is recorded without an edit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ih-'));
  try {
    const file = join(dir, 'book.db');
    const first = world({ store: new SqliteStore({ location: file }) });
    const id = first.item();
    first.store.close();
    const raw = new Database(file);
    // An older TILL has no recording triggers on its connection: its writes go through unrecorded, not refused.
    raw.exec("DROP TABLE item_history; UPDATE item SET note = 'alt'; ALTER TABLE item ADD COLUMN shelf_colour TEXT;");
    raw.close();

    const store = new SqliteStore({ location: file });
    const ctx = makeContext(store, { workspaceId: first.workspaceId, actor: 'user_1', clock: first.ctx.clock, ids: first.ids });
    const run = (verb, input) => getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId: first.workspaceId, ...input });
    assert.deepEqual(run('item_history', { itemId: id }).entries, []);
    assert.ok(run('update_item', { itemId: id, patch: { note: 'neu' } }).ok);
    store.db.prepare("UPDATE item SET shelf_colour = 'grün' WHERE id = ?").run(id);
    const [colour, note] = run('item_history', { itemId: id }).entries;
    assert.deepEqual([colour.group, ...short(colour)], ['other', 'shelfColour', null, 'grün']);
    assert.deepEqual(short(note), ['note', 'alt', 'neu']);
    assert.equal(run('item_history_restore', { itemId: id, entryId: colour.id, idempotencyKey: 'x' }).ok, false, 'no writer carries it yet: refused, never written raw');
    assert.equal(store.db.prepare('SELECT shelf_colour FROM item WHERE id = ?').get(id).shelf_colour, 'grün');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('put back under items.price.approval: a base price is refused by the same guard as typing it, and nothing moves', () => {
  const w = world();
  const id = w.item();
  w.patch(id, { defaultUnitPriceMinor: 41000 });
  const entry = w.history(id)[0];
  w.set('items.price.approval', 'by_other');
  const typed = w.run('update_item', { itemId: id, patch: { defaultUnitPriceMinor: 39000 } });
  const put = w.put(id, entry.id);
  assert.equal(put.ok, false, JSON.stringify(put));
  assert.equal(put.error, typed.error);
  assert.equal(w.must('get_item', { itemId: id }).item.defaultUnitPriceMinor, 41000);
});
