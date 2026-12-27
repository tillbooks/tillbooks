/**
 * Non-author probes of the purchase unit and unknown price repair, round 3 (critic, 23.12.2026).
 *
 * `finding` probes assert the right behaviour and were red on 19cc47a81. R3-1 is repaired; R3-2 (LOW, open by name) and
 * R3-D1 (an old hole of develop outside this unit) stay `todo`;
 * `held` probes are attacks that failed, green. The report: docs/planning/critics/purchase-units-critic-3.md.
 * Every call goes over the REST seam.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { world } from './purchase-world.mjs';

const sum = (/** @type {number[]} */ xs) => xs.reduce((a, b) => a + b, 0);
const VAT = { taxCode: 'VST-M' };

/** The world with a second item nobody has a price for. */
function unpriced(/** @type {string} */ key, /** @type {Record<string, unknown>} */ settings = {}) {
  const s = world(key, { settings });
  const itemId = s.must('create_item', { name: 'Muffe', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const ask = (/** @type {number} */ qty, /** @type {Record<string, unknown>} */ line = {}) =>
    s.submit(s.ask(qty, { itemId, description: 'Muffe', estimatedUnitCostRappen: undefined, preferredSupplierId: s.vendor, ...line }));
  return { ...s, itemId, ask };
}

/** Bills what the order has open, matches and posts it. */
function bill(/** @type {ReturnType<typeof world>} */ s, /** @type {Record<string, unknown>} */ of) {
  const b = s.must('po_bill_draft', of).bills[0];
  s.must('match_three_way_create', { billId: b.vendorBillId, allowPartial: true });
  s.must('post_vendor_bill', { vendorBillId: b.vendorBillId });
  return b;
}

test('finding R3-1: the last part of a request counts the parts ordered before anybody knew the price', () => {
  const s = unpriced('r31', { 'requisitions.approval_threshold_rappen': 10_000 });
  const r = s.approve(s.ask(100));
  assert.equal(s.convert(r, { qty: 99 }).ok, true, 'a draft, its price not known');
  s.addPrice({ itemId: s.itemId, priceRappen: 6000 });
  s.convert(r, { qty: 1, createAs: 'sent' });
  assert.equal(s.get(r.id).totalEstimatedRappen, 600_000);
  assert.equal(s.get(r.id).status, 'pending_approval', 'CHF 6000.00 against a limit of CHF 100.00');
});

test('held: the same request comes back to approval when the price is known before the first part, or before a part that is not the last', () => {
  for (const first of [0, 50]) {
    const s = unpriced(`r31b-${first}`, { 'requisitions.approval_threshold_rappen': 10_000 });
    const r = s.approve(s.ask(100));
    if (first > 0) s.convert(r, { qty: first });
    s.addPrice({ itemId: s.itemId, priceRappen: 6000 });
    s.convert(r, { qty: 1, createAs: 'sent' });
    assert.equal(s.get(r.id).status, 'pending_approval');
    assert.equal(s.count('purchase_order'), first > 0 ? 1 : 0, 'nothing more was ordered');
  }
});

test('finding R3-2: a bill voided in the middle and drafted again still leaves the bills at the order line', { todo: 'LOW, open by name in D02 section 7b, with the reason' }, () => {
  const s = world('r32', { factor: 1, price: 500 });
  const po = s.order({ qty: 4, unitPriceMicro: 6_057_908 });
  s.receive(po, 2);
  const first = bill(s, { poId: po });
  s.receive(po, 1);
  const second = bill(s, { poId: po });
  s.must('void_vendor_bill', { vendorBillId: first.vendorBillId, reason: 'falsch erfasst' });
  const again = bill(s, { poId: po });
  s.receive(po, 1);
  const last = bill(s, { poId: po });
  assert.equal(sum([second, again, last].map((b) => b.netMinor)), s.lines(po)[0]?.total);
});

for (const basis of ['order', 'receipt']) {
  test(`held: random parts billed in random order are the line and the ledger to the Rappen, match_price_basis = ${basis}`, () => {
    const s = world(`rand-${basis}`, { factor: 1, price: 500, settings: { 'purchasing.match_price_basis': basis } });
    let seed = 11;
    const rnd = (/** @type {number} */ n) => (seed = (seed * 48271) % 2147483647) % n;
    for (let i = 0; i < 12; i += 1) {
      const qty = 3 + rnd(12);
      const po = s.order({ qty, unitPriceMicro: 1_000_000 + rnd(9_000_000) });
      const receipts = [];
      for (let left = qty; left > 0; ) {
        const part = 1 + rnd(Math.min(left, 5));
        left -= part;
        receipts.push(s.receive(po, part).grId);
      }
      const nets = [];
      while (receipts.length > 0) nets.push(bill(s, { receiptIds: receipts.splice(rnd(receipts.length), 1) }).netMinor);
      const ledger = s.one(
        `SELECT SUM(l.debit_minor - l.credit_minor) AS v FROM journal_line l
           JOIN account a ON a.id = l.account_id AND a.number = '4000'
           JOIN vendor_bill b ON b.entry_id = l.entry_id
          WHERE b.workspace_id = ? AND EXISTS (SELECT 1 FROM po_bill_link k WHERE k.bill_id = b.id AND k.po_id = ?)`,
        s.workspaceId, po,
      ).v;
      assert.deepEqual([sum(nets), ledger], [s.lines(po)[0]?.total, s.lines(po)[0]?.total]);
    }
    assert.deepEqual(s.all('SELECT entry_id FROM journal_line GROUP BY entry_id HAVING SUM(base_debit_minor - base_credit_minor) <> 0'), []);
  });
}

test('held: no order with an unknown price leaves the house, whatever made it, and a typed 0.00 does', () => {
  const s = unpriced('ways', { 'purchasing.po_import': 'on' });
  const line = { itemId: s.itemId, qty: 2, ...VAT };
  const plain = s.must('po_upsert', { supplierContactId: s.vendor, lines: [line] }).poId;
  const sales = s.salesOrder(2);
  s.db.prepare('UPDATE so_line SET item_id = ? WHERE workspace_id = ? AND sales_order_id = ?').run(s.itemId, s.workspaceId, sales);
  const file = (/** @type {string} */ price) =>
    s.must('po_import', { mode: 'apply', csv: `Bestellung;Lieferant;Artikel;Text;Menge;Preis;Währung;MWST-Code\r\nX${price};Muster Teile AG;Muffe;Muffe;3;${price};CHF;VST-M` }).orders[0].poId;
  const ways = {
    plain,
    null: s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ ...line, unitPriceRappen: null }] }).poId,
    blanket: s.must('po_upsert', { supplierContactId: s.vendor, kind: 'blanket', validFrom: '2020-01-01', validTo: '2099-12-31', lines: [line] }).poId,
    copy: s.must('po_duplicate', { poId: plain }).poId,
    direct: s.direct(sales),
    file: file(''),
    request: s.convert(s.approve(s.ask(3)), { createAs: 'sent' }).purchaseOrderId,
  };
  for (const [way, poId] of Object.entries(ways)) {
    assert.equal(s.run('po_send', { poId, idempotencyKey: s.k() }).error, 'price_unknown', way);
    assert.equal(s.one('SELECT status FROM purchase_order WHERE id = ?', poId).status, 'draft', way);
  }
  for (const poId of [file('0'), s.draft({ itemId: s.itemId, qty: 1, unitPriceRappen: 0 })]) s.must('po_send', { poId });
});

