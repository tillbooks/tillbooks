/**
 * What nobody priced is not 0.00 (I00 section "A cost nobody stated", ruling S44), and three smaller repairs of the same
 * round: bills that add up to the line in any order, a self-approved request judged at the day's rate, and the draft that
 * counts once the chosen offer is cancelled. Every call over REST; SYNTHETIC BY CONSTRUCTION (muster.example).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LIMIT, PALETTE, world } from './purchase-world.mjs';

/** @typedef {ReturnType<typeof world>} World */

const UNPRICED = 'requisitions.unpriced_approval';
const EMPTY = { estimatedUnitCostRappen: undefined };
const sum = (/** @type {number[]} */ xs) => xs.reduce((a, b) => a + b, 0);
const rate = (/** @type {World} */ s, /** @type {string} */ value, asOf = '2026-07-16') => s.must('record_exchange_rate', { baseCurrency: 'EUR', rate: value, asOf, source: 'manual' });
const status = (/** @type {World} */ s, /** @type {string} */ poId) => s.one('SELECT status FROM purchase_order WHERE id = ?', poId).status;
const sent = (/** @type {World} */ s) => s.all("SELECT id FROM purchase_order WHERE status = 'sent'").length;
/** An item no supplier and no item card has a price for, ordered from a supplier who sells none of it. */
const nobody = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ settings = {}) => {
  const s = world(key, { settings });
  s.db.prepare('DELETE FROM supplier_item_price').run();
  return s;
};
const cost = (/** @type {World} */ s, /** @type {number} */ minor) => s.db.prepare('UPDATE item SET cost_price_minor = ? WHERE id = ?').run(minor, s.item);

// --- a cost nobody stated -------------------------------------------------------------------------------------------

test('an empty cost takes price and currency of the offer that gives its unit', () => {
  const s = world('offer', { currency: 'EUR', settings: { [LIMIT]: 5000 } });
  rate(s, '0.9000');
  const r = s.ask(10, { ...EMPTY, preferredSupplierId: s.vendor });
  assert.deepEqual([r.currency, r.totalEstimatedRappen, r.lines[0].estimatedUnitCostRappen, r.lines[0].order.purchaseUnit], ['EUR', 6000, 500, 'Karton']);
  const c = s.convert(s.approve(s.submit(r)), { createAs: 'sent' });
  assert.deepEqual(s.one('SELECT currency, total_rappen AS t, status FROM purchase_order WHERE id = ?', c.purchaseOrderId), { currency: 'EUR', t: 6000, status: 'sent' });
});

test('a currency beside an empty cost never relabels the price of the offer', () => {
  const s = world('label', { currency: 'EUR' });
  const r = s.ask(10, EMPTY, { currency: 'CHF' });
  assert.deepEqual([r.currency, r.totalEstimatedRappen], ['EUR', 6000]);
});

test('beside a cost in francs an offer in EUR is converted at the rate of the day, and without a rate it is not known', () => {
  for (const [key, value, total] of /** @type {[string, string | null, number | null][]} */ ([['mix', '0.9000', 1000 + 5400], ['norate', null, null]])) {
    const s = world(key, { currency: 'EUR' });
    if (value !== null) rate(s, value);
    const lines = [{ description: 'Etiketten', qtyMilli: 1000, estimatedUnitCostRappen: 1000 }, { itemId: s.item, description: 'Kabelbinder', qtyMilli: 10_000 }];
    const r = s.must('requisition_upsert', { neededBy: '2026-12-31', currency: 'CHF', lines }).requisition;
    assert.deepEqual([r.currency, r.totalEstimatedRappen], ['CHF', total], key);
  }
});

test('a free line beside it does not hold the request in francs: the offer in EUR keeps its currency', () => {
  const s = world('freeline', { currency: 'EUR' });
  const lines = [{ description: 'Muster', qtyMilli: 1000, estimatedUnitCostRappen: 0 }, { itemId: s.item, description: 'Kabelbinder', qtyMilli: 10_000 }];
  const r = s.must('requisition_upsert', { neededBy: '2026-12-31', currency: 'CHF', lines }).requisition;
  assert.deepEqual([r.currency, r.totalEstimatedRappen], ['EUR', 6000]);
});

