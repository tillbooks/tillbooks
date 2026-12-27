// @ts-nocheck
/**
 * D343 (C00 US-C00.37): what a customer owes and has on order, as one figure. Every franc stands in exactly one part:
 * an order moves to the open items the moment its invoice is issued, a credit note that gives goods back moves them
 * back to the order, a draft counts nowhere. What is owed ties to account 1100, read straight from the journal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { stockItem } from './so-w0-support.mjs';
import { codes, world, told, refused } from './customer-standing-support.mjs';

const G = 108100; // CHF 1'000.00 and 8.1 per cent
const parts = (w, contactId) => {
  const e = w.must('contacts_exposure', { contactId });
  assert.equal(e.totalMinor, e.owedMinor + e.parkedMinor + e.deliveredMinor + e.orderedMinor + e.aboveOrderMinor, 'the parts add up');
  assert.equal(e.aboveOrderMinor, 0, 'an ordinary draft is above its order by nothing');
  assert.equal(e.deliveredMinor, e.orders.reduce((n, o) => n + o.deliveredMinor, 0), 'delivered is its documents');
  assert.equal(e.orderedMinor, e.orders.reduce((n, o) => n + o.orderedMinor, 0), 'ordered is its documents');
  assert.equal(e.owedMinor + e.parkedMinor, e.items.reduce((n, i) => n + i.baseOpenMinor, 0), 'owed is its documents');
  assert.equal(e.owedMinor + e.parkedMinor, w.receivables(), 'owed less parked is account 1100, read from the journal');
  assert.equal(e.amounts, 'gross');
  return [e.owedMinor, e.parkedMinor, e.deliveredMinor, e.orderedMinor];
};

test('one order from draft to paid: every franc in one part only', () => {
  const w = world();
  const s = stockItem(w, 20);
  const contactId = w.customer();
  const lines = [{ itemId: s.itemId, quantityMilli: 10000, unitPriceMinor: 10000, taxCode: 'UST81' }];
  const so = w.must('sales_order_create', { contactId, lines, idempotencyKey: 'so' }).salesOrder.id;
  assert.deepEqual(parts(w, contactId), [0, 0, 0, 0], 'a draft order is no order yet');
  w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: 'c' });
  assert.deepEqual(parts(w, contactId), [0, 0, 0, G]);
  const line = w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(so).id;
  const ship = (qty) => {
    const n = w.must('delivery_note_create', { salesOrderId: so, locationId: s.locationId, lines: [{ soLineId: line, qty }], idempotencyKey: w.key('n') }).deliveryNote.id;
    w.must('delivery_note_issue', { deliveryNoteId: n, idempotencyKey: w.key('ni') });
  };
  ship(4000);
  assert.deepEqual(parts(w, contactId), [0, 0, 43240, 64860]);
  const inv = w.must('sales_order_invoice', { salesOrderId: so, idempotencyKey: 'i1' }).invoiceId;
  assert.deepEqual(parts(w, contactId), [0, 0, 43240, 64860], 'a draft invoice moves nothing and counts nothing');
  w.must('issue_invoice', { invoiceId: inv, idempotencyKey: 'ii' });
  assert.deepEqual(parts(w, contactId), [43240, 0, 0, 64860]);
  ship(6000);
  assert.deepEqual(parts(w, contactId), [43240, 0, 64860, 0]);
  w.pay(contactId, 43240, [{ documentId: inv, amountMinor: 43240 }]);
  assert.deepEqual(parts(w, contactId), [0, 0, 64860, 0]);
  const rest = w.must('sales_order_invoice', { salesOrderId: so, idempotencyKey: 'i2' }).invoiceId;
  w.must('issue_invoice', { invoiceId: rest, idempotencyKey: 'ii2' });
  assert.deepEqual(parts(w, contactId), [64860, 0, 0, 0]);
});

test('a credit note that gives the goods back puts them back on the order; one that lowers the price does not', () => {
  const w = world();
  const contactId = w.customer();
  const so = w.must('sales_order_create', { contactId, lines: [w.line(), w.line()], idempotencyKey: 'so' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: 'c' });
  assert.deepEqual(parts(w, contactId), [0, 0, 2 * G, 0], 'work without stock is delivered when it is confirmed');
  const inv = w.must('sales_order_invoice', { salesOrderId: so, idempotencyKey: 'i' }).invoiceId;
  w.must('issue_invoice', { invoiceId: inv, idempotencyKey: 'ii' });
  assert.deepEqual(parts(w, contactId), [2 * G, 0, 0, 0]);
  const credit = (line, key) => {
    const c = w.must('create_credit_note', { fromInvoiceId: inv, mode: 'partial', lines: [line], idempotencyKey: key });
    w.must('issue_credit_note', { creditNoteId: c.document.id, idempotencyKey: `${key}i` });
  };
  credit({ position: 1, quantityMilli: 500 }, 'price');
  assert.deepEqual(parts(w, contactId), [2 * G - 54050, 0, 0, 0], 'cheaper is not undelivered');
  const second = w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ? ORDER BY sort DESC').get(so).id;
  credit({ position: 2, soLineId: second }, 'goods');
  assert.deepEqual(parts(w, contactId), [54050, 0, G, 0], 'the goods are to be billed again');
});

test('parked money lowers the figure and is named', () => {
  const w = world();
  const contactId = w.customer();
  w.invoice(contactId);
  w.pay(contactId, 30000);
  assert.deepEqual(parts(w, contactId), [G, -30000, 0, 0]);
});

test('a rest that is written off is owed no longer, and the limit has the room back', () => {
  const w = world();
  w.set('contacts.limit_notice', 'warn');
  const contactId = w.customer();
  const documentId = w.invoice(contactId);
  w.must('contacts_set_credit_limit', { contactId, limitMinor: G, idempotencyKey: w.key('l') });
  const next = () => codes(w.must('contacts_standing', { contactId, documentType: 'invoice', amountMinor: G }).newDocument);
  w.pay(contactId, G - 500, [{ documentId, amountMinor: G - 500 }]);
  assert.deepEqual([parts(w, contactId)[0], next()], [500, ['customer_over_limit']]);
  const other = w.invoice(contactId);
  w.pay(contactId, G - 500, [{ documentId: other, amountMinor: G - 500, writeOffMinor: 500 }]);
  assert.equal(parts(w, contactId)[0], 500, 'only the first rest is still owed');
});

test('an older order document counts until its invoice is issued', () => {
  const w = world();
  const contactId = w.customer();
  const o = w.must('create_document', w.doc('order', contactId)).document.id;
  assert.deepEqual(parts(w, contactId), [0, 0, 0, 0]);
  w.must('transition_document', { documentId: o, to: 'issued', idempotencyKey: 'c' });
  for (const to of ['sent', 'confirmed']) w.must('transition_document', { documentId: o, to, idempotencyKey: to });
  assert.deepEqual(parts(w, contactId), [0, 0, 0, G]);
  const inv = w.must('convert_document', { documentId: o, toType: 'invoice', idempotencyKey: 'cv' }).document.id;
  assert.deepEqual(parts(w, contactId), [0, 0, 0, G]);
  w.must('issue_invoice', { invoiceId: inv, idempotencyKey: 'ii' });
  assert.deepEqual(parts(w, contactId), [G, 0, 0, 0]);
});

test('a foreign order counts at its own rate, one without at the rate of today; without any it is named and never mixed in', () => {
  const w = world();
  const contactId = w.customer();
  const order = (key) => {
    const id = w.must('sales_order_create', { contactId, currency: 'EUR', lines: [w.line()], idempotencyKey: key }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: id, idempotencyKey: `${key}c` });
    return id;
  };
  const bare = order('a');
  const before = w.must('contacts_exposure', { contactId });
  assert.equal(before.complete, false);
  assert.deepEqual(before.notConverted.map((g) => [g.id, g.currency, g.netMinor, g.reason]), [[bare, 'EUR', 100000, 'no_rate']]);
  assert.equal(before.totalMinor, 0);
  const rate = (value, asOf) => {
    const r = recordExchangeRate(w.ctx, { baseCurrency: 'EUR', rate: value, asOf, source: 'manual', method: 'daily', provenance: 'test fixture', idempotencyKey: `r${asOf}` });
    assert.ok(r.ok, JSON.stringify(r));
  };
  rate('0.95', '2026-07-15');
  const rated = order('b');
  rate('0.9', '2026-07-16');
  const after = w.must('contacts_exposure', { contactId });
  assert.deepEqual(after.orders.map((o) => [o.id, o.currency, o.deliveredGrossMinor, o.deliveredMinor]), [[bare, 'EUR', G, 97290], [rated, 'EUR', G, 102695]]);
  assert.equal(after.totalMinor, 97290 + 102695);
  assert.equal(after.complete, true);
});

test('a merged contact answers as its survivor; another company reads nothing', () => {
  const w = world();
  const [a, b] = [w.customer('Hotel Birkenhof'), w.customer('Hotel Birkenhof AG')];
  w.invoice(a);
  for (const [i, c] of [a, b].entries()) {
    const so = w.must('sales_order_create', { contactId: c, lines: [w.line()], idempotencyKey: `so${i}` }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: `c${i}` });
  }
  w.must('contacts_merge', { sourceId: a, targetId: b, idempotencyKey: 'm' });
  assert.deepEqual(parts(w, a), [G, 0, 2 * G, 0]);
  assert.deepEqual(parts(w, b), [G, 0, 2 * G, 0]);
  assert.equal(w.must('contacts_exposure', { contactId: a }).customerId, b);
  const other = world({ store: w.store, ids: w.ids, name: 'Nachbar Bau GmbH' });
  refused(other.run('contacts_exposure', { contactId: b }), 'not_found');
});

test('the read writes nothing', () => {
  const w = world();
  const contactId = w.customer();
  w.invoice(contactId);
  const changes = () => w.store.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  w.must('contacts_exposure', { contactId });
  w.must('contacts_standing', { contactId, documentType: 'invoice' });
  assert.equal(changes(), before);
});

// --- the credit limit against this figure -----------------------------------------------------------

const limited = (minor, mode = 'warn') => {
  const w = world();
  const contactId = w.customer();
  w.must('contacts_set_credit_limit', { contactId, limitMinor: minor, idempotencyKey: 'limit' });
  if (mode !== 'off') w.set('contacts.limit_notice', mode);
  return { ...w, contactId };
};

test('over the limit: off says nothing, warn tells with the figures, reason asks; exactly at the limit is within it', () => {
  const off = limited(1, 'off');
  assert.deepEqual(told(off.must('create_document', off.doc('invoice', off.contactId))), []);
  const w = limited(2 * G);
  w.invoice(w.contactId);
  const at = w.must('create_document', w.doc('invoice', w.contactId));
  assert.deepEqual(told(at), [], 'at the limit');
  const over = w.must('create_document', w.doc('invoice', w.contactId, { lines: [w.line(100100)] }));
  const [notice] = over.warnings.filter((x) => x.code === 'customer_over_limit');
  assert.deepEqual([notice.limitMinor, notice.exposureMinor, notice.documentMinor, notice.overMinor], [2 * G, G, 108208, 108]);
  w.set('contacts.limit_notice', 'reason');
  const no = refused(w.run('create_document', w.doc('invoice', w.contactId, { lines: [w.line(100100)] })), 'customer_over_limit');
  assert.equal(no.overrideWith, 'overrideReason');
  refused(w.run('sales_order_create', { contactId: w.contactId, lines: [w.line(200000)], idempotencyKey: 'so' }), 'customer_over_limit');
  assert.equal(w.rows.orders(), 0, 'nothing written');
  assert.deepEqual(told(w.must('sales_order_create', { contactId: w.contactId, lines: [w.line(200000)], overrideReason: 'Bank bürgt', idempotencyKey: 'so' })), ['customer_over_limit']);
});

test('confirming asks for the lines it is confirmed with, issuing what an order already counts asks nothing', () => {
  const w = limited(150000, 'reason');
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id;
  w.must('sales_order_update', { salesOrderId: so, lines: [w.line(200000)], idempotencyKey: 'up' });
  refused(w.run('sales_order_confirm', { salesOrderId: so, idempotencyKey: 'c' }), 'customer_over_limit');
  w.must('sales_order_confirm', { salesOrderId: so, overrideCustomer: true, overrideReason: 'Bank bürgt', idempotencyKey: 'c' });
  const inv = w.must('sales_order_invoice', { salesOrderId: so, idempotencyKey: 'i' });
  w.must('issue_invoice', { invoiceId: inv.invoiceId, idempotencyKey: 'ii' });
  assert.equal(w.rows.overrides().length, 1, 'one reason for one order, nothing asked again on its invoice');
});

test('a confirmed order that grows is asked for what it grew by', () => {
  const w = limited(150000, 'reason');
  w.set('sales_orders.edit_after_confirm', 'remainder');
  const so = w.must('sales_order_create', { contactId: w.contactId, lines: [w.line()], idempotencyKey: 'so' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: 'c' });
  const line = w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(so).id;
  const grow = { salesOrderId: so, lines: [{ soLineId: line, quantityMilli: 1000 }, w.line(50000)] };
  const no = refused(w.run('sales_order_update', { ...grow, idempotencyKey: 'g1' }), 'customer_over_limit');
  assert.deepEqual([no.reasons[0].exposureMinor, no.reasons[0].documentMinor], [G, 54050]);
  assert.equal(w.count('SELECT COUNT(*) AS n FROM so_line WHERE sales_order_id = ?', so), 1, 'rolled back');
  w.must('sales_order_update', { ...grow, overrideCustomer: true, overrideReason: 'Bank bürgt', idempotencyKey: 'g2' });
  assert.equal(w.count('SELECT COUNT(*) AS n FROM so_line WHERE sales_order_id = ?', so), 2);
});

test('a figure nobody can convert is said, never taken as nothing', () => {
  const w = limited(1000000, 'reason');
  const d = w.must('create_document', w.doc('invoice', w.contactId, { currency: 'EUR' }));
  assert.deepEqual(told(d), ['customer_limit_incomplete']);
});

// --- an invoice that bills more than its order counts ----------------------------------------------

const PRICE = { overrideReason: 'Preis neu vereinbart' };
const SURE = { overrideCustomer: true, overrideReason: 'Bank bürgt' };
/** A confirmed order of one service line, its draft invoice, and the draft's lines as an update takes them. */
const billed = (w, contactId, lines = [w.line()], header = {}) => {
  const so = w.must('sales_order_create', { contactId, lines, ...header, idempotencyKey: w.key('so') }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: w.key('c') });
  const inv = w.must('sales_order_invoice', { salesOrderId: so, idempotencyKey: w.key('i') }).invoiceId;
  return { so, inv, lines: () => w.must('get_document', { documentId: inv }).lines };
};
const draftLine = (l, extra = {}) => ({ id: l.id, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, ...extra });
const rewrite = (w, inv, lines) => w.must('update_document', { documentId: inv, patch: { lines }, idempotencyKey: w.key('u') });
const issue = (w, inv, extra = {}) => w.run('issue_invoice', { invoiceId: inv, idempotencyKey: w.key('ii'), ...extra });
const figure = (w, contactId) => {
  const e = w.must('contacts_exposure', { contactId });
  assert.equal(e.aboveOrderMinor, e.aboveOrder.reduce((n, o) => n + o.minor, 0));
  assert.equal(e.totalMinor, e.owedMinor + e.parkedMinor + e.deliveredMinor + e.orderedMinor + e.aboveOrderMinor);
  assert.equal(e.owedMinor + e.parkedMinor, w.receivables());
  return e;
};

