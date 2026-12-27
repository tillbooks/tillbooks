/**
 * Non-author money critic at 90390a24f5: the Rappen of a converted price (4 x EUR 527.43 at 0.948 are CHF 2'000.01) followed
 * through receipt, stock value, bill, match, payment and return. Report: docs/planning/critics/purchase-lows-critic.md.
 * Every call goes over the REST seam. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './purchase-world.mjs';

const sum = (/** @type {number[]} */ a) => a.reduce((n, v) => n + v, 0);

/** Order `qty` at a converted price, in `receipts` and `bills` parts, pay it all and send everything back. */
function follow(/** @type {string} */ key, /** @type {{ price: number, rate: string, qty: number, receipts: number[], billEach?: boolean, returns: number[] }} */ o) {
  const s = world(key, { factor: 1, price: o.price });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: o.rate, asOf: '2026-07-16', source: 'manual' });
  const poId = s.order({ qty: o.qty }, { currency: 'EUR' });
  const line = s.one('SELECT line_total_rappen AS doc, line_total_base_rappen AS base FROM po_line WHERE po_id = ?', poId);
  /** @type {{ grId: string, grLineId: string, value: number }[]} */
  const got = [];
  /** @type {string[]} */
  const bills = [];
  const bill = () => bills.push(...s.must('po_bill_draft', { poId }).bills.map((/** @type {any} */ b) => b.vendorBillId));
  for (const q of o.receipts) {
    got.push(s.receive(poId, q));
    if (o.billEach === true) bill();
  }
  if (o.billEach !== true) bill();
  const nets = [];
  for (const billId of bills) {
    const e = s.read('match_three_way_evaluate', { billId }).evaluation;
    assert.equal(e.valueVarianceMinor, 0, `${key}: match`);
    s.must('match_three_way_create', { billId, allowPartial: true });
    const { vendorBill: b } = s.must('post_vendor_bill', { vendorBillId: billId });
    nets.push(b.netMinor);
    s.must('record_payment', { direction: 'outgoing', counterpartyKind: 'supplier', counterpartyId: s.vendor, date: '2026-07-16', amountMinor: b.grossMinor, currency: 'EUR', bankAccountId: s.one("SELECT id FROM account WHERE number = '1020'").id, intent: 'post_payment', allocations: [{ vendorBillId: billId, amountMinor: b.grossMinor }] });
  }
  const value = () => sum(s.all('SELECT total_cost_minor AS v, qty AS q FROM stock_movement').map((m) => (m.q < 0 ? -Math.abs(m.v) : m.v)));
  const stock = value();
  const saldo = (/** @type {string} */ number) => s.one('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS b FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number = ?', number);
  const payable = saldo('2000');
  const expense = saldo('4000');
  const uneven = s.all('SELECT entry_id FROM journal_line GROUP BY entry_id HAVING SUM(base_debit_minor) <> SUM(base_credit_minor)').length;
  // Everything goes back, in parts.
  const back = [...o.returns];
  for (const g of got) {
    let left = s.one('SELECT qty AS q FROM goods_receipt_doc_line WHERE id = ?', g.grLineId).q;
    while (left > 0) {
      const q = Math.min(left, back.shift() ?? left);
      const id = s.must('supplier_return_create', { grId: g.grId, returnDate: '2026-07-16', reasonCode: 'defective', lines: [{ grLineId: g.grLineId, qty: q }] }).supplierReturn.id;
      s.must('supplier_return_send', { returnId: id });
      left -= q;
    }
  }
  const ret = s.one('SELECT SUM(base_net_rappen) AS base, SUM(expected_net_minor) AS doc FROM supplier_return_line');
  return { line, received: sum(got.map((g) => g.value)), stock, nets: sum(nets), payable, expense, uneven, ret, left: value(), qty: s.stock() };
}

test("held: the odd Rappen of 4 x EUR 527.43 stands on every page and leaves nothing open", () => {
  for (const [receipts, billEach, returns] of /** @type {[number[], boolean, number[]][]} */ ([[[4], false, [4]], [[1, 1, 2], true, [1, 1, 1, 1]], [[3, 1], false, [2, 1, 1]], [[1, 1, 1, 1], true, []]])) {
    const r = follow(`r${receipts.join('')}${billEach}`, { price: 50_000, rate: '0.948', qty: 4, receipts, billEach, returns });
    assert.deepEqual(r.line, { doc: 210_972, base: 200_001 });
    assert.deepEqual([r.received, r.stock, r.nets, r.payable, r.uneven], [200_001, 200_001, 210_972, { b: 0 }, 0], JSON.stringify([receipts, r]));
    assert.deepEqual([r.ret, r.left, r.qty], [{ base: 200_001, doc: 210_972 }, 0, 0]);
    // One bill books 2'000.02 on 4000: its gross and its VAT are converted, the net is the rest (A17, as on develop).
    assert.ok(Math.abs(r.expense.b - 200_001) <= 1, JSON.stringify(r.expense));
  }
});

test('held: the same for invented prices, rates and parts', () => {
  let n = 0;
  for (const price of [7, 333, 1999, 123_457]) for (const rate of ['0.9371', '1.0849', '0.1313']) {
    n += 1;
    const receipts = [[7, 3], [1, 2, 3, 4], [10]][n % 3] ?? [10];
    const r = follow(`x${n}`, { price, rate, qty: 10, receipts, billEach: n % 2 === 0, returns: [2, 1, 3, 1] });
    assert.deepEqual([r.received, r.stock, r.nets, r.payable, r.uneven, r.ret, r.left, r.qty], [r.line.base, r.line.base, r.line.doc, { b: 0 }, 0, r.line, 0, 0].map((v, i) => (i === 5 ? { base: r.line.base, doc: r.line.doc } : v)), JSON.stringify([price, rate, receipts, r]));
  }
});