test('without an offer an empty cost is the cost of the item, also in a unit of its own', () => {
  const s = nobody('cost', { 'items.units': 'on' });
  cost(s, 450);
  s.must('item_unit_set', { itemId: s.item, unit: 'box', num: 12 });
  assert.equal(s.ask(10, EMPTY).totalEstimatedRappen, 4500);
  const box = s.ask(2, { ...EMPTY, uom: 'box' });
  assert.deepEqual([box.lines[0].estimatedUnitCostRappen, box.totalEstimatedRappen], [5400, 10_800]);
});

test('with no price anywhere the value is not known, and it waits for approval whatever the limit', () => {
  for (const limit of [0, 1, 1_000_000]) {
    const s = nobody(`none-${limit}`, { [LIMIT]: limit });
    for (const line of [EMPTY, { ...EMPTY, itemId: undefined, description: 'Montage' }]) {
      const r = s.ask(10, line);
      assert.deepEqual([r.totalEstimatedRappen, r.lines[0].estimatedUnitCostRappen, r.lines[0].estimatedTotalRappen], [null, null, null]);
      assert.equal(s.submit(r).status, 'pending_approval');
    }
    const tasks = s.read('requisition_my_pending_approvals').tasks;
    assert.deepEqual(tasks.map((/** @type {any} */ t) => t.totalEstimatedRappen), [null, null]);
    assert.deepEqual(s.read('requisition_list').requisitions.map((/** @type {any} */ r) => r.totalEstimatedRappen), [null, null]);
  }
});

test('one line without a price leaves the total unknown, never the sum of the others', () => {
  const s = nobody('part', { [LIMIT]: 1_000_000 });
  const lines = [{ description: 'Etiketten', qtyMilli: 1000, estimatedUnitCostRappen: 1000 }, { description: 'Montage', qtyMilli: 1000 }];
  const r = s.submit(s.must('requisition_upsert', { neededBy: '2026-12-31', lines }).requisition);
  assert.deepEqual([r.status, r.totalEstimatedRappen, r.lines.map((/** @type {any} */ l) => l.estimatedTotalRappen)], ['pending_approval', null, [1000, null]]);
});

test('a typed 0 is a free sample: 0.00, approved below the limit and ordered', () => {
  const s = world('free', { settings: { [LIMIT]: 10_000 } });
  const r = s.submit(s.ask(12, { estimatedUnitCostRappen: 0, preferredSupplierId: s.vendor }));
  assert.deepEqual([r.status, r.totalEstimatedRappen], ['approved', 0]);
  const c = s.convert(r, { createAs: 'sent' });
  assert.deepEqual([c.ok, status(s, c.purchaseOrderId), s.lines(c.purchaseOrderId)], [true, 'sent', [{ pieces: 12, total: 0 }]]);
});

test('requisitions.unpriced_approval = by_limit counts an unknown value as 0.00 against the limit, and only a person sets it', () => {
  const s = nobody('bylimit', { [LIMIT]: 10_000, [UNPRICED]: 'by_limit' });
  assert.equal(s.submit(s.ask(10, EMPTY)).status, 'approved');
  s.run('settings_set', { key: UNPRICED, value: 'always', reason: 'Testfall', idempotencyKey: s.k() }, 'agent');
  assert.equal(s.read('settings_get', { key: UNPRICED }).setting.value, 'by_limit', 'an agent only proposes it');
});

test('the approval of an unknown value carries no price that comes later: above the limit it asks again, below it is ordered', () => {
  for (const [limit, back] of /** @type {[number, boolean][]} */ ([[6000, true], [6001, false]])) {
    const s = nobody(`later-${limit}`, { [LIMIT]: limit });
    const r = s.approve(s.submit(s.ask(10, EMPTY)));
    s.addPrice({ priceRappen: 6000, purchaseUnit: 'Karton', purchaseFactor: 12 });
    const c = s.convert(r, { createAs: 'sent' });
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(c.requisition.status, back ? 'pending_approval' : 'converted');
    assert.equal(sent(s), back ? 0 : 1);
    if (!back) continue;
    assert.deepEqual(c.returnedForApproval, { approvedRappen: null, orderRappen: 6000, currency: 'CHF' });
    assert.equal(c.requisition.totalEstimatedRappen, 6000);
    assert.equal(s.convert(s.approve(r), { createAs: 'sent' }).requisition.status, 'converted', 'approved with its amount, it is ordered');
    assert.equal(sent(s), 1);
  }
});