test('a dearer line of an invoice made from an order counts above the order, and the issue asks for it', () => {
  const w = limited(150000, 'reason');
  const { inv, lines } = billed(w, w.contactId);
  assert.equal(figure(w, w.contactId).aboveOrderMinor, 0, 'an ordinary invoice of an order is above it by nothing');
  rewrite(w, inv, [draftLine(lines()[0], { unitPriceMinor: 900000 })]);
  const e = figure(w, w.contactId);
  assert.deepEqual([e.deliveredMinor, e.aboveOrderMinor, e.aboveOrder.map((a) => [a.documentId, a.orderNumber])], [G, 864800, [[inv, 'AU-2026-0001']]]);
  const no = refused(issue(w, inv, PRICE), 'customer_over_limit');
  assert.deepEqual([no.reasons[0].exposureMinor, no.reasons[0].documentMinor, no.reasons[0].overMinor], [G, 864800, 822900]);
  assert.equal(w.rows.entries(), 0);
  assert.ok(issue(w, inv, SURE).ok);
  const after = figure(w, w.contactId);
  assert.deepEqual([after.owedMinor, after.deliveredMinor, after.aboveOrderMinor, after.totalMinor], [972900, 0, 0, e.totalMinor], 'what stood is what is owed');
});

test('a line of its own on that draft counts as well, one that is cheaper raises nothing', () => {
  const w = limited(150000, 'reason');
  const { inv, lines } = billed(w, w.contactId);
  rewrite(w, inv, [draftLine(lines()[0]), w.line(50000)]);
  assert.equal(figure(w, w.contactId).aboveOrderMinor, 54050);
  const no = refused(issue(w, inv), 'customer_over_limit');
  assert.equal(no.reasons[0].documentMinor, 54050);
  rewrite(w, inv, [draftLine(lines()[0], { unitPriceMinor: 80000 })]);
  assert.equal(figure(w, w.contactId).aboveOrderMinor, 0);
  assert.ok(issue(w, inv, PRICE).ok);
  assert.equal(figure(w, w.contactId).totalMinor, 86480);
});

