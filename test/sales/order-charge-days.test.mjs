/**
 * D03 US-D03.54, which day a shipping charge states (23.12.2026, rebuilt after critic round 5): with the goods of its invoice;
 * what is open from an earlier invoice states the one day it can have, or the person says it. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { chargeByDay } from '../../dist/core/sales/chargeDays.js';
import { full } from './critic-line-links-support.mjs';
import { book, stockItem, confirmedOrder, deliver, invoiceLines, lineRows, orderOf } from './so-w0-support.mjs';

const VERSAND = { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 3000, ancillary: true };
const MONTAGE = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 45000, taxCode: 'UST81' };
const DEC = '2023-12-20';
const JAN = '2024-01-15';
const FEB = '2024-02-20';

/** Nine shelves at 50.00 and shipping at 30.00, on a clock that moves. */
function world({ settings = {}, extra = [], charge = VERSAND, start = DEC } = {}) {
  let now = `${start}T10:00:00.000Z`;
  const w = book({ at: now });
  w.ctx.clock = { now: () => now };
  for (const [k, value] of Object.entries(settings)) w.must('settings_set', { key: `sales_orders.${k}`, value, idempotencyKey: w.key('set') });
  const s = stockItem(w, 0);
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 90, reason: 'receipt', unitCostMinor: 2000, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
  const orderId = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 9000, unitPriceMinor: 5000, taxCode: 'UST81' }, ...extra, charge]);
  const ids = lineRows(w, orderId).map((l) => l.id);
  const o = {
    w, orderId, ids, locationId: s.locationId,
    to: (day) => { now = `${day}T10:00:00.000Z`; },
    ship: (units, more = {}) => deliver(w, orderId, s.locationId, [{ soLineId: ids[0], quantityMilli: units * 1000 }], more).deliveryNote.id,
    draft: (lines, chargeDay) => w.run('sales_order_invoice', { salesOrderId: orderId, ...(lines ? { lines } : {}), ...(chargeDay === undefined ? {} : { chargeDay }), idempotencyKey: w.key('b') }),
    issue: (invoiceId, more = {}) => w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('i') }),
    bill: (lines, chargeDay) => {
      const r = o.draft(lines, chargeDay);
      assert.equal(r.ok, true, JSON.stringify(r));
      const i = o.issue(r.invoiceId);
      assert.equal(i.ok, true, JSON.stringify(i));
      return r.invoiceId;
    },
    free: (fromInvoiceId, lines) => {
      const cn = w.must('create_credit_note', { fromInvoiceId, orderEffect: 'bill_again', ...(lines ? { mode: 'partial', lines } : {}), idempotencyKey: w.key('cn') });
      w.must('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('ci') });
    },
    cancel: (documentId) => w.must('transition_document', { documentId, to: 'cancelled', idempotencyKey: w.key('x') }),
    reverse: (deliveryNoteId) => w.must('delivery_note_reverse', { deliveryNoteId, reason: 'Falsch erfasst', idempotencyKey: w.key('rv') }),
    keep: (documentId, positions) => {
      const lines = w.must('get_document', { documentId }).lines.map(full);
      w.must('update_document', { documentId, patch: { lines: positions.map((p) => lines[p - 1]) }, idempotencyKey: w.key('u') });
    },
    charge: (id) => invoiceLines(w, id).filter((l) => l.description === 'Versand').map((l) => [l.quantity_milli, l.line_total_minor, l.supply_date]),
    tax: (documentId) => w.must('get_document', { documentId }).document.taxMinor,
  };
  return o;
}
/** The days a refused invoice offers. */
const asked = (r) => {
  assert.equal(r.error, 'charge_day_required', JSON.stringify(r));
  return r.choices.map((c) => c.day);
};
const EACH = { settings: { shipping_billed_on: 'each_invoice' } };

for (const way of ['cancelled', 'credited']) {
  test(`invoice ${way} and its Lieferschein taken back: the charge goes with the goods shipped later`, () => {
    const o = world();
    const note = o.ship(9);
    const a = o.bill();
    assert.deepEqual([o.charge(a), o.tax(a)], [[[1000, 3000, DEC]], 3696]);
    o.to(JAN);
    if (way === 'cancelled') o.cancel(a); else o.free(a);
    o.reverse(note);
    o.ship(9);
    const b = o.bill();
    assert.deepEqual([o.charge(b), o.tax(b)], [[[1000, 3000, JAN]], 3888]);
  });
}

test('a charge billed with goods that have no day has none either', () => {
  const ahead = world({ settings: { shipping_billed_on: 'each_invoice', invoicing_policy: 'ordered' } });
  ahead.ship(4);
  ahead.bill([{ soLineId: ahead.ids[0], quantityMilli: 4000 }]);
  ahead.to(JAN);
  const b = ahead.bill();
  assert.deepEqual([ahead.charge(b), ahead.tax(b)], [[[556, 1668, null]], 2160]);

  const service = world({ ...EACH, extra: [MONTAGE] });
  service.ship(9);
  service.bill([{ soLineId: service.ids[0] }]);
  service.to(JAN);
  assert.deepEqual(service.charge(service.bill()), [[500, 1500, null]]);
});