test('the price that comes later may be in another currency: the request and its order take it', () => {
  const s = nobody('eur', { [LIMIT]: 1_000_000 });
  rate(s, '0.9000');
  const r = s.approve(s.submit(s.ask(10, EMPTY)));
  s.addPrice({ priceRappen: 6000, currency: 'EUR', purchaseUnit: 'Karton', purchaseFactor: 12 });
  const c = s.convert(r, { createAs: 'sent' });
  assert.deepEqual([c.requisition.currency, c.requisition.totalEstimatedRappen], ['EUR', 6000]);
  assert.deepEqual(s.one('SELECT currency, total_rappen AS t, total_base_rappen AS b FROM purchase_order'), { currency: 'EUR', t: 6000, b: 5400 });
});

test('an order nobody priced is never sent at 0.00: it stays a draft that names the line', () => {
  const s = nobody('draft');
  const r = s.approve(s.submit(s.ask(10, EMPTY)));
  const c = s.convert(r, { createAs: 'sent' });
  assert.equal(c.ok, true, JSON.stringify(c));
  const [made] = c.purchaseOrders;
  assert.deepEqual([made.sent, made.unpricedLines], [false, [{ requisitionLineId: r.lines[0].id, lineNo: 1, itemId: s.item, description: 'Kabelbinder' }]]);
  assert.equal(c.requisition.status, 'converted', 'one approval is enough');
  const poId = c.purchaseOrderId;
  const line = () => s.read('po_get', { poId }).lines[0];
  assert.deepEqual([line().unitPriceRappen, line().unitPriceMicro, line().lineTotalRappen, line().priceSource], [null, null, null, 'unknown']);
  const refusal = () => {
    const no = s.run('po_send', { poId, idempotencyKey: s.k() });
    return [no.error, no.position, no.description];
  };
  assert.deepEqual(refusal(), ['price_unknown', 1, 'Kabelbinder']);
  // A header edit types no price; neither does a copy.
  s.must('po_upsert', { poId, note: 'Bitte anrufen' });
  assert.deepEqual(refusal(), ['price_unknown', 1, 'Kabelbinder']);
  s.must('po_upsert', { poId, lines: [{ itemId: s.item, qty: 10, unitPriceRappen: 480, taxCode: 'VST-M' }] });
  s.must('po_send', { poId });
  assert.equal(status(s, poId), 'sent');
});

test('an order line without a price stays unknown in a copy and in a request to another supplier, and a typed 0 is sent', () => {
  const s = nobody('copy');
  for (const line of [{ itemId: s.item, qty: 10, taxCode: 'VST-M' }, { description: 'Montage', qty: 1, taxCode: 'VST-M' }]) {
    const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines: [line] }).poId;
    const copy = s.must('po_duplicate', { poId }).poId;
    const other = s.must('po_alternative_create', { poId, supplierContactId: s.vendor2 }).alternativePoId;
    for (const id of [poId, copy, other]) {
      assert.equal(s.run('po_send', { poId: id, idempotencyKey: s.k() }).error, 'price_unknown');
      assert.equal(s.read('po_get', { poId: id }).po.unpricedLines, 1);
    }
    const free = s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ ...line, unitPriceRappen: 0 }] }).poId;
    s.must('po_send', { poId: free });
  }
});

