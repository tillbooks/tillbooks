/**
 * Non-author probes of the purchase unit and open order repair, round 2 (critic, 22.12.2026).
 *
 * `finding` probes assert the right behaviour and are RED on 9e811f414; `held` probes are attacks that failed, GREEN.
 * The report: docs/planning/critics/purchase-units-critic-2.md. Every call goes over the REST seam.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LIMIT, PALETTE, world } from './purchase-world.mjs';

const RATE = (/** @type {string} */ rate, asOf = '2026-07-16') => ({ baseCurrency: 'EUR', rate, asOf, source: 'manual' });
const sum = (/** @type {number[]} */ xs) => xs.reduce((a, b) => a + b, 0);

test('finding R2-1: with match_price_basis = receipt, bills drafted out of the order of the receipts add up to the order line', () => {
  const s = world('r21', { settings: { 'purchasing.match_price_basis': 'receipt' } });
  const po = s.order({ qty: 9, unitPriceMicro: 6_057_908, purchaseFactor: 1 });
  const total = s.lines(po)[0].total;
  /** @type {number[]} */
  const nets = [];
  const bill = (/** @type {Record<string, unknown>} */ of) => {
    for (const b of s.must('po_bill_draft', of).bills) {
      nets.push(b.netMinor);
      s.must('match_three_way_create', { billId: b.vendorBillId, allowPartial: true });
      s.must('post_vendor_bill', { vendorBillId: b.vendorBillId });
    }
  };
  const six = s.receive(po, 6);
  bill({ receiptIds: [six.grId] });
  const two = s.receive(po, 2);
  const one = s.receive(po, 1);
  assert.equal(six.value + two.value + one.value, total, 'the stock is exact');
  bill({ receiptIds: [one.grId] });
  bill({ poId: po });
  assert.equal(sum(nets), total, `posted ${nets.join(' + ')}`);
});

test('finding R2-2: a request with an empty cost is worth what the supplier asks, and waits for approval', () => {
  const s = world('r22', { settings: { [LIMIT]: 10_000 } });
  s.addPrice(PALETTE);
  // Ruling S44: a typed 0 is a free sample and stays 0.00. The empty cost of this finding is the one nobody sent.
  const r = s.submit(s.ask(10, { preferredSupplierId: s.vendor }));
  const c = s.convert(r, { createAs: 'sent' });
  const sent = s.all("SELECT total_base_rappen AS t FROM purchase_order WHERE status = 'sent'");
  assert.deepEqual(sent, [], `an order of 1 Palette (720.00) went out at ${JSON.stringify(sent)}, answer ${c.ok}`);
});

test('finding R2-3: a EUR request approved by the limit is judged again at the rate of the order', () => {
  const s = world('r23', { currency: 'EUR', price: 50_000, factor: 1, settings: { [LIMIT]: 50_000 } });
  s.must('record_exchange_rate', RATE('0.95', '2026-07-15'));
  const r = s.submit(s.need(1));
  assert.equal(r.status, 'approved', '475.00 is under the limit of 500.00');
  s.must('record_exchange_rate', RATE('1.05'));
  s.convert(r);
  const placed = s.all('SELECT total_base_rappen AS t FROM purchase_order');
  assert.ok(placed.every((p) => p.t <= 50_000), `ordered for CHF ${placed.map((p) => p.t / 100).join()} over a limit of 500.00`);
});

test('finding R2-4: three customers short of 1 piece each in one run share one carton', { todo: 'open by name (I00, D02 7b): each request rounds up to its own carton, as on develop' }, () => {
  const s = world('r24', { settings: { [LIMIT]: 0 } });
  for (let i = 0; i < 3; i += 1) s.salesOrder(1);
  for (const id of s.must('procurement_run_due').raisedRequisitionIds) s.convert(s.submit(s.get(id)));
  assert.equal(sum(s.all('SELECT line_total_rappen AS t FROM po_line').map((l) => l.t)), 6000);
});

test('held: one mixed book, and the commitment, scorecard, project, open lines and reorder list say the same', () => {
  const s = world('mix', { onHand: 4, point: 500 });
  const p = s.must('project_create', { name: 'Umbau', contactId: s.customer });
  const projectId = p.project?.id ?? p.projectId ?? p.id;
  const first = s.order({ qty: 3, projectId });
  s.receive(first, 1);
  const blanketId = s.agreement({ qty: 10, unitPriceRappen: 5000, purchaseUnit: 'Karton', purchaseFactor: 12, projectId });
  s.order({ qty: 2, projectId }, { blanketId });
  s.must('po_send', { poId: s.direct(s.salesOrder(10)) });
  s.must('po_cancel', { poId: s.order({ qty: 1 }), reason: 'Testfall' });
  // Unbilled: 3 x 60.00, 2 x 50.00 on the agreement, 1 x 60.00 direct.
  assert.equal(s.read('procurement_open_commitments').totals.open_value_rappen, 34_000);
  assert.equal(s.read('procurement_supplier_scorecard', { from_date: '2026-01-01', to_date: '2026-12-31' }).rows[0].openCommitmentRappen, 34_000);
  assert.equal(s.read('costing_project_pl', { projectId }).committedMinor + s.read('costing_project_pl', { projectId }).costBreakdown.accruedPurchasesMinor, 28_000);
  assert.deepEqual(s.read('po_open_lines').lines.map((/** @type {any} */ l) => l.openQty), [2, 2, 1]);
  assert.equal(s.list()[0].incomingQty, 48, '2 + 2 cartons; the direct one goes to the customer');
});