test('a charge free again while goods left on several days: the person says the day, and nothing is written before', () => {
  const o = world(EACH);
  const invoices = [DEC, JAN, FEB].map((day) => { o.to(day); o.ship(3); return o.bill(); });
  o.to('2024-03-20');
  o.free(invoices[1], [{ position: 2 }]);
  const count = () => ['document', 'so_line_invoice', 'audit_log'].map((t) => o.w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const before = count();
  const r = o.draft();
  assert.deepEqual(asked(r), [DEC, JAN, FEB]);
  assert.deepEqual(r.choices.map((c) => [c.deliveryNotes.length, c.otherVatRate]), [[1, true], [1, false], [1, false]]);
  assert.deepEqual([r.field, r.charges], ['chargeDay', [{ soLineId: o.ids[1], description: 'Versand', taxCode: 'UST81', quantityMilli: 334 }]]);
  assert.deepEqual(count(), before);
  const again = o.bill(undefined, JAN);
  assert.deepEqual([invoiceLines(o.w, again).length, o.charge(again), o.tax(again)], [1, [[334, 1002, JAN]], 81]);
  o.free(again);
  const other = o.bill(undefined, DEC);
  assert.deepEqual([o.charge(other), o.tax(other)], [[[334, 1002, DEC]], 77]);
  assert.equal(o.draft().error, 'nothing_to_invoice');
});

test('a refused question spends no key, and a day that is none of the choices is refused with them', () => {
  const o = world(EACH);
  o.ship(3);
  const a = o.bill();
  o.to(JAN);
  o.ship(6);
  o.bill();
  o.free(a, [{ position: 2 }]);
  const call = (more) => o.w.run('sales_order_invoice', { salesOrderId: o.orderId, idempotencyKey: 'one', ...more });
  assert.deepEqual(asked(call({})), [DEC, JAN]);
  for (const chargeDay of [FEB, null, '']) {
    const r = call({ chargeDay });
    assert.deepEqual([r.error, r.field, r.choices?.map((c) => c.day)], ['invalid_input', 'chargeDay', [DEC, JAN]], String(chargeDay));
  }
  assert.equal(call({ chargeDay: 20231220 }).error, 'invalid_input');
  const r = call({ chargeDay: DEC });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(call({ chargeDay: DEC }).invoiceId, r.invoiceId);
  assert.deepEqual(o.charge(r.invoiceId), [[333, 999, DEC]]);
});

test('two shares of two rates: each is billed on its day by naming its quantity', () => {
  for (const way of ['credited', 'cancelled']) {
    const o = world(EACH);
    o.ship(3);
    const a = o.bill();
    o.to(JAN);
    o.ship(6);
    const b = o.bill();
    if (way === 'credited') for (const id of [b, a]) o.free(id, [{ position: 2 }]);
    else { o.cancel(b); o.cancel(a); }
    if (way === 'cancelled') {
      // Everything is free: goods of two rates on one invoice, each takes its share, as on the two before.
      const again = o.bill();
      assert.deepEqual([o.charge(again), o.tax(again)], [[[333, 999, DEC], [667, 2001, JAN]], 1155 + 77 + 2430 + 162], way);
      continue;
    }
    const part = (quantityMilli, day) => o.charge(o.bill([{ soLineId: o.ids[1], quantityMilli }], day));
    assert.deepEqual([part(333, DEC), part(667, JAN)], [[[333, 999, DEC]], [[667, 2001, JAN]]], way);
  }
});

test('beside goods of another rate the open share is asked for, and is a line of its own', () => {
  const o = world(EACH);
  o.ship(3);
  const a = o.bill();
  o.to(JAN);
  o.free(a, [{ position: 2 }]);
  o.ship(6);
  assert.deepEqual(asked(o.draft()), [DEC, JAN]);
  const b = o.bill(undefined, DEC);
  assert.deepEqual([o.charge(b), o.tax(b)], [[[333, 999, DEC], [667, 2001, JAN]], 2669]);
  // Of one rate there is nothing to ask: it goes with the goods of the invoice.
  const same = world({ ...EACH, start: JAN });
  same.ship(3);
  const c = same.bill();
  same.to(FEB);
  same.free(c, [{ position: 2 }]);
  same.ship(6);
  assert.deepEqual(same.charge(same.bill()), [[1000, 3000, FEB]]);
});

test('a charge left off and billed later is asked for too, on every setting', () => {
  // Critic round 5, 4: the share of January got the day of December.
  const each = world(EACH);
  each.ship(3);
  each.bill();
  each.to(JAN);
  each.ship(6);
  const { invoiceId } = each.draft();
  each.keep(invoiceId, [1]);
  assert.equal(each.issue(invoiceId, { overrideReason: 'Versand folgt' }).ok, true);
  assert.deepEqual(asked(each.draft([{ soLineId: each.ids[1] }])), [DEC, JAN]);
  const e = each.bill([{ soLineId: each.ids[1] }], JAN);
  assert.deepEqual([each.charge(e), each.tax(e)], [[[667, 2001, JAN]], 162]);

  const first = world();
  first.ship(4);
  const d = first.draft().invoiceId;
  first.keep(d, [1]);
  assert.equal(first.issue(d, { overrideReason: 'Versand folgt' }).ok, true);
  first.to(JAN);
  first.ship(5);
  assert.deepEqual(asked(first.draft()), [DEC, JAN]);
  assert.deepEqual(first.charge(first.bill(undefined, JAN)), [[1000, 3000, JAN]]);
});

test('a share that stated no day is not put on the first delivery day without a word', () => {
  // Critic round 5, 1: a service billed first, then the goods, then the charge of the first invoice comes free.
  const o = world({ extra: [MONTAGE] });
  o.ship(9);
  o.to(FEB);
  const a = o.bill([{ soLineId: o.ids[1] }]);
  o.bill();
  o.free(a, [{ position: 2 }]);
  assert.deepEqual(asked(o.draft()), [DEC, null]);
  const c = o.bill(undefined, null);
  assert.deepEqual([o.charge(c), o.tax(c)], [[[1000, 3000, null]], 243]);
  // Billed ahead and delivered since: the goods left on one day, and that is it.
  const ahead = world({ settings: { invoicing_policy: 'ordered' }, start: JAN });
  const b = ahead.bill();
  ahead.to(FEB);
  assert.deepEqual(ahead.charge(b), [[1000, 3000, null]]);
  ahead.ship(9);
  ahead.free(b, [{ position: 2 }]);
  assert.deepEqual(ahead.charge(ahead.bill()), [[1000, 3000, FEB]]);
});

test('a used-up share does not hide the day of another', () => {
  // Critic round 5, 2.
  const o = world(EACH);
  o.ship(3);
  o.bill();
  o.to(JAN);
  o.ship(3);
  const b = o.bill();
  o.to(FEB);
  const note = o.ship(3);
  o.free(o.bill());
  o.reverse(note);
  o.to('2024-03-20');
  o.ship(3);
  assert.deepEqual(o.charge(o.bill()), [[333, 999, '2024-03-20']]);
  o.free(b, [{ position: 2 }]);
  assert.deepEqual(asked(o.draft()), [DEC, JAN, '2024-03-20']);
  const e = o.bill(undefined, JAN);
  assert.deepEqual([o.charge(e), o.tax(e)], [[[334, 1002, JAN]], 81]);
});

test('a draft whose charge states a day no goods left on any more is not issued without a word', () => {
  // Critic round 5, 3.
  const o = world();
  const first = o.ship(3);
  const a = o.bill();
  o.to(JAN);
  o.ship(3);
  o.bill();
  o.free(a);
  const { invoiceId } = o.draft([{ soLineId: o.ids[1] }], DEC);
  assert.deepEqual(o.charge(invoiceId), [[1000, 3000, DEC]]);
  o.reverse(first);
  const r = o.issue(invoiceId);
  assert.deepEqual([r.error, r.deviations?.map((d) => d.field)], ['order_line_differs', ['deliveryNote']]);
  // Another delivery of the same day is enough.
  o.ship(1, { shippedOn: DEC });
  assert.equal(o.issue(invoiceId).ok, true);
  // Corrected by hand it speaks for itself.
  const h = world();
  const note = h.ship(3);
  const x = h.bill();
  h.to(JAN);
  h.ship(3);
  h.bill();
  h.free(x);
  const draft = h.draft([{ soLineId: h.ids[1] }], DEC).invoiceId;
  h.reverse(note);
  const lines = h.w.must('get_document', { documentId: draft }).lines.map(full);
  h.w.must('update_document', { documentId: draft, patch: { lines: [{ ...lines[0], supplyDate: JAN }] }, idempotencyKey: h.w.key('u') });
  assert.equal(h.issue(draft).ok, true);
});

test('a credit note cancelled after its goods were drafted again: the draft states a Lieferschein another invoice holds', () => {
  const o = world();
  o.ship(3);
  const a = o.bill();
  o.to(JAN);
  o.ship(3);
  const cn = o.w.must('create_credit_note', { fromInvoiceId: a, orderEffect: 'bill_again', mode: 'partial', lines: [{ position: 1 }], idempotencyKey: o.w.key('cn') }).document.id;
  o.w.must('issue_credit_note', { creditNoteId: cn, idempotencyKey: o.w.key('ci') });
  const { invoiceId } = o.draft([{ soLineId: o.ids[0], quantityMilli: 3000 }]);
  o.cancel(cn);
  const r = o.issue(invoiceId);
  assert.deepEqual([r.error, r.deviations?.map((d) => d.field)], ['order_line_differs', ['deliveryNote']]);
});

test('a line cut in two by its days keeps the amount of the whole to the Rappen', () => {
  // 5 Rappen in halves: each half alone would round up to 3.
  const o = world({ ...EACH, charge: { ...VERSAND, unitPriceMinor: 5 } });
  o.ship(4);
  const a = o.bill();
  o.to(JAN);
  o.free(a, [{ position: 2 }]);
  o.ship(5);
  const lines = o.charge(o.bill(undefined, DEC));
  assert.deepEqual([lines.map((l) => [l[0], l[2]]), lines.reduce((n, l) => n + l[1], 0)], [[[444, DEC], [556, JAN]], 5]);
});

test('a longer line whose amount no price gives is cut once more', () => {
  // Three parcels at 3.33 over two halves: 9.99 is 5.00 and 4.99, and no price of 1.5 pieces gives 4.99.
  const cut = chargeByDay({ line: { unit_price_rappen: 333 }, qty: 3000, taxCode: 'UST81' }, [{ qty: 1500, supplyDate: JAN }, { qty: 1500, supplyDate: DEC }]);
  assert.deepEqual(cut.map((c) => [c.qty, c.supplyDate]), [[1500, JAN], [500, DEC], [1000, DEC]]);
  assert.equal(cut.reduce((n, c) => n + Math.round((c.qty * (c.unitPriceMinor ?? 333)) / 1000), 0), 999);
  const o = world({ ...EACH, extra: [MONTAGE], charge: { ...VERSAND, quantityMilli: 3000, unitPriceMinor: 333 } });
  o.ship(9);
  const a = o.bill([{ soLineId: o.ids[0] }]);
  o.to(JAN);
  o.free(a, [{ position: 2 }]);
  const lines = o.charge(o.bill(undefined, DEC));
  const total = (day) => lines.filter((l) => l[2] === day).reduce((n, l) => n + l[0], 0);
  assert.deepEqual([total(DEC), total(null), lines.reduce((n, l) => n + l[1], 0)], [1500, 1500, 999], JSON.stringify(lines));
});

test('a charge over two VAT codes: a draft that bills one of them is judged whole', () => {
  const two = { ...EACH, extra: [{ ...MONTAGE, taxCode: 'UST26' }], start: JAN };
  const parts = (o, id) => invoiceLines(o.w, id).filter((l) => l.description === 'Versand').map((l) => [l.tax_code, l.quantity_milli]);
  const late = world(two);
  late.ship(4);
  const a = late.bill();
  assert.deepEqual(parts(late, a), [['UST26', 500], ['UST81', 222]]);
  late.ship(5);
  const draft = late.draft().invoiceId;
  late.free(a, [{ position: invoiceLines(late.w, a).find((l) => l.description === 'Versand' && l.tax_code === 'UST26').position }]);
  // The split over the codes is another one now: said, and issued with a reason.
  const r = late.issue(draft);
  assert.deepEqual([r.error, r.deviations.map((d) => [d.field, d.invoice])], ['order_line_differs', [['quantityMilli', 278], ['quantityMilli', 0]]]);
  assert.equal(late.issue(draft, { overrideReason: 'Entwurf von vorher' }).ok, true);
  // Only the Montage carries UST26, and it has no day of its own: nothing to ask, and no delivery day is put on it.
  const rest = late.bill();
  assert.deepEqual([parts(late, rest), late.charge(rest)], [[['UST26', 500]], [[500, 1500, null]]]);
});

test('of one freed line a draft made smaller leaves the rest free', () => {
  const o = world(EACH);
  o.ship(9);
  o.free(o.bill(), [{ position: 2 }]);
  const { invoiceId } = o.draft();
  const [line] = o.w.must('get_document', { documentId: invoiceId }).lines.map(full);
  o.w.must('update_document', { documentId: invoiceId, patch: { lines: [{ ...line, quantityMilli: 300 }] }, idempotencyKey: o.w.key('u') });
  assert.equal(o.issue(invoiceId, { overrideReason: 'Teil' }).ok, true);
  assert.deepEqual(o.charge(o.bill()), [[700, 2100, DEC]]);
});

test('a charge a person left off with a reason is not offered by itself, only when it is named', () => {
  const o = world();
  o.ship(9);
  const { invoiceId } = o.draft();
  o.keep(invoiceId, [1]);
  assert.equal(o.issue(invoiceId).error, 'order_line_differs');
  assert.equal(o.issue(invoiceId, { overrideReason: 'Versand geschenkt' }).ok, true);
  assert.equal(o.draft().error, 'nothing_to_invoice');
  assert.deepEqual(o.charge(o.bill([{ soLineId: o.ids[1] }])), [[1000, 3000, DEC]]);
});

test('free again and left off once more: from then on only when it is named', () => {
  const o = world();
  o.ship(4);
  const a = o.bill();
  o.free(a, [{ position: 2 }]);
  o.ship(5);
  const { invoiceId } = o.draft();
  o.keep(invoiceId, [1]);
  assert.equal(o.issue(invoiceId, { overrideReason: 'Versand geschenkt' }).ok, true);
  assert.equal(o.draft().error, 'nothing_to_invoice');
  assert.deepEqual(o.charge(o.bill([{ soLineId: o.ids[1] }])), [[1000, 3000, DEC]]);
  // A draft with it that never went out and was cancelled is no invoice it came free from.
  const p = world();
  p.ship(9);
  p.cancel(p.draft().invoiceId);
  const d = p.draft().invoiceId;
  p.keep(d, [1]);
  assert.equal(p.issue(d, { overrideReason: 'Versand geschenkt' }).ok, true);
  assert.equal(p.draft().error, 'nothing_to_invoice');
});

test('a missing charge needs a reason, unless it came free after the draft was made', () => {
  const after = world();
  after.ship(4);
  after.free(after.bill());
  const late = after.draft().invoiceId;
  after.keep(late, [1]);
  assert.equal(after.issue(late).error, 'order_line_differs', 'freed before this draft: it was on it and was taken out');

  for (const way of ['credited', 'cancelled']) {
    const before = world();
    before.ship(4);
    const a = before.bill();
    before.ship(5);
    const draft = before.draft().invoiceId;
    if (way === 'credited') before.free(a, [{ position: 2 }]); else before.cancel(a);
    const r = before.issue(draft);
    assert.equal(r.ok, true, `${way}: ${JSON.stringify(r)}`);
    assert.equal(before.charge(before.bill()).reduce((n, l) => n + l[0], 0), 1000);
  }
});

test('a day said where nothing is asked is refused, never dropped', () => {
  const o = world({ extra: [MONTAGE] });
  o.ship(4);
  o.to(JAN);
  o.ship(5);
  // The charge goes with the goods of this invoice, their first day.
  const r = o.draft(undefined, JAN);
  assert.deepEqual([r.error, r.field], ['invalid_input', 'chargeDay']);
  assert.equal(o.draft(undefined, DEC).ok, true);
  const none = world({ charge: MONTAGE });
  none.ship(9);
  assert.deepEqual([none.draft(undefined, DEC).error, none.draft().ok], ['invalid_input', true]);
});

test('two VAT codes: the share of each states a day its own goods left, and each is said for itself', () => {
  const o = world({ ...EACH, extra: [{ ...MONTAGE, taxCode: 'UST26', supplyDate: undefined }] });
  const w = o.w;
  const s = stockItem(w, 0, 'Buch');
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 90, reason: 'receipt', unitCostMinor: 2000, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
  const id = confirmedOrder(w, [{ itemId: o.w.store.db.prepare('SELECT item_id FROM so_line WHERE id = ?').pluck().get(o.ids[0]), quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' }, { itemId: s.itemId, quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST26' }, VERSAND]);
  const [reg, buch] = lineRows(w, id);
  const ship = (line, at, units) => deliver(w, id, at, [{ soLineId: line.id, quantityMilli: units * 1000 }]);
  const draft = (more = {}) => w.run('sales_order_invoice', { salesOrderId: id, ...more, idempotencyKey: w.key('b') });
  const issued = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), assert.equal(o.issue(r.invoiceId).ok, true), r.invoiceId);
  const parts = (invoiceId) => invoiceLines(w, invoiceId).filter((l) => l.description === 'Versand').map((l) => [l.tax_code, l.line_total_minor, l.supply_date]);
  // The books leave in December too, one shelf in January: UST81 has two days, UST26 one.
  ship(reg, o.locationId, 2);
  ship(buch, s.locationId, 4);
  const a = issued(draft());
  o.to(JAN);
  ship(reg, o.locationId, 2);
  const b = issued(draft());
  assert.deepEqual([parts(a), parts(b)], [[['UST26', 1500, DEC], ['UST81', 750, DEC]], [['UST81', 750, JAN]]]);
  o.free(a, invoiceLines(w, a).flatMap((l, i) => (l.description === 'Versand' ? [{ position: i + 1 }] : [])));
  const r = draft();
  assert.deepEqual([asked(r), r.charges.map((c) => [c.taxCode, c.quantityMilli]), r.choices.map((c) => c.taxCodes)], [[DEC, JAN], [['UST81', 250]], [['UST26', 'UST81'], ['UST81']]]);
  for (const chargeDay of [{ UST26: JAN, UST81: DEC }, { UST77: DEC }, {}, [DEC], { UST81: 5 }, 5]) assert.deepEqual([draft({ chargeDay }).error, draft({ chargeDay }).field], ['invalid_input', 'chargeDay'], JSON.stringify(chargeDay));
  assert.deepEqual(parts(issued(draft({ chargeDay: { UST26: DEC, UST81: DEC } }))), [['UST26', 1500, DEC], ['UST81', 750, DEC]]);
});