test('an offer without a price is never the cheapest, and splitting per line keeps it unknown', () => {
  const s = world('cheap');
  const first = s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ itemId: s.item, qty: 1, taxCode: 'VST-M' }, { description: 'Montage', qty: 1, taxCode: 'VST-M' }] }).poId;
  const alt = s.must('po_alternative_create', { poId: first, supplierContactId: s.vendor2 }).alternativePoId;
  const compared = s.read('po_alternatives_compare', { poId: first }).lines;
  assert.deepEqual(compared.map((/** @type {any} */ l) => l.cheapestPoId), [first, null]);
  assert.deepEqual(compared.map((/** @type {any} */ l) => l.offers.map((/** @type {any} */ o) => o.lineTotalBaseRappen)), [[6000, null], [null, null]]);
  s.must('po_alternative_choose', { poId: first, mode: 'cheapest_per_line' });
  const left = s.all("SELECT l.price_source AS p, l.item_id IS NULL AS free FROM po_line l JOIN purchase_order po ON po.id = l.po_id WHERE po.status = 'draft' AND po.id IN (?, ?) ORDER BY free", first, alt);
  assert.equal(left.filter((l) => l.free === 1 && l.p === 'unknown').length, 1, 'the line nobody priced stays on one request, once, and unknown');
});

test('the scheduler states no price it does not know', () => {
  const s = nobody('sched', { [LIMIT]: 1_000_000 });
  const r = s.need(10);
  assert.deepEqual([r.totalEstimatedRappen, s.submit(r).status], [null, 'pending_approval']);
  const known = nobody('sched2');
  cost(known, 450);
  assert.equal(known.need(10).totalEstimatedRappen, 4500);
});

test('reorder list, order suggestion and price list say "not known" where nobody has a price', () => {
  const s = nobody('list', {});
  s.db.prepare('UPDATE item SET reorder_point_qty = 5').run();
  s.must('supplier_price_rank_set', { itemId: s.item, supplierContactIds: [s.vendor] });
  const [line] = s.list();
  assert.deepEqual([line.unitPriceRappen, line.unitPriceMicro, line.lineValueRappen], [null, null, null]);
  const [group] = s.read('reorder_list').suppliers;
  assert.deepEqual([group.totals, group.estimatedTotalRappen], [[], null]);
  assert.equal(s.read('po_line_suggest', { supplierContactId: s.vendor, itemId: s.item, qty: 5 }).unitPriceMicro, null);
  assert.equal(s.read('supplier_price_list', { supplierContactId: s.vendor, itemId: s.item }).resolved?.priceRappen ?? null, null);
  const poId = s.must('po_draft_from_candidates').purchaseOrders[0].poId;
  assert.equal(s.run('po_send', { poId, idempotencyKey: s.k() }).error, 'price_unknown');
});

test('a supplier with a priced and an unpriced line has the sum of the priced one and no estimated total', () => {
  const s = world('partlist', { factor: 1, price: 200, point: 5 });
  const other = s.must('create_item', { name: 'Klemme', unit: 'piece', defaultUnitPriceMinor: 900, trackStock: true }).item.id;
  s.db.prepare('UPDATE item SET reorder_point_qty = 5 WHERE id = ?').run(other);
  for (const itemId of [s.item, other]) s.must('supplier_price_rank_set', { itemId, supplierContactIds: [s.vendor] });
  const [group] = s.read('reorder_list').suppliers;
  assert.deepEqual([group.lines.length, group.totals, group.unpricedLines, group.estimatedTotalRappen], [2, [{ currency: 'CHF', totalRappen: 1000 }], 1, null]);
});

test('a free sample teaches neither a supplier price nor an item cost, so the next order is not at 0.00', () => {
  const s = world('sample', { settings: { 'purchasing.learn_supplier_price': 'on_send', 'purchasing.update_item_cost': 'on_send' } });
  cost(s, 450);
  const prices = s.count('supplier_item_price');
  s.order({ qty: 1, unitPriceMicro: 0, purchaseFactor: 1, priceStatement: { by: 'person' } });
  assert.deepEqual([s.count('supplier_item_price'), s.one('SELECT cost_price_minor AS c FROM item WHERE id = ?', s.item).c], [prices, 450]);
  assert.equal(s.ask(10, EMPTY).totalEstimatedRappen, 6000);
});

