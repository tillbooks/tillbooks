// @ts-nocheck
/**
 * B03 US-B03.1: a purchase appears once, whether a match ran or not, and never disappears. The accrual of a received order
 * line falls by what the counted bills of the project bill of it. Through the real verbs, on card, list, budget and
 * drilldown (`figures`). `goods: false` is a book that never heard of goods on projects. Synthetic books only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { job } from '../inventory/stock-job-purchase-support.mjs';

const world = () => job({ goods: false });
const split = (j, id) => {
  const { cost } = j.figures(id);
  const b = j.card(id).costBreakdown;
  return [b.expensesMinor + b.purchasesMinor, b.accruedPurchasesMinor, cost];
};

test('order, receipt, bill without a match: once from the receipt to the bill, and after it is voided', () => {
  const j = world();
  const po = j.order([{ qty: 10, unitPriceRappen: 2100 }]);
  j.receive(po, [[po.lineIds[0], 10]]);
  assert.deepEqual(split(j), [0, 21000, 21000], 'received');
  const [billId] = j.draft(po);
  assert.deepEqual(split(j), [0, 21000, 21000], 'a draft counts nothing yet');
  j.post(billId);
  assert.deepEqual(split(j), [21000, 0, 21000], 'posted');
  j.w.must('void_vendor_bill', { vendorBillId: billId, idempotencyKey: j.key() });
  assert.deepEqual(split(j), [0, 21000, 21000], 'voided');
});

test('matched afterwards, and the match reversed: the total never moves', () => {
  const j = world();
  const { billId } = j.buy(10, { matched: false });
  assert.deepEqual(split(j), [20000, 0, 20000]);
  const m = j.match(billId);
  assert.deepEqual(split(j), [20000, 0, 20000], 'matched');
  j.w.must('match_three_way_reverse', { matchId: m.match.id, reason: 'Testfall', idempotencyKey: j.key() });
  assert.deepEqual(split(j), [20000, 0, 20000], 'reversed');
});

test('several bills for one order line, one of them matched, and the rest still accrued', () => {
  const j = world();
  const po = j.order([{ qty: 10 }]);
  j.receive(po, [[po.lineIds[0], 4]]);
  const [first] = j.draft(po);
  j.match(first);
  j.post(first);
  j.receive(po, [[po.lineIds[0], 3]], '2026-07-03');
  const [second] = j.draft(po, '2026-07-04');
  j.post(second);
  j.receive(po, [[po.lineIds[0], 3]], '2026-07-05');
  assert.deepEqual(split(j), [14000, 6000, 20000]);
  const [third] = j.draft(po, '2026-07-06');
  j.post(third);
  assert.deepEqual(split(j), [20000, 0, 20000]);
});

test('a draft somebody lowered to a part of the delivery leaves the rest accrued; a small price difference does not', () => {
  for (const [amountMinor, want] of [[12000, [12000, 8000, 20000]], [19700, [19700, 0, 19700]], [23000, [23000, 0, 23000]]]) {
    const j = world();
    const po = j.order([{ qty: 10 }]);
    j.receive(po, [[po.lineIds[0], 10]]);
    const [billId] = j.draft(po);
    j.edit(billId, { amountMinor });
    j.post(billId);
    assert.deepEqual(split(j), want, String(amountMinor));
  }
});

test('the bill or its line on another project, or on none: the order line stays where the bill does not count', () => {
  const cases = {
    'the bill names another project': [(j, id, other) => j.edit(id, { projectId: other }), [0, 20000], 20000],
    'its line names another project': [(j, id, other) => j.edit(id, { lines: [{ ...j.goodsLine(10), accountId: j.account('4000'), taxCode: 'VST-M', projectId: other }] }), [0, 20000], 20000],
    'half of its line is for another project': [
      (j, id, other) => j.edit(id, { lines: [{ ...j.goodsLine(10), accountId: j.account('4000'), taxCode: 'VST-M', splits: [{ projectId: j.projectId, percent: 60 }, { projectId: other, percent: 40 }] }] }),
      [12000, 8000], 8000,
    ],
  };
  for (const [name, [change, mine, theirs]] of Object.entries(cases)) {
    const j = world();
    j.set('bills.line_split', 'on');
    const other = j.project('Carport Aebi');
    const po = j.order([{ qty: 10 }]);
    j.receive(po, [[po.lineIds[0], 10]]);
    const [billId] = j.draft(po);
    change(j, billId, other);
    j.post(billId);
    assert.deepEqual(split(j).slice(0, 2), mine, name);
    assert.equal(j.card(other).costMinor, theirs, name);
  }
});

test('a discount line makes the goods cheaper, not fewer: nothing of the order stays accrued', () => {
  const j = world();
  const po = j.order([{ qty: 10 }]);
  j.receive(po, [[po.lineIds[0], 10]]);
  const [billId] = j.draft(po);
  const line = { accountId: j.account('4000'), taxCode: 'VST-M' };
  j.edit(billId, { lines: [{ ...line, text: 'Bretter', amountMinor: 20000 }, { ...line, text: 'Rabatt', kind: 'discount', amountMinor: 2000 }] });
  j.post(billId);
  assert.equal(split(j)[1], 0);
});

test('a read as of a day before the bill keeps the order line accrued', () => {
  const j = world();
  j.buy(10, { matched: false, day: '2026-07-16', billDay: '2026-07-20' });
  const b = (asOf) => j.card(j.projectId, { asOf }).costBreakdown.accruedPurchasesMinor;
  assert.deepEqual([b('2026-07-19'), b('2026-07-20')], [20000, 0]);
});

test('a bill with one line on a project and one on none: the order line nobody counts the bill for keeps its purchase', () => {
  const j = world();
  const other = j.project('Carport Aebi');
  const [a, b] = [j.order([{ qty: 10 }]), j.order([{ qty: 10, projectId: other }])];
  j.receive(a, [[a.lineIds[0], 10]]);
  j.receive(b, [[b.lineIds[0], 10]]);
  const billId = j.byHand([j.goodsLine(10), j.goodsLine(10, 2000, { projectId: undefined })]);
  j.link(billId, 1, a.lineIds[0]);
  j.link(billId, 2, b.lineIds[0]);
  assert.deepEqual([split(j), split(j, other)], [[20000, 0, 20000], [0, 20000, 20000]]);
});

test('a bill on no project counts for nobody: the order line keeps the purchase, matched or not', () => {
  for (const matched of [false, true]) {
    const j = world();
    const po = j.order([{ qty: 10 }]);
    j.receive(po, [[po.lineIds[0], 10]]);
    const billId = j.byHand([{ text: 'Bretter', amountMinor: 20000, projectId: undefined }]);
    if (matched) j.match(billId, { poId: po.poId });
    assert.deepEqual(split(j), [0, 20000, 20000], String(matched));
  }
});

test('one bill over the lines of two projects: each project keeps its own part', () => {
  const j = world();
  j.set('purchasing.bill_project_split', 'common');
  const other = j.project('Carport Aebi');
  const po = j.order([{ qty: 10 }, { qty: 5, projectId: other }]);
  j.receive(po, [[po.lineIds[0], 10], [po.lineIds[1], 5]]);
  const [billId] = j.draft(po);
  const line = { accountId: j.account('4000'), taxCode: 'VST-M', text: 'Bretter' };
  j.edit(billId, { lines: [{ ...line, amountMinor: 20000, projectId: j.projectId }, { ...line, amountMinor: 10000, projectId: other }] });
  j.post(billId);
  assert.deepEqual([split(j), split(j, other)], [[20000, 0, 20000], [10000, 0, 10000]]);
});

test('a service on an order, billed without a match, counts once', () => {
  const j = world();
  const po = j.order([{ itemId: undefined, description: 'Montage', qty: 3, unitPriceRappen: 9000 }]);
  j.receive(po, [[po.lineIds[0], 3]]);
  assert.deepEqual(split(j), [0, 27000, 27000]);
  j.post(j.draft(po)[0]);
  assert.deepEqual(split(j), [27000, 0, 27000]);
});

test('a bill typed by hand and linked to the order line counts once, by its quantity or by its amount', () => {
  for (const [line, want] of [
    [(j) => j.goodsLine(10, 1900), [19000, 0]],
    [(j) => j.goodsLine(6), [12000, 8000]],
    [() => ({ text: 'Bretter', amountMinor: 12000 }), [12000, 8000]],
  ]) {
    const j = world();
    const po = j.order([{ qty: 10 }]);
    j.receive(po, [[po.lineIds[0], 10]]);
    const billId = j.byHand([line(j)]);
    assert.equal(split(j)[1], 20000, 'nothing says the bill is for the order');
    j.link(billId, 1, po.lineIds[0]);
    assert.deepEqual(split(j).slice(0, 2), want);
  }
});

test('cartons: the bill of an order in cartons, drafted from it or typed by the piece or by the carton', () => {
  const cases = { drafted: null, pieces: [5, 2000], carton: [1, 10000] };
  for (const [name, typed] of Object.entries(cases)) {
    const j = world();
    j.set('purchasing.purchase_units', true);
    const po = j.order([{ qty: 3, unitPriceRappen: 10000, purchaseUnit: 'Karton', purchaseFactor: 5 }]);
    j.receive(po, [[po.lineIds[0], 1]]);
    if (typed === null) j.post(j.draft(po)[0]);
    else j.link(j.byHand([j.goodsLine(...typed)]), 1, po.lineIds[0]);
    assert.deepEqual(split(j), [10000, 0, 10000], name);
    j.receive(po, [[po.lineIds[0], 2]], '2026-07-05');
    assert.deepEqual(split(j), [10000, 20000, 30000], name);
  }
});

test('read as of a day before the bill, the purchase stands as received, matched or not', () => {
  for (const matched of [false, true]) {
    const j = world();
    j.buy(10, { matched, day: '2026-07-01', billDay: '2026-07-08' });
    // The clock of the book stands still, and an order counts from the day it was made.
    const ordered = () => j.w.store.db.prepare("UPDATE purchase_order SET created_at = '2026-06-01T08:00:00.000Z' WHERE workspace_id = ?").run(j.w.workspaceId);
    ordered();
    const at = (asOf) => j.card(j.projectId, { asOf }).costMinor;
    assert.deepEqual([at('2026-06-30'), at('2026-07-05'), at('2026-07-08')], [0, 20000, 20000], String(matched));
    // A month reads the accrual as billed today: the purchase stands in the month of its bill, once.
    j.buy(5, { matched, day: '2026-06-20', billDay: '2026-07-09' });
    ordered();
    assert.deepEqual([j.slice('2026-06-01', '2026-06-30'), j.slice('2026-07-01', '2026-07-31')], [0, 30000]);
  }
});

test('foreign currency: billed at another rate than ordered, nothing is left over', () => {
  for (const [ordered, billed, base] of [['0.90', '0.95', 19000], ['0.95', '0.80', 16000]]) {
    const j = world();
    j.rate('EUR', ordered, '2026-07-16');
    j.rate('EUR', billed, '2026-06-30');
    const po = j.order([{ qty: 10 }], { currency: 'EUR' });
    j.receive(po, [[po.lineIds[0], 10]]);
    j.post(j.draft(po)[0]);
    assert.deepEqual(split(j), [base, 0, base], `${ordered} ${billed}`);
  }
});

test('sent back and credited: the job keeps what stayed, without a match too', () => {
  const j = world();
  const { grId, billId } = j.buy(10, { matched: false });
  j.sendBack(grId, 5);
  j.credit(billId, 10000);
  assert.deepEqual(split(j), [10000, 0, 10000]);
});

test('§H-TENANT: another company\'s bill link and match on the same ids lower nothing here', () => {
  const j = world();
  const { billId } = j.buy(10, { matched: false });
  const other = job({ goods: false, book: { name: 'Schreinerei Nord AG', store: j.w.store, ids: j.w.ids } });
  const po = j.order([{ qty: 5 }]);
  j.receive(po, [[po.lineIds[0], 5]]);
  const db = j.w.store.db;
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO po_bill_link (workspace_id, bill_id, po_id, receipt_ids, po_line_ids, source, created_by, created_at, reserved) VALUES (?, ?, ?, '[]', '[]', 'draft_from_po', 'x', '2026-07-01', ?)")
    .run(other.w.workspaceId, billId, po.poId, JSON.stringify({ lines: { [po.lineIds[0]]: 5 }, receiptLines: {} }));
  db.pragma('foreign_keys = ON');
  assert.deepEqual(split(j), [20000, 10000, 30000]);
});
