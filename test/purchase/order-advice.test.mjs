/**
 * D352 (D02 §7f), what a buyer wants to know before an order goes out: the last day to order, the supplier's minimum,
 * the next price step. Each is asked for a stored draft AND for the same lines on the screen, which must agree.
 * The clock stands still at the day of `freshDeps`. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { mintWorkspace } from '../api/support.mjs';
import { world } from './purchase-world.mjs';

/** A supplier who sells single pieces at 1.20 and, with breaks on, from 100 at 1.00. */
const pieces = (key, settings = {}) => {
  const s = world(key, { factor: 1, price: 120, settings: { 'purchasing.price_breaks': 'on', ...settings } });
  s.addPrice({ priceRappen: 100, minQty: 100 });
  return s;
};
const today = (s) => String(s.deps.clock.now()).slice(0, 10);
const plus = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** The first day from `from` on that is the weekday `w` (0 = Sunday). */
const nextWeekday = (from, w) => {
  let d = from;
  while (new Date(`${d}T00:00:00Z`).getUTCDay() !== w) d = plus(d, 1);
  return d;
};
const fingerprint = (s) => JSON.stringify(['purchase_order', 'po_line', 'supplier_order_minimum', 'audit_log'].map((t) => s.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n));

test('an existing book hears nothing: every answer is empty under the defaults, and po_send is as before', () => {
  const s = world('def', { factor: 1, price: 120 });
  const poId = s.draft({ qty: 95 }, { expectedOn: plus(today(s), 30) });
  const a = s.read('po_advice', { poId });
  assert.deepEqual([a.orderBy, a.minimum, a.lines.map((l) => [l.orderBy, l.nextStep])], [null, null, [[null, null]]]);
  s.must('po_send', { poId });
});

test('buy-by: the needed day less the lead time less the safety days; the earliest line counts', () => {
  const s = world('by', { factor: 1, price: 120, settings: { 'purchasing.order_by': 'calendar', 'purchasing.line_dates': true } });
  s.addPrice({ priceRappen: 120, leadTimeDays: 14, validFrom: '2020-02-01' });
  const day = plus(today(s), 40);
  const lines = [{ itemId: s.item, qty: 5, taxCode: 'VST-M' }, { itemId: s.item, qty: 5, taxCode: 'VST-M', expectedOn: plus(day, -7) }];
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines, expectedOn: day }).poId;
  const stored = s.read('po_advice', { poId });
  assert.deepEqual(stored.lines.map((l) => l.orderBy.orderBy), [plus(day, -14), plus(day, -21)]);
  assert.deepEqual(stored.orderBy, { neededOn: plus(day, -7), leadTimeDays: 14, orderBy: plus(day, -21), late: false, reason: null });
  assert.deepEqual(s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', expectedOn: day, lines }).orderBy, stored.orderBy, 'the screen says the same');
  s.set('purchasing.order_by_safety_days', 3);
  assert.equal(s.read('po_advice', { poId }).orderBy.orderBy, plus(day, -24));
});

test('buy-by: late from the day after, a weekend goes back to Friday only under `weekday`', () => {
  const s = world('wk', { factor: 1, price: 120, settings: { 'purchasing.order_by': 'calendar' } });
  s.addPrice({ priceRappen: 120, leadTimeDays: 10, validFrom: '2020-02-01' });
  const ask = (expectedOn) => s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', expectedOn, lines: [{ itemId: s.item, qty: 1 }] }).orderBy;
  assert.equal(ask(plus(today(s), 10)).late, false, 'today is still in time');
  assert.equal(ask(plus(today(s), 9)).late, true);
  const saturday = nextWeekday(plus(today(s), 20), 6);
  assert.equal(ask(plus(saturday, 10)).orderBy, saturday);
  s.set('purchasing.order_by', 'weekday');
  assert.equal(ask(plus(saturday, 10)).orderBy, plus(saturday, -1));
  assert.equal(ask(plus(saturday, 11)).orderBy, plus(saturday, -1), 'a Sunday too');
  assert.equal(ask(plus(saturday, 12)).orderBy, plus(saturday, 2), 'a Monday stays');
});