test('a line without a day is judged on the day the order states for the whole document', () => {
  const o = world({ settings: { shipping_billed_on: 'each_invoice' }, extra: [MONTAGE] });
  o.w.store.db.prepare('UPDATE sales_order SET supply_date = ? WHERE id = ?').run('2023-12-15', o.orderId);
  o.to(JAN);
  o.ship(9);
  const id = o.bill();
  // The Montage is of December by the document, the goods of January: each takes its share at its own rate.
  assert.deepEqual([o.charge(id), o.tax(id)], [[[500, 1500, null], [500, 1500, JAN]], 7348]);
  o.free(id, invoiceLines(o.w, id).flatMap((l, i) => (l.description === 'Versand' ? [{ position: i + 1 }] : [])));
  const r = o.draft();
  assert.deepEqual([asked(r), r.choices.map((c) => c.otherVatRate)], [[JAN, null], [true, false]]);
});

test('a draft from before a change of the rate: the charge keeps the rate of its delivery, or the issue says so', () => {
  const o = world({ extra: [MONTAGE] });
  o.ship(9);
  const a = o.bill([{ soLineId: o.ids[0] }]);
  o.to('2023-12-28');
  o.free(a, [{ position: 2 }]);
  const b = o.draft().invoiceId;
  o.to('2024-01-05');
  assert.equal(o.issue(b).ok, true);
  assert.deepEqual([o.charge(b), o.tax(b)], [[[1000, 3000, DEC]], 3876]);
  const ahead = world({ settings: { ...EACH.settings, invoicing_policy: 'ordered' }, start: '2023-12-28' });
  ahead.ship(4);
  const draft = ahead.draft().invoiceId;
  ahead.to('2024-01-05');
  const r = ahead.issue(draft);
  assert.deepEqual([r.error, r.deviations.map((d) => d.field)], ['order_line_differs', ['chargeAllocation']]);
  ahead.cancel(draft);
  assert.deepEqual(ahead.charge(ahead.bill()), [[556, 1668, null], [444, 1332, '2023-12-28']]);
});

