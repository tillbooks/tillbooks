// @ts-nocheck
/**
 * D04.3a (spec D04 §4.10 points 3, 4 and 10): WHO ELSE READS A DISCOUNTED LINE. The box of a draft part, the margin,
 * the delivery note, the year-end accrual, the forecast, the hours a credit gives back and the link check. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { getFileContent } from '../../dist/core/files/index.js';
import { ordered, pct, piece, shop } from './line-discount-support.mjs';
import { book, confirmedOrder, stockItem, deliver, lineRows } from './so-w0-support.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';

const boxes = () => {
  const s = shop({ units: true });
  s.must('settings_set', { key: 'masterdata.drafts', value: 'hint' });
  s.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
  const itemId = s.item('Mineral', 100);
  s.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
  const priceListId = s.must('price_lists_upsert', { name: 'Kundenliste', contactId: s.customer }).priceList.id;
  const price = (priceMinor, validFrom) => s.must('price_lists_set_price', { priceListId, itemId, priceMinor, validFrom, unit: 'box' });
  price(1200, '2026-01-01');
  s.w.store.db.prepare('UPDATE item SET track_stock = 1').run();
  const o = s.must('sales_order_create', { contactId: s.customer, lines: [{ itemId, unit: 'box', quantityMilli: 10000, fillFromItem: true, discount: pct }] });
  s.must('sales_order_confirm', { salesOrderId: o.salesOrder.id });
  const so = o.lines[0].id;
  const bill = (quantityMilli) => {
    const id = s.must('sales_order_invoice', { salesOrderId: o.salesOrder.id, lines: [{ soLineId: so, quantityMilli }] }).invoiceId;
    s.edit(id, [{ op: 'line_set', lineId: s.get(id).lines[0].id, fields: { fillFromItem: true } }]);
    return id;
  };
  return {
    ...s, so, bill, orderId: o.salesOrder.id,
    links: () => s.rows('SELECT qty, net_minor AS net FROM so_line_invoice ORDER BY rowid'),
    bigger: () => { price(2400, '2026-01-02'); s.must('item_unit_set', { itemId, unit: 'box', num: 24, den: 1, reason: 'neue Kiste' }); },
    restamp: (documentId, key) => s.w.run('document_item_changes_apply', { documentId, version: s.w.must('document_item_changes', { documentId }).version, restamp: [1], idempotencyKey: key }),
  };
};

// «gilt ab» (paper unit-valid-from 6b): the box of an order was agreed there. Until 24.12.2026 the hint offered the new size on
// a draft part too; that bills the order only when the price of the box moves with its size. The part is no longer offered another size.
const keepsItsBox = (s, documentId) => {
  const state = () => JSON.stringify(['document_line', 'so_line_invoice', 'document', 'audit_log'].map((t) => s.rows(`SELECT * FROM ${t}`)));
  const offered = s.w.must('document_item_changes', { documentId }).changes.filter((c) => c.restamp !== undefined);
  assert.deepEqual(offered, []);
  const before = state();
  const r = s.restamp(documentId, `r-${documentId}`);
  assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', 'restamp']);
  assert.equal(state(), before);
};

test('the box of the item doubles: a draft part keeps the box, the quantity and the net of its order', () => {
  const s = boxes();
  const a = s.bill(5000);
  assert.deepEqual(s.links(), [{ qty: 5000, net: 5400 }]);
  s.bigger();
  keepsItsBox(s, a);
  assert.deepEqual([s.links(), s.columns(a)], [[{ qty: 5000, net: 5400 }], [{ kind: 'percent', value: 1000, qty: null, net: 5400 }]]);
  assert.equal(s.get(a).document.subtotalMinor, 5400);
});

test('two parts after the box doubled: together they bill the order, not more, and a freed part is billed at the agreed box', () => {
  const s = boxes();
  const a = s.bill(5000);
  const b = s.bill(5000);
  s.bigger();
  keepsItsBox(s, a);
  keepsItsBox(s, b);
  assert.equal(s.links().reduce((sum, l) => sum + l.net, 0), 10800);
  s.must('transition_document', { documentId: b, to: 'cancelled' });
  const c = s.must('sales_order_invoice', { salesOrderId: s.orderId, lines: [{ soLineId: s.so, quantityMilli: 5000 }] }).invoiceId;
  const line = s.rows('SELECT document_id, unit, unit_num, unit_den, line_total_minor FROM document_line').find((l) => l.document_id === c);
  assert.deepEqual([line.unit, line.unit_num, line.unit_den, s.get(c).document.subtotalMinor], ['box', 12, 1, 5400]);
});

test('the size set by hand on a part: above the order it is refused and nothing is written, with room it is laid again', () => {
  const s = boxes();
  const a = s.bill(5000);
  const b = s.bill(5000);
  s.bigger();
  const state = () => JSON.stringify(['document_line', 'so_line_invoice', 'document', 'audit_log'].map((t) => s.rows(`SELECT * FROM ${t}`)));
  const byHand = () => s.w.run('document_edit', { documentId: a, ops: [{ op: 'line_set', lineId: s.get(a).lines[0].id, fields: { unit: 'box', unitNum: 24, unitDen: 1 } }] });
  const before = state();
  const r = byHand();
  assert.deepEqual([r.error, r.quantityMilli, r.maxQuantityMilli], ['exceeds_order', 10000, 5000]);
  assert.equal(state(), before);
  s.must('transition_document', { documentId: b, to: 'cancelled' });
  assert.equal(byHand().ok, true);
  assert.deepEqual(s.links(), [{ qty: 10000, net: 10800 }]);
});

test('the margin counts the net: 2 x 50.00 less 10 % at a cost of 30.00 is 30.00', () => {
  const w = book();
  const { itemId } = stockItem(w, 10);
  w.store.db.prepare('UPDATE item SET cost_price_minor = 3000 WHERE id = ?').run(itemId);
  const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81', discount: pct }], idempotencyKey: 'o' });
  assert.deepEqual(w.must('sales_order_get', { salesOrderId: o.salesOrder.id, includeMargin: true }).margin.lines.map((l) => l.marginMinor), [3000]);
});

test('the margin of an order in EUR: the net less its discount, at the rate of the order, against a cost in francs', () => {
  const w = book();
  assert.equal(recordExchangeRate(w.ctx, { baseCurrency: 'EUR', rate: '0.9', asOf: '2026-07-16', source: 'manual', method: 'daily', provenance: 'Test', idempotencyKey: 'r' }).ok, true);
  const { itemId } = stockItem(w, 10);
  w.store.db.prepare('UPDATE item SET cost_price_minor = 3000 WHERE id = ?').run(itemId);
  const o = w.must('sales_order_create', { contactId: w.contactId, currency: 'EUR', lines: [{ itemId, quantityMilli: 2000, unitPriceMinor: 5000, taxCode: 'UST81', discount: pct }], idempotencyKey: 'o' });
  // 2 x 50.00 less 10 % is EUR 90.00, at 0.9 CHF 81.00, less 2 x 30.00: 21.00. Without the discount it would read 30.00, without the rate 30.00 too.
  assert.deepEqual(w.must('sales_order_get', { salesOrderId: o.salesOrder.id, includeMargin: true }).margin.lines.map((l) => l.marginMinor), [2100]);
});

test('delivery notes with prices: the slips of 3 x 10.00 less 1.00 name 9.67, 9.66 and 9.67', () => {
  const w = book();
  w.must('settings_set', { key: 'delivery_notes.show_prices', value: 'net', idempotencyKey: 's' });
  const { itemId, locationId } = stockItem(w, 10);
  const id = confirmedOrder(w, [{ itemId, quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { amountMinor: 100 } }]);
  const soLineId = lineRows(w, id)[0].id;
  const totals = [1, 2, 3].map(() => {
    const note = deliver(w, id, locationId, [{ soLineId, qty: 1000 }]).deliveryNote.id;
    const pdf = Buffer.from(getFileContent(w.ctx, { fileId: w.must('delivery_note_render', { deliveryNoteId: note, idempotencyKey: w.key('r') }).artifactDocumentId }).contentBase64, 'base64').toString('latin1');
    return /Total netto: CHF ([\d'.]+)/.exec(pdf)[1];
  });
  assert.deepEqual(totals, ['9.67', '9.66', '9.67']);
});

test('the year-end accrual proposes the open net, after a part at the order\'s terms and after one billed with another discount', () => {
  const w = book();
  w.must('settings_set', { key: 'sales_orders.year_end_accrual', value: 'propose', idempotencyKey: 's' });
  const id = confirmedOrder(w, [{ description: 'Montage', quantityMilli: 4000, unitPriceMinor: 10000, taxCode: 'UST81', discount: { amountMinor: 1000 } }]);
  const proposed = () => w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals.map((p) => p.amountMinor);
  assert.deepEqual(proposed(), [39000]);
  const soLineId = lineRows(w, id)[0].id;
  const a = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId, quantityMilli: 1000 }], idempotencyKey: 'a' }).invoiceId;
  w.must('issue_invoice', { invoiceId: a, idempotencyKey: 'ia' });
  assert.deepEqual(proposed(), [29250]);
  const b = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId, quantityMilli: 1000 }], idempotencyKey: 'b' }).invoiceId;
  const [l] = w.must('get_document', { documentId: b }).lines;
  w.must('document_edit', { documentId: b, ops: [{ op: 'line_set', lineId: l.id, fields: { discount: { percentBp: 5000 } } }], idempotencyKey: 'e' });
  w.must('issue_invoice', { invoiceId: b, overrideReason: 'Kulanz', idempotencyKey: 'ib' });
  // Half the price on the second hour is that invoice's own affair: two hours stay open at the terms of the order.
  assert.deepEqual(proposed(), [19500]);
});

test('the forecast counts what an order still brings in, net of its discount', () => {
  const w = book();
  const id = confirmedOrder(w, [{ description: 'Beratung', quantityMilli: 3000, unitPriceMinor: 1000, taxCode: 'UST81', discount: { amountMinor: 100 } }]);
  const open = () => w.must('forecast_revenue', { horizonMonths: 1 }).totalOrdersUninvoicedMinor;
  assert.equal(open(), 2900);
  const soLineId = lineRows(w, id)[0].id;
  const a = w.must('sales_order_invoice', { salesOrderId: id, lines: [{ soLineId, quantityMilli: 1000 }], idempotencyKey: 'a' }).invoiceId;
  assert.equal(open(), 2900, 'a draft counts for nothing');
  w.must('issue_invoice', { invoiceId: a, idempotencyKey: 'ia' });
  assert.equal(open(), 1933);
});

// --- hours -------------------------------------------------------------------------------------------------

function hoursBilled(discount) {
  const w = w0World({ tag: 'ld' });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  let n = 0;
  const call = (verb, input) => {
    const r = w.call(verb, { ...input, idempotencyKey: `${verb}-${(n += 1)}` });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const entryId = approvedEntry(w, 180);
  const { invoiceId } = call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [entryId] });
  const line = () => w.call('get_document', { documentId: invoiceId }).lines[0];
  call('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId: line().id, fields: { discount } }, { op: 'line_add', line: { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' } }] });
  return { w, call, invoiceId, line, entryId, status: () => w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').get(entryId).status };
}

for (const [name, discount, net] of [['10 %', pct, 43200], ['100 %', { percentBp: 10000 }, 0]]) {
  test(`hours with ${name}: they stay billed under the discount, the whole credit opens them, a part of it opens none`, () => {
    for (const part of [false, true]) {
      const b = hoursBilled(discount);
      assert.deepEqual([b.line().lineTotalMinor, b.status()], [net, 'billed']);
      assert.deepEqual(b.w.call('billing_link_check', { documentId: b.invoiceId }).findings, [], 'the hours fit the line before its discount');
      b.call('issue_invoice', { invoiceId: b.invoiceId });
      const cn = b.call('create_credit_note', { fromInvoiceId: b.invoiceId, ...(part ? { mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }, { position: 2 }] } : {}) }).document.id;
      b.call('issue_credit_note', { creditNoteId: cn });
      const r = b.call('billing_release_credited_time', { creditNoteId: cn });
      assert.deepEqual([r.releasedCount, b.status()], part ? [0, 'billed'] : [1, 'approved']);
    }
  });
}

// --- the link check ----------------------------------------------------------------------------------------

test('link check: a part at the order\'s terms fits, another discount is named, and the free line that fits is found', () => {
  const o = ordered(piece(4000, 1000, { amountMinor: 100 }));
  const findings = (id) => o.w.must('billing_link_check', { documentId: id }).findings.map((f) => [f.kind, f.differs ?? null]);
  const a = o.bill(1000);
  assert.deepEqual(findings(a), []);
  const [l] = o.get(a).lines;
  o.edit(a, [{ op: 'line_set', lineId: l.id, fields: { discount: null } }]);
  assert.deepEqual(findings(a), [['order_line_differs', ['discount']]]);
});

test('link check: a line that bills no order line is offered the one with the same discount only', () => {
  const o = ordered(piece(4000, 1000, { amountMinor: 100 }));
  const a = o.bill(1000);
  const { itemId } = o.get(a).lines[0];
  const add = (discount) => o.edit(a, [{ op: 'line_add', line: { itemId, description: 'Montage', quantityMilli: 2000, unitPriceMinor: 1000, taxCode: 'UST81', ...(discount ? { discount } : {}) } }]);
  const kinds = () => o.w.must('billing_link_check', { documentId: a }).findings.map((f) => [f.kind, f.line.position]);
  add(null);
  assert.deepEqual(kinds(), []);
  add({ amountMinor: 50 });
  assert.deepEqual(kinds(), [['order_line_open_again', 3]]);
});
