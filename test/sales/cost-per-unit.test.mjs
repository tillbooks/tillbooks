// @ts-nocheck
/**
 * D00 US-D00.9 and D03 US-D03.22: a cost is recorded per stock unit and in francs. A line in another unit takes it with its
 * factor, a line in another currency at its rate, or the margin is unknown. Synthetic books, invented figures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { costOfLine } from '../../dist/core/sales/lineStamp.js';
import { parseRate } from '../../dist/core/fx/rateMath.js';
import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { book } from './so-w0-support.mjs';

/** A cable kept in metres at 0.80, also sold by the Bund of 25 m. */
function shop() {
  const w = book();
  const item = (more = {}) => w.must('create_item', { name: 'Kabel', unit: 'm', defaultUnitPriceMinor: 150, costPriceMinor: 80, defaultTaxCode: 'UST81', idempotencyKey: w.key('i'), ...more }).item.id;
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('s') });
  const itemId = item();
  w.must('item_unit_set', { itemId, unit: 'Bund', num: 25, den: 1, idempotencyKey: w.key('u') });
  const line = (quantityMilli, unitPriceMinor, more = {}) => ({ itemId, quantityMilli, unitPriceMinor, taxCode: 'UST81', ...more });
  const order = (lines, more = {}) => w.must('sales_order_create', { contactId: w.contactId, lines, idempotencyKey: w.key('o'), ...more }).salesOrder.id;
  const margin = (salesOrderId) => w.must('sales_order_get', { salesOrderId, includeMargin: true }).margin;
  const issued = (lines, more = {}) => {
    const id = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines, idempotencyKey: w.key('d'), ...more }).document.id;
    w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') });
    return id;
  };
  const sales = () => w.must('item_sales_summary', { period: 'all', itemId }).items[0];
  const rate = (r) => w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: r, asOf: '2026-07-16', source: 'manual', idempotencyKey: w.key('r') });
  return { w, item, itemId, line, order, margin, issued, sales, rate };
}

test('an order by the Bund costs 25 times the metre; by the metre as before', () => {
  const s = shop();
  // 3 x 37.00 = 111.00, 75 m x 0.80 = 60.00; and 10 m at 1.50, cost 8.00.
  const m = s.margin(s.order([s.line(3000, 3700, { unit: 'Bund' }), s.line(10000, 150)]));
  assert.deepEqual([m.lines.map((l) => l.marginMinor), m.totalMinor, m.complete], [[5100, 700], 5800, true]);
});

test('what an item earned: the Bund and the metre add up in metres, credits come off', () => {
  const s = shop();
  const id = s.issued([s.line(3000, 3700, { unit: 'Bund' }), s.line(10000, 150)]);
  const chf = { currency: 'CHF', netMinor: 12600, costedNetMinor: 12600, costMinor: 6800, marginMinor: 5800, marginBp: 4603, uncostedLines: 0 };
  assert.deepEqual([s.sales().quantityMilli, s.sales().byCurrency], [85000, [chf]]);
  const cn = s.w.must('create_credit_note', { fromInvoiceId: id, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }], idempotencyKey: s.w.key('cn') });
  s.w.must('issue_credit_note', { creditNoteId: cn.document?.id ?? cn.creditNote.id, idempotencyKey: s.w.key('icn') });
  // One Bund back: 37.00 of turnover, 25 m, 20.00 of cost.
  assert.deepEqual([s.sales().quantityMilli, s.sales().byCurrency[0].netMinor, s.sales().byCurrency[0].costMinor], [60000, 8900, 4800]);
});

test('an order in EUR: its amount at the rate on it, against the cost in francs; without a rate unknown, never EUR for CHF', () => {
  const s = shop();
  const itemId = s.item({ costPriceMinor: 9600 });
  const eur = () => s.order([{ itemId, quantityMilli: 1500, unitPriceMinor: 10000, taxCode: 'UST81' }], { currency: 'EUR' });
  const none = s.margin(eur());
  assert.deepEqual([none.lines[0].marginMinor, none.totalMinor, none.complete], [null, 0, false]);
  s.rate('0.94');
  // 1.5 x EUR 100.00 at 0.94 = CHF 141.00, cost 1.5 x 96.00 = 144.00.
  const m = s.margin(eur());
  assert.deepEqual([m.lines[0].marginMinor, m.totalMinor, m.complete, m.currency], [-300, -300, true, 'CHF']);
});