test('the order line\'s own stated day is a choice, and a rounding is no goods billed ahead', () => {
  const o = world({ ...EACH, extra: [{ ...MONTAGE, supplyDate: '2023-12-10' }] });
  const a = o.bill();
  o.to(JAN);
  o.ship(9);
  o.bill();
  o.free(a, [{ position: 2 }]);
  assert.deepEqual(asked(o.draft()), ['2023-12-10', JAN]);
});

test('deliver and invoice in one act asks too, and takes the delivery back until it is said', () => {
  const o = world(EACH);
  o.w.must('settings_set', { key: 'sales_orders.deliver_and_invoice', value: 'on', idempotencyKey: o.w.key('set') });
  o.ship(3);
  o.free(o.bill(), [{ position: 2 }]);
  o.to(JAN);
  const note = o.w.must('delivery_note_create', { salesOrderId: o.orderId, locationId: o.locationId, lines: [{ soLineId: o.ids[0], quantityMilli: 6000 }], idempotencyKey: o.w.key('n') }).deliveryNote.id;
  const issue = (more) => o.w.run('delivery_note_issue', { deliveryNoteId: note, ...more, idempotencyKey: o.w.key('ni') });
  assert.deepEqual(asked(issue({ invoice: true })), [DEC, JAN]);
  assert.equal(o.w.store.db.prepare('SELECT status FROM delivery_note WHERE id = ?').get(note).status, 'draft');
  assert.deepEqual([issue({ chargeDay: DEC }).error, issue({ chargeDay: DEC }).field], ['invalid_input', 'chargeDay']);
  const r = issue({ invoice: true, chargeDay: DEC });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(o.charge(r.invoiceId), [[333, 999, DEC], [667, 2001, JAN]]);
});

