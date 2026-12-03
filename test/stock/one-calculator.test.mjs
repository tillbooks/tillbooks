// Re-critic round 2 (Lager fixes, 24.11.2026): two stock-value calculators disagreed. D01 ran item-wide
// FIFO and a running moving average, J03 runs per-location FIFO and a periodic weighted average under each
// item's resolved method, and J06 posts J03's figure. Every reader now asks J03: the delivery-note
// reversal's return cost (MAJOR 1 weighted average, MAJOR 2 the issuing location) and D01's
// `stock_valuation_report` (MAJOR 3, the Inventory screen and the stock_value tile). The parity tests
// assert D01's report equals J03's preview on the critic's scenarios. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver } from '../sales/so-w0-support.mjs';
import { recordStockMove, upsertStockLocation, valuationReport } from '../../dist/core/stock/index.js';
import { inventoryValuationPreview, inventoryValuationSetItemMethod } from '../../dist/core/inventory/valuationPolicy.js';
import { inventoryMove, inventoryTransfer } from '../../dist/core/inventory/movement.js';

const AS_OF = '2026-12-31';
const j03 = (w, methodOverride) => {
  const p = inventoryValuationPreview(w.ctx, { asOf: AS_OF, ...(methodOverride === undefined ? {} : { methodOverride }) });
  assert.ok(p.ok, JSON.stringify(p));
  return p.totalValueMinor;
};
const d01 = (w, method) => {
  const r = valuationReport(w.ctx, { ...(method === undefined ? {} : { method }), asOf: AS_OF });
  assert.ok(r.ok, JSON.stringify(r));
  return r.totalValueMinor;
};
const rc = (w, itemId, loc, qty, cost, d, k) => {
  const r = recordStockMove(w.ctx, { itemId, locationId: loc, qty, reason: 'receipt', unitCostMinor: cost, movedAt: d, idempotencyKey: k });
  assert.ok(r.ok, JSON.stringify(r));
};
// Round 3 re-cut (D01 §11): a reversal books ONE uncosted return per line that names the issue it cancels.
const returns = (w) =>
  w.store.db.prepare("SELECT qty, unit_cost_minor FROM stock_movement WHERE workspace_id = ? AND reason = 'return' ORDER BY rowid").all(w.workspaceId);
const fifo = (w, itemId) => {
  const m = inventoryValuationSetItemMethod(w.ctx, { itemId, method: 'fifo', effectiveFrom: '2026-01-01', idempotencyKey: w.key('m') });
  assert.ok(m.ok, JSON.stringify(m));
};

test('MAJOR 1: weighted average (the default), a reversed delivery note returns the value to 40000', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'a1');
  rc(w, s.itemId, s.locationId, 10, 3000, '2026-03-02', 'a2');
  assert.equal(j03(w), 40000);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]);
  const note = deliver(w, id, s.locationId);
  assert.equal(j03(w), 30000);
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nicht abgeholt', idempotencyKey: w.key('rv') });
  assert.equal(j03(w), 40000);
  assert.deepEqual(returns(w).map((r) => [r.qty, r.unit_cost_minor]), [[5, null]]);
  assert.equal(d01(w), j03(w));
});

test('MAJOR 2: FIFO, two locations, a reversal returns the layers the issue consumed at ITS location (30000)', () => {
  const w = book();
  const s = stockItem(w, 0);
  const b = upsertStockLocation(w.ctx, { name: 'Aussenlager', idempotencyKey: w.key('lb') }).location.id;
  fifo(w, s.itemId);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'b1');
  rc(w, s.itemId, b, 10, 2000, '2026-03-02', 'b2');
  assert.equal(j03(w), 30000);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]);
  const note = deliver(w, id, b);
  assert.equal(j03(w), 20000);
  w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Falsch geliefert', idempotencyKey: w.key('rv') });
  assert.equal(j03(w), 30000);
  assert.deepEqual(returns(w).map((r) => [r.qty, r.unit_cost_minor]), [[5, null]]);
  assert.equal(d01(w), j03(w));
});

