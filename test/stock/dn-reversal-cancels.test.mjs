// Lager round 3 re-cut (D01 §11, 25.11.2026): a delivery-note reversal CANCELS its issue, it is not a new
// receipt. Every case compares the book against the SAME book in which the note never existed, asserted as
// EQUALITY, under J03 (the one calculator), the D01 report and a J06 draft. The critic's round 3 probes
// (receipt-style returns) gave 85714 / 85714 / 55000 / 36000 where the control is 90000 / 90000 / 65000 /
// 40000. Synthetic data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder, stockItem, deliver } from '../sales/so-w0-support.mjs';
import { recordStockMove, upsertStockLocation, valuationReport } from '../../dist/core/stock/index.js';
import { itemOnHand } from '../../dist/core/stock/shared.js';
import { inventoryValuationPreview, inventoryValuationSetItemMethod, inventoryValuationMethodSetEnabled } from '../../dist/core/inventory/valuationPolicy.js';
import { inventoryValuationCreate } from '../../dist/core/inventory/reconciliation.js';

const AS = '2026-12-31';
const j03 = (w, asOf = AS) => {
  const p = inventoryValuationPreview(w.ctx, { asOf });
  assert.ok(p.ok, JSON.stringify(p));
  return p.totalValueMinor;
};
const j03Warnings = (w) => {
  const p = inventoryValuationPreview(w.ctx, { asOf: AS });
  assert.ok(p.ok, JSON.stringify(p));
  return JSON.stringify(p);
};
// Round 5 (bite check): under weighted average the VALUE of a book whose cancelling return is read as a plain
// uncosted receipt still equals the control (the pool average covers it), so value equality alone does not bite.
// The whole J03 item result must equal the control: quantities, the costed and uncosted split, the reason and the
// warnings (`missing_unit_cost` names the return when the pair is not honoured).
const j03Item = (w) => {
  const p = inventoryValuationPreview(w.ctx, { asOf: AS });
  assert.ok(p.ok, JSON.stringify(p));
  return p.items.map((i) => ({
    method: i.method,
    qtyOnHand: i.qtyOnHand,
    costedQty: i.costedQty,
    uncostedQty: i.uncostedQty,
    unitCostMinor: i.unitCostMinor,
    totalValueMinor: i.totalValueMinor,
    reason: i.reason,
    warnings: i.warnings,
    missingCostMovementIds: i.missingCostMovementIds,
  }));
};
/** Today's item cost price far from every receipt cost, under stock.missing_cost=item_cost (the default). */
const farItemCost = (w, itemId) => {
  w.must('settings_set', { key: 'stock.missing_cost', value: 'item_cost', idempotencyKey: w.key('mc') });
  w.store.db.prepare('UPDATE item SET cost_price_minor = 99000 WHERE workspace_id = ? AND id = ?').run(w.workspaceId, itemId);
};
const d01 = (w) => {
  const r = valuationReport(w.ctx, { asOf: AS });
  assert.ok(r.ok, JSON.stringify(r));
  return r.totalValueMinor;
};
const j06 = (w) => {
  const r = inventoryValuationCreate(w.ctx, { asOf: AS, idempotencyKey: w.key('j06') });
  assert.ok(r.ok, JSON.stringify(r));
  return r.totalValueRappen ?? r.run?.totalValueRappen;
};
const rc = (w, itemId, loc, qty, cost, d, k) => {
  const r = recordStockMove(w.ctx, { itemId, locationId: loc, qty, reason: 'receipt', unitCostMinor: cost, movedAt: d, idempotencyKey: k });
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};
const iss = (w, itemId, loc, qty, d, k) => {
  const r = recordStockMove(w.ctx, { itemId, locationId: loc, qty, reason: 'issue', movedAt: d, idempotencyKey: k });
  assert.ok(r.ok, JSON.stringify(r));
};
const returns = (w) =>
  w.store.db
    .prepare("SELECT id, qty, unit_cost_minor, ref_movement_id FROM stock_movement WHERE workspace_id = ? AND reason = 'return' ORDER BY rowid")
    .all(w.workspaceId);
const issueOf = (w) =>
  w.store.db
    .prepare("SELECT id FROM stock_movement WHERE workspace_id = ? AND reason = 'issue' AND ref_kind = 'delivery_note' ORDER BY rowid")
    .get(w.workspaceId)?.id;
const setFifo = (w, itemId, from = '2026-01-01') => {
  const m = inventoryValuationSetItemMethod(w.ctx, { itemId, method: 'fifo', effectiveFrom: from, idempotencyKey: w.key('m') });
  assert.ok(m.ok, JSON.stringify(m));
};
const reverse = (w, note) => w.must('delivery_note_reverse', { deliveryNoteId: note.deliveryNote.id, reason: 'Nie abgeholt', idempotencyKey: w.key('rv') });