test('another company with the same numbers changes no answer, and cannot ask for this order', () => {
  const o = world(EACH);
  const other = book({ store: o.w.store, ids: o.w.ids, name: 'Andere AG' });
  o.ship(9);
  o.free(o.bill(), [{ position: 2 }]);
  assert.equal(other.run('sales_order_invoice', { salesOrderId: o.orderId, chargeDay: DEC, idempotencyKey: 'x' }).error, 'not_found');
  assert.deepEqual(o.charge(o.bill()), [[1000, 3000, DEC]]);
});

/** Two boxes of twelve and shipping; an invoice of single pieces leaves thirds of a box. */
function boxes(mode) {
  const o = world({ settings: { shipping_billed_on: mode } });
  const { w } = o;
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('set') });
  const s = stockItem(w, 0, 'Wasser');
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'box', num: 12, den: 1, idempotencyKey: w.key('un') });
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 90, reason: 'receipt', unitCostMinor: 50, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
  const { salesOrder } = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: s.itemId, description: 'Wasser', taxCode: 'UST81', unit: 'box', unitNum: 12, unitDen: 1, unitPriceMinor: 1200, quantityMilli: 2000 }, VERSAND], idempotencyKey: w.key('so') });
  w.must('sales_order_confirm', { salesOrderId: salesOrder.id, idempotencyKey: w.key('ok') });
  const [box] = lineRows(w, salesOrder.id).map((l) => l.id);
  return {
    ...o,
    ship: () => {
      const n = w.must('delivery_note_create', { salesOrderId: salesOrder.id, locationId: s.locationId, lines: [{ soLineId: box, quantityMilli: 1000 }], idempotencyKey: w.key('n') }).deliveryNote.id;
      w.must('delivery_note_issue', { deliveryNoteId: n, idempotencyKey: w.key('ni') });
    },
    draft: (chargeDay) => w.run('sales_order_invoice', { salesOrderId: salesOrder.id, ...(chargeDay ? { chargeDay } : {}), idempotencyKey: w.key('b') }),
    goods: (id) => invoiceLines(w, id).filter((l) => l.description === 'Wasser').map((l) => [l.quantity_milli, l.line_total_minor, l.supply_date]),
  };
}

