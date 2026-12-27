/**
 * Non-author probes of the repair of R3-1 (critic, delta reading, 23.12.2026): what the earlier parts of a request count.
 *
 * `finding` probes assert the right behaviour and were red on f01dbbf8a (all LOW, repaired since); `held` probes are
 * green. The report: docs/planning/critics/purchase-units-critic-3.md, "Delta". Every call goes over the REST seam.
 *
 * SYNTHETIC BY CONSTRUCTION: invented suppliers (muster.example), items and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LIMIT, world } from './purchase-world.mjs';

const VAT = { taxCode: 'VST-M' };
const PALETTE = { factor: 144, price: 72_000, label: 'Palette' };

/** A limit of 100.00 and an approved request for `qty` of an item nobody has a price for (or at `cost`). */
function asked(/** @type {string} */ key, /** @type {number} */ qty, /** @type {{ cost?: number, currency?: string }} */ { cost, currency } = {}) {
  const s = world(key, { settings: { [LIMIT]: 10_000 } });
  s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9000', asOf: '2026-07-16', source: 'manual' });
  const itemId = s.must('create_item', { name: 'Muffe', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  const line = { itemId, description: 'Muffe', estimatedUnitCostRappen: cost, preferredSupplierId: s.vendor };
  const r = s.approve(s.submit(s.ask(qty, line, currency === undefined ? {} : { currency })));
  const typed = (/** @type {string} */ poId, /** @type {Record<string, unknown>[]} */ lines, /** @type {Record<string, unknown>} */ header = {}) =>
    s.must('po_upsert', { poId, supplierContactId: s.vendor, lines: lines.map((l) => ({ itemId, ...VAT, ...l })), ...header });
  return { ...s, itemId, r, typed, offer: (/** @type {number} */ priceRappen, /** @type {Record<string, unknown>} */ o = {}, supplier = s.vendor) => s.addPrice({ itemId, priceRappen, ...o }, supplier) };
}

/** An approved request for 10 pieces from a supplier who sells a Palette of 144 at 720.00. */
function palette(/** @type {string} */ key, /** @type {Record<string, unknown>} */ settings = {}) {
  const s = world(key, { ...PALETTE, settings: { [LIMIT]: 10_000, ...settings } });
  return { ...s, r: s.approve(s.submit(s.ask(10, { estimatedUnitCostRappen: undefined, preferredSupplierId: s.vendor }))) };
}

test('finding R3-3: a cancelled order whose bill is posted still costs what was billed', () => {
  const s = palette('billed', { 'purchasing.bill_control': 'ordered' });
  const poId = s.convert(s.r, { qty: 5, createAs: 'sent' }).purchaseOrderId;
  const bill = s.must('po_bill_draft', { poId }).bills[0];
  s.must('match_three_way_create', { billId: bill.vendorBillId, allowPartial: true });
  s.must('post_vendor_bill', { vendorBillId: bill.vendorBillId });
  s.must('po_cancel', { poId, reason: 'Testfall' });
  assert.equal(s.convert(s.r, { qty: 5, createAs: 'sent' }).returnedForApproval?.orderRappen, 144_000, 'CHF 720.00 approved, 720.00 billed, 720.00 more ordered');
});

test('finding R3-4: a draft split into two lines of the item counts both', () => {
  const s = asked('split', 100);
  s.typed(s.convert(s.r, { qty: 99 }).purchaseOrderId, [{ qty: 1, unitPriceRappen: 10 }, { qty: 98, unitPriceRappen: 6000 }]);
  s.offer(6000);
  assert.equal(s.convert(s.r, { qty: 1, createAs: 'sent' }).returnedForApproval?.orderRappen, 10 + 588_000 + 6000);
});

test('finding R3-5: a draft in francs of a request in euro counts what it says, in euro', () => {
  const s = asked('francs', 100, { currency: 'EUR' });
  s.typed(s.convert(s.r, { qty: 99 }).purchaseOrderId, [{ qty: 99, unitPriceRappen: 6000 }], { currency: 'CHF' });
  s.offer(50, { currency: 'EUR' });
  assert.equal(s.convert(s.r, { qty: 1, createAs: 'sent' }).purchaseOrderId, null, 'CHF 5940.00 against a limit of CHF 100.00');
});

test('held: a cancelled order comes back by no verb, so nobody orders twice under one approval', () => {
  const s = palette('back', { 'purchasing.allow_reopen': true });
  const poId = s.convert(s.r, { qty: 5, createAs: 'sent' }).purchaseOrderId;
  s.must('po_cancel', { poId, reason: 'Testfall' });
  assert.equal(s.convert(s.r, { qty: 5, createAs: 'sent' }).returnedForApproval, undefined);
  for (const [verb, input] of /** @type {[string, Record<string, unknown>][]} */ ([
    ['po_reopen', { reason: 'x' }],
    ['po_send', {}],
    ['po_revise', { reason: 'x' }],
    ['po_submit', {}],
    ['po_alternative_create', { supplierContactId: s.vendor2 }],
    ['po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, ...VAT }] }],
  ])) assert.equal(s.run(verb, { poId, ...input, idempotencyKey: s.k() }).error, 'invalid_transition', verb);
  assert.deepEqual(s.all('SELECT status FROM purchase_order ORDER BY rowid').map((o) => o.status), ['cancelled', 'sent']);
});

test('held: random parts, prices and cancellations: what goes on without a person is never above the limit and above what was judged', () => {
  let seed = 3;
  const rnd = (/** @type {number} */ n) => (seed = (seed * 48271) % 2147483647) % n;
  let returned = 0;
  for (let w = 0; w < 12; w += 1) {
    const s = asked(`rnd${w}`, 20);
    /** @type {Map<string, { qty: number, at: number, typed: number | null, live: boolean, draft: boolean }>} */
    const parts = new Map();
    let [price, judged, left] = [0, 0, 20];
    for (let i = 0; i < 14 && left > 0; i += 1) {
      const pick = [...parts.keys()][rnd(Math.max(1, parts.size))];
      const part = pick === undefined ? undefined : parts.get(pick);
      const act = rnd(6);
      if (act === 0 && price === 0) s.offer((price = 100 + rnd(900)));
      else if (act === 1 && pick !== undefined && part?.live && part.draft) s.typed(pick, [{ qty: part.qty, unitPriceRappen: (part.typed = rnd(2000)) }]);
      else if (act === 2 && pick !== undefined && part?.live) {
        s.must('po_cancel', { poId: pick, reason: 'Testfall' });
        part.live = false;
      } else {
        const qty = 1 + rnd(Math.min(left, 6));
        const before = [...parts.values()].filter((p) => p.live).reduce((a, p) => a + p.qty * (p.at > 0 ? p.at : (p.typed ?? price)), 0);
        const real = before + left * price;
        const c = s.convert(s.r, { qty, createAs: rnd(2) === 1 ? 'sent' : 'draft' });
        assert.equal(c.ok, true, JSON.stringify(c));
        if (c.purchaseOrderId === null) {
          assert.equal(c.returnedForApproval.orderRappen, real);
          assert.ok(real > judged, 'nobody is asked twice for one amount');
          judged = real;
          returned += 1;
          s.approve(s.r);
        } else {
          assert.ok(real < 10_000 || real <= judged, `${real} went out, ${judged} was judged`);
          left -= qty;
          parts.set(c.purchaseOrderId, { qty, at: price, typed: null, live: true, draft: !c.purchaseOrders[0].sent });
        }
      }
    }
  }
  assert.ok(returned > 0);
});

test('held: the trail and the conversions are only added to, and a replay asks once', () => {
  const s = asked('trail', 10);
  const rows = () => s.all('SELECT * FROM requisition_conversion_line ORDER BY rowid').concat(s.all('SELECT * FROM requisition_approval_event ORDER BY rowid')).map((r) => JSON.stringify(r));
  s.typed(s.convert(s.r, { qty: 8 }).purchaseOrderId, [{ qty: 8, unitPriceRappen: 6000 }]);
  const before = rows();
  const input = { requisitionId: s.r.id, supplierContactId: s.vendor, taxCodes: { [s.r.lines[0].id]: 'VST-M' }, lines: [{ lineId: s.r.lines[0].id, qtyMilli: 1000 }], idempotencyKey: 'once' };
  assert.equal(s.read('requisition_convert_to_po', input).returnedForApproval.orderRappen, 48_000);
  const after = rows();
  s.read('requisition_convert_to_po', input);
  assert.deepEqual(rows(), after);
  assert.deepEqual(before.filter((r) => !after.includes(r)), []);
  s.approve(s.r);
  assert.equal(s.convert(s.r, { qty: 1 }).returnedForApproval, undefined);
  assert.equal(s.convert(s.r, { qty: 1 }).returnedForApproval, undefined, 'approved once, asked once');
});

test('held: a request whose offer was chosen counts the chosen one, not the older draft that was kept (mutant N13)', () => {
  const s = asked('kept', 100);
  const poId = s.convert(s.r, { qty: 99 }).purchaseOrderId;
  s.offer(6000, {}, s.vendor2);
  const chosen = s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 }).alternativePoId;
  s.must('po_alternative_choose', { poId: chosen, others: 'keep' });
  s.typed(poId, [{ qty: 99, unitPriceRappen: 10 }]);
  s.offer(20);
  assert.equal(s.convert(s.r, { qty: 1, createAs: 'sent' }).returnedForApproval?.orderRappen, 594_000 + 20);
});

test('held: a conversion written before its amount was kept counts its share, and none once its order is cancelled (mutant N14)', () => {
  for (const cancelled of [false, true]) {
    const s = palette(`old-${cancelled}`);
    const poId = s.convert(s.r, { qty: 5 }).purchaseOrderId;
    s.db.prepare('UPDATE requisition_conversion_line SET order_total_rappen = NULL, order_main_milli = NULL WHERE workspace_id = ?').run(s.workspaceId);
    if (cancelled) s.must('po_cancel', { poId, reason: 'Testfall' });
    assert.equal(s.convert(s.r, { qty: 5 }).returnedForApproval?.orderRappen, cancelled ? undefined : 36_000 + 72_000);
  }
});

test('held: a request with a price keeps the approved amount when a part of it was cancelled (mutant N16)', () => {
  const s = asked('keeps', 10, { cost: 6000 });
  s.must('po_cancel', { poId: s.convert(s.r, { qty: 5 }).purchaseOrderId, reason: 'Testfall' });
  s.convert(s.r, { qty: 5 });
  const now = s.get(s.r.id);
  assert.deepEqual([now.status, now.totalEstimatedRappen, now.lines[0].estimatedTotalRappen], ['converted', 60_000, 60_000]);
});

test('held: the rest is valued at the supplier this order goes to (mutant N20)', () => {
  const s = asked('rest', 10);
  s.convert(s.r, { qty: 8 });
  s.offer(100);
  s.offer(5000, { purchaseUnit: 'Karton', purchaseFactor: 12 }, s.vendor2);
  assert.equal(s.convert(s.r, { qty: 1, supplier: s.vendor2 }).returnedForApproval?.orderRappen > 10_000, true);
});
