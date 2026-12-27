// @ts-nocheck
/**
 * D324 (the page «Preise»): `price_explain` tells every amount also per unit asked, where a list states it in another unit and it is
 * whole there. By hand, and against prices asked of the same book in the other unit. Synthetic book, invented figures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from './so-w0-support.mjs';

function shop() {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('s') });
  const item = (unit, priceMinor, units) => {
    const id = w.must('create_item', { name: 'Kabel', unit, defaultUnitPriceMinor: priceMinor, idempotencyKey: w.key('i') }).item.id;
    for (const [name, num, den] of units) w.must('item_unit_set', { itemId: id, unit: name, num, den, idempotencyKey: w.key('u') });
    return id;
  };
  const own = w.must('price_lists_upsert', { name: 'Liste', contactId: w.contactId, idempotencyKey: w.key('l') }).priceList.id;
  const price = (itemId, row) => w.must('price_lists_set_price', { priceListId: own, itemId, validFrom: '2026-01-01', idempotencyKey: w.key('p'), ...row });
  const ask = (itemId, more = {}) => w.must('price_explain', { itemId, contactId: w.contactId, ...more });
  /** A percent or an amount off the item's price: a row for its price group. */
  const change = (itemId, row) => {
    w.must('update_item', { itemId, patch: { priceGroup: `G-${itemId}` }, idempotencyKey: w.key('g') });
    w.must('price_lists_set_group_price', { priceListId: own, priceGroup: `G-${itemId}`, validFrom: '2026-01-01', idempotencyKey: w.key('p'), ...row });
  };
  return { w, item, price, change, ask };
}
const steps = (e) => e.steps.map((x) => [x.kind, x.afterMinor, x.asked]);
const lost = (e) => e.notUsed.map((x) => [x.reason, x.priceMinor ?? x.amountMinor, x.askedMinor]);

test('a price per metre asked per roll: the step, what comes later, what waits for a quantity, and another unit', () => {
  const s = shop();
  const id = s.item('m', 150, [['Bund', 25, 1], ['Palette', 1000, 1]]);
  s.price(id, { priceMinor: 148 });
  s.price(id, { priceMinor: 152, validFrom: '2027-01-01' });
  s.price(id, { priceMinor: 140, minQtyMilli: 100000 });
  s.price(id, { priceMinor: 130000, unit: 'Palette' });
  s.price(id, { priceMinor: 130010, unit: 'Palette', validFrom: '2026-02-01' });
  const e = s.ask(id, { unit: 'Bund' });
  assert.deepEqual(steps(e), [['price', 148, { afterMinor: 3700, effectMinor: null }], ['unit', 3700, undefined]]);
  assert.deepEqual(lost(e).sort((a, b) => a[1] - b[1]), [['quantity', 140, 3500], ['not_yet', 152, 3800], ['more_specific', 3750, undefined], ['other_unit', 130010, undefined]], '1300.10 per pallet is 32.5025 per roll: not told');
  assert.ok(!Object.hasOwn(e.steps[1], 'asked') && e.notUsed.filter((x) => Object.hasOwn(x, 'askedMinor')).length === 2, 'absent, not empty');
});

test('a percent and an amount: before, change and after agree; what is not whole is not told', () => {
  const s = shop();
  const id = s.item('m', 150, [['Bund', 25, 1]]);
  s.change(id, { adjustBp: -800 });
  assert.deepEqual(steps(s.ask(id, { unit: 'Bund' })), [['price', 150, { afterMinor: 3750, effectMinor: null }], ['percent', 138, { afterMinor: 3450, effectMinor: -300 }], ['unit', 3450, undefined]]);
  const screw = s.item('kg', 1090, [['Stk', 1, 200]]);
  s.change(screw, { adjustMinor: -90 });
  assert.deepEqual(steps(s.ask(screw, { unit: 'Stk' })), [['price', 1090, undefined], ['amount', 1000, { afterMinor: 5, effectMinor: null }], ['unit', 5, undefined]]);
});

test('an amount off that comes later is told per unit asked as well', () => {
  const s = shop();
  const id = s.item('m', 150, [['Bund', 25, 1]]);
  s.change(id, { adjustMinor: -10, validFrom: '2027-01-01' });
  assert.deepEqual(lost(s.ask(id, { unit: 'Bund' })), [['not_yet', -10, -250]]);
});

test('in the unit of the prices, and with units off, not one key more', () => {
  const s = shop();
  const id = s.item('m', 150, [['Bund', 25, 1]]);
  s.price(id, { priceMinor: 148 });
  s.price(id, { priceMinor: 152, validFrom: '2027-01-01' });
  assert.doesNotMatch(JSON.stringify(s.ask(id)), /asked"|askedMinor/);
  s.price(id, { priceMinor: 3000, unit: 'Bund' });
  s.w.must('settings_set', { key: 'items.units', value: 'off', idempotencyKey: 'off' });
  assert.doesNotMatch(JSON.stringify(s.ask(id)), /asked"|askedMinor/);
});

test('a line without kept steps answers with the factor it carries, not with the one of today', () => {
  const s = shop();
  const id = s.item('m', 150, [['Bund', 25, 1]]);
  const doc = s.w.must('create_document', { type: 'invoice', contactId: s.w.contactId, lines: [{ itemId: id, quantityMilli: 1000, unit: 'Bund', fillFromItem: true, taxCode: 'UST81' }], idempotencyKey: 'inv' });
  const lineId = s.w.store.db.prepare('SELECT id FROM document_line ORDER BY rowid DESC LIMIT 1').get().id;
  assert.ok(doc.ok);
  // A line that keeps its steps (D04.2) answers them as they were stored; one from before works them out.
  const kept = s.w.must('price_explain', { lineId });
  assert.deepEqual([kept.from, /asked"|askedMinor/.test(JSON.stringify(kept))], ['stored', false]);
  s.w.store.db.prepare('UPDATE document_line SET price_trace_id = NULL WHERE id = ?').run(lineId);
  const of = () => s.w.must('price_explain', { lineId }).steps[0].asked.afterMinor;
  assert.equal(of(), 3750);
  s.w.store.db.prepare('UPDATE document_line SET unit_num = 50 WHERE id = ?').run(lineId);
  assert.equal(of(), 7500);
});

test('every figure told is the one the prices give in that unit, for many factors, and never a rounded one', () => {
  const s = shop();
  let seed = 11;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let told = 0;
  for (let i = 0; i < 150; i += 1) {
    const [num, den, minor, later] = [1 + next(60), 1 + next(12), 1 + next(5000), 1 + next(5000)];
    const id = s.item('m', minor * den, [['Bund', num, den]]);
    s.price(id, { priceMinor: later, validFrom: '2027-01-01' });
    const e = s.ask(id, { unit: 'Bund' });
    assert.equal(e.steps[0].asked?.afterMinor ?? e.steps[0].afterMinor, minor * num);
    const x = e.notUsed.find((y) => y.reason === 'not_yet');
    const then = s.w.run('price_explain', { itemId: id, contactId: s.w.contactId, unit: 'Bund', at: '2027-01-01' });
    if (then.ok) told += 1;
    else assert.equal(then.error, 'unit_conversion_inexact');
    assert.equal(x.askedMinor, then.ok && num !== den ? then.priceMinor : num === den ? later : undefined, JSON.stringify({ num, den, later }));
  }
  assert.ok(told > 20 && told < 150, `both kinds: ${told}`);
});