test('buy-by: no guess. A day worked out from the lead time is not a needed day, and no lead time gives no day', () => {
  const s = world('ng', { factor: 1, price: 120, settings: { 'purchasing.order_by': 'calendar' } });
  const none = s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', expectedOn: plus(today(s), 30), lines: [{ itemId: s.item, qty: 1 }] });
  assert.deepEqual([none.orderBy.orderBy, none.orderBy.reason], [null, 'no_lead_time']);
  s.addPrice({ priceRappen: 120, leadTimeDays: 14, validFrom: '2020-02-01' });
  const poId = s.draft({ qty: 1 });
  assert.equal(s.read('po_get', { poId }).po.expectedOn, plus(today(s), 14), 'the order has the lead-time day');
  assert.equal(s.read('po_advice', { poId }).orderBy.reason, 'no_needed_day');
});

test('buy-by: a request says it from its needed day, and the order made from it keeps that day', () => {
  const s = world('rq', { factor: 1, price: 120, settings: { 'purchasing.order_by': 'calendar' } });
  s.addPrice({ priceRappen: 120, leadTimeDays: 14, validFrom: '2020-02-01' });
  const day = plus(today(s), 50);
  const r = s.ask(4, { preferredSupplierId: s.vendor }, { neededBy: day });
  const a = s.read('po_advice', { requisitionId: r.id });
  assert.deepEqual([a.orderBy.orderBy, a.minimum, a.lines.length], [plus(day, -14), null, 1]);
  s.approve(s.submit(r));
  const { purchaseOrderId } = s.must('requisition_convert_to_po', { requisitionId: r.id, bySupplier: true });
  assert.deepEqual(s.read('po_advice', { poId: purchaseOrderId }).orderBy, a.orderBy);
});

test('buy-min: what is missing, on the screen and on the draft; at the minimum nothing is missing', () => {
  const s = world('mn', { factor: 1, price: 120 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 25_000 });
  const poId = s.draft({ qty: 150 });
  const { minimum } = s.read('po_advice', { poId });
  assert.deepEqual(minimum, { minimumRappen: 25_000, minimumCurrency: 'CHF', netRappen: 18_000, below: true, missingRappen: 7_000, reason: null });
  assert.deepEqual(s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ itemId: s.item, qty: 150 }] }).minimum, minimum);
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 18_000 });
  assert.deepEqual([s.read('po_advice', { poId }).minimum.below, s.read('po_advice', { poId }).minimum.missingRappen], [false, 0], 'exactly the minimum is enough');
  assert.equal(s.must('po_send', { poId }).sentPoId, poId, '`show` never refuses');
  assert.equal(s.read('po_advice', { poId }).minimum, null, 'a sent order is not asked again');
});

test('buy-min: another currency is named and never converted, a line without a price is not judged', () => {
  const s = world('cu', { factor: 1, price: 120 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 9_000_000, currency: 'EUR' });
  const poId = s.draft({ qty: 1 });
  const m = s.read('po_advice', { poId }).minimum;
  assert.deepEqual([m.below, m.reason, m.minimumCurrency], [null, 'other_currency', 'EUR']);
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 9_000_000 });
  const open = s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ description: 'Sonderanfertigung', qty: 1, taxCode: 'VST-M' }] }).poId;
  const u = s.read('po_advice', { poId: open }).minimum;
  assert.deepEqual([u.below, u.netRappen, u.reason], [null, null, 'price_missing']);
  assert.equal(s.run('po_send', { poId: open }).error, 'price_unknown');
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 9_000_000, currency: 'EUR' });
  s.must('po_send', { poId });
});