test('an order whose currency changed takes the rate it has now, with its lines sent again or not', () => {
  // One piece at 100.00, cost CHF 60.00; EUR 0.94 is on record, USD 0.80 only where named.
  for (const [from, to, usd, resend, margin, lineRate] of [
    ['EUR', 'USD', false, false, null], ['EUR', 'USD', false, true, null, null], ['EUR', 'USD', true, false, 2000], ['EUR', 'USD', true, true, 2000, '0.8'],
    ['CHF', 'EUR', false, false, 3400], ['EUR', 'CHF', false, true, 4000, null],
  ]) {
    const s = shop();
    s.rate('0.94');
    if (usd) s.w.must('record_exchange_rate', { baseCurrency: 'USD', rate: '0.80', asOf: '2026-07-16', source: 'manual', idempotencyKey: s.w.key('r') });
    const lines = [{ itemId: s.item({ costPriceMinor: 6000 }), quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }];
    const salesOrderId = s.order(lines, { currency: from });
    s.w.must('sales_order_update', { salesOrderId, currency: to, ...(resend ? { lines } : {}), idempotencyKey: s.w.key('up') });
    const said = s.margin(salesOrderId);
    const name = `${from} to ${to}, USD ${usd}, lines ${resend}`;
    assert.deepEqual([said.lines[0].marginMinor, said.complete], [margin, margin !== null], name);
    if (lineRate !== undefined) assert.equal(Number(s.w.must('sales_order_get', { salesOrderId }).lines[0].fxRate ?? 0), Number(lineRate ?? 0), name);
  }
});

test('sold in EUR: the cost at the rate the invoice was posted with, in EUR like the turnover', () => {
  const s = shop();
  s.rate('0.94');
  s.issued([s.line(2000, 4000, { unit: 'Bund' })], { currency: 'EUR' });
  // 50 m x CHF 0.80 = CHF 40.00 = EUR 42.55 at 0.94.
  const eur = s.sales().byCurrency[0];
  assert.deepEqual([eur.currency, eur.netMinor, eur.costMinor, eur.marginMinor, eur.uncostedLines], ['EUR', 8000, 4255, 3745, 0]);
  // A document without a posted rate: turnover, and a cost nobody can put into EUR.
  s.w.store.db.prepare('UPDATE document SET posted_entry_id = NULL WHERE workspace_id = ?').run(s.w.workspaceId);
  const blind = s.sales().byCurrency[0];
  assert.deepEqual([blind.netMinor, blind.costMinor, blind.marginMinor, blind.uncostedLines], [8000, null, null, 1]);
});

test('the cost of a line is exact until its one rounding, half away from zero', () => {
  assert.equal(costOfLine(80, 3000, { unit_num: 25, unit_den: 1 }), 6000);
  // 1 of 200 pieces to the kg at 10.90: 5.45 Rappen a piece, 10 pieces 54.5 -> 55, and -55 the other way.
  const piece = { unit_num: 1, unit_den: 200 };
  assert.deepEqual([costOfLine(1090, 1000, piece), costOfLine(1090, 10000, piece), costOfLine(1090, -10000, piece)], [5, 55, -55]);
  assert.deepEqual([costOfLine(80, 1500, {}), costOfLine(80, 1500, { unit_num: null, unit_den: null }), costOfLine(0, 1500, {})], [120, 120, 0]);
  assert.equal(costOfLine(4000, 1000, {}, parseRate('0.94')), 4255);
});

