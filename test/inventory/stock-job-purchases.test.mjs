// @ts-nocheck
/**
 * J02 US-J02.9: which purchase the goods of a job are. Cost = what the purchases count today, plus what the store gave,
 * less the purchase price of the quantity that came out of the store. Through the real verbs; every figure is read on the
 * card, in the list, in the budget and as the sum of the drilldown rows (`figures`). Synthetic books only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { job } from './stock-job-purchase-support.mjs';

const F = (purchases, off, goods, cost) => ({ purchases, off, goods, cost });

test('sent back in part and credited, bought again on a second order: all ten count once', () => {
  const j = job();
  const first = j.buy(10, { price: 2100 });
  j.sendBack(first.grId, 5);
  j.credit(first.billId, 10500);
  j.buy(5, { price: 2100, day: '2026-07-05' });
  assert.equal(j.figures().cost, 21000, 'before the taking');
  j.take(10);
  assert.deepEqual(j.figures(), F(21000, 21000, 21000, 21000));
});

test('a price credit is not guessed to be goods: the purchase comes off at its own price', () => {
  for (const [taken, want] of [[5, F(10000, 10000, 10000, 10000)], [8, F(10000, 16000, 16000, 10000)], [10, F(10000, 20000, 20000, 10000)]]) {
    const j = job();
    const { billId } = j.buy(10);
    j.credit(billId, 10000);
    j.take(taken);
    assert.deepEqual(j.figures(), want, `${taken} taken`);
  }
});

test('goods and advice on one bill, all goods sent back: goods of the old stock are new cost, the advice stays', () => {
  const j = job();
  const po = j.order([{ qty: 10 }, { itemId: undefined, description: 'Beratung', qty: 1, unitPriceRappen: 10000 }]);
  const grId = j.receive(po, [[po.lineIds[0], 10], [po.lineIds[1], 1]]);
  const [billId] = j.draft(po);
  j.match(billId);
  j.post(billId);
  j.sendBack(grId, 10);
  j.credit(billId, 20000);
  j.stock(10, 2000);
  j.take(10);
  assert.deepEqual(j.figures(), F(10000, 0, 20000, 30000));
});

test('a credit typed by hand and goods bought again: both purchases come off', () => {
  const j = job();
  const { billId } = j.buy(10);
  j.credit(billId, 10000);
  j.buy(5, { day: '2026-07-05' });
  j.take(10);
  assert.deepEqual(j.figures(), F(20000, 20000, 20000, 20000));
});

test('sent back, not credited yet: the bill is still owed in full, the pieces that are gone do not come off', () => {
  for (const reopen of ['reopen', 'close']) {
    const j = job();
    j.set('supplier_returns.reopen_on_return', reopen);
    const { grId } = j.buy(10);
    j.sendBack(grId, 5);
    j.take(5);
    assert.deepEqual(j.figures(), F(20000, 10000, 10000, 20000), reopen);
    // Five more from the old stock were never bought for the job.
    j.stock(5, 2000);
    j.take(5);
    assert.deepEqual(j.figures(), F(20000, 10000, 20000, 30000), reopen);
  }
});

test('known limit: a credit for all goods without a supplier return reads as a price credit', () => {
  const j = job();
  j.stock(20, 2000);
  const billId = j.byHand([j.goodsLine(10), { text: 'Beratung', amountMinor: 10000 }]);
  j.credit(billId, 20000);
  j.take(10);
  assert.deepEqual(j.figures(), F(10000, 20000, 20000, 10000));
});

test('returned goods delivered again on the same order are bought once and come off in full', () => {
  const j = job();
  const bought = j.buy(10, { matched: false });
  j.sendBack(bought.grId, 5);
  j.receive(bought, [[bought.lineIds[0], 5]], '2026-07-05');
  j.take(10);
  assert.deepEqual(j.figures(), F(20000, 20000, 20000, 20000));
});

test('sent back before the bill: the bill holds only what stayed, and that comes off', () => {
  const j = job();
  const po = j.order([{ qty: 10 }]);
  const grId = j.receive(po, [[po.lineIds[0], 10]]);
  j.sendBack(grId, 5);
  const [billId] = j.draft(po, '2026-07-04');
  j.match(billId);
  j.post(billId);
  j.take(5);
  assert.deepEqual(j.figures(), F(10000, 10000, 10000, 10000));
});

test('a return that was reversed, cancelled or only drafted takes nothing away', () => {
  const j = job();
  const { grId } = j.buy(10);
  const returnId = j.sendBack(grId, 5);
  j.w.must('supplier_return_reverse', { returnId, idempotencyKey: j.key() });
  const grLineId = j.w.must('goods_receipt_get', { grId }).goodsReceipt.lines[0].id;
  j.w.must('supplier_return_create', { grId, returnDate: '2026-07-03', lines: [{ grLineId, qty: 4 }], idempotencyKey: j.key() });
  j.take(10);
  assert.deepEqual(j.figures(), F(20000, 20000, 20000, 20000));
});

test('cartons: a returned carton takes its pieces with it', () => {
  const j = job();
  j.set('purchasing.purchase_units', true);
  const { grId } = j.buy(2, { price: 10000, purchaseUnit: 'Karton', purchaseFactor: 5 });
  j.sendBack(grId, 1);
  j.stock(5, 2000);
  j.take(10);
  assert.deepEqual(j.figures(), F(20000, 10000, 20000, 30000));
});

test('a bill typed by hand and linked to its order line knows the return as well', () => {
  const j = job();
  const po = j.order([{ qty: 10 }]);
  const grId = j.receive(po, [[po.lineIds[0], 10]]);
  const billId = j.byHand([j.goodsLine(10), { text: 'Beratung', amountMinor: 10000 }]);
  j.link(billId, 1, po.lineIds[0]);
  j.sendBack(grId, 10);
  j.credit(billId, 20000);
  j.stock(10, 2000);
  j.take(10);
  assert.deepEqual([j.figures().off, j.figures().goods], [0, 20000]);
});

test('the lines of one bill come off each at its own price; one credit over both stays one reduction', () => {
  const j = job();
  const second = j.item('Eichenbrett');
  const billId = j.byHand([j.goodsLine(10), j.goodsLine(5, 3000, { itemId: second })]);
  j.credit(billId, 6000);
  j.stock(10, 2000);
  j.w.must('inventory_move', { itemId: second, locationId: j.locationId, qty: 5, movementType: 'receipt', unitCostMinor: 3000, effectiveDate: '2026-06-01', idempotencyKey: j.key() });
  j.take(10);
  assert.deepEqual(j.figures(), F(29000, 20000, 20000, 29000));
  j.take(5, { itemId: second });
  assert.deepEqual(j.figures(), F(29000, 35000, 35000, 29000));
});

test('foreign currency: the purchase comes off at the rate of its bill, whatever the order was booked at', () => {
  for (const [ordered, billed, base] of [['0.90', '0.95', 19000], ['0.95', '0.90', 18000]]) {
    const j = job();
    j.rate('EUR', ordered, '2026-07-16');
    j.rate('EUR', billed, '2026-06-30');
    const po = j.order([{ qty: 10 }], { currency: 'EUR' });
    const grId = j.receive(po, [[po.lineIds[0], 10]]);
    const [billId] = j.draft(po);
    j.match(billId);
    j.post(billId);
    const before = j.figures();
    assert.equal(before.cost, base);
    j.take(9);
    assert.deepEqual([j.figures().purchases, j.figures().off], [base, (9 * base) / 10], `${ordered} ${billed}`);
    j.sendBack(grId, 1, '2026-07-12');
    j.stock(1, 2000);
    j.take(1);
    assert.deepEqual([j.figures().purchases, j.figures().off], [base, (9 * base) / 10], 'the returned piece does not come off');
  }
});

test('months add up with a credit and a return in a later month than the bill', () => {
  for (const back of [false, true]) {
    for (const takeDay of ['2026-06-10', '2026-07-10']) {
      const j = job();
      const { billId, grId } = j.buy(10, { day: '2026-06-02' });
      j.take(back ? 5 : 10, { effectiveDate: takeDay });
      if (back) j.sendBack(grId, 5, '2026-07-03');
      const [june, july, all] = [j.slice('2026-06-01', '2026-06-30'), j.slice('2026-07-01', '2026-07-31'), j.slice(undefined, '2026-07-31')];
      assert.deepEqual([june + july, all], [20000, 20000], `${back} ${takeDay}`);
      // A credit belongs to no month of the budget; what the goods add to a month does not move with it.
      j.credit(billId, 4000);
      assert.deepEqual([j.slice('2026-06-01', '2026-06-30'), j.slice('2026-07-01', '2026-07-31')], [june, july]);
      assert.equal(j.slice(undefined, '2026-07-31'), 16000);
    }
  }
});

test('goods taken from the store: the bill without a match covers them like a matched one', () => {
  const j = job();
  const po = j.order([{ qty: 10 }]);
  j.receive(po, [[po.lineIds[0], 10]]);
  j.take(6);
  assert.equal(j.figures().cost, 20000, 'accrued');
  const [billId] = j.draft(po);
  j.edit(billId, { amountMinor: 12000 });
  j.post(billId);
  j.take(4);
  assert.deepEqual(j.figures(), { purchases: 20000, off: 20000, goods: 20000, cost: 20000 });
});

const vat = (j, line) => ({ accountId: j.account('4000'), taxCode: 'VST-M', ...line });

test('a bill on no project bought for nobody: the return is missing on the accrued order line of the job', () => {
  for (const [reopen, cost] of [['reopen', 20000], ['close', 30000]]) {
    const j = job();
    j.set('supplier_returns.reopen_on_return', reopen);
    j.stock(10, 2000);
    const po = j.order([{ qty: 10 }]);
    const grId = j.receive(po, [[po.lineIds[0], 10]]);
    j.link(j.byHand([j.goodsLine(10, 2000, { projectId: undefined })]), 1, po.lineIds[0]);
    j.sendBack(grId, 5);
    j.take(10);
    assert.equal(j.figures().cost, cost, reopen);
  }
});

test('an article beside the order on a matched bill counts once when it is taken', () => {
  const j = job();
  const oak = j.item('Eichenbrett');
  j.w.must('inventory_move', { itemId: oak, locationId: j.locationId, qty: 5, movementType: 'receipt', unitCostMinor: 3000, effectiveDate: '2026-06-01', idempotencyKey: j.key() });
  const po = j.order([{ qty: 10 }]);
  j.receive(po, [[po.lineIds[0], 10]]);
  const [billId] = j.draft(po);
  j.edit(billId, { lines: [vat(j, j.goodsLine(10)), vat(j, j.goodsLine(5, 3000, { itemId: oak }))] });
  j.w.must('match_three_way_override', { billId, reason: 'Zusatz', idempotencyKey: j.key() });
  j.post(billId);
  j.take(5, { itemId: oak });
  assert.deepEqual(j.figures(), F(35000, 15000, 15000, 35000));
  j.take(10);
  assert.deepEqual(j.figures(), F(35000, 35000, 35000, 35000));
  j.credit(billId, 5000);
  assert.deepEqual(j.figures(), F(30000, 35000, 35000, 30000));
});

test('a matched bill that names only another article than its order bought what was ordered, and beside it only money the match does not explain', () => {
  for (const [qty, extra] of [[10, 0], [12, 4000]]) {
    const j = job();
    const oak = j.item('Eichenbrett');
    const po = j.order([{ qty: 10 }]);
    j.receive(po, [[po.lineIds[0], 10]]);
    const [billId] = j.draft(po);
    j.edit(billId, { lines: [vat(j, j.goodsLine(qty, 2000, { itemId: oak }))] });
    j.w.must('match_three_way_override', { billId, reason: 'anderer Artikel', idempotencyKey: j.key() });
    j.post(billId);
    j.take(10);
    // The goods taken are the ordered ones, already paid for by this bill: 200.00 once, and what the bill asks beyond it.
    assert.deepEqual(j.figures(), F(20000 + extra, 20000, 20000, 20000 + extra));
    // The other article comes from the store's own purchase: a sixth of it (2 of 12) is what the bill bought beside its order.
    if (extra > 0) {
      j.w.must('inventory_move', { itemId: oak, locationId: j.locationId, qty: 12, movementType: 'receipt', unitCostMinor: 2000, effectiveDate: '2026-06-01', idempotencyKey: j.key() });
      j.take(1, { itemId: oak });
      assert.deepEqual(j.figures(), F(24000, 22000, 22000, 24000));
      j.take(11, { itemId: oak });
      assert.deepEqual(j.figures(), F(24000, 24000, 44000, 44000));
    }
  }
});

test('an article beside the match that is linked to another order keeps that link: what went back does not come off', () => {
  const j = job();
  const oak = j.item('Eichenbrett');
  j.w.must('inventory_move', { itemId: oak, locationId: j.locationId, qty: 5, movementType: 'receipt', unitCostMinor: 3000, effectiveDate: '2026-06-01', idempotencyKey: j.key() });
  const first = j.order([{ qty: 10 }]);
  const second = j.order([{ qty: 5, itemId: oak, unitPriceRappen: 3000 }]);
  j.receive(first, [[first.lineIds[0], 10]]);
  const grId = j.receive(second, [[second.lineIds[0], 5]]);
  const [billId] = j.draft(first);
  j.edit(billId, { lines: [vat(j, j.goodsLine(10)), vat(j, j.goodsLine(5, 3000, { itemId: oak }))] });
  j.link(billId, 2, second.lineIds[0]);
  j.w.must('match_three_way_override', { billId, reason: 'Zusatz', idempotencyKey: j.key() });
  j.post(billId);
  j.sendBack(grId, 5);
  j.take(5, { itemId: oak });
  assert.equal(j.figures().cost, 50000);
});

test('random streams of orders, returns, credits and takings: the job costs what it kept and what it took beyond, at one price', () => {
  let seed = 11;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 25; run += 1) {
    const j = job();
    const plain = rnd(2) * 6;
    if (plain > 0) j.stock(plain, 2000);
    let have = plain;
    const bills = [];
    const log = [`stock ${plain}`];
    let taken = 0;
    for (let k = 0; k < 7; k += 1) {
      const op = bills.length === 0 ? 0 : rnd(3);
      const day = `2026-07-0${k + 1}`;
      if (op === 0) {
        const qty = 1 + rnd(9);
        bills.push({ ...j.buy(qty, { day, matched: rnd(2) === 0 }), left: qty });
        have += qty;
        log.push(`buy ${qty}`);
      } else if (op === 1) {
        const b = bills[rnd(bills.length)];
        const qty = Math.min(b.left, have, 1 + rnd(5));
        if (qty === 0) continue;
        j.sendBack(b.grId, qty, day);
        j.credit(b.billId, qty * 2000, day);
        b.left -= qty;
        have -= qty;
        log.push(`back ${qty}`);
      } else {
        const qty = Math.min(have, 1 + rnd(8));
        if (qty === 0) continue;
        j.take(qty, { effectiveDate: day });
        have -= qty;
        taken += qty;
        log.push(`take ${qty}`);
      }
    }
    const kept = bills.reduce((s, b) => s + b.left, 0);
    assert.equal(j.card().costMinor, 2000 * Math.max(kept, taken), log.join(', '));
    j.w.store.db.close();
  }
});