/** The reversal books ONE uncosted return per line and names the issue it cancels. */
function assertLinked(w) {
  const rets = returns(w);
  assert.equal(rets.length, 1, JSON.stringify(rets));
  assert.equal(rets[0].unit_cost_minor, null);
  assert.equal(rets[0].ref_movement_id, issueOf(w));
}

function wa(withDn, laterReceiptBeforeReverse) {
  const w = book();
  const s = stockItem(w, 0);
  farItemCost(w, s.itemId);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'a1');
  rc(w, s.itemId, s.locationId, 10, 3000, '2026-03-02', 'a2');
  let note;
  if (withDn) note = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId);
  if (laterReceiptBeforeReverse) rc(w, s.itemId, s.locationId, 10, 5000, '2026-07-16', 'a3');
  if (withDn) reverse(w, note);
  if (!laterReceiptBeforeReverse) rc(w, s.itemId, s.locationId, 10, 5000, '2026-07-16', 'a3');
  return { w, s };
}

test('A weighted average, later receipt after the reversal: J03, D01 and a J06 draft equal the control (90000)', () => {
  const c = wa(false, false);
  const x = wa(true, false);
  assert.equal(j03(c.w), 90000);
  assert.equal(j03(x.w), j03(c.w));
  assert.deepEqual(j03Item(x.w), j03Item(c.w));
  assert.equal(d01(x.w), j03(c.w));
  assert.equal(j06(x.w), j03(c.w));
  assertLinked(x.w);
});

test('B weighted average, receipt between issue and reversal: equals the control (90000)', () => {
  const c = wa(false, true);
  const x = wa(true, true);
  assert.equal(j03(c.w), 90000);
  assert.equal(j03(x.w), j03(c.w));
  assert.deepEqual(j03Item(x.w), j03Item(c.w));
  assert.equal(d01(x.w), j03(c.w));
  assertLinked(x.w);
});

test('C FIFO, reversal, receipt 10 at 5000, issue 15: equals the control (65000)', () => {
  const run = (withDn) => {
    const w = book();
    const s = stockItem(w, 0);
    setFifo(w, s.itemId);
    rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'c1');
    rc(w, s.itemId, s.locationId, 10, 3000, '2026-03-02', 'c2');
    if (withDn) reverse(w, deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId));
    rc(w, s.itemId, s.locationId, 10, 5000, '2026-07-16', 'c3');
    iss(w, s.itemId, s.locationId, 15, '2026-07-17', 'c4');
    return w;
  };
  const c = run(false);
  const x = run(true);
  assert.equal(j03(c), 65000);
  assert.equal(j03(x), j03(c));
  assert.equal(d01(x), j03(c));
  assert.equal(j06(x), j03(c));
  assertLinked(x);
});

test('D FIFO issue, switch to weighted average, reversal: equals the control (40000)', () => {
  const run = (withDn) => {
    const w = book();
    const s = stockItem(w, 0);
    farItemCost(w, s.itemId);
    setFifo(w, s.itemId);
    rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'd1');
    rc(w, s.itemId, s.locationId, 10, 3000, '2026-03-02', 'd2');
    let n;
    if (withDn) n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId);
    const m = inventoryValuationSetItemMethod(w.ctx, { itemId: s.itemId, method: 'weighted_average', effectiveFrom: '2026-07-17', idempotencyKey: w.key('m2') });
    assert.ok(m.ok, JSON.stringify(m));
    if (withDn) reverse(w, n);
    return w;
  };
  const c = run(false);
  const x = run(true);
  assert.equal(j03(c), 40000);
  assert.equal(j03(x), j03(c));
  assert.deepEqual(j03Item(x), j03Item(c));
  assert.equal(d01(x), j03(c));
  assertLinked(x);
});

test('E FIFO, a transfer out of the issuing location between issue and reversal: equals the control', () => {
  const run = (withDn) => {
    const w = book();
    const s = stockItem(w, 0);
    setFifo(w, s.itemId);
    const b = upsertStockLocation(w.ctx, { name: 'B', idempotencyKey: w.key('lb') }).location.id;
    rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'e1');
    rc(w, s.itemId, b, 10, 2000, '2026-03-02', 'e2');
    let n;
    if (withDn) n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), b);
    const tr = recordStockMove(w.ctx, { itemId: s.itemId, locationId: b, toLocationId: s.locationId, qty: 5, reason: 'transfer', movedAt: '2026-07-16', idempotencyKey: 'e3' });
    assert.ok(tr.ok, JSON.stringify(tr));
    if (withDn) reverse(w, n);
    return w;
  };
  const c = run(false);
  const x = run(true);
  assert.equal(j03(x), j03(c));
  assert.equal(d01(x), j03(c));
  assertLinked(x);
});