test('held: parts of a EUR line at two day rates are each worth their own day, and exact within a day', () => {
  const s = world('fx', { factor: 7, price: 1000, currency: 'EUR' });
  s.must('record_exchange_rate', RATE('0.95', '2026-07-14'));
  const po = s.order({ qty: 10, unitPriceRappen: 143, purchaseFactor: 1 }, { currency: 'EUR' });
  const a = s.receive(po, 3).value;
  s.must('record_exchange_rate', RATE('1.05'));
  assert.deepEqual([a, s.receive(po, 3).value, s.receive(po, 4).value], [408, 451, 601]);
});

test('held: a dearer unit and a rounding switched after the approval both send the request back to approval', () => {
  for (const [key, change] of /** @type {[string, (s: ReturnType<typeof world>) => void][]} */ ([
    ['h1', (s) => s.addPrice(PALETTE)],
    ['h2', (s) => s.set('purchasing.need_rounding', 'whole_units')],
  ])) {
    const s = world(key, { settings: key === 'h2' ? { 'purchasing.need_rounding': 'loose' } : {} });
    const r = s.approve(s.submit(s.need(10)));
    change(s);
    const c = s.convert(r, { createAs: 'sent' });
    assert.equal(c.requisition.status, 'pending_approval', key);
    assert.equal(s.count('purchase_order'), 0, key);
  }
});

test('held: the exact item cost survives a rename by file and the undo of a bulk act, and a typed equal cost ends it', () => {
  const s = world('cost', { factor: 7, price: 1000, settings: { 'purchasing.update_item_cost': 'on_receipt' } });
  s.db.prepare("UPDATE item SET item_sku = 'KB-1'").run();
  s.receive(s.order({ qty: 3 }), 3);
  const pair = () => Object.values(s.one('SELECT cost_price_minor, cost_exact_minor, cost_exact_milli FROM item'));
  assert.deepEqual(pair(), [143, 3000, 21_000]);
  s.must('items_upsert', { items: [{ sku: 'KB-1', name: 'Neu', costPriceMinor: 143 }] });
  assert.deepEqual(pair(), [143, 3000, 21_000]);
  const { actId } = s.must('items_upsert', { items: [{ sku: 'KB-1', costPriceMinor: 200 }] });
  assert.deepEqual(pair(), [200, null, null]);
  const dry = s.read('items_bulk_update', { itemIds: [s.item], revertOf: actId, dryRun: true });
  s.must('items_bulk_update', { itemIds: [s.item], revertOf: actId, digest: dry.digest });
  assert.deepEqual(pair(), [143, 3000, 21_000]);
  s.read('update_item', { itemId: s.item, patch: { costPriceMinor: 143 } });
  assert.deepEqual(pair(), [143, null, null]);
});

test('held: one Rappen above the approved amount goes back to approval', () => {
  const s = world('rp', { factor: 1, price: 1 });
  const r = s.approve(s.submit(s.need(10)));
  s.addPrice({ priceRappen: 11, purchaseUnit: 'Karton', purchaseFactor: 11, validFrom: '2020-02-01' });
  assert.deepEqual(s.convert(r).returnedForApproval, { approvedRappen: 10, orderRappen: 11, currency: 'CHF' });
});

test('held: a dearer EUR order is judged against the limit in francs', () => {
  const s = world('le', { currency: 'EUR', settings: { [LIMIT]: 10_000 } });
  s.must('record_exchange_rate', RATE('2'));
  const r = s.approve(s.submit(s.need(10)));
  s.addPrice({ priceRappen: 6500, currency: 'EUR', purchaseUnit: 'Karton', purchaseFactor: 13, validFrom: '2020-02-01' });
  assert.equal(s.convert(r).requisition.status, 'pending_approval', 'EUR 65.00 are CHF 130.00, over 100.00');
});

test('held: a line that got dearer is judged together with the line that is not ordered yet', () => {
  const s = world('tl');
  const other = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 10, trackStock: true }).item.id;
  const both = s.ask(10).lines.map(() => [s.item, other]).flat();
  const lines = both.map((itemId) => ({ itemId, description: 'Teil', qtyMilli: 10_000, estimatedUnitCostRappen: 500, preferredSupplierId: s.vendor }));
  const r = s.approve(s.submit(s.must('requisition_upsert', { neededBy: '2026-12-31', description: 'Bedarf', lines }).requisition));
  assert.equal(r.totalEstimatedRappen, 11_000);
  s.addPrice(PALETTE);
  assert.equal(s.convert(r).returnedForApproval.orderRappen, 77_000);
});
