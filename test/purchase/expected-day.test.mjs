/**
 * The expected day of an order (D02 ek-po-dates, `purchasing.expected_day`): the longest lead time of its lines, asked in main
 * units and worked out again at every edit, unless somebody typed a day. The clock of these suites stands on 16.07.2026.
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items, prices and days.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };
/** Kabelbinder come in 10 days, from 120 pieces on in 30; Schrauben say no lead time. */
function days(/** @type {string} */ key, /** @type {Record<string, unknown>} */ settings = {}) {
  const s = world(key, { factor: 1, price: 500, settings: { 'purchasing.price_breaks': 'on', ...settings } });
  s.addPrice({ priceRappen: 500, currency: 'CHF', validFrom: '2026-01-01', leadTimeDays: 10 });
  s.addPrice({ priceRappen: 400, currency: 'CHF', validFrom: '2026-01-01', leadTimeDays: 30, minQty: 120 });
  const screw = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const save = (/** @type {Record<string, unknown>} */ input) => s.must('po_upsert', { orderDate: '2026-07-16', ...input }).po;
  const day = (/** @type {any} */ po) => [po.expectedOn, po.expectedOnManual];
  const line = (o = {}) => ({ itemId: s.item, qty: 5, ...VAT, ...o });
  return { s, screw, save, day, line };
}

test('a line with a typed price counts like one TILL filled, and the longest lead time decides', () => {
  const { s, screw, save, day, line } = days('typed');
  const supplierContactId = s.vendor;
  assert.deepEqual(day(save({ supplierContactId, lines: [line()] })), ['2026-07-26', false]);
  assert.deepEqual(day(save({ supplierContactId, lines: [line({ unitPriceRappen: 480 })] })), ['2026-07-26', false]);
  assert.deepEqual(day(save({ supplierContactId, lines: [line({ unitPriceRappen: 480, qty: 120 }), line()] })), ['2026-08-15', false]);
  assert.deepEqual(day(save({ supplierContactId, lines: [{ itemId: screw, qty: 5, unitPriceRappen: 700, ...VAT }, { description: 'Montage', qty: 1, unitPriceRappen: 700, ...VAT }] })), [null, false]);
});

test('an edit works the day out again: kept with the prices sent back, gone with its item, and a header alone keeps it', () => {
  const { s, screw, save, day, line } = days('edit');
  const { id: poId } = save({ supplierContactId: s.vendor, lines: [line()] });
  assert.deepEqual(day(s.must('po_upsert', { poId, note: 'Rampe 3' }).po), ['2026-07-26', false]);
  assert.deepEqual(day(save({ poId, lines: [line({ unitPriceRappen: 500 })] })), ['2026-07-26', false]);
  assert.deepEqual(day(save({ poId, orderDate: '2026-07-20', lines: [line({ unitPriceRappen: 500 })] })), ['2026-07-30', false]);
  assert.deepEqual(day(save({ poId, lines: [{ itemId: screw, qty: 5, unitPriceRappen: 700, ...VAT }] })), [null, false], 'no line has a lead time');
});

test('pieces are pieces: five pieces and five cartons ask for five and for a hundred and twenty', () => {
  const { s, save, day, line } = days('units');
  const at = (/** @type {Record<string, unknown>} */ o) => day(save({ supplierContactId: s.vendor, lines: [line({ unitPriceRappen: 480, ...o })] }))[0];
  assert.equal(at({ purchaseFactor: 1 }), '2026-07-26');
  assert.equal(at({ purchaseUnit: 'Karton', purchaseFactor: 24 }), '2026-08-15');
});

test('a typed day stays through every edit, and taking it away brings the worked-out one back', () => {
  const { s, save, day, line } = days('manual');
  const { id: poId } = save({ supplierContactId: s.vendor, expectedOn: '2026-09-01', lines: [line()] });
  assert.deepEqual(day(save({ poId, lines: [line({ unitPriceRappen: 480 })] })), ['2026-09-01', true]);
  assert.deepEqual(day(save({ poId, expectedOn: null })), ['2026-07-26', false]);
});

test('an agreement gets no day from its typed prices, a call-off of it does', () => {
  const { s, save, day, line } = days('agreement');
  const a = save({ supplierContactId: s.vendor, kind: 'blanket', validFrom: '2026-01-01', validTo: '2026-12-31', lines: [line({ qty: 100, unitPriceRappen: 450 })] });
  assert.deepEqual(day(a), [null, false]);
  s.must('po_send', { poId: a.id });
  assert.deepEqual(day(save({ supplierContactId: s.vendor, blanketId: a.id, lines: [line()] })), ['2026-07-26', false]);
});

test('another company\'s lead time says nothing here', () => {
  const { s, screw, save, day } = days('tenant');
  s.db.pragma('foreign_keys = OFF');
  s.db.prepare("INSERT INTO supplier_item_price (id, workspace_id, supplier_contact_id, item_id, price_rappen, currency, valid_from, lead_time_days, created_at) VALUES ('fremd', 'andere', ?, ?, 1, 'CHF', '2026-01-01', 90, '2026-01-01T09:00:00.000Z')").run(s.vendor, screw);
  assert.deepEqual(day(save({ supplierContactId: s.vendor, lines: [{ itemId: screw, qty: 5, unitPriceRappen: 700, ...VAT }] })), [null, false]);
});

test('with `filled_price` only a filled line counts, as before', () => {
  const { s, save, day, line } = days('before', { 'purchasing.expected_day': 'filled_price' });
  const first = save({ supplierContactId: s.vendor, lines: [line()] });
  assert.deepEqual(day(first), ['2026-07-26', false]);
  assert.deepEqual(day(save({ poId: first.id, lines: [line({ unitPriceRappen: 500 })] })), [null, false]);
});

test('an agreement keeps the day a filled price gave it through an edit of its note or its lines, and null takes it away', () => {
  const s = world('ed-agreed', { factor: 1, price: 500 });
  s.addPrice({ priceRappen: 500, currency: 'CHF', validFrom: '2026-01-01', leadTimeDays: 10 });
  const up = (input) => s.must('po_upsert', input).po;
  const po = up({ supplierContactId: s.vendor, orderDate: '2026-07-16', kind: 'blanket', validFrom: '2026-01-01', validTo: '2026-12-31', lines: [{ itemId: s.item, qty: 5, taxCode: 'VST-M' }] });
  assert.equal(po.expectedOn, '2026-07-26');
  assert.equal(up({ poId: po.id, note: 'Rampe 3' }).expectedOn, '2026-07-26');
  assert.equal(up({ poId: po.id, lines: [{ itemId: s.item, qty: 6, unitPriceRappen: 480, taxCode: 'VST-M' }] }).expectedOn, '2026-07-26');
  assert.equal(up({ poId: po.id, expectedOn: null }).expectedOn, null);
});