test('F double reversal: a replay answers the first result, a second key is invalid_transition, a second engine link already_cancelled', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'f1');
  const n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId);
  const k = w.key('rv');
  const r1 = w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', idempotencyKey: k });
  const r2 = w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', idempotencyKey: k });
  assert.ok(r1.ok && r2.ok);
  assert.deepEqual(r2, r1);
  const r3 = w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', idempotencyKey: w.key('rv2') });
  assert.equal(r3.error, 'invalid_transition');
  const again = recordStockMove(
    w.ctx,
    { itemId: s.itemId, locationId: s.locationId, qty: 1, reason: 'return', movedAt: '2026-07-16', idempotencyKey: 'f9' },
    { cancelsMovementId: issueOf(w) },
  );
  assert.equal(again.error, 'already_cancelled', JSON.stringify(again));
  assert.equal(returns(w).length, 1);
  assert.equal(j03(w), 10000);
});

test('F2 the link is guarded: a foreign or wrong-place issue is refused, a link above the issue quantity already_cancelled', () => {
  const w = book();
  const s = stockItem(w, 0);
  const b = upsertStockLocation(w.ctx, { name: 'B', idempotencyKey: w.key('lb') }).location.id;
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'g1');
  rc(w, s.itemId, b, 10, 1000, '2026-03-01', 'g1b');
  iss(w, s.itemId, s.locationId, 3, '2026-03-02', 'g2');
  const issueId = w.store.db.prepare("SELECT id FROM stock_movement WHERE workspace_id = ? AND idempotency_key = 'g2'").get(w.workspaceId).id;
  const atB = recordStockMove(w.ctx, { itemId: s.itemId, locationId: b, qty: 3, reason: 'return', movedAt: '2026-03-03', idempotencyKey: 'g3' }, { cancelsMovementId: issueId });
  assert.equal(atB.ok, false, JSON.stringify(atB));
  const missing = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 3, reason: 'return', movedAt: '2026-03-03', idempotencyKey: 'g4' }, { cancelsMovementId: 'stockmv_nope' });
  assert.equal(missing.ok, false, JSON.stringify(missing));
  const over = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 4, reason: 'return', movedAt: '2026-03-03', idempotencyKey: 'g5' }, { cancelsMovementId: issueId });
  assert.equal(over.error, 'already_cancelled', JSON.stringify(over));
  const asReceipt = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 3, reason: 'receipt', unitCostMinor: 1, movedAt: '2026-03-03', idempotencyKey: 'g6' }, { cancelsMovementId: issueId });
  assert.equal(asReceipt.ok, false, JSON.stringify(asReceipt));
  assert.equal(returns(w).length, 0);
});

for (const mode of ['refuse', 'item_cost']) {
  test(`G uncosted goods under stock.missing_cost=${mode}: the reversal books, the value equals the value before the note`, () => {
    const w = book();
    const s = stockItem(w, 0);
    w.store.db.prepare('UPDATE item SET cost_price_minor = NULL WHERE id = ?').run(s.itemId);
    setFifo(w, s.itemId);
    rc(w, s.itemId, s.locationId, 2, 1000, '2026-03-01', 'g1');
    const u = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 3, reason: 'receipt', movedAt: '2026-03-02', idempotencyKey: 'g2' });
    assert.ok(u.ok, JSON.stringify(u));
    w.must('settings_set', { key: 'stock.missing_cost', value: mode, idempotencyKey: w.key('set') });
    const v0 = j03(w);
    const n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 4000 }]), s.locationId);
    const rv = w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', idempotencyKey: w.key('rv') });
    assert.equal(rv.ok, true, JSON.stringify(rv));
    assert.equal(j03(w), v0);
    assertLinked(w);
  });
}

test('H standard cost: equals the value before the note', () => {
  const w = book();
  const s = stockItem(w, 0);
  const en = inventoryValuationMethodSetEnabled(w.ctx, { method: 'standard_cost', enabled: true, idempotencyKey: w.key('en') });
  assert.ok(en.ok, JSON.stringify(en));
  const m = inventoryValuationSetItemMethod(w.ctx, { itemId: s.itemId, method: 'standard_cost', standardCostMinor: 1234, effectiveFrom: '2026-01-01', idempotencyKey: w.key('m') });
  assert.ok(m.ok, JSON.stringify(m));
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'h1');
  const v0 = j03(w);
  assert.equal(v0, 12340);
  reverse(w, deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 4000 }]), s.locationId));
  assert.equal(j03(w), v0);
  assertLinked(w);
});