for (const mode of ['first_invoice', 'each_invoice']) {
  for (const way of ['credited', 'cancelled']) {
    test(`pieces of a box, ${mode}, ${way}: a fresh draft is issued as it is and no thousandth stands on a line of its own`, () => {
      const o = boxes(mode);
      o.ship();
      const a = o.draft().invoiceId;
      const lines = o.w.must('get_document', { documentId: a }).lines.map(full);
      lines[0] = { ...lines[0], unit: 'piece', unitNum: undefined, unitDen: undefined, unitPriceMinor: 100, quantityMilli: 7000 };
      o.w.must('update_document', { documentId: a, patch: { lines }, idempotencyKey: o.w.key('u') });
      assert.equal(o.issue(a, { overrideReason: 'Sieben Stück' }).ok, true);
      o.to(JAN);
      o.ship();
      const b = o.draft().invoiceId;
      assert.equal(o.issue(b).ok, true);
      if (way === 'credited') o.free(a); else o.cancel(a);
      assert.deepEqual(asked(o.draft()), [DEC, JAN]);
      const c = o.draft(DEC);
      assert.equal(c.ok, true, JSON.stringify(c));
      assert.equal(o.goods(c.invoiceId).length, 1, JSON.stringify(o.goods(c.invoiceId)));
      const r = o.issue(c.invoiceId);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal([...o.goods(b), ...o.goods(c.invoiceId)].reduce((n, l) => n + l[1], 0), 2400);
      assert.equal(o.draft().error, 'nothing_to_invoice');
    });
  }
}

test('a book of random acts: a charge is billed once, on a day goods left, and asked for exactly when there are several', () => {
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  let questions = 0;
  for (let round = 0; round < 16; round += 1) {
    const o = world(random(2) === 0 ? EACH : {});
    const live = [];
    const days = [];
    let left = 9;
    const billOne = () => {
      let r = o.draft();
      if (r.error === 'nothing_to_invoice') return;
      if (!r.ok) {
        questions += 1;
        const choices = asked(r);
        assert.deepEqual(choices, [...new Set(days)], `round ${round}`);
        r = o.draft(undefined, choices[random(choices.length)]);
      }
      const i = o.issue(r.invoiceId);
      assert.equal(i.ok, true, JSON.stringify(i));
      live.push(r.invoiceId);
    };
    for (const day of [DEC, JAN, FEB]) {
      o.to(day);
      const units = day === FEB ? left : 1 + random(3);
      left -= units;
      o.ship(units);
      days.push(day);
      if (random(3) > 0) billOne();
      if (live.length > 0 && random(2) === 0) {
        const id = live.splice(random(live.length), 1)[0];
        const positions = invoiceLines(o.w, id).filter((l) => l.description === 'Versand').map((l) => ({ position: l.position }));
        if (positions.length > 0) o.free(id, positions);
      }
    }
    billOne();
    const rows = o.w.store.db
      .prepare(`SELECT l.qty, dl.supply_date AS day, CASE WHEN d.type = 'credit_note' THEN -ABS(dl.line_total_minor) ELSE dl.line_total_minor END AS amount
                  FROM so_line_invoice l JOIN document_line dl ON dl.id = l.invoice_line_id JOIN document d ON d.id = l.invoice_id WHERE l.so_line_id = ? AND d.status <> 'cancelled'`)
      .all(o.ids[1]);
    assert.deepEqual([rows.reduce((n, r) => n + r.qty, 0), rows.reduce((n, r) => n + r.amount, 0)], [1000, 3000], `round ${round}`);
    for (const r of rows) assert.ok(days.includes(r.day), `round ${round}: ${r.day}`);
    assert.equal(orderOf(o.w, o.orderId).salesOrder.status, 'invoiced');
  }
  assert.ok(questions > 3, String(questions));
});

// --- critic round 7 -----------------------------------------------------------------------------

const MONTAGE_JAN = { description: 'Montage', quantityMilli: 1000, unitPriceMinor: 45000, taxCode: 'UST81', supplyDate: '2024-01-20' };
const BUCH = { description: 'Fachbuch', quantityMilli: 9000, unitPriceMinor: 5000, taxCode: 'UST26' };