test('the purchasing reports count a draft line nobody priced apart, in no sum', () => {
  const s = nobody('reports');
  const poId = s.must('po_upsert', { supplierContactId: s.vendor, lines: [{ description: 'Montage', qty: 1, unitPriceRappen: 5000, taxCode: 'VST-M' }, { itemId: s.item, qty: 10, taxCode: 'VST-M' }] }).poId;
  const open = s.read('procurement_open_commitments');
  assert.deepEqual([open.totals.open_value_rappen, open.totals.without_price, open.rows.map((/** @type {any} */ r) => r.openValueRappen)], [5000, 1, [5000, null]]);
  assert.deepEqual(s.read('procurement_open_commitments', { group_by: 'supplier' }).groups.map((/** @type {any} */ g) => [g.open_value_rappen, g.without_price]), [[5000, 1]]);
  const window = { from_date: '2020-01-01', to_date: '2099-12-31' };
  const spend = s.read('procurement_spend_summary', window).grand_total;
  assert.deepEqual([spend.ordered_rappen, spend.without_price], [5000, 1]);
  const card = s.read('procurement_supplier_scorecard', window).rows[0];
  assert.deepEqual([card.openCommitmentRappen, card.openCommitmentWithoutPrice], [5000, 1]);
  assert.equal(s.read('procurement_po_history', { po_id: poId }).running_open_value_rappen, null);
});

test('the pipeline and the way of an approval say how many requests have no price', () => {
  const s = nobody('pipe', { [LIMIT]: 1_000_000 });
  const r = s.submit(s.ask(10, EMPTY));
  const p = s.read('procurement_requisition_pipeline');
  assert.deepEqual([p.rows[0].totalEstimatedRappen, p.withoutPrice], [null, 1]);
  const { preview } = s.read('approval_route_preview', { kind: 'requisition', documentId: r.id });
  assert.deepEqual([preview.outcome ?? preview.route?.outcome, preview.reason ?? preview.route?.reason], ['route', 'price_unknown']);
});

test('an empty cost of an edited draft is worked out again, a shown price and a typed 0 stay', () => {
  const s = world('edit', { settings: { [LIMIT]: 0 } });
  const r = s.ask(10, EMPTY);
  s.addPrice(PALETTE);
  const same = s.ask(10, { estimatedUnitCostRappen: r.lines[0].estimatedUnitCostRappen }, { id: r.id });
  assert.equal(same.totalEstimatedRappen, 72_000);
  assert.equal(s.ask(10, { estimatedUnitCostRappen: 0 }, { id: r.id }).totalEstimatedRappen, 0);
  assert.equal(s.ask(10, EMPTY, { id: r.id }).totalEstimatedRappen, 72_000);
});

// --- bills, rates, offers -------------------------------------------------------------------------------------------

test('40 orders billed in any order of their receipts: the bills are the line to the Rappen, under both price settings', () => {
  let seed = 7;
  const rnd = (/** @type {number} */ n) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  for (const basis of ['order', 'receipt']) {
    const s = world(`forty-${basis}`, { settings: { 'purchasing.match_price_basis': basis } });
    /** @type {string[]} */
    const off = [];
    for (let i = 0; i < 40; i += 1) {
      const qty = 3 + rnd(12);
      const poId = s.order({ qty, unitPriceMicro: 1_000_000 + rnd(9_000_000), purchaseFactor: 1 });
      /** @type {string[]} */
      const open = [];
      let left = qty;
      const bill = (/** @type {Record<string, unknown>} */ of) => {
        for (const b of s.must('po_bill_draft', of).bills) {
          if (rnd(2) === 0) continue; // left as a draft: it still holds its part
          s.must('match_three_way_create', { billId: b.vendorBillId, allowPartial: true });
          s.must('post_vendor_bill', { vendorBillId: b.vendorBillId });
        }
      };
      while (left > 0) {
        const part = 1 + rnd(Math.min(left, 5));
        left -= part;
        open.push(s.receive(poId, part).grId);
        if (rnd(3) === 0) bill({ receiptIds: open.splice(rnd(open.length), 1) });
      }
      while (open.length > 1) bill({ receiptIds: open.splice(rnd(open.length), 1) });
      if (open.length > 0) bill({ poId });
      const line = s.lines(poId)[0]?.total;
      const net = s.one('SELECT SUM(b.net_minor) AS v FROM vendor_bill b JOIN po_bill_link k ON k.bill_id = b.id WHERE k.po_id = ?', poId).v;
      if (net !== line) off.push(`${net} for ${line}`);
    }
    assert.deepEqual(off, [], basis);
  }
});