test('more pieces than the order still holds: ordered, partly billed, closed', () => {
  const w = world();
  w.set('sales_orders.invoicing_policy', 'ordered');
  const s = stockItem(w, 20);
  const contactId = w.customer();
  const so = w.must('sales_order_create', { contactId, lines: [{ itemId: s.itemId, quantityMilli: 10000, unitPriceMinor: 10000, taxCode: 'UST81' }], idempotencyKey: 'so' }).salesOrder.id;
  w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: 'c' });
  const soLine = w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(so).id;
  const bill = (quantityMilli) => w.must('sales_order_invoice', { salesOrderId: so, lines: [{ soLineId: soLine, quantityMilli }], idempotencyKey: w.key('i') }).invoiceId;
  const lineOf = (id) => w.must('get_document', { documentId: id }).lines[0];
  const first = bill(4000);
  assert.ok(issue(w, first).ok);
  const second = bill(3000);
  assert.deepEqual([figure(w, contactId).orderedMinor, figure(w, contactId).aboveOrderMinor], [64860, 0]);
  rewrite(w, second, [draftLine(lineOf(second), { quantityMilli: 8000 })]);
  assert.equal(figure(w, contactId).aboveOrderMinor, 21620, '6 are open, 8 are billed: 2 above');
  rewrite(w, second, [draftLine(lineOf(second), { quantityMilli: 3000 })]);
  assert.equal(figure(w, contactId).aboveOrderMinor, 0);
  const third = bill(3000);
  rewrite(w, third, [draftLine(lineOf(third), { quantityMilli: 5000 })]);
  assert.equal(figure(w, contactId).aboveOrderMinor, 21620, 'two drafts never rest on the same pieces');
  // Closed: the order keeps what is committed; three pieces less on the draft leave them free, eight are above.
  rewrite(w, third, [draftLine(lineOf(third), { quantityMilli: 3000 })]);
  w.store.db.prepare('UPDATE so_line SET qty = 7000 WHERE id = ?').run(soLine);
  assert.equal(figure(w, contactId).orderedMinor, 32430);
  assert.equal(figure(w, contactId).aboveOrderMinor, 32430, 'the order holds three pieces, two drafts bill six');
});