test('buy-min: an agreement is not measured, its call-off is; nothing is ever stopped by it', () => {
  const s = world('rr', { factor: 1, price: 120 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 25_000 });
  const blanket = s.agreement({ qty: 100 });
  const line = s.one('SELECT id FROM po_line WHERE po_id = ?', blanket).id;
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, blanketId: blanket, lines: [{ itemId: s.item, qty: 10, blanketLineId: line, taxCode: 'VST-M' }] }).poId;
  assert.equal(s.read('po_advice', { poId }).minimum.below, true);
  s.must('po_send', { poId });
  const agreementDraft = s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', lines: [{ itemId: s.item, qty: 1, taxCode: 'VST-M' }] }).poId;
  assert.equal(s.read('po_advice', { poId: agreementDraft }).minimum, null);
  s.set('purchasing.minimum_order', 'off');
  assert.equal(s.read('po_advice', { poId: s.draft({ qty: 1 }) }).minimum, null);
});

test('buy-min: an empty row of the form is no line without a price; a row that does not read yet is', () => {
  const s = world('em', { factor: 1, price: 120 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 25_000 });
  const ask = (...more) => s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ itemId: s.item, qty: 10 }, ...more] }).minimum;
  assert.deepEqual([ask().missingRappen, ask({}).missingRappen, ask({}).below], [23_800, 23_800, true]);
  assert.deepEqual([ask({ description: '' }).below, ask({ description: '' }).reason], [null, 'price_missing']);
});

test('buy-min: the minimum of a merged supplier is the survivor\'s, else the merged one\'s; null takes it away for both', () => {
  const s = world('mg', { factor: 1, price: 120 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor2, amountRappen: 5_000 });
  s.must('contacts_merge', { sourceId: s.vendor2, targetId: s.vendor });
  const list = () => s.read('supplier_minimum_list').minimums.map((m) => [m.supplierContactId, m.amountRappen]);
  assert.deepEqual(list(), [[s.vendor, 5_000]]);
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 7_000 });
  assert.deepEqual(list(), [[s.vendor, 7_000]]);
  s.must('supplier_minimum_set', { supplierContactId: s.vendor2, amountRappen: null });
  assert.deepEqual(list(), []);
});

test('buy-min: a refused input writes nothing, and another company neither reads nor sets it', () => {
  const s = world('tn', { factor: 1, price: 120 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 5_000 });
  const poId = s.draft({ qty: 1 });
  const before = fingerprint(s);
  for (const bad of [0, -1, 1.5, '100', undefined]) assert.equal(s.run('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: bad }).ok, false, String(bad));
  assert.equal(s.run('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 1, currency: 'chf' }).error, 'invalid_input');
  assert.equal(fingerprint(s), before);
  const { workspaceId } = mintWorkspace({ ...s.deps, actor: 'studio' }, 'Andere Beispiel GmbH', 'tn-other');
  const there = (name, input) => handleRest(name, { workspaceId, ...input }, { ...s.deps, actor: 'studio' }).body;
  assert.equal(there('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 1, idempotencyKey: 'x' }).error, 'invalid_reference');
  assert.deepEqual(there('supplier_minimum_list', {}).minimums, []);
  assert.deepEqual(there('supplier_minimum_list', { supplierContactId: s.vendor }).minimums, []);
  assert.equal(there('po_advice', { poId }).error, 'not_found');
  assert.equal(there('po_advice', { supplierContactId: s.vendor, lines: [] }).error, 'invalid_reference');
  assert.equal(s.read('supplier_minimum_list').minimums[0].amountRappen, 5_000);
});

test('buy-step: 5 more are cheaper in all; the screen and the draft agree, and the order then costs exactly that', () => {
  const s = pieces('st', { 'purchasing.break_hint_percent': 20 });
  const poId = s.draft({ qty: 95 });
  const step = s.read('po_advice', { poId }).lines[0].nextStep;
  assert.deepEqual(step, { stepQtyMilli: 100_000, missingQtyMilli: 5_000, purchaseUnit: null, purchaseFactor: 1, stepUnitPriceMicro: 1_000_000, stepTotalRappen: 10_000, lineTotalRappen: 11_400, differenceRappen: -1_400 });
  assert.deepEqual(s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ itemId: s.item, qty: 95 }] }).lines[0].nextStep, step);
  assert.equal(s.lines(s.draft({ qty: 100 }))[0].total, step.stepTotalRappen);
  assert.equal(s.read('po_advice', { poId: s.draft({ qty: 100 }) }).lines[0].nextStep, null, 'the step is reached');
});

test('buy-step: at most the set share may be missing, exactly it still counts; breaks off or 0 say nothing', () => {
  const s = pieces('sh', { 'purchasing.break_hint_percent': 20 });
  const hint = (qty) => s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ itemId: s.item, qty }] }).lines[0].nextStep;
  assert.equal(hint(80)?.missingQtyMilli, 20_000);
  assert.equal(hint(79), null);
  s.set('purchasing.break_hint_percent', 0);
  assert.equal(hint(99), null);
  s.set('purchasing.break_hint_percent', 20);
  s.set('purchasing.price_breaks', 'off');
  assert.equal(hint(99), null);
});