test('the match expects of one receipt line what its bills state, part by part', () => {
  const s = world('parts', { factor: 1, price: 1000, settings: { 'purchasing.match_price_basis': 'receipt', 'purchasing.bill_control': 'received' } });
  const poId = s.order({ qty: 3 });
  s.db.prepare('UPDATE po_line SET line_total_rappen = 200, line_total_base_rappen = 200').run();
  s.receive(poId, 3);
  const seen = [1, 1, 1].map((take, i) => {
    // Three bills of one piece each on ONE receipt line of three.
    s.db.prepare('UPDATE goods_receipt_doc_line SET billed_qty = ?').run(i);
    s.db.prepare('UPDATE po_line SET billed_qty = ?, received_qty = ?').run(i, i + take);
    const [b] = s.must('po_bill_draft', { poId }).bills;
    const expected = s.read('match_three_way_evaluate', { billId: b.vendorBillId }).evaluation.totalExpectedRappen;
    s.must('void_vendor_bill', { vendorBillId: b.vendorBillId, reason: 'Testfall' });
    return [b.netMinor, expected];
  });
  assert.deepEqual(seen, [[67, 67], [66, 66], [67, 67]]);
});

test('a request that approved itself is judged again at the rate of the day it is ordered', () => {
  for (const [key, later, back] of /** @type {[string, string, boolean][]} */ ([['up', '1.0500', true], ['down', '0.9000', false]])) {
    const s = world(key, { currency: 'EUR', price: 50_000, factor: 1, settings: { [LIMIT]: 50_000 } });
    rate(s, '0.9500', '2026-07-15');
    const r = s.submit(s.need(1));
    assert.equal(r.status, 'approved');
    rate(s, later);
    const c = s.convert(r, { createAs: 'sent' });
    assert.deepEqual([c.requisition.status, sent(s)], back ? ['pending_approval', 0] : ['converted', 1], key);
    if (!back) continue;
    assert.deepEqual(c.returnedForApproval, { approvedRappen: 50_000, orderRappen: 50_000, currency: 'EUR' });
    // What a person approved stands, whatever the rate does next.
    const approved = s.approve(r);
    rate(s, '1.2000', '2026-07-17');
    assert.equal(s.convert(approved, { createAs: 'sent' }).requisition.status, 'converted');
  }
});

test('the chosen offer is cancelled while another draft stands: that draft counts again, and so without the original', () => {
  const s = world('choose', { factor: 1, price: 1000, onHand: 4, point: 10 });
  s.addPrice({ priceRappen: 900 }, s.vendor2);
  const third = s.must('create_contact', { partyRole: 'vendor', name: 'Probe Metall AG', email: 'metall@muster.example' }).contact.id;
  s.addPrice({ priceRappen: 950 }, third);
  const coming = () => s.list().map((/** @type {any} */ l) => l.incomingQty);
  const first = s.draft({ qty: 3 });
  const [a, b] = [s.vendor2, third].map((supplierContactId) => s.must('po_alternative_create', { poId: first, supplierContactId }).alternativePoId);
  s.must('po_alternative_choose', { poId: a, others: 'keep' });
  assert.deepEqual(coming(), [3], 'the chosen one');
  s.must('po_cancel', { poId: a, reason: 'Testfall' });
  assert.deepEqual(coming(), [3], 'the original again');
  s.must('po_cancel', { poId: first, reason: 'Testfall' });
  assert.deepEqual(coming(), [3], 'the last one standing');
  s.must('po_cancel', { poId: b, reason: 'Testfall' });
  assert.deepEqual(coming(), [0]);
});