test('an invoice whose order is cancelled, or stands for another customer, counts whole', () => {
  const w = limited(150000, 'reason');
  const { so, inv } = billed(w, w.contactId);
  w.store.db.prepare("UPDATE sales_order SET status = 'cancelled' WHERE id = ?").run(so);
  let e = figure(w, w.contactId);
  assert.deepEqual([e.deliveredMinor, e.aboveOrderMinor], [0, G]);
  w.must('contacts_set_credit_limit', { contactId: w.contactId, limitMinor: 100000, idempotencyKey: 'low' });
  assert.equal(refused(issue(w, inv), 'customer_over_limit').reasons[0].documentMinor, G);
  const x = limited(100000, 'reason');
  const one = billed(x, x.customer('Pension Seeblick'));
  const no = refused(x.run('update_document', { documentId: one.inv, patch: { contactId: x.contactId }, idempotencyKey: 'mv' }), 'customer_over_limit');
  assert.deepEqual([no.reasons[0].exposureMinor, no.reasons[0].documentMinor], [0, G]);
  x.must('update_document', { documentId: one.inv, patch: { contactId: x.contactId }, overrideReason: 'Bank bürgt', idempotencyKey: 'mv' });
  e = figure(x, x.contactId);
  assert.equal(e.aboveOrderMinor, G, 'the order of another customer counts nothing here');
});