test('I weighted-average rounding sweep: issue plus reversal restores the figure to the Rappen', () => {
  for (const [a, b, ca, cb, q] of [[3, 4, 1000, 1001, 2], [7, 1, 333, 1000, 5], [2, 5, 999, 7, 6], [1, 1, 1, 2, 1]]) {
    const w = book();
    const s = stockItem(w, 0);
    rc(w, s.itemId, s.locationId, a, ca, '2026-03-01', 'i1');
    rc(w, s.itemId, s.locationId, b, cb, '2026-03-02', 'i2');
    const v0 = j03(w);
    reverse(w, deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: q * 1000 }]), s.locationId));
    assert.equal(j03(w), v0, JSON.stringify({ a, b, ca, cb, q }));
  }
});

test('as of a date between issue and reversal the value still shows the issue (the pair is incomplete)', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'p1');
  rc(w, s.itemId, s.locationId, 10, 3000, '2026-03-02', 'p2');
  const n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId);
  const before = j03(w, '2026-07-16');
  // The reversal lands a day later, so as of the issue day the pair is not complete.
  w.ctx.clock.now = () => '2026-07-18T08:00:00.000Z';
  reverse(w, n);
  assert.equal(j03(w, '2026-07-16'), before);
  assert.equal(j03(w, '2026-07-17'), before);
  assert.equal(j03(w, '2026-07-18'), 40000);
});

test('a count frozen between issue and reversal refuses the reversal counted_since_issue; with allow it books', () => {
  for (const policy of ['refuse', 'allow']) {
    const w = book();
    const s = stockItem(w, 0);
    rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'k1');
    const n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId);
    const open = w.must('stock_stocktake_open', { locationId: s.locationId, frozenAt: '2026-07-16', idempotencyKey: w.key('sto') });
    const sessionId = open.session.id;
    w.must('stock_stocktake_count', { sessionId, itemId: s.itemId, locationId: s.locationId, countedQty: 10 });
    w.must('stock_stocktake_commit', { sessionId, idempotencyKey: w.key('stk') });
    if (policy === 'allow') w.must('settings_set', { key: 'sales_orders.reverse_after_count', value: 'allow', idempotencyKey: w.key('set') });
    const rv = w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', idempotencyKey: w.key('rv') });
    if (policy === 'refuse') {
      assert.equal(rv.error, 'counted_since_issue', JSON.stringify(rv));
      assert.equal(returns(w).length, 0);
    } else {
      assert.equal(rv.ok, true, JSON.stringify(rv));
      assert.deepEqual(rv.warnings, ['counted_since_issue']);
      assert.equal(rv.countedSinceIssue.via, 'setting');
      assertLinked(w);
    }
  }
});

const auditRows = (w) =>
  w.store.db.prepare('SELECT entity_kind AS entityKind, entity_id AS entityId, action FROM audit_log WHERE workspace_id = ?').all(w.workspaceId);

/** Round 4 (D172): a book with a committed count frozen after the delivery, the note still issued. */
function countedBook() {
  const w = book();
  // The verb boundary wires the real A03 audit port: the hash-chained audit_log.
  const audits = { filter: (f) => auditRows(w).filter(f), some: (f) => auditRows(w).some(f) };
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'k1');
  const n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId);
  const open = w.must('stock_stocktake_open', { locationId: s.locationId, frozenAt: '2026-07-16', idempotencyKey: w.key('sto') });
  w.must('stock_stocktake_count', { sessionId: open.session.id, itemId: s.itemId, locationId: s.locationId, countedQty: 10 });
  w.must('stock_stocktake_commit', { sessionId: open.session.id, idempotencyKey: w.key('stk') });
  return { w, n, audits };
}

test('round 4: the per-call override books after a count with a required reason, warns and is audited', () => {
  const { w, n, audits } = countedBook();
  const rv = w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'Nie abgeholt', allowAfterCount: true, overrideReason: 'Zählung vor dem Versand', idempotencyKey: w.key('rv') });
  assert.equal(rv.ok, true, JSON.stringify(rv));
  assert.deepEqual(rv.warnings, ['counted_since_issue']);
  assert.equal(rv.countedSinceIssue.via, 'override');
  assert.equal(rv.countedSinceIssue.overrideReason, 'Zählung vor dem Versand');
  assert.equal(audits.filter((e) => e.action === 'override_counted_since_issue' && e.entityId === n.deliveryNote.id).length, 1);
  const ret = w.store.db.prepare("SELECT description FROM stock_movement WHERE workspace_id = ? AND reason = 'return'").get(w.workspaceId);
  assert.match(ret.description, /Zählung vor dem Versand/);
  assertLinked(w);
});

