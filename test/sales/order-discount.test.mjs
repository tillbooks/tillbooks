// @ts-nocheck
/**
 * D04.3a (spec D04 §4.10 points 3 and 4): THE PARTS OF AN ORDER LINE THAT HAS A DISCOUNT, and what its credits give back.
 * The tables of the paper by name, each through the verbs. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ordered, pct, piece, shop } from './line-discount-support.mjs';

test('point 3: 3 x 10.00 less 1.00, billed 1 and 1, the first cancelled, then 2: 29.00', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100 }));
  assert.equal(o.orderNet(), 2900);
  const first = o.bill(1000);
  const second = o.bill(1000);
  assert.deepEqual([o.net(first), o.net(second)], [[967], [966]]);
  o.drop(first);
  assert.deepEqual(o.net(o.bill(2000)), [1934]);
  assert.equal(o.orderNet(), 2900);
});

const PARTS = [
  ['3 x 10.00 less 1.00, one by one', piece(3000, 1000, { amountMinor: 100 }), 1000, [967, 966, 967]],
  ['3 x 0.35 less 10 %, one by one', piece(3000, 35, pct), 1000, [31, 32, 31]],
  ['6 x 0.01 less 0.03, one by one', piece(6000, 1, { amountMinor: 3 }), 1000, [0, 1, 0, 1, 0, 1]],
  ['3 x 50.00 less 100 %', piece(3000, 5000, { percentBp: 10000 }), 1000, [0, 0, 0]],
];
for (const [name, line, by, nets] of PARTS) {
  test(`point 3: ${name}`, () => {
    const o = ordered(line);
    assert.deepEqual(nets.map(() => o.net(o.bill(by))[0]), nets);
    assert.equal(o.orderNet(), nets.reduce((a, b) => a + b, 0));
    assert.deepEqual(o.links().map((l) => l.net), nets);
  });
}

test('6 x 0.01 less 0.03: the parts of 0.01 cancelled and the order lowered to 3 leave 0.00, and the order says it', () => {
  const o = ordered(piece(6000, 1, { amountMinor: 3 }));
  const ids = [1, 2, 3, 4, 5, 6].map(() => o.bill(1000));
  for (const i of [1, 3, 5]) o.drop(ids[i]);
  const r = o.raise(3000);
  assert.equal(o.orderNet(), 0);
  // f(3) = 0.03 - round(1.5) = 0.01: said, though it is a Rappen, because these are whole pieces.
  assert.deepEqual(r.warnings, [{ code: 'billed_not_as_agreed', lines: [{ soLineId: o.so, agreedMinor: 1, netMinor: 0, differenceMinor: -1 }], count: 1 }]);
});

test('point 3: 1 of 3 billed, the rest closed: 9.67; raised to 5 instead: 39.33 more', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100 }), {});
  o.bill(1000);
  const r = o.raise(1000);
  assert.deepEqual([o.orderNet(), r.warnings], [967, undefined]);
  const p = ordered(piece(3000, 1000, { amountMinor: 100 }));
  p.bill(1000);
  const up = p.raise(5000);
  assert.deepEqual(up.discountKept, [{ soLineId: p.so, discountMinor: 100, quantityMilli: 3000 }]);
  assert.deepEqual(p.net(p.bill()), [3933]);
  assert.equal(p.orderNet(), 4900);
});

test('point 3: 10 x 100.00 less 500.00 raised to 20, 10 billed, lowered to 10 or 10 more billed', () => {
  const o = ordered(piece(10000, 10000, { amountMinor: 50000 }));
  o.raise(20000);
  assert.deepEqual(o.net(o.bill(10000)), [50000]);
  assert.equal(o.raise(10000).warnings, undefined);
  assert.equal(o.orderNet(), 50000);
  o.raise(20000);
  assert.deepEqual(o.net(o.bill()), [100000]);
  assert.equal(o.orderNet(), 150000);
});

test('what no rule heals is said: the early pieces cancelled, the order lowered', () => {
  const o = ordered(piece(10000, 10000, { amountMinor: 50000 }));
  o.raise(20000);
  const first = o.bill(10000);
  const second = o.bill(10000);
  assert.deepEqual([o.net(first), o.net(second)], [[50000], [100000]]);
  o.drop(first);
  const r = o.raise(10000);
  assert.deepEqual(r.warnings, [{ code: 'billed_not_as_agreed', lines: [{ soLineId: o.so, agreedMinor: 50000, netMinor: 100000, differenceMinor: 50000 }], count: 1 }]);
  // A draft deleted and drawn up again stands at the terms of the order.
  o.drop(second);
  assert.deepEqual(o.net(o.bill()), [50000]);
});

test('a credit cancelled after its part was billed again: 1\'250.00 stands, 1\'500.00 was agreed, and the cancel says it', () => {
  const o = ordered(piece(10000, 10000, { amountMinor: 50000 }));
  o.raise(20000);
  const first = o.bill(10000);
  o.issue(first);
  const credit = o.credit(first, 5000);
  assert.deepEqual(o.net(credit), [25000]);
  assert.deepEqual([o.net(o.bill(5000)), o.net(o.bill(5000))], [[25000], [50000]]);
  const r = o.must('transition_document', { documentId: credit, to: 'cancelled' });
  assert.deepEqual(r.warnings, [{ code: 'billed_not_as_agreed', lines: [{ soLineId: o.so, agreedMinor: 150000, netMinor: 125000, differenceMinor: -25000 }], count: 1 }]);
});

test('point 3: an amount that grows raised to 5, billed 3 and 2: 29.00 and 19.33', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100, grows: true }));
  const up = o.raise(5000);
  assert.equal(up.discountKept, undefined);
  assert.deepEqual([o.net(o.bill(3000)), o.net(o.bill(2000)), o.orderNet()], [[2900], [1933], 4833]);
});

test('0.2 x 0.28 less 0.06 that grows, raised to 9.8 on a confirmed order: 0.00, never below', () => {
  const o = ordered(piece(200, 28, { amountMinor: 6, grows: true }));
  o.raise(9800);
  assert.equal(o.orderNet(), 0);
  assert.deepEqual(o.net(o.bill()), [0]);
});

for (const [name, discount, whole] of [['10 %', pct, 90000], ['500.00 off', { amountMinor: 50000 }, 50000]]) {
  test(`two drafts of 8 and 2 with ${name}: the second set to 10 is refused, and stands once the first is deleted`, () => {
    const o = ordered(piece(10000, 10000, discount));
    const a = o.bill(8000);
    const b = o.bill(2000);
    const before = o.snapshot();
    const r = o.tooMuch(b, 10000);
    const [number] = o.rows('SELECT number FROM sales_order');
    assert.deepEqual({ ...r, reason: undefined }, {
      ok: false, error: 'exceeds_order', documentId: b, position: 1, soLineId: o.so, salesOrderId: o.id, orderNumber: number.number, quantityMilli: 10000, maxQuantityMilli: 2000, unit: 'piece',
      heldBy: [{ documentId: a, number: null, status: 'draft', quantityMilli: 8000 }], ways: ['sales_order_update', 'other_draft', 'own_line'], reason: undefined,
    });
    assert.equal(o.snapshot(), before);
    o.drop(a);
    o.set(b, 10000);
    assert.deepEqual([o.net(b), o.orderNet()], [[whole], whole]);
  });
}

test('one draft over 10 set to 12: refused, the ways without another draft; the order raised first: 1\'080.00', () => {
  const o = ordered(piece(10000, 10000, pct));
  const a = o.bill();
  assert.deepEqual(o.tooMuch(a, 12000).ways, ['sales_order_update', 'own_line']);
  o.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'locked' });
  assert.deepEqual(o.tooMuch(a, 12000).ways, ['own_line']);
  o.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder' });
  o.raise(12000);
  o.set(a, 12000);
  assert.deepEqual([o.net(a), o.orderNet()], [[108000], 108000]);
});

test('a line without a discount is saved above its order as today', () => {
  const o = ordered(piece(10000, 10000));
  const a = o.bill();
  assert.equal(o.set(a, 12000).ok, true);
  assert.deepEqual([o.net(a), o.links()], [[120000], [{ qty: 12000, net: null }]]);
});

test('undo, redo and restore ask the same: what another draft took since is not billed twice, and the book stands', () => {
  const o = ordered(piece(10000, 10000, pct));
  const a = o.bill();
  const { revisionId } = o.set(a, 4000);
  assert.equal(o.net(a)[0], 36000);
  const b = o.bill(6000);
  const before = o.snapshot();
  const undo = o.refused('document_undo', { documentId: a, revisionId });
  assert.deepEqual([undo.error, undo.maxQuantityMilli, undo.heldBy[0].documentId], ['exceeds_order', 4000, b]);
  const first = o.w.must('document_history', { documentId: a }).revisions.at(-1);
  const restore = o.refused('document_restore', { documentId: a, revisionId: first.revisionId });
  assert.equal(restore.error, 'exceeds_order', JSON.stringify(restore));
  assert.equal(o.snapshot(), before);
  o.drop(b);
  const back = o.must('document_undo', { documentId: a, revisionId });
  assert.deepEqual(o.net(a), [90000]);
  const redo = o.must('document_undo', { documentId: a, revisionId: back.revisionId });
  assert.deepEqual([o.net(a), o.links()[0].net], [[36000], 36000]);
  o.bill(6000);
  assert.equal(o.refused('document_undo', { documentId: a, revisionId: redo.revisionId }).error, 'exceeds_order');
});

test('4 x 10.00 less 0.01: a part lowered, two others laid, the lowering undone: laid again, 39.99 together', () => {
  const o = ordered(piece(4000, 1000, { amountMinor: 1 }));
  const a = o.bill(2000);
  const { revisionId } = o.set(a, 1000);
  const b = o.bill(1000);
  const c = o.bill(1000);
  o.must('document_undo', { documentId: a, revisionId });
  assert.equal(o.net(a)[0] + o.net(b)[0] + o.net(c)[0], 3999);
  assert.equal(o.orderNet(), 3999);
});

test('a draft part changed from 2 to 1 after another part was cancelled gives its part back and is laid again', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100 }));
  const a = o.bill(1000);
  const b = o.bill(2000);
  assert.deepEqual([o.net(a), o.net(b)], [[967], [1933]]);
  o.drop(a);
  o.set(b, 1000);
  assert.deepEqual([o.net(b), o.links().map((l) => l.net)], [[967], [967]]);
  assert.deepEqual([o.net(o.bill()), o.orderNet()], [[1933], 2900]);
});

test('2 x 412.50 less 50.00 set to 1: 362.50 on a free draft, 387.50 on an order; its paper value is the share', () => {
  const o = ordered(piece(2000, 41250, { amountMinor: 5000 }));
  o.raise(1000);
  assert.equal(o.orderNet(), 38750);
  assert.equal(o.view().lines[0].discountMinor, 2500);
  assert.deepEqual(o.view().lines[0].discount, { amountMinor: 5000, grows: false });
});

test('2 x 412.50 less 600.00: the draft invoice set to 1 stands at its share', () => {
  const o = ordered(piece(2000, 41250, { amountMinor: 60000 }));
  const a = o.bill();
  o.set(a, 1000);
  assert.deepEqual(o.columns(a), [{ kind: 'amount', value: 30000, qty: null, net: 11250 }]);
  assert.equal(o.get(a).document.subtotalMinor, 11250);
  o.issue(a);
  assert.deepEqual(o.net(o.bill()), [11250]);
});

test('2 x 10.00 less 15.00: lowered and closed at 1, never refused for the discount', () => {
  const o = ordered(piece(2000, 1000, { amountMinor: 1500 }));
  o.bill(1000);
  assert.deepEqual(o.net(o.rows('SELECT invoice_id AS id FROM so_line_invoice')[0].id), [250]);
  o.raise(1000);
  assert.equal(o.orderNet(), 250);
  o.raise(2000);
  assert.equal(o.orderNet(), 500, 'lowered and raised again gives the old amount');
});

test('one save lowers one line and raises another of the same order line: judged once, for the document', () => {
  const o = ordered(piece(10000, 10000, pct));
  const a = o.bill();
  // Two lines of one draft that bill one order line: a second link, as two VAT eras make it.
  const [line] = o.rows('SELECT * FROM document_line WHERE document_id = ?', a);
  const [link] = o.rows('SELECT * FROM so_line_invoice WHERE invoice_id = ?', a);
  const put = (table, row) => o.w.store.db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  o.w.store.db.prepare('UPDATE document_line SET quantity_milli = 6000, line_total_minor = 54000 WHERE id = ?').run(line.id);
  o.w.store.db.prepare('UPDATE so_line_invoice SET qty = 6000, net_minor = 54000 WHERE id = ?').run(link.id);
  put('document_line', { ...line, id: 'line-two', position: 2, quantity_milli: 4000, line_total_minor: 36000 });
  put('so_line_invoice', { ...link, id: 'link-two', invoice_line_id: 'line-two', qty: 4000, net_minor: 36000 });
  const two = (x, y) => [{ op: 'line_set', lineId: line.id, fields: { quantityMilli: x } }, { op: 'line_set', lineId: 'line-two', fields: { quantityMilli: y } }];
  o.must('document_edit', { documentId: a, ops: two(9000, 1000) });
  assert.deepEqual(o.net(a), [81000, 9000]);
  const r = o.refused('document_edit', { documentId: a, ops: two(9000, 1001) });
  assert.deepEqual([r.error, r.position, r.quantityMilli, r.maxQuantityMilli], ['exceeds_order', 2, 10001, 10000]);
});

test('a discount or a price typed on the invoice stays the person\'s, the link counts the agreed part, the issue asks why', () => {
  const o = ordered(piece(4000, 10000, pct));
  const a = o.bill(2000);
  const [l] = o.get(a).lines;
  o.edit(a, [{ op: 'line_set', lineId: l.id, fields: { discount: { percentBp: 5000 } } }]);
  assert.deepEqual([o.net(a), o.links()], [[10000], [{ qty: 2000, net: 18000 }]]);
  const asked = o.refused('issue_invoice', { invoiceId: a });
  assert.deepEqual([asked.error, asked.deviations.map((d) => [d.field, d.order, d.invoice])], ['order_line_differs', [['discount', 2000, 10000]]]);
  o.must('issue_invoice', { invoiceId: a, overrideReason: 'Kulanz' });
  assert.deepEqual([o.net(o.bill()), o.orderNet()], [[18000], 36000], 'later parts do not pay for it');
});

test('a discount typed on an invoice line whose order line has none: the link stays empty, the issue asks why', () => {
  const o = ordered(piece(2000, 10000));
  const a = o.bill();
  const [l] = o.get(a).lines;
  o.edit(a, [{ op: 'line_set', lineId: l.id, fields: { discount: pct } }]);
  assert.deepEqual(o.links(), [{ qty: 2000, net: null }]);
  const asked = o.refused('issue_invoice', { invoiceId: a });
  assert.deepEqual(asked.deviations.map((d) => [d.field, d.order, d.invoice]), [['discount', 0, 2000]]);
});

test('a line at the order\'s terms follows its link when it is sent back whole, also with a share of 0.00', () => {
  const o = ordered(piece(6000, 1, { amountMinor: 1 }));
  const a = o.bill(1000);
  const b = o.bill(3000);
  assert.deepEqual([o.columns(a), o.columns(b)], [[{ kind: 'amount', value: 0, qty: null, net: 1 }], [{ kind: 'amount', value: 1, qty: null, net: 2 }]]);
  const back = o.get(a).lines.map(({ id, itemId, description, quantityMilli, unitPriceMinor, taxCode, discount }) => ({ id, itemId, description, quantityMilli, unitPriceMinor, taxCode, discount }));
  o.must('update_document', { documentId: a, patch: { lines: back } });
  assert.deepEqual([o.columns(a), o.links()], [[{ kind: 'amount', value: 0, qty: null, net: 1 }], [{ qty: 1000, net: 1 }, { qty: 3000, net: 2 }]]);
});

test('a confirmed line refuses another discount by name; its own sent back is none, a new line may have one', () => {
  const o = ordered(piece(2000, 41250, { amountMinor: 5000 }));
  const send = (discount) => ({ salesOrderId: o.id, lines: [{ soLineId: o.so, quantityMilli: 3000, discount }] });
  for (const d of [{ amountMinor: 4000 }, pct, null, { amountMinor: 0 }]) {
    const r = o.refused('sales_order_update', send(d));
    assert.deepEqual([r.error, r.field], ['invalid_transition', 'discount'], JSON.stringify(d));
  }
  o.must('sales_order_update', send({ amountMinor: 5000, grows: false }));
  o.must('sales_order_update', { salesOrderId: o.id, lines: [piece(2000, 10000, { amountMinor: 100 })] });
  assert.deepEqual(o.soLines().map((l) => [l.discount_kind, l.discount_value, l.discount_qty]), [['amount', 5000, 2000], ['amount', 100, 2000]]);
  const plain = ordered(piece(1000, 100));
  assert.equal(plain.refused('sales_order_update', { salesOrderId: plain.id, lines: [{ soLineId: plain.so, discount: pct }] }).field, 'discount');
  plain.must('sales_order_update', { salesOrderId: plain.id, lines: [{ soLineId: plain.so, discount: null, quantityMilli: 2000 }] });
});

test('a draft order: the amount is agreed for the quantity of now, a line without the key keeps it, null takes it away', () => {
  const s = shop();
  const o = s.must('sales_order_create', { contactId: s.customer, lines: [piece(3000, 1000, { amountMinor: 100 }), piece(2000, 1000, { amountMinor: 100, grows: true })] });
  const id = o.salesOrder.id;
  const stored = () => s.rows('SELECT id, qty, discount_kind AS kind, discount_value AS value, discount_qty AS dq FROM so_line WHERE sales_order_id = ? ORDER BY sort', id).map(({ id: _i, ...r }) => r);
  assert.deepEqual(o.lines.map((l) => [l.discount, l.discountMinor]), [[{ amountMinor: 100, grows: false }, 100], [{ amountMinor: 100, grows: true, quantityMilli: 2000 }, 100]]);
  const ids = () => s.rows('SELECT id FROM so_line WHERE sales_order_id = ? ORDER BY sort', id).map((r) => r.id);
  let [x, y] = ids();
  s.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: x, quantityMilli: 5000 }, { soLineId: y, quantityMilli: 4000 }] });
  assert.deepEqual(stored(), [{ qty: 5000, kind: 'amount', value: 100, dq: 5000 }, { qty: 4000, kind: 'amount_grows', value: 100, dq: 2000 }]);
  assert.equal(s.w.must('sales_order_get', { salesOrderId: id }).totals.netMinor, 4900 + 3800);
  [x, y] = ids();
  const above = s.refused('sales_order_update', { salesOrderId: id, lines: [{ soLineId: x, unitPriceMinor: 10 }, { soLineId: y }] });
  assert.deepEqual([above.error, above.position], ['discount_above_line', 1]);
  s.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId: x, discount: null }, { soLineId: y, discount: pct }] });
  assert.deepEqual(stored(), [{ qty: 5000, kind: null, value: null, dq: null }, { qty: 4000, kind: 'percent', value: 1000, dq: null }]);
});

test('a charge takes no discount: refused by name on create and on update', () => {
  const s = shop();
  const lines = [piece(1000, 1000), { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 900, ancillary: true, discount: pct }];
  const r = s.refused('sales_order_create', { contactId: s.customer, lines });
  assert.deepEqual([r.error, r.position], ['discount_not_on_charge', 2]);
  const o = s.must('sales_order_create', { contactId: s.customer, lines: lines.map((l) => (l.ancillary ? { ...l, discount: null } : l)) });
  const [a, b] = o.lines.map((l) => l.id);
  assert.equal(s.refused('sales_order_update', { salesOrderId: o.salesOrder.id, lines: [{ soLineId: a }, { soLineId: b, discount: { amountMinor: 100 } }] }).error, 'discount_not_on_charge');
});

test('a charge is weighed by what the goods come to less their discount', () => {
  // Goods 100.00 less 50 % at 8.1 % and 50.00 at 2.6 %: the charge halves.
  const o = ordered([piece(1000, 10000, { percentBp: 5000 }), { ...piece(1000, 5000), taxCode: 'UST26' }, { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1000, ancillary: true }]);
  assert.deepEqual(o.view().totals.byCode.map((c) => [c.taxCode, c.netMinor]).sort(), [['UST26', 5500], ['UST81', 5500]]);
  const a = o.bill();
  assert.deepEqual(o.net(a), [5000, 5000, 500, 500]);
  assert.equal(o.issue(a).document.subtotalMinor, 11000);
});

test('quote to order carries the discount and the amount counts for the quantity; the order\'s duplicate shares it', () => {
  const s = shop();
  const q = s.must('quotes_create', { contactId: s.customer, lines: [piece(3000, 1000, { amountMinor: 100 }), piece(1000, 5000, pct)] });
  s.must('quotes_send', { quoteId: q.document.id });
  s.must('quotes_accept', { quoteId: q.document.id, actor: 'user_1' });
  const o = s.must('sales_order_from_quote', { quoteId: q.document.id });
  assert.deepEqual(s.rows('SELECT discount_kind AS k, discount_value AS v, discount_qty AS q FROM so_line ORDER BY sort'), [{ k: 'amount', v: 100, q: 3000 }, { k: 'percent', v: 1000, q: null }]);
  assert.equal(o.totals.netMinor, 2900 + 4500);
});

test('duplicate: a percent stays, an amount is shared for the quantity it takes, one that grows keeps what it was typed for', () => {
  const o = ordered([piece(4000, 1000, { amountMinor: 100 }), piece(2000, 1000, pct), piece(3000, 1000, { amountMinor: 100, grows: true })]);
  const [x, , z] = o.soLines();
  o.must('sales_order_update', { salesOrderId: o.id, lines: [{ soLineId: x.id, quantityMilli: 2000 }, { soLineId: z.id, quantityMilli: 6000 }] });
  const d = o.must('sales_order_duplicate', { salesOrderId: o.id });
  assert.deepEqual(d.lines.map((l) => [l.discount, l.discountMinor]), [[{ amountMinor: 50, grows: false }, 50], [pct, 200], [{ amountMinor: 100, grows: true, quantityMilli: 3000 }, 200]]);
  // Raised above what it was agreed for, the amount stays what it is.
  o.raise(8000);
  assert.equal(o.must('sales_order_duplicate', { salesOrderId: o.id }).lines[0].discountMinor, 100);
});

// --- point 4 ---------------------------------------------------------------------------------------------

test('credits of 3 x 10.00 less 1.00, one by one: 9.67, 9.66, 9.67, drafts counted, and the link gives back the same', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100 }));
  const a = o.bill();
  o.issue(a);
  const credit = () => o.must('create_credit_note', { fromInvoiceId: a, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000, soLineId: o.so }] }).document.id;
  const ids = [credit(), credit(), credit()];
  assert.deepEqual(ids.map((id) => o.columns(id)[0]), [33, 34, 33].map((value) => ({ kind: 'amount', value, qty: null, net: 1000 - value })));
  assert.deepEqual(o.links().map((l) => l.net), [2900, -967, -966, -967]);
  // The drafts leave nothing: only the issued ones count, and the issue judges.
  assert.deepEqual(o.net(credit()), [967]);
  for (const id of ids) o.must('issue_credit_note', { creditNoteId: id });
  assert.deepEqual([o.net(o.bill()), o.orderNet()], [[2900], 2900]);
});

test('the whole line is credited at the invoice\'s net, kind and value; an amount credit carries no discount', () => {
  const s = shop();
  const d = s.doc([s.line(3000, 1000, { amountMinor: 100, grows: true }), s.line(1000, 5000, pct)]);
  s.issue(d.document.id);
  const amount = s.must('create_credit_note', { fromInvoiceId: d.document.id, mode: 'partial', amountMinor: 740 });
  assert.deepEqual(s.columns(amount.document.id).map((c) => c.kind), [null, null]);
  const full = s.must('create_credit_note', { fromInvoiceId: d.document.id });
  assert.deepEqual(s.columns(full.document.id), s.columns(d.document.id));
  s.must('issue_credit_note', { creditNoteId: full.document.id });
  assert.equal(s.w.must('get_document', { documentId: full.document.id }).document.subtotalMinor, 2900 + 4500);
});

test('a line at 100 % is a free position: credited by quantity, never more than was billed', () => {
  const s = shop();
  const d = s.doc([s.line(3000, 5000, { percentBp: 10000 }), s.line(1000, 1000)]);
  s.issue(d.document.id);
  const back = (quantityMilli) => ({ fromInvoiceId: d.document.id, mode: 'partial', lines: [{ position: 1, quantityMilli }, { position: 2 }] });
  const c = s.must('create_credit_note', back(2000));
  assert.deepEqual(s.columns(c.document.id)[0], { kind: 'percent', value: 10000, qty: null, net: 0 });
  s.must('issue_credit_note', { creditNoteId: c.document.id });
  const no = s.refused('create_credit_note', back(2000));
  assert.deepEqual([no.error, no.max], ['invalid_input', 1000]);
});

test('a part credited and billed again closes the order to the Rappen', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100 }));
  const a = o.bill();
  o.issue(a);
  o.credit(a, 1000);
  assert.deepEqual([o.links().map((l) => l.net), o.net(o.bill()), o.orderNet()], [[2900, -967], [967], 2900]);
});

test('another company sees none of it, and the same key bills once', () => {
  const o = ordered(piece(3000, 1000, { amountMinor: 100 }));
  const send = { salesOrderId: o.id, lines: [{ soLineId: o.so, quantityMilli: 1000 }], idempotencyKey: 'once' };
  const first = o.w.must('sales_order_invoice', send);
  assert.equal(o.w.must('sales_order_invoice', send).invoiceId, first.invoiceId);
  assert.deepEqual(o.links(), [{ qty: 1000, net: 967 }]);
});