test('a charge split over two VAT codes and a box billed in pieces are above their order by nothing', () => {
  const w = world();
  const contactId = w.customer();
  const { inv } = billed(w, contactId, [w.line(33333), w.line(77777, { taxCode: 'UST26' }), { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1999, ancillary: true }]);
  const e = figure(w, contactId);
  assert.equal(e.aboveOrderMinor, 0);
  assert.ok(issue(w, inv).ok);
  assert.equal(figure(w, contactId).totalMinor, e.totalMinor);
});

// --- foreign orders ---------------------------------------------------------------------------------

const rateOf = (w, rate, asOf = '2026-07-16') => {
  const r = recordExchangeRate(w.ctx, { baseCurrency: 'EUR', rate, asOf, source: 'manual', method: 'daily', provenance: 'test fixture', idempotencyKey: w.key('r') });
  assert.ok(r.ok, JSON.stringify(r));
};
const oldOrder = (w, extra = {}) => {
  const o = w.must('create_document', w.doc('order', w.contactId, extra)).document.id;
  for (const to of ['issued', 'sent', 'confirmed']) w.must('transition_document', { documentId: o, to, idempotencyKey: w.key(to) });
  return o;
};

test('a foreign order of the older kind counts at the rate of today, and its invoice adds nothing', () => {
  const w = limited(1000000, 'reason');
  const o = oldOrder(w, { currency: 'EUR' });
  const bare = figure(w, w.contactId);
  assert.deepEqual([bare.complete, bare.notConverted.map((g) => g.id), bare.totalMinor], [false, [o], 0]);
  rateOf(w, '0.95');
  assert.deepEqual([figure(w, w.contactId).orderedMinor, figure(w, w.contactId).complete], [102695, true]);
  w.must('contacts_set_credit_limit', { contactId: w.contactId, limitMinor: 50000, idempotencyKey: 'low' });
  refused(w.run('create_document', w.doc('quote', w.contactId)), 'customer_over_limit');
  const inv = w.must('convert_document', { documentId: o, toType: 'invoice', idempotencyKey: 'cv' }).document.id;
  assert.equal(figure(w, w.contactId).totalMinor, 102695);
  assert.ok(issue(w, inv).ok, 'the order counted it already');
  assert.equal(figure(w, w.contactId).totalMinor, 102695);
});