test('minor: a FIFO reversal across two cost layers restores 8000 exactly, with one cancelling return', () => {
  const w = book();
  const s = stockItem(w, 0);
  fifo(w, s.itemId);
  rc(w, s.itemId, s.locationId, 2, 1000, '2026-03-01', 'c1');
  rc(w, s.itemId, s.locationId, 2, 3000, '2026-03-02', 'c2');
  assert.equal(j03(w), 8000);
  const id = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 3000 }]);
  const note = deliver(w, id, s.locationId);
  const r = w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Storno', idempotencyKey: w.key('rv') });
  assert.equal(j03(w), 8000);
  assert.deepEqual(returns(w).map((m) => [m.qty, m.unit_cost_minor]), [[3, null]]);
  assert.equal(r.movements.length, 1);
});

test('MAJOR 3: stock_valuation_report equals J03 and J06 (10@1000 at A, 10@2000 at B, issue 10 at B)', () => {
  for (const method of ['fifo', 'weighted_average']) {
    const w = book();
    const s = stockItem(w, 0);
    const b = upsertStockLocation(w.ctx, { name: 'Aussenlager', idempotencyKey: w.key('lb') }).location.id;
    if (method === 'fifo') fifo(w, s.itemId);
    rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'f1');
    rc(w, s.itemId, b, 10, 2000, '2026-03-02', 'f2');
    const is = recordStockMove(w.ctx, { itemId: s.itemId, locationId: b, qty: 10, reason: 'issue', movedAt: '2026-03-04', idempotencyKey: 'f4' });
    assert.ok(is.ok, JSON.stringify(is));
    assert.equal(j03(w), method === 'fifo' ? 10000 : 15000);
    assert.equal(d01(w), j03(w), `${method}: the report without a method is the policy figure J06 posts`);
    // A named method is a what-if through the same calculator.
    assert.equal(d01(w, 'fifo'), j03(w, 'fifo'));
    assert.equal(d01(w, 'weighted_avg'), j03(w, 'weighted_average'));
  }
});

test('parity: D01 report = J03 preview over both engines, transfers, a cost-price change, both methods', () => {
  for (const method of ['fifo', 'weighted_average']) {
    const w = book();
    const s = stockItem(w, 0);
    const b = upsertStockLocation(w.ctx, { name: 'Aussenlager', idempotencyKey: w.key('lb') }).location.id;
    if (method === 'fifo') fifo(w, s.itemId);
    rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'g1');
    rc(w, s.itemId, s.locationId, 10, 3000, '2026-03-02', 'g2');
    recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 5, reason: 'issue', movedAt: '2026-03-03', idempotencyKey: 'g3' });
    recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, toLocationId: b, qty: 8, reason: 'transfer', movedAt: '2026-03-04', idempotencyKey: 'g4' });
    inventoryMove(w.ctx, { itemId: s.itemId, locationId: b, qty: 4, movementType: 'receipt', unitCostMinor: 2500, effectiveDate: '2026-03-05', idempotencyKey: 'g5' });
    const tr = inventoryTransfer(w.ctx, { itemId: s.itemId, fromLocationId: b, toLocationId: s.locationId, qty: 3, effectiveDate: '2026-03-06', idempotencyKey: 'g6' });
    assert.ok(tr.ok, JSON.stringify(tr));
    recordStockMove(w.ctx, { itemId: s.itemId, locationId: b, qty: 6, reason: 'issue', movedAt: '2026-03-07', idempotencyKey: 'g7' });
    const before = j03(w);
    w.store.db.prepare('UPDATE item SET cost_price_minor = 9999 WHERE id = ?').run(s.itemId);
    assert.equal(j03(w), before, 'a cost-price change moves no booked value');
    assert.equal(d01(w), j03(w), method);
    assert.equal(d01(w, 'fifo'), j03(w, 'fifo'), method);
    assert.equal(d01(w, 'weighted_avg'), j03(w, 'weighted_average'), method);
  }
});