test('the whole charge at the normal rate and a share per invoice: an order with two rates is refused by name, one with one rate is not', () => {
  const both = { shipping_billed_on: 'each_invoice', shipping_vat_split: 'normal_rate' };
  const o = world({ settings: both, extra: [BUCH] });
  o.ship(4);
  const count = () => ['document', 'so_line_invoice', 'audit_log'].map((t) => o.w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const before = count();
  const r = o.draft();
  assert.deepEqual([r.error, r.settings, r.taxCodes], ['shipping_rules_conflict', { 'sales_orders.shipping_billed_on': 'each_invoice', 'sales_orders.shipping_vat_split': 'normal_rate' }, ['UST26', 'UST81']]);
  assert.deepEqual(count(), before);
  // Either setting alone is a rule: the same order is billed.
  o.w.must('settings_set', { key: 'sales_orders.shipping_vat_split', value: 'order_goods_ratio', idempotencyKey: o.w.key('set') });
  assert.equal(o.draft().ok, true);
  const one = world({ settings: both });
  one.ship(4);
  assert.deepEqual(one.charge(one.bill()), [[444, 1332, DEC]]);
  // Nor is an order refused whose charge was billed before the two settings met.
  const done = world({ settings: { shipping_billed_on: 'first_invoice', shipping_vat_split: 'normal_rate' }, extra: [{ ...BUCH, supplyDate: DEC }] });
  done.ship(4);
  done.bill();
  done.w.must('settings_set', { key: 'sales_orders.shipping_billed_on', value: 'each_invoice', idempotencyKey: done.w.key('set') });
  done.ship(3);
  assert.deepEqual(done.charge(done.bill()), []);
});

test('a share the call names before goods of its code are billed has no day, and nobody is asked a question without an answer', () => {
  const o = world({ ...EACH, extra: [BUCH] });
  o.ship(4);
  o.bill([{ soLineId: o.ids[0] }]);
  const r = o.draft([{ soLineId: o.ids[2], quantityMilli: 100 }]);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(invoiceLines(o.w, r.invoiceId).map((l) => [l.tax_code, l.supply_date]).sort(), [['UST26', null], ['UST81', DEC]]);
});

test('a draft issued after the rate changed: where its undated goods now stand with others, it is written again', () => {
  const o = world({ settings: { shipping_billed_on: 'each_invoice', invoicing_policy: 'ordered' }, extra: [MONTAGE_JAN], start: '2023-12-28' });
  o.ship(4);
  const d = o.draft();
  assert.equal(d.ok, true, JSON.stringify(d));
  o.to('2024-01-05');
  const r = o.issue(d.invoiceId);
  assert.deepEqual([r.error, r.deviations?.map((x) => x.field)], ['order_line_differs', ['chargeAllocation']]);
  o.cancel(d.invoiceId);
  assert.equal(o.issue(o.draft().invoiceId).ok, true);

  // The whole charge once, or a day on the document: nothing moved, so nothing is asked.
  const said = world({ settings: { shipping_billed_on: 'each_invoice', invoicing_policy: 'ordered' }, extra: [MONTAGE_JAN], start: '2023-12-28' });
  said.w.store.db.prepare('UPDATE sales_order SET supply_date = ? WHERE id = ?').run('2023-12-15', said.orderId);
  said.ship(4);
  const s = said.draft();
  said.to('2024-01-05');
  assert.equal(said.issue(s.invoiceId).ok, true);
  // Two rates when it was drafted, one now.
  const one = world({ settings: { shipping_billed_on: 'each_invoice', invoicing_policy: 'ordered' }, extra: [MONTAGE_JAN], start: '2023-12-28' });
  const n = one.draft();
  one.to('2024-01-05');
  assert.equal(one.issue(n.invoiceId).ok, true);
  const once = world({ settings: { invoicing_policy: 'ordered' }, extra: [MONTAGE_JAN], start: '2023-12-28' });
  once.ship(4);
  const e = once.draft();
  once.to('2024-01-05');
  assert.equal(once.issue(e.invoiceId).ok, true);
});

test('a day said for one code never passes as the day of another', () => {
  const o = world({ ...EACH, extra: [{ ...BUCH, supplyDate: JAN }] });
  o.ship(3);
  const a = o.bill([{ soLineId: o.ids[0] }]);
  o.to(JAN);
  o.ship(3);
  const b = o.bill([{ soLineId: o.ids[0] }]);
  o.to(FEB);
  o.ship(3);
  o.free(a, [{ position: 2 }]);
  o.free(b, [{ position: 2 }]);
  const r = o.draft(undefined, { UST26: DEC });
  assert.deepEqual([r.error, r.field], ['invalid_input', 'chargeDay'], JSON.stringify(r));
});

/** Boxes of `size` pieces at 2.50, `shipped` whole boxes on each day; an invoice of thousandths can be turned into pieces. */
function pallets(size, shipped, extra = []) {
  let now = '2023-12-05T10:00:00.000Z';
  const w = book({ at: now });
  w.ctx.clock = { now: () => now };
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('set') });
  const s = stockItem(w, 0, 'Quellwasser');
  w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
  w.must('item_unit_set', { itemId: s.itemId, unit: 'box', num: size, den: 1, idempotencyKey: w.key('un') });
  w.must('stock_move', { itemId: s.itemId, locationId: s.locationId, qty: 90000, reason: 'receipt', unitCostMinor: 50, movedAt: '2023-11-01', idempotencyKey: w.key('in') });
  const quantityMilli = shipped.reduce((n, [, q]) => n + q * 1000, 0);
  const id = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: s.itemId, description: 'Quellwasser', taxCode: 'UST81', unit: 'box', unitNum: size, unitDen: 1, unitPriceMinor: size * 250, quantityMilli }, ...extra], idempotencyKey: w.key('so') }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: w.key('ok') });
  const box = lineRows(w, id)[0].id;
  for (const [day, q] of shipped) {
    now = `${day}T10:00:00.000Z`;
    deliver(w, id, s.locationId, [{ soLineId: box, quantityMilli: q * 1000 }]);
  }
  const draft = (milli) => w.must('sales_order_invoice', { salesOrderId: id, ...(milli === undefined ? {} : { lines: [{ soLineId: box, quantityMilli: milli }] }), idempotencyKey: w.key('b') }).invoiceId;
  const issue = (invoiceId, more = {}) => {
    const r = w.run('issue_invoice', { invoiceId, ...more, idempotencyKey: w.key('i') });
    assert.equal(r.ok, true, JSON.stringify(r));
    return invoiceId;
  };
  return {
    draft,
    issue,
    bill: (milli) => issue(draft(milli)),
    /** Bills so many pieces on a draft of its own. */
    billPieces: (n, milli) => {
      const a = draft(milli);
      const line = w.must('get_document', { documentId: a }).lines.map(full)[0];
      w.must('update_document', { documentId: a, patch: { lines: [{ ...line, unit: 'piece', unitNum: undefined, unitDen: undefined, unitPriceMinor: 250, quantityMilli: n * 1000 }] }, idempotencyKey: w.key('u') });
      return issue(a, { overrideReason: 'Stück' });
    },
    credit: (fromInvoiceId, lines) => {
      const cn = w.must('create_credit_note', { fromInvoiceId, orderEffect: 'bill_again', ...(lines ? { mode: 'partial', lines } : {}), idempotencyKey: w.key('cn') });
      w.must('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: w.key('ci') });
      return cn.document.id;
    },
    undoCredit: (documentId) => w.must('transition_document', { documentId, to: 'cancelled', idempotencyKey: w.key('cx') }),
    tryIssue: (invoiceId) => w.run('issue_invoice', { invoiceId, idempotencyKey: w.key('i') }),
    pieces: (documentId) => invoiceLines(w, documentId).reduce((n, l) => n + Math.round((l.quantity_milli * (l.unit === 'box' ? size : 1)) / 1000), 0),
    lines: (documentId) => invoiceLines(w, documentId).map((l) => [l.quantity_milli, l.supply_date]),
  };
}