test('buy-step: only a really cheaper step in the same currency: a dearer one is passed over, a typed lower price wins', () => {
  const s = pieces('ch', { 'purchasing.break_hint_percent': 50 });
  s.addPrice({ priceRappen: 130, minQty: 97 });
  s.addPrice({ priceRappen: 10, currency: 'EUR', minQty: 98 });
  const hint = (line, currency = 'CHF') => s.read('po_advice', { supplierContactId: s.vendor, currency, lines: [{ itemId: s.item, qty: 95, ...line }] }).lines[0].nextStep;
  assert.equal(hint({})?.stepQtyMilli, 100_000);
  assert.equal(hint({ unitPriceRappen: 100 }), null, 'the same price is not cheaper');
  assert.equal(hint({ unitPriceRappen: 101 })?.lineTotalRappen, 9_595);
});

test('buy-step: a line in cartons is told cartons, rounded up, at the price that quantity is ordered at', () => {
  const s = world('ct', { factor: 12, price: 6_000, settings: { 'purchasing.price_breaks': 'on', 'purchasing.break_hint_percent': 50 } });
  s.addPrice({ priceRappen: 450, minQty: 50 });
  const poId = s.draft({ qty: 3 });
  assert.deepEqual(s.lines(poId), [{ pieces: 36, total: 18_000 }]);
  const step = s.read('po_advice', { poId }).lines[0].nextStep;
  assert.deepEqual([step.stepQtyMilli, step.missingQtyMilli, step.stepUnitPriceMicro, step.stepTotalRappen], [5_000, 2_000, 54_000_000, 27_000], '50 pieces are 5 cartons, 60 pieces at 4.50');
});

test('the read writes nothing and a line that cannot be read yet says nothing', () => {
  const s = pieces('ro', { 'purchasing.break_hint_percent': 20, 'purchasing.order_by': 'weekday' });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 5_000 });
  const before = fingerprint(s);
  const a = s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ itemId: s.item }, { description: 'Fracht' }, { itemId: 'gibt-es-nicht', qty: 1 }, { itemId: s.item, qty: 95 }] });
  assert.deepEqual(a.lines.map((l) => l.nextStep !== null), [false, false, false, true]);
  assert.equal(a.minimum.below, null);
  assert.equal(s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [] }).minimum, null);
  assert.equal(fingerprint(s), before);
});