test('held: nobody is stuck: a returned request takes a typed 0.00, and a draft without a price takes the offer that arrives', () => {
  const s = unpriced('out');
  const r = s.ask(3);
  assert.deepEqual([r.status, r.totalEstimatedRappen], ['pending_approval', null]);
  s.must('requisition_return', { requisitionId: r.id, reason: 'Preis fehlt' });
  s.must('requisition_upsert', { id: r.id, neededBy: '2026-12-31', lines: [{ itemId: s.itemId, description: 'Muffe', qtyMilli: 3000, estimatedUnitCostRappen: 0 }] });
  assert.deepEqual([s.submit(r).status, s.get(r.id).totalEstimatedRappen], ['approved', 0]);

  const poId = s.draft({ itemId: s.itemId, qty: 3 });
  s.addPrice({ itemId: s.itemId, priceRappen: 700 });
  s.must('po_upsert', { poId, supplierContactId: s.vendor, lines: [{ itemId: s.itemId, qty: 3, ...VAT }] });
  s.must('po_send', { poId });
  assert.equal(s.lines(poId)[0]?.total, 2100);
});

test('held: the stock account is the stock value after receipt, return, undone return and undone receipt, and a replay writes no row', () => {
  const s = world('gl', { factor: 7, price: 1000 });
  const asOf = String(s.deps.clock.now()).slice(0, 10);
  const step = (/** @type {number} */ value) => {
    const { run } = s.must('inventory_valuation_create', { asOf });
    const post = { runId: run.id, idempotencyKey: s.k() };
    s.read('inventory_valuation_post', post);
    const entries = s.count('journal_entry');
    s.read('inventory_valuation_post', post);
    assert.equal(s.count('journal_entry'), entries);
    const gl = s.one("SELECT SUM(l.base_debit_minor - l.base_credit_minor) AS v FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number = '1200' AND a.workspace_id = ?", s.workspaceId).v;
    assert.deepEqual([run.totalValueRappen, gl], [value, value]);
  };
  const po = s.order({ qty: 9 });
  const g = s.receive(po, 3);
  step(3000);
  const ret = s.must('supplier_return_create', { grId: g.grId, returnDate: asOf, reasonCode: 'defective', lines: [{ grLineId: g.grLineId, qty: 1 }] }).supplierReturn;
  s.must('supplier_return_send', { returnId: ret.id });
  step(2000);
  s.must('supplier_return_reverse', { returnId: ret.id, reason: 'Testfall' });
  step(3000);
  const more = s.receive(po, 2);
  step(5000);
  s.must('goods_receipt_reverse', { grId: more.grId, reason: 'Testfall' });
  step(3000);
  s.receive(po, 6);
  step(9000);
  assert.equal(s.stock(), 63);
});

