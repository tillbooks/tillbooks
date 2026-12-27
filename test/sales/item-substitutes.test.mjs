/**
 * D03 US-D03.42 (row orders-swap): what may stand in for an item, with what is free of it. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { createItem } from '../../dist/core/sales/index.js';
import { book, stockItem, confirmedOrder } from './so-w0-support.mjs';

const D = '2026-07-10T09:00:00.000Z';
function world() {
  const w = book({ at: D });
  w.must('settings_set', { key: 'items.substitutes', value: 'on', idempotencyKey: w.key('set') });
  return w;
}
const plain = (w, name) => createItem(w.ctx, { name, defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', idempotencyKey: w.key('item') }).item.id;
const put = (w, itemId, substitutes) => w.run('item_substitute_set', { itemId, substitutes, idempotencyKey: w.key('s') });
const list = (w, itemId, more = {}) => w.must('item_substitute_list', { itemId, ...more });
const rows = (w) => w.store.db.prepare('SELECT COUNT(*) AS n FROM item_substitute WHERE workspace_id = ?').get(w.workspaceId).n;

test('off by default: neither verb answers', () => {
  const w = book({ at: D });
  const a = plain(w, 'Regal');
  assert.equal(w.run('item_substitute_list', { itemId: a }).setting, 'items.substitutes');
  assert.equal(put(w, a, []).error, 'setting_off');
});

test('the list says what is free on the day asked, after what others were promised, first choice first', () => {
  const w = world();
  const a = stockItem(w, 0, 'Regal Eiche').itemId;
  const b = stockItem(w, 6, 'Regal Buche').itemId;
  const c = plain(w, 'Montage vor Ort');
  confirmedOrder(w, [{ itemId: b, quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
  assert.equal(put(w, a, [{ itemId: b }, { itemId: c, kind: 'successor' }]).ok, true);
  const r = list(w, a);
  assert.deepEqual([r.item.name, r.item.free, r.on], ['Regal Eiche', 0, '2026-07-10']);
  assert.deepEqual(r.substitutes.map((s) => [s.name, s.free, s.freeIfInspected, s.kind]), [['Regal Buche', 2, 2, 'substitute'], ['Montage vor Ort', null, null, 'successor']]);
  assert.equal(w.run('item_substitute_list', { itemId: a, on: '2026-07-01' }).error, 'invalid_input');
});

test('one way or both ways, a row of its own wins, and the days are kept', () => {
  const w = world();
  const [a, b, c] = ['A', 'B', 'C'].map((n) => plain(w, n));
  put(w, a, [{ itemId: b, bothWays: true }, { itemId: c, validFrom: '2026-08-01', validTo: '2026-08-31' }]);
  assert.deepEqual(list(w, b).substitutes.map((s) => [s.itemId, s.bothWays]), [[a, true]]);
  assert.deepEqual(list(w, c, { on: '2026-08-10' }).substitutes, [], 'one way only');
  assert.deepEqual(list(w, a).notOffered.map((s) => [s.itemId, s.reason]), [[c, 'not_yet']]);
  assert.deepEqual(list(w, a, { on: '2026-08-31' }).substitutes.map((s) => s.itemId), [b, c]);
  assert.deepEqual(list(w, a, { on: '2026-09-01' }).notOffered.map((s) => s.reason), ['over']);
  put(w, b, [{ itemId: a }]);
  assert.deepEqual(list(w, b).substitutes.map((s) => [s.itemId, s.bothWays]), [[a, false]]);
});

test('successors never lead back and are at most five in a row, whichever end is written last', () => {
  const w = world();
  const ids = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6'].map((n) => plain(w, n));
  const next = (from, to) => put(w, ids[from], [{ itemId: ids[to], kind: 'successor' }]);
  assert.equal(put(w, ids[0], [{ itemId: ids[0] }]).error, 'substitute_cycle');
  for (const [f, t] of [[0, 1], [1, 2], [3, 4], [4, 5]]) assert.equal(next(f, t).ok, true);
  assert.equal(next(2, 0).error, 'substitute_cycle');
  assert.equal(next(2, 3).ok, true, 'five in a row');
  assert.deepEqual([next(5, 6).error, next(6, 0).error], ['substitute_cycle', 'substitute_cycle']);
  assert.equal(put(w, ids[5], [{ itemId: ids[0] }]).ok, true, 'a plain substitute is no successor');
  assert.equal(rows(w), 6);
});

test('what cannot be sold is refused, and left out with its reason when it changes later', () => {
  const w = world();
  const [a, b, c] = ['A', 'B', 'C'].map((n) => plain(w, n));
  w.must('archive_item', { itemId: c, idempotencyKey: w.key('ar') });
  assert.deepEqual([put(w, a, [{ itemId: b }, { itemId: c }]).error, put(w, a, [{ itemId: b }, { itemId: c }]).position], ['substitute_not_sold', 2]);
  for (const bad of [[{ itemId: b }, { itemId: b }], [{ itemId: b, kind: 'twin' }], [{ itemId: b, kind: 'successor', bothWays: true }], [{ itemId: b, validFrom: '2026-02-30' }], [{ itemId: b, validFrom: '2026-08-02', validTo: '2026-08-01' }]]) assert.equal(put(w, a, bad).ok, false, JSON.stringify(bad));
  assert.equal(put(w, a, [{ itemId: 'item_x' }]).error, 'not_found');
  assert.equal(rows(w), 0, 'a refusal writes nothing');
  put(w, a, [{ itemId: b }]);
  w.must('archive_item', { itemId: b, idempotencyKey: w.key('ar') });
  assert.deepEqual(list(w, a).notOffered.map((s) => s.reason), ['archived']);
});

test('the list is replaced whole, carries the one before, replays by its key, and holds a delete back', () => {
  const w = world();
  const [a, b, c] = ['A', 'B', 'C'].map((n) => plain(w, n));
  const input = { itemId: a, substitutes: [{ itemId: b }], idempotencyKey: 'once' };
  const first = w.must('item_substitute_set', input);
  assert.deepEqual(w.must('item_substitute_set', input).substitutes, first.substitutes);
  const second = put(w, a, [{ itemId: c }]);
  assert.deepEqual([second.previous.map((s) => s.itemId), second.changed, rows(w)], [[b], true, 1]);
  assert.equal(put(w, a, [{ itemId: c }]).changed, false);
  assert.equal(w.run('delete_item', { itemId: c, idempotencyKey: w.key('d') }).error, 'item_referenced');
  assert.equal(put(w, a, second.previous).ok, true, 'the way back');
  assert.equal(w.run('delete_item', { itemId: c, idempotencyKey: w.key('d') }).ok, true);
});

test('REST answers the same, and another book neither sees nor names these items', () => {
  const w = world();
  const [a, b] = ['A', 'B'].map((n) => plain(w, n));
  put(w, a, [{ itemId: b }]);
  const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'studio' };
  assert.deepEqual(handleRest('item_substitute_list', { workspaceId: w.workspaceId, itemId: a }, deps).body.substitutes, list(w, a).substitutes);
  const other = book({ store: w.store, ids: w.ids, name: 'Gegenbuch AG' });
  other.must('settings_set', { key: 'items.substitutes', value: 'on', idempotencyKey: other.key('set') });
  const own = plain(other, 'Eigen');
  assert.equal(other.run('item_substitute_list', { itemId: a }).error, 'not_found');
  assert.equal(put(other, own, [{ itemId: a }]).error, 'not_found');
});

test('a refusal is not kept under its key: the same key with the right list writes it', () => {
  const w = world();
  const [a, b] = ['A', 'B'].map((n) => plain(w, n));
  assert.equal(w.run('item_substitute_set', { itemId: a, substitutes: [{ itemId: a }], idempotencyKey: 'one' }).error, 'substitute_cycle');
  assert.equal(w.run('item_substitute_set', { itemId: a, substitutes: [{ itemId: b }], idempotencyKey: 'one' }).ok, true);
  assert.equal(rows(w), 1);
});
