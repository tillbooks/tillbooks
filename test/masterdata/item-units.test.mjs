// @ts-nocheck
/**
 * D00 US-D00.37 (G1, D289; rows kopf-uom-alt, kopf-uom-use, kopf-uom-std, vk-unit, preis-uom): units of an item.
 *
 * A line in another unit stamps its factor (R1): the delivery converts by the stamp, so a factor changed after the
 * order leaves the delivery at the stamped quantity. An inexact price or quantity is refused
 * `unit_conversion_inexact`, never rounded (R4). Off (default): naming a unit other than the stock unit is refused
 * `setting_off` and nothing else changes. R6: replay writes one row and one movement, another workspace is refused,
 * the journal does not move where nothing posts. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, stockItem, confirmedOrder, deliver } from '../sales/so-w0-support.mjs';

function world() {
  const w = book({ name: 'Getränkemarkt Wohlen GmbH' });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  const moves = (itemId) => w.store.db.prepare('SELECT qty FROM stock_movement WHERE workspace_id = ? AND item_id = ? ORDER BY rowid').all(w.workspaceId, itemId).map((r) => r.qty);
  const journal = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  return { ...w, set, moves, journal };
}

// v4.4 (D278, the legacy rows) re-specified the last answer: with items.units off a line naming a unit is today's
// line, as on origin/develop (the unit-off golden's g1order half): accepted, priced in the stock unit, no stamp
// written. The r7 head refused it `setting_off` (`lineUnitFor`, deleted); the unit verbs themselves still do.
test('off (default): the unit verbs refuse setting_off and answer enabled false; a line naming a unit is today\'s line', () => {
  const w = world();
  const item = w.must('create_item', { name: 'Mineral 0.5 l', defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'i' }).item.id;
  assert.equal(w.run('item_unit_set', { itemId: item, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' }).error, 'setting_off');
  assert.equal(w.must('item_unit_list', { itemId: item }).enabled, false);
  const q = w.run('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: item, quantityMilli: 1000, unit: 'box', fillFromItem: true }], idempotencyKey: 'q' });
  assert.equal(q.ok, true, JSON.stringify(q));
  const line = w.store.db.prepare('SELECT unit, unit_num, unit_den, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, q.document?.id ?? q.quote?.id);
  assert.deepEqual({ ...line }, { unit: null, unit_num: null, unit_den: null, unit_price_minor: 100 });
});

test('3 x 100 g at CHF 12.35 per kg: the per-gram price is not a whole Rappen, refused, nothing written', () => {
  const w = world();
  w.set('items.units', 'on');
  const item = w.must('create_item', { name: 'Kaffeebohnen', defaultUnitPriceMinor: 1235, defaultTaxCode: 'UST26', unit: 'kg', idempotencyKey: 'i' }).item.id;
  const docs = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?').get(w.workspaceId).n;
  const before = docs();
  const q = w.run('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: item, quantityMilli: 300000, unit: 'g', fillFromItem: true }], idempotencyKey: 'q' });
  assert.equal(q.error, 'unit_conversion_inexact', JSON.stringify(q));
  assert.equal(docs(), before);
  // The same coffee in kg fills at the list price, stamped 1/1.
  const ok = w.must('quotes_create', { contactId: w.contactId, validUntil: '2026-12-31', lines: [{ itemId: item, quantityMilli: 300, fillFromItem: true }], idempotencyKey: 'q2' });
  const line = w.store.db.prepare('SELECT unit_price_minor, unit, unit_num, unit_den FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, ok.quote?.id ?? ok.document?.id ?? ok.documentId);
  assert.equal(line.unit_price_minor, 1235);
});

test('a box of 12: priced per box, stamped 12/1; a factor change after the order leaves the delivery at 24', () => {
  const w = world();
  w.set('items.units', 'on');
  const { itemId, locationId } = stockItem(w, 50, 'Mineral 1 l');
  w.must('update_item', { itemId, patch: { unit: 'piece' } });
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u-box' });
  const orderId = confirmedOrder(w, [{ itemId, quantityMilli: 2000, unit: 'box', fillFromItem: true }]);
  const soLine = w.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').get(w.workspaceId, orderId);
  assert.equal(soLine.unit_num, 12);
  assert.equal(soLine.unit_den, 1);
  assert.equal(soLine.unit_price_rappen, 5000 * 12, 'the stock-unit price converted exactly to the box');
  // The box becomes 10 pieces (with its reason): the order keeps its stamp.
  assert.equal(w.run('item_unit_set', { itemId, unit: 'box', num: 10, den: 1, idempotencyKey: 'u-10' }).error, 'reason_required');
  w.must('item_unit_set', { itemId, unit: 'box', num: 10, den: 1, reason: 'Lieferant packt neu zu 10', idempotencyKey: 'u-10b' });
  const before = w.moves(itemId);
  deliver(w, orderId, locationId);
  const after = w.moves(itemId);
  assert.equal(after.length, before.length + 1, 'one movement');
  assert.equal(after.at(-1), -24, '2 boxes at the stamped 12, not the new 10');
});

test('R6: replay writes one unit row, another workspace is refused and unchanged, nothing posts', () => {
  const w = world();
  w.set('items.units', 'on');
  const j0 = w.journal();
  const item = w.must('create_item', { name: 'Apfelsaft 1 l', defaultUnitPriceMinor: 250, defaultTaxCode: 'UST26', unit: 'piece', idempotencyKey: 'i' }).item.id;
  const input = { itemId: item, unit: 'crate', num: 6, den: 1, idempotencyKey: 'r6' };
  const first = w.must('item_unit_set', input);
  assert.deepEqual(w.must('item_unit_set', input), first);
  const rows = () => w.store.db.prepare('SELECT unit, num, den FROM item_unit WHERE workspace_id = ?').all(w.workspaceId);
  assert.deepEqual(rows(), [{ unit: 'crate', num: 6, den: 1 }]);
  const other = book({ name: 'Andere GmbH', store: w.store, ids: w.ids });
  other.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 'o-set' });
  assert.equal(other.run('item_unit_set', { ...input, num: 7, idempotencyKey: 'x' }).error, 'not_found');
  assert.equal(other.run('item_unit_list', { itemId: item }).error, 'not_found');
  assert.deepEqual(rows(), [{ unit: 'crate', num: 6, den: 1 }]);
  // In use, a unit is not removed.
  w.must('price_lists_set_price', { priceListId: w.must('price_lists_upsert', { name: 'L', contactId: w.contactId, idempotencyKey: 'pl' }).priceList.id, itemId: item, priceMinor: 1400, validFrom: '2026-01-01', unit: 'crate', idempotencyKey: 'pp' });
  assert.equal(w.run('item_unit_set', { itemId: item, unit: 'crate', remove: true, idempotencyKey: 'rm' }).error, 'unit_in_use');
  assert.equal(w.journal(), j0);
});