for (const [size, first] of [[2400, 3969], [2400, 4001], [2400, 1201], [1000, 1501], [144, 100], [12, 7]]) {
  test(`a pallet of ${size}, billed by the piece, credited and billed again as it was: the fresh draft is issued`, () => {
    const o = pallets(size, [['2024-03-01', 2], ['2024-03-05', 1]]);
    const a = o.billPieces(first);
    const b = o.bill();
    assert.equal(o.pieces(a) + o.pieces(b), 3 * size);
    o.credit(a);
    const again = o.bill();
    assert.equal(o.pieces(again), first);
    assert.deepEqual([...new Set(o.lines(again).map((l) => l[1]))], ['2024-03-01']);
  });
}

test('less than a piece that came free states the day of the goods it was cut from', () => {
  const o = pallets(144, [['2023-12-05', 1], ['2023-12-20', 1]]);
  const a = o.bill(250);
  o.bill(1750);
  o.credit(a, [{ position: 1, quantityMilli: 1 }]);
  assert.deepEqual(o.lines(o.bill()), [[1, '2023-12-05']]);
});

test('many small credits by the piece on a pallet: what they free is billed and issued, with the day it left', () => {
  const o = pallets(2400, [['2023-12-05', 2]]);
  const a = o.billPieces(4800);
  // 11 pieces are 4.58 thousandths of a pallet.
  for (let i = 0; i < 8; i += 1) o.credit(a, [{ position: 1, quantityMilli: 11_000 }]);
  const b = o.draft();
  assert.deepEqual([o.pieces(b), [...new Set(o.lines(b).map((l) => l[1]))]], [88, ['2023-12-05']]);
  o.issue(b);
});

test('what roundings of a pallet leave when its delivery is spoken for states the day of the last delivery, never none', () => {
  const o = pallets(2400, [['2023-12-05', 2]]);
  const a = o.billPieces(4800);
  for (let i = 0; i < 4; i += 1) o.credit(a, [{ position: 1, quantityMilli: 5000 }]);
  o.bill(8);
  assert.deepEqual(o.lines(o.draft()), [[800, '2023-12-05']]);
});

test('thousandths of a large pallet that came free state the day of the goods they were freed from, not of the last delivery', () => {
  const o = pallets(20000, [['2023-12-05', 1], ['2024-01-15', 1]]);
  const a = o.bill(1000);
  o.bill(1000);
  o.credit(a, [{ position: 1, quantityMilli: 4 }]);
  o.billPieces(1);
  assert.deepEqual([...new Set(o.lines(o.draft()).map((l) => l[1]))], ['2023-12-05']);
});

test('goods drafted again after a credit note that is then taken back: a few thousandths too many are refused, whatever the pallet', () => {
  const o = pallets(2400, [['2023-12-05', 2], ['2023-12-20', 1]]);
  const a = o.bill(2000);
  const cn = o.credit(a, [{ position: 1, quantityMilli: 4 }]);
  const again = o.draft(4);
  o.undoCredit(cn);
  const r = o.tryIssue(again);
  assert.deepEqual([r.error, r.deviations?.map((d) => d.field)], ['order_line_differs', ['deliveryNote']], JSON.stringify(r));
});

test('billed once, the whole charge went with the first goods: every code can state every day goods left', () => {
  const o = world({ extra: [{ ...BUCH, supplyDate: JAN }] });
  o.ship(9);
  const a = o.bill([{ soLineId: o.ids[0] }]);
  o.to(JAN);
  o.bill();
  o.free(a, invoiceLines(o.w, a).filter((l) => l.description === 'Versand').map((l) => ({ position: l.position })));
  const r = o.draft();
  assert.deepEqual(asked(r), [DEC, JAN]);
  assert.deepEqual(r.choices.map((c) => c.taxCodes), [['UST26', 'UST81'], ['UST26', 'UST81']]);
});

test('beside goods of its own code the open share states their day, not the day of other goods', () => {
  const o = world({ ...EACH, extra: [{ ...BUCH, supplyDate: '2024-01-10' }], start: JAN });
  o.ship(4);
  const a = o.bill([{ soLineId: o.ids[0] }]);
  o.to(FEB);
  o.ship(5);
  o.free(a, [{ position: 2 }]);
  const b = o.bill();
  const own = invoiceLines(o.w, b).filter((l) => l.description === 'Versand' && l.tax_code === 'UST81').map((l) => l.supply_date);
  assert.ok(own.includes(FEB), JSON.stringify(own));
});

test('beside goods of another code and another rate the open share is asked for', () => {
  const o = world({ ...EACH, extra: [{ ...BUCH, supplyDate: JAN }] });
  o.ship(4);
  const a = o.bill([{ soLineId: o.ids[0] }]);
  o.to('2023-12-28');
  o.ship(5);
  const b = o.bill([{ soLineId: o.ids[0] }]);
  for (const x of [a, b]) o.free(x, [{ position: 2 }]);
  o.to(JAN);
  assert.deepEqual(asked(o.draft([{ soLineId: o.ids[1] }, { soLineId: o.ids[2] }])), [DEC, '2023-12-28']);
});

test('one day said for all is taken only by the code that can state it; the other keeps its own', () => {
  const o = world({ ...EACH, extra: [{ ...BUCH, supplyDate: '2024-01-10' }] });
  o.ship(4);
  const a = o.bill([{ soLineId: o.ids[0] }]);
  o.to(JAN);
  o.ship(5);
  const b = o.bill([{ soLineId: o.ids[0] }]);
  const c = o.bill([{ soLineId: o.ids[1] }]);
  for (const x of [a, b, c]) o.free(x, [{ position: 2 }]);
  const lines = invoiceLines(o.w, o.bill(undefined, DEC));
  assert.deepEqual(lines.map((l) => [l.tax_code, l.supply_date]).sort(), [['UST26', '2024-01-10'], ['UST81', DEC]]);
});