test('an open comparison whose original is cancelled counts its next draft, once', () => {
  const s = world('origin', { factor: 1, price: 1000, onHand: 4, point: 10 });
  const first = s.draft({ qty: 3 });
  for (const v of [s.vendor2, s.must('create_contact', { partyRole: 'vendor', name: 'Probe Metall AG', email: 'metall@muster.example' }).contact.id]) {
    s.addPrice({ priceRappen: 900 }, v);
    s.must('po_alternative_create', { poId: first, supplierContactId: v });
  }
  // The one asked first counts, whatever the ids say: the smaller id gets the later time.
  const [low, high] = s.all("SELECT po_id AS id FROM po_rfq_member WHERE role <> 'origin' ORDER BY po_id").map((m) => m.id);
  s.db.prepare('UPDATE po_rfq_member SET created_at = ? WHERE po_id = ?').run('2099-01-02T00:00:00.000Z', low);
  s.db.prepare('UPDATE po_rfq_member SET created_at = ? WHERE po_id = ?').run('2099-01-01T00:00:00.000Z', high);
  s.db.prepare('UPDATE po_line SET qty = 5, qty_milli = 5000 WHERE po_id = ?').run(high);
  s.must('po_cancel', { poId: first, reason: 'Testfall' });
  assert.deepEqual(s.list().map((/** @type {any} */ l) => l.incomingQty), [5]);
});

// --- figures only a critic's probe stated ---------------------------------------------------------------------------

test('a line that got dearer is held against the approval together with the line that waits', () => {
  const s = world('two');
  const other = s.must('create_item', { name: 'Schraube', unit: 'piece', defaultUnitPriceMinor: 10, trackStock: true }).item.id;
  const lines = [s.item, other].map((itemId) => ({ itemId, description: 'Teil', qtyMilli: 12_000, estimatedUnitCostRappen: 500, preferredSupplierId: s.vendor }));
  const r = s.approve(s.submit(s.must('requisition_upsert', { neededBy: '2026-12-31', lines }).requisition));
  assert.equal(r.totalEstimatedRappen, 12_000);
  s.addPrice({ ...PALETTE, purchaseUnit: 'Palette', purchaseFactor: 24 });
  assert.deepEqual(s.convert(r).returnedForApproval, { approvedRappen: 12_000, orderRappen: 18_000, currency: 'CHF' });
});

test('one Rappen above what was approved asks again, the same amount does not', () => {
  for (const [factor, back] of /** @type {[number, boolean][]} */ ([[10, false], [11, true]])) {
    const s = world(`one-${factor}`, { factor: 1, price: 1 });
    const r = s.approve(s.submit(s.ask(10, { estimatedUnitCostRappen: 1 })));
    s.addPrice({ priceRappen: factor, purchaseUnit: 'Karton', purchaseFactor: factor, validFrom: '2020-02-01' });
    assert.equal(s.convert(r).requisition.status, back ? 'pending_approval' : 'converted');
  }
});

test('an order in EUR is held against the limit in francs', () => {
  for (const [value, back] of /** @type {[string, boolean][]} */ ([['0.5000', false], ['2.0000', true]])) {
    const s = world(`limit-${back}`, { currency: 'EUR', settings: { [LIMIT]: 10_000 } });
    rate(s, value);
    const r = s.need(10);
    s.must('requisition_submit', { requisitionId: r.id });
    if (back) s.must('requisition_approve', { requisitionId: r.id });
    s.addPrice({ priceRappen: 6500, currency: 'EUR', purchaseUnit: 'Karton', purchaseFactor: 13, validFrom: '2020-02-01' });
    assert.equal(s.convert(s.get(r.id)).requisition.status, back ? 'pending_approval' : 'converted', `EUR 65.00 at ${value}`);
  }
});