test('the lines on the screen of a draft made from a request are needed when the request says; what is no line is refused', () => {
  const s = world('dd', { factor: 1, price: 120, settings: { 'purchasing.order_by': 'calendar' } });
  const day = plus(today(s), 30);
  const poId = s.draft({ qty: 5 });
  const ask = (o) => s.run('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ itemId: s.item, qty: 5 }], ...o });
  assert.equal(ask({ draftPoId: poId }).orderBy.reason, 'no_needed_day', 'no request behind it');
  s.db.prepare("INSERT INTO requisition (id, workspace_id, number, status, requester_id, needed_by, urgency, currency, created_at, updated_at) VALUES ('rq_1', ?, 'BA-1', 'converted', 'studio', ?, 'normal', 'CHF', ?, ?)").run(s.workspaceId, day, day, day);
  s.db.prepare("INSERT INTO requisition_conversion (id, workspace_id, requisition_id, purchase_order_id, created_at) VALUES ('rc_1', ?, 'rq_1', ?, ?)").run(s.workspaceId, poId, day);
  assert.equal(ask({ draftPoId: poId }).orderBy.neededOn, day);
  assert.equal(ask({ draftPoId: poId }).orderBy.neededOn, s.read('po_advice', { poId }).orderBy.neededOn, 'as after the save');
  assert.deepEqual([ask({ lines: [null] }).error, ask({ lines: [null] }).field], ['invalid_input', 'lines[0]']);
  assert.equal(ask({ orderDate: '2026-02-31' }).field, 'orderDate');
});

test('buy-step: the step taken as it is said costs what it says, also where the cheaper price is per carton', () => {
  const s = world('tk', { factor: 1, price: 500, settings: { 'purchasing.price_breaks': 'on', 'purchasing.break_hint_percent': 50 } });
  s.addPrice({ priceRappen: 4_800, minQty: 2, purchaseUnit: 'Karton', purchaseFactor: 12 });
  const step = s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', lines: [{ itemId: s.item, qty: 20 }] }).lines[0].nextStep;
  assert.deepEqual([step.stepQtyMilli, step.purchaseUnit, step.purchaseFactor, step.stepTotalRappen], [24_000, null, 1, 9_600]);
  const poId = s.draft({ qtyMilli: step.stepQtyMilli, purchaseUnit: step.purchaseUnit, purchaseFactor: step.purchaseFactor });
  assert.deepEqual(s.lines(poId), [{ pieces: 24, total: 9_600 }]);
});

test('buy-step: the share is of the cartons really ordered, not of the pieces they reach', () => {
  const s = world('cs', { factor: 12, price: 6_000, settings: { 'purchasing.price_breaks': 'on', 'purchasing.break_hint_percent': 30 } });
  s.addPrice({ priceRappen: 450, minQty: 50 });
  const poId = s.draft({ qty: 3 });
  const hint = () => s.read('po_advice', { poId }).lines[0].nextStep;
  assert.equal(hint(), null, '2 of 5 cartons are 40 %, though 14 of 50 pieces are 28 %');
  s.set('purchasing.break_hint_percent', 40);
  assert.equal(hint()?.stepQtyMilli, 5_000);
});

test('buy-by: a request in cartons asks the lead time of its pieces, as the order made from it', () => {
  const s = world('rk', { factor: 12, price: 6_000, settings: { 'purchasing.price_breaks': 'on', 'purchasing.order_by': 'calendar' } });
  s.addPrice({ priceRappen: 6_000, purchaseUnit: 'Karton', purchaseFactor: 12, leadTimeDays: 5, validFrom: '2020-02-01' });
  s.addPrice({ priceRappen: 5_400, purchaseUnit: 'Karton', purchaseFactor: 12, leadTimeDays: 30, minQty: 10, validFrom: '2020-02-01' });
  const day = plus(today(s), 60);
  const r = s.ask(10, { uom: 'Karton', preferredSupplierId: s.vendor }, { neededBy: day });
  assert.equal(s.read('po_advice', { requisitionId: r.id }).orderBy.orderBy, plus(day, -30));
});

test('buy-min: a call-off on the screen costs what its agreement says, like the saved one', () => {
  const s = world('co', { factor: 1, price: 200 });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 25_000 });
  const blanketId = s.agreement({ qty: 1_000, unitPriceRappen: 120 });
  const lines = [{ itemId: s.item, qty: 150, taxCode: 'VST-M' }];
  const said = (a) => [a.minimum.netRappen, a.minimum.below, a.minimum.missingRappen];
  const screen = s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', blanketId, lines });
  assert.deepEqual(said(screen), [18_000, true, 7_000]);
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines }).poId;
  assert.deepEqual(said(s.read('po_advice', { poId })), said(screen));
  const wrong = s.read('po_advice', { supplierContactId: s.vendor2, currency: 'CHF', blanketId, lines });
  assert.equal(wrong.lines[0].nextStep, null, 'an agreement of somebody else prices nothing');
});