test('held: a carton that becomes 10 pieces after the order leaves the order, its stock, its bill and its copy at 12', () => {
  const s = world('factor');
  const po = s.order({ qty: 2 });
  s.addPrice({ priceRappen: 5000, purchaseUnit: 'Karton', purchaseFactor: 10, validFrom: '2020-06-01' });
  assert.equal(s.receive(po, 2).value, 12_000);
  assert.equal(s.stock(), 24);
  assert.equal(bill(s, { poId: po }).netMinor, 12_000);
  assert.deepEqual(s.lines(s.must('po_duplicate', { poId: po }).poId), [{ pieces: 24, total: 12_000 }]);
});

test('finding R3-D1 (develop too): when the last piece leaves the stock, the valuation run takes its value off the stock account', { todo: 'develop has it, not of this unit' }, () => {
  const s = world('empty', { factor: 1, price: 1000 });
  const asOf = String(s.deps.clock.now()).slice(0, 10);
  const run = () => s.must('inventory_valuation_post', { runId: s.must('inventory_valuation_create', { asOf }).run.id });
  s.receive(s.order({ qty: 3 }), 3);
  run();
  s.must('stock_move', { itemId: s.item, locationId: s.location, qty: -3, reason: 'issue' });
  run();
  assert.equal(s.read('inventory_reconciliation_report', { asOf }).status, 'balanced', 'the stock is worth 0.00, account 1200 still says 30.00');
});

test('held: a request that is partly ordered keeps its currency when the first offer comes in EUR (mutant M10)', () => {
  const s = unpriced('cur', { 'requisitions.approval_threshold_rappen': 0 });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-07-16', source: 'manual' });
  const r = s.approve(s.ask(4));
  assert.equal(s.convert(r, { qty: 1 }).ok, true);
  s.addPrice({ itemId: s.itemId, priceRappen: 1000, currency: 'EUR' });
  assert.equal(s.convert(r, { qty: 1 }).ok, true);
  const now = s.get(r.id);
  assert.deepEqual([now.currency, now.totalEstimatedRappen], ['CHF', 3800], '4 at EUR 10.00, at 0.95');
});

test('held: the way of an approval refuses a draft order without a price, with its reason (mutant M28)', () => {
  const s = unpriced('route', { 'purchasing.approval_threshold_rappen': 10_000 });
  const poId = s.draft({ itemId: s.itemId, qty: 2 });
  const { preview } = s.read('approval_route_preview', { kind: 'purchase_order', documentId: poId });
  assert.deepEqual([preview.route.outcome, preview.route.reason], ['refused', 'price_unknown'], JSON.stringify(preview).slice(0, 400));
});