test('two suppliers whose Karton holds 12 and 10 say nothing about a Karton elsewhere', () => {
  const s = world('disagree');
  s.addPrice({ priceRappen: 5000, purchaseUnit: 'Karton', purchaseFactor: 10 }, s.vendor2);
  const third = s.must('create_contact', { partyRole: 'vendor', name: 'Probe Metall AG', email: 'metall@muster.example' }).contact.id;
  const r = s.approve(s.submit(s.ask(2, { uom: 'Karton', estimatedUnitCostRappen: 6000, preferredSupplierId: third })));
  assert.equal(r.lines[0].order, null);
  const c = s.convert(r, { supplier: third });
  assert.deepEqual([c.error, c.unit, s.count('purchase_order')], ['unit_unknown_to_supplier', 'Karton', 0]);
  assert.equal(s.convert(r, { supplier: s.vendor2 }).purchaseOrders[0].lines[0].orderQty, 20, 'who sells it knows');
});

test('an item unit of 12.5 pieces is not read as 12 or 13', () => {
  const s = world('half', { factor: 1, price: 500, settings: { 'items.units': 'on' } });
  s.must('item_unit_set', { itemId: s.item, unit: 'box', num: 25, den: 2 });
  const r = s.approve(s.submit(s.ask(2, { uom: 'box', estimatedUnitCostRappen: 6250 })));
  assert.equal(r.lines[0].order, null);
  assert.equal(s.convert(r).error, 'unit_unknown_to_supplier');
});

test('2.5 m rounded up on the order are valued as the 3 m they become', () => {
  const s = world('round', { settings: { 'requisitions.fractional_qty': 'round_up' } });
  const r = s.ask(2.5, { itemId: undefined, description: 'Kabel', estimatedUnitCostRappen: 1000 });
  assert.equal(r.totalEstimatedRappen, 3000);
  assert.deepEqual(s.lines(s.convert(s.approve(s.submit(r))).purchaseOrderId), [{ pieces: 3, total: 3000 }]);
});

test('three bills of a EUR line for 2.00 are expected at 0.67, 0.66 and 0.67 EUR', () => {
  const s = world('doc', { factor: 1, price: 1000, currency: 'EUR' });
  rate(s, '1.0000');
  const poId = s.order({ qty: 3 }, { currency: 'EUR' });
  s.db.prepare('UPDATE po_line SET line_total_rappen = 200, line_total_base_rappen = 200').run();
  const seen = [0, 1, 2].map(() => {
    s.receive(poId, 1);
    const [b] = s.must('po_bill_draft', { poId }).bills;
    return s.read('match_three_way_evaluate', { billId: b.vendorBillId }).evaluation.lines[0].extendedDocMinor;
  });
  assert.deepEqual(seen, [67, 66, 67]);
});

test('the price trend states the franc price of a carton per piece', () => {
  const s = world('trend', { currency: 'EUR' });
  rate(s, '0.9000');
  s.order({ qty: 2 }, { currency: 'EUR' });
  const points = s.read('procurement_item_price_trend', { itemId: s.item }).series.flatMap((/** @type {any} */ x) => x.points);
  assert.deepEqual(points.filter((/** @type {any} */ p) => p.source === 'order').map((/** @type {any} */ p) => [p.priceRappen, p.baseRappen, p.qty]), [[500, 450, 24]]);
});

test('three locations short of one piece each at 2.00 for 3 are worth 0.67, 0.66 and 0.67', () => {
  const s = world('places', { factor: 3, price: 200, settings: { 'purchasing.reorder_by_location': true, 'purchasing.need_rounding': 'loose' } });
  for (const locationId of [s.location, ...['Nord', 'Ost'].map((name) => s.must('stock_location_upsert', { name }).location.id)]) s.must('reorder_policy_set', { itemId: s.item, locationId, reorderPointQty: 1 });
  assert.deepEqual(s.list().map((/** @type {any} */ l) => l.lineValueRappen), [67, 66, 67]);
});

test('half a piece on its way is a piece on its way', () => {
  const s = world('half2', { factor: 1, price: 500, onHand: 4, point: 10 });
  s.db.prepare('UPDATE item SET track_stock = 0').run();
  s.order({ qty: 2.5 });
  s.db.prepare('UPDATE item SET track_stock = 1').run();
  assert.deepEqual(s.list().map((/** @type {any} */ l) => l.incomingQty), [3]);
});