test('an order nobody could convert counts for nothing, so its invoice counts whole and is asked about', () => {
  const w = limited(50000, 'reason');
  const { inv } = billed(w, w.contactId, [w.line()], { currency: 'EUR' });
  const old = oldOrder(w, { currency: 'EUR' });
  const conv = w.must('convert_document', { documentId: old, toType: 'invoice', idempotencyKey: 'cv' });
  assert.ok(told(conv).includes('customer_limit_incomplete'));
  assert.equal(figure(w, w.contactId).totalMinor, 0);
  rateOf(w, '0.95');
  assert.equal(figure(w, w.contactId).totalMinor, 2 * 102695, 'with a rate both count');
  // The rate stored on an order stands; the invoice takes today's: what the change adds is above the order.
  w.store.db.prepare("UPDATE sales_order SET fx_rate = '0.5' WHERE workspace_id = ?").run(w.workspaceId);
  const e = figure(w, w.contactId);
  assert.deepEqual([e.deliveredMinor, e.aboveOrderMinor], [54050, 48645]);
  assert.equal(refused(issue(w, inv), 'customer_over_limit').reasons[0].documentMinor, 48645);
});

test('a dearer invoice of an older order counts above it', () => {
  const w = limited(150000, 'reason');
  const o = oldOrder(w);
  const inv = w.must('convert_document', { documentId: o, toType: 'invoice', idempotencyKey: 'cv' }).document.id;
  rewrite(w, inv, [draftLine(w.must('get_document', { documentId: inv }).lines[0], { unitPriceMinor: 200000 })]);
  assert.deepEqual([figure(w, w.contactId).orderedMinor, figure(w, w.contactId).aboveOrderMinor], [G, G]);
  assert.equal(refused(issue(w, inv, PRICE), 'customer_over_limit').reasons[0].documentMinor, G);
});