test('a credit by amount lowers turnover and margin, never the quantity or the cost', () => {
  const s = shop();
  const itemId = s.item({ costPriceMinor: 4000 });
  const figure = (more = {}) => s.w.must('item_sales_summary', { period: 'all', itemId, ...more }).items[0];
  const credit = (fromInvoiceId, more) => {
    const cn = s.w.must('create_credit_note', { fromInvoiceId, mode: 'partial', idempotencyKey: s.w.key('cn'), ...more });
    s.w.must('issue_credit_note', { creditNoteId: cn.document?.id ?? cn.creditNote.id, idempotencyKey: s.w.key('icn') });
  };
  const id = s.issued([{ itemId, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
  assert.equal(figure().byCurrency[0].marginBp, 6000);
  credit(id, { amountMinor: 500 });
  // 95.00 of turnover, cost 40.00: 55.00, 57.9 %.
  assert.deepEqual([figure().quantityMilli, figure().byCurrency], [1000, [{ currency: 'CHF', netMinor: 9500, costedNetMinor: 9500, costMinor: 4000, marginMinor: 5500, marginBp: 5789, uncostedLines: 0 }]]);

  // The whole price as an amount is still money: the piece stays with the customer, and so does its cost.
  const second = s.issued([{ itemId, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
  credit(second, { amountMinor: 10000 });
  assert.deepEqual([figure().quantityMilli, figure().byCurrency[0].netMinor, figure().byCurrency[0].costMinor, figure().byCurrency[0].marginMinor], [2000, 9500, 8000, 1500]);
  // The piece itself comes back: with its cost.
  const third = s.issued([{ itemId, quantityMilli: 2000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
  credit(third, { lines: [{ position: 1, quantityMilli: 1000 }] });
  assert.deepEqual([figure().quantityMilli, figure().byCurrency[0].netMinor, figure().byCurrency[0].costMinor], [3000, 19500, 12000]);
});

test('a credit by amount against a line without a cost stays out of the margin, as that line does', () => {
  const s = shop();
  const itemId = s.item({ costPriceMinor: null });
  const line = { itemId, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' };
  const without = s.issued([line]);
  s.w.must('update_item', { itemId, patch: { costPriceMinor: 4000 }, idempotencyKey: s.w.key('c') });
  s.issued([line]);
  const cn = s.w.must('create_credit_note', { fromInvoiceId: without, mode: 'partial', amountMinor: 500, idempotencyKey: s.w.key('cn') });
  s.w.must('issue_credit_note', { creditNoteId: cn.document?.id ?? cn.creditNote.id, idempotencyKey: s.w.key('icn') });
  const [f] = s.w.must('item_sales_summary', { period: 'all', itemId }).items;
  assert.deepEqual([f.quantityMilli, f.byCurrency], [2000, [{ currency: 'CHF', netMinor: 19500, costedNetMinor: 10000, costMinor: 4000, marginMinor: 6000, marginBp: 6000, uncostedLines: 2 }]]);
});

test('more credited than sold: the margin is said, a percentage is not', () => {
  const s = shop();
  const itemId = s.item({ costPriceMinor: 4000 });
  const id = s.issued([{ itemId, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
  // Credited thirteen months later, so the last twelve hold the credit alone.
  const later = { ...s.w.ctx, origin: undefined, clock: fixedClock('2027-08-16T00:00:00.000Z') };
  const cn = getAction('create_credit_note').run(later, { workspaceId: s.w.workspaceId, fromInvoiceId: id, mode: 'partial', amountMinor: 10000, idempotencyKey: s.w.key('cn') });
  assert.ok(getAction('issue_credit_note').run(later, { workspaceId: s.w.workspaceId, creditNoteId: cn.document?.id ?? cn.creditNote.id, idempotencyKey: s.w.key('icn') }).ok);
  const said = (period) => {
    const [c] = s.w.must('item_sales_summary', { period, itemId, asOf: '2027-08-20' }).items[0].byCurrency;
    return [c.netMinor, c.costMinor, c.marginMinor, c.marginBp];
  };
  // Nothing is left of the price, and the piece is gone.
  assert.deepEqual(said('all'), [0, 4000, -4000, null]);
  assert.deepEqual(said('last_12_months'), [-10000, 0, -10000, null]);
});

test('a credit by amount in EUR lowers the margin in EUR', () => {
  const s = shop();
  s.rate('0.94');
  const itemId = s.item({ costPriceMinor: 4700, currency: 'EUR' });
  const id = s.issued([{ itemId, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }], { currency: 'EUR' });
  const cn = s.w.must('create_credit_note', { fromInvoiceId: id, mode: 'partial', amountMinor: 1000, idempotencyKey: s.w.key('cn') });
  s.w.must('issue_credit_note', { creditNoteId: cn.document?.id ?? cn.creditNote.id, idempotencyKey: s.w.key('icn') });
  // CHF 47.00 at 0.94 are EUR 50.00; EUR 90.00 stay: 40.00.
  const [c] = s.w.must('item_sales_summary', { period: 'all', itemId }).items[0].byCurrency;
  assert.deepEqual([c.currency, c.netMinor, c.costMinor, c.marginMinor, c.marginBp, c.uncostedLines], ['EUR', 9000, 5000, 4000, 4444, 0]);
});

test('on an invoice of several lines a credit by amount looks at the line it was given for', () => {
  const s = shop();
  const [free, itemId] = [s.item({ costPriceMinor: null }), s.item({ costPriceMinor: 4000 })];
  const line = (id, quantityMilli, unitPriceMinor) => ({ itemId: id, quantityMilli, unitPriceMinor, taxCode: 'UST81' });
  const figure = (id) => s.w.must('item_sales_summary', { period: 'all', itemId: id }).items[0];
  const credit = (fromInvoiceId, amountMinor) => {
    const cn = s.w.must('create_credit_note', { fromInvoiceId, mode: 'partial', amountMinor, idempotencyKey: s.w.key('cn') });
    s.w.must('issue_credit_note', { creditNoteId: cn.document?.id ?? cn.creditNote.id, idempotencyKey: s.w.key('icn') });
  };
  // A free line first: the credit has one line, and it was given for the second one of the invoice.
  credit(s.issued([line(free, 1000, 0), line(itemId, 1000, 10000)]), 500);
  assert.deepEqual([figure(itemId).quantityMilli, figure(itemId).lines, figure(itemId).byCurrency[0].marginMinor, figure(itemId).byCurrency[0].uncostedLines], [1000, 2, 5500, 0]);
  assert.deepEqual([figure(free).quantityMilli, figure(free).lines], [1000, 1]);
});

test('a share is of the turnover whose cost is known: with none left of it there is no percentage', () => {
  const s = shop();
  const itemId = s.item({ costPriceMinor: null });
  const line = { itemId, quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' };
  s.issued([line]);
  s.w.must('update_item', { itemId, patch: { costPriceMinor: 4000 }, idempotencyKey: s.w.key('c') });
  const cn = s.w.must('create_credit_note', { fromInvoiceId: s.issued([line]), mode: 'partial', amountMinor: 10000, idempotencyKey: s.w.key('cn') });
  s.w.must('issue_credit_note', { creditNoteId: cn.document?.id ?? cn.creditNote.id, idempotencyKey: s.w.key('icn') });
  const [c] = s.w.must('item_sales_summary', { period: 'all', itemId }).items[0].byCurrency;
  assert.deepEqual([c.netMinor, c.costedNetMinor, c.marginMinor, c.marginBp, c.uncostedLines], [10000, 0, -4000, null, 1]);
});

test('credit lines from before the kind was kept: the piece came back with its cost, 5.00 did not', () => {
  const s = shop();
  const itemId = s.item({ costPriceMinor: 4000 });
  const id = s.issued([{ itemId, quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' }]);
  for (const more of [{ lines: [{ position: 1, quantityMilli: 1000 }] }, { amountMinor: 500 }]) {
    const cn = s.w.must('create_credit_note', { fromInvoiceId: id, mode: 'partial', idempotencyKey: s.w.key('cn'), ...more });
    const creditNoteId = cn.document?.id ?? cn.creditNote.id;
    s.w.must('issue_credit_note', { creditNoteId, idempotencyKey: s.w.key('icn') });
    s.w.store.db.prepare('UPDATE document_line SET price_origin = NULL WHERE document_id = ?').run(creditNoteId);
  }
  const f = s.w.must('item_sales_summary', { period: 'all', itemId }).items[0];
  assert.deepEqual([f.quantityMilli, f.byCurrency[0].netMinor, f.byCurrency[0].costMinor, f.byCurrency[0].uncostedLines], [2000, 19500, 8000, 0]);
});