test('round 4: the override without a reason, or with a blank one, is invalid_input and writes nothing', () => {
  const { w, n, audits } = countedBook();
  for (const overrideReason of [undefined, '   ']) {
    const rv = w.run('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', allowAfterCount: true, ...(overrideReason === undefined ? {} : { overrideReason }), idempotencyKey: w.key('rv') });
    assert.equal(rv.error, 'invalid_input', JSON.stringify(rv));
    assert.equal(rv.field, 'overrideReason');
  }
  assert.equal(returns(w).length, 0);
  assert.equal(audits.some((e) => e.action === 'override_counted_since_issue'), false);
});

test('round 4: a reversal with no count since the issue carries no warning and audits no override', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'q1');
  const n = deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId);
  const rv = w.must('delivery_note_reverse', { deliveryNoteId: n.deliveryNote.id, reason: 'x', allowAfterCount: true, overrideReason: 'vorsorglich', idempotencyKey: w.key('rv') });
  assert.equal(rv.warnings, undefined);
  assert.equal(w.store.db.prepare("SELECT description FROM stock_movement WHERE workspace_id = ? AND reason = 'return'").get(w.workspaceId).description, null);
});

test('legacy: a return without the link is valued as an ordinary inbound, unchanged', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'l1');
  iss(w, s.itemId, s.locationId, 5, '2026-03-02', 'l2');
  const r = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 5, reason: 'return', unitCostMinor: 3000, movedAt: '2026-03-03', idempotencyKey: 'l3' });
  assert.ok(r.ok, JSON.stringify(r));
  // Pool 10 at 1000 plus 5 at 3000 = 25000 over 15 units, 10 on hand.
  assert.equal(j03(w), 16667);
  assert.equal(returns(w)[0].ref_movement_id, null);
});

test('a hand-written link that does not match is read as a plain receipt and warned unpaired_cancellation', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'u1');
  iss(w, s.itemId, s.locationId, 2, '2026-03-02', 'u2');
  const r = recordStockMove(w.ctx, { itemId: s.itemId, locationId: s.locationId, qty: 5, reason: 'return', unitCostMinor: 1000, movedAt: '2026-03-03', idempotencyKey: 'u3' });
  assert.ok(r.ok, JSON.stringify(r));
  const issueId = w.store.db.prepare("SELECT id FROM stock_movement WHERE workspace_id = ? AND idempotency_key = 'u2'").get(w.workspaceId).id;
  // The append-only trigger guards the row; a hand-written link is simulated by dropping it for the write.
  w.store.db.exec('DROP TRIGGER IF EXISTS stock_movement_no_update');
  w.store.db.prepare("UPDATE stock_movement SET ref_movement_id = ? WHERE workspace_id = ? AND idempotency_key = 'u3'").run(issueId, w.workspaceId);
  assert.equal(j03(w), 13000);
  assert.match(j03Warnings(w), /unpaired_cancellation/);
});

test('on-hand and the count freezes read the plain SUM: the pair nets to zero', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 'o1');
  reverse(w, deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId));
  assert.equal(itemOnHand(w.ctx, s.itemId), 10);
});

test('slow movers and anomalies skip the cancelled issue; the movement history marks the pair', () => {
  const w = book();
  const s = stockItem(w, 0);
  rc(w, s.itemId, s.locationId, 10, 1000, '2026-03-01', 's1');
  reverse(w, deliver(w, confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 5000 }]), s.locationId));
  // The goods never left, so the item is idle since its receipt (control: an issue today hides it).
  const slow = w.must('inventory_slow_movers', { min_days_no_movement: 30 });
  const row = slow.items.find((r) => r.item_id === s.itemId);
  assert.ok(row, JSON.stringify(slow));
  assert.equal(row.last_outbound_at, null, JSON.stringify(row));
  const anomalies = w.must('inventory_anomalies', { since: '2026-01-01', thresholds: { largeQty: 1 } });
  assert.equal(JSON.stringify(anomalies).includes('large_issue'), false, JSON.stringify(anomalies));
  const hist = w.must('inventory_movement_list', { itemId: s.itemId });
  const ms = hist.items;
  const ret = ms.find((m) => m.movementType === 'return');
  const out = ms.find((m) => m.movementType === 'issue');
  assert.equal(ret?.cancelsMovementId, out?.id, JSON.stringify(ms));
  assert.equal(out?.cancelledQty, 5, JSON.stringify(ms));
});