test('only orders with something open are read, whatever the history', () => {
  const w = world();
  const contactId = w.customer();
  const statements = () => {
    const db = w.store.db;
    const real = db.prepare;
    let n = 0;
    db.prepare = function (...a) {
      if (/so_line|sales_order/.test(a[0])) n += 1;
      return real.apply(this, a);
    };
    try {
      w.must('contacts_exposure', { contactId });
    } finally {
      delete db.prepare;
    }
    return n;
  };
  const five = () => [1, 2, 3, 4, 5].map((n) => w.line(n * 1000));
  const open = () => {
    const so = w.must('sales_order_create', { contactId, lines: five(), idempotencyKey: w.key('so') }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: so, idempotencyKey: w.key('c') });
  };
  open();
  const one = statements();
  for (let i = 0; i < 6; i += 1) assert.ok(issue(w, billed(w, contactId, five()).inv).ok);
  assert.equal(statements(), one, 'billed orders cost nothing');
  assert.equal(w.must('contacts_exposure', { contactId }).orders.length, 1);
  for (let i = 0; i < 4; i += 1) open();
  assert.equal(statements(), one, 'and more open ones cost no statement of their own');
  assert.equal(w.must('contacts_exposure', { contactId }).orders.length, 5);
  const plan = w.store.db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?').all(w.workspaceId, 'x');
  assert.match(plan[0].detail, /so_line_invoice_by_invoice/);
});