test('buy-by: a day that is no day is refused on the screen and left out on a stored request', () => {
  const s = world('bd', { factor: 1, price: 120, settings: { 'purchasing.order_by': 'calendar' } });
  s.addPrice({ priceRappen: 120, leadTimeDays: 14, validFrom: '2020-02-01' });
  const ask = (header, line = {}) => s.run('po_advice', { supplierContactId: s.vendor, currency: 'CHF', ...header, lines: [{ itemId: s.item, qty: 1, ...line }] });
  for (const bad of ['2026-13-45', '2026-02-31']) {
    assert.deepEqual([ask({ expectedOn: bad }).error, ask({ expectedOn: bad }).field], ['invalid_input', 'expectedOn']);
    assert.equal(ask({}, { expectedOn: bad }).field, 'lines[0].expectedOn');
  }
  const r = s.ask(4, { preferredSupplierId: s.vendor }, { neededBy: plus(today(s), 50) });
  s.db.prepare('UPDATE requisition SET needed_by = ? WHERE id = ?').run('2026-13-45', r.id);
  assert.equal(s.read('po_advice', { requisitionId: r.id }).orderBy.reason, 'no_needed_day');
});

test('a call-off on the screen like its draft: a line outside the agreement names its step, cartons stay readable with units off', () => {
  const s = world('co', { factor: 10, price: 1_200, settings: { 'purchasing.price_breaks': 'on', 'purchasing.break_hint_percent': 50 } });
  const other = s.must('create_item', { name: 'Schraube M8', unit: 'piece', defaultUnitPriceMinor: 300, trackStock: true }).item.id;
  s.must('supplier_price_upsert', { supplierContactId: s.vendor, itemId: other, priceRappen: 100, currency: 'CHF', minQty: 1, validFrom: '2020-01-01' });
  s.must('supplier_price_upsert', { supplierContactId: s.vendor, itemId: other, priceRappen: 50, currency: 'CHF', minQty: 10, validFrom: '2020-01-01' });
  s.must('supplier_minimum_set', { supplierContactId: s.vendor, amountRappen: 9_000_000 });
  const blanketId = s.agreement({ qty: 100 });
  const both = (lines) => {
    const screen = s.read('po_advice', { supplierContactId: s.vendor, currency: 'CHF', blanketId, lines });
    const stored = s.read('po_advice', { poId: s.must('po_upsert', { supplierContactId: s.vendor, blanketId, lines }).poId });
    assert.deepEqual([screen.minimum, screen.lines.map((l) => l.nextStep)], [stored.minimum, stored.lines.map((l) => l.nextStep)]);
    return screen;
  };
  const a = both([{ itemId: s.item, qty: 1, taxCode: 'VST-M' }, { itemId: other, qty: 8, taxCode: 'VST-M' }]);
  assert.equal(a.lines[1].nextStep?.missingQtyMilli, 2_000);
  s.set('purchasing.purchase_units', false);
  assert.equal(both([{ itemId: s.item, qty: 1, taxCode: 'VST-M' }]).minimum.below, true);
});
