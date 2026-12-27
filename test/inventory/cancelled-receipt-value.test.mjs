// A cancelled goods receipt never came: its price stays neither in the average nor in a FIFO layer (I02 US-I02.4, J03).
//
// Before, the movement that takes a receipt back was read as an ordinary issue. Weighted average kept the cancelled price in
// its pool for good (100 at 7.40 cancelled, then 100 at 0.74: 407.00 instead of 74.00), and FIFO gave up the older goods and
// kept the cancelled ones. The pair is read from the receipt's own line, so a book from before the repair is right as well.
//
// SYNTHETIC BY CONSTRUCTION: every name, amount and quantity is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { inventoryEnsureDefaultLocation, inventoryMove, inventoryTransfer, inventoryValuationBookedCheck, inventoryValuationCreate, inventoryValuationPost, inventoryValuationPreview } from '../../dist/core/inventory/index.js';
import { buildLayersByLocation, calculateItemByLocation, calculateItemValue, cancellations } from '../../dist/core/inventory/valuation.js';
import { upsertStockLocation } from '../../dist/core/stock/locations.js';
import { goodsReceiptCreate, goodsReceiptUpsertLines, goodsReceiptPost, goodsReceiptReverse } from '../../dist/core/procurement/receipt.js';

const must = (r, label) => {
  assert.equal(r.ok, true, `${label}: ${JSON.stringify(r)}`);
  return r;
};

function world() {
  const clock = fixedClock('2026-12-20T09:00:00.000Z');
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const book = (name) => {
    const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
    return makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  };
  const ctx = book('Muster Handel AG');
  const vendor = must(createContact(ctx, { partyRole: 'vendor', name: 'Beispiel Lieferant', idempotencyKey: 'v' }), 'vendor').contact.id;
  const itemId = must(createItem(ctx, { name: 'Winkel', defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: 'i' }), 'item').item.id;
  const place = must(inventoryEnsureDefaultLocation(ctx), 'place').location.id;
  let n = 0;
  const receive = (qty, price, day) => {
    const k = `r${++n}`;
    const po = must(poUpsert(ctx, { supplierContactId: vendor, lines: [{ itemId, qty, unitPriceRappen: price }], idempotencyKey: `${k}-po` }), 'po');
    must(poSend(ctx, { poId: po.poId, idempotencyKey: `${k}-s` }), 'send');
    const poLineId = store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
    const gr = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: day, defaultLocationId: place, idempotencyKey: `${k}-g` }), 'gr').goodsReceipt;
    must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: `${k}-l` }), 'lines');
    must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: `${k}-p` }), 'post');
    return gr.id;
  };
  const cancel = (grId) => must(goodsReceiptReverse(ctx, { grId, idempotencyKey: `rev-${grId}` }), 'reverse');
  const move = (qty, movementType, day, extra = {}) => must(inventoryMove(ctx, { itemId, locationId: place, qty, movementType, effectiveDate: day, idempotencyKey: `m${++n}`, ...extra }), 'move');
  const value = (method, asOf = '2026-12-31') => must(inventoryValuationPreview(ctx, { asOf, itemIds: [itemId], methodOverride: method }), 'preview').items[0];
  return { ctx, store, book, itemId, place, receive, cancel, move, value };
}

test('100 at 7.40 cancelled, then 100 at 0.74: worth 74.00 by every method', () => {
  const w = world();
  w.cancel(w.receive(100, 740, '2026-11-02'));
  w.receive(100, 74, '2026-11-20');
  for (const method of ['weighted_average', 'fifo']) {
    const v = w.value(method);
    assert.deepEqual([v.qtyOnHand, v.costedQty, v.unitCostMinor, v.totalValueMinor, v.warnings], [100, 100, 74, 7400, []], method);
  }
});

test('FIFO keeps the older goods, not the cancelled ones', () => {
  const w = world();
  w.receive(100, 120, '2026-11-02');
  w.cancel(w.receive(100, 999, '2026-11-20'));
  for (const method of ['weighted_average', 'fifo']) assert.equal(w.value(method).totalValueMinor, 12000, method);
  assert.equal(w.value('fifo').layers.length, 1);
});

test('goods sold before the cancelling were goods of the receipts that stand', () => {
  const w = world();
  w.receive(100, 100, '2026-11-02');
  const wrong = w.receive(100, 900, '2026-11-03');
  w.move(-30, 'issue', '2026-11-10');
  w.cancel(wrong);
  for (const method of ['weighted_average', 'fifo']) {
    const v = w.value(method);
    assert.deepEqual([v.qtyOnHand, v.totalValueMinor], [70, 7000], method);
  }
});

test('sold out of the cancelled receipt before the right one came: the rest is worth the right price', () => {
  const w = world();
  const wrong = w.receive(100, 740, '2026-11-02');
  w.move(-30, 'issue', '2026-11-10');
  w.receive(100, 74, '2026-11-20');
  w.cancel(wrong);
  for (const method of ['weighted_average', 'fifo']) assert.deepEqual([w.value(method).qtyOnHand, w.value(method).totalValueMinor], [70, 5180], method);
});

test('a day before the cancelling was recorded reads the same: the receipt never came', () => {
  const w = world();
  w.receive(10, 100, '2026-11-02');
  w.cancel(w.receive(10, 900, '2026-11-20'));
  assert.equal(w.value('weighted_average', '2026-11-19').totalValueMinor, 1000);
  assert.equal(w.value('weighted_average', '2026-11-20').totalValueMinor, 1000);
});

test('nothing is written for it: the movements of the pair stand as they were booked, without a link', () => {
  const w = world();
  w.cancel(w.receive(5, 740, '2026-11-02'));
  const rows = w.store.db.prepare('SELECT qty, movement_type, ref_movement_id FROM stock_movement WHERE workspace_id = ? ORDER BY qty').all(w.ctx.workspaceId);
  assert.deepEqual(rows, [{ qty: -5, movement_type: 'return', ref_movement_id: null }, { qty: 5, movement_type: 'receipt', ref_movement_id: null }]);
});

test('goods moved on to a second place before the cancelling: the average is right at both places', () => {
  const w = world();
  const second = must(upsertStockLocation(w.ctx, { name: 'Aussenlager', idempotencyKey: 'l2' }), 'place 2').location.id;
  w.receive(100, 100, '2026-11-02');
  const wrong = w.receive(100, 900, '2026-11-03');
  must(inventoryTransfer(w.ctx, { itemId: w.itemId, fromLocationId: w.place, toLocationId: second, qty: 40, effectiveDate: '2026-11-10', idempotencyKey: 'tr' }), 'transfer');
  w.cancel(wrong);
  for (const method of ['weighted_average', 'fifo']) {
    const at = must(inventoryValuationPreview(w.ctx, { asOf: '2026-12-31', itemIds: [w.itemId], methodOverride: method, valueByLocation: true }), 'preview').items;
    assert.deepEqual(at.map((i) => [i.qtyOnHand, i.totalValueMinor]).sort((a, b) => a[0] - b[0]), [[40, 4000], [60, 6000]], method);
  }
});

const OLD_VERSION = "UPDATE inventory_valuation_run SET ledger_fingerprint = replace(ledger_fingerprint, '|cr:1', '') WHERE id = ?";

test('a draft of the version before is calculated again instead of booking the old figure', () => {
  const w = world();
  w.cancel(w.receive(100, 740, '2026-11-02'));
  w.receive(100, 74, '2026-11-20');
  const draft = must(inventoryValuationCreate(w.ctx, { asOf: '2026-11-30', idempotencyKey: 'd1' }), 'draft').run;
  assert.equal(w.store.db.prepare(OLD_VERSION).run(draft.id).changes, 1);
  const refused = inventoryValuationPost(w.ctx, { runId: draft.id, idempotencyKey: 'p1' });
  assert.deepEqual([refused.ok, refused.error], [false, 'stale_draft']);
  const again = must(inventoryValuationCreate(w.ctx, { asOf: '2026-11-30', idempotencyKey: 'd2' }), 'draft again').run;
  assert.equal(must(inventoryValuationPost(w.ctx, { runId: again.id, idempotencyKey: 'p2' }), 'post').run.deltaRappen, 7400);
});

test('a valuation booked by the version before stays, is named by the check, and the next one books the difference', () => {
  const w = world();
  w.cancel(w.receive(100, 740, '2026-11-02'));
  w.receive(100, 74, '2026-11-20');
  // The version before did not read the pair: without the receipt line's note of it, today's code books what that one did.
  const { id, back } = w.store.db.prepare('SELECT id, reversal_movement_id AS back FROM goods_receipt_doc_line WHERE reversal_movement_id IS NOT NULL').get();
  const note = w.store.db.prepare('UPDATE goods_receipt_doc_line SET reversal_movement_id = ? WHERE id = ?');
  note.run(null, id);
  const first = must(inventoryValuationCreate(w.ctx, { asOf: '2026-11-30', idempotencyKey: 'd1' }), 'draft').run;
  assert.equal(must(inventoryValuationPost(w.ctx, { runId: first.id, idempotencyKey: 'p1' }), 'post').run.deltaRappen, 40700);
  note.run(back, id);
  const check = must(inventoryValuationBookedCheck(w.ctx), 'check').runs;
  assert.deepEqual(check.map((r) => r.items.map((i) => [i.bookedValueRappen, i.expectedValueRappen, i.cause])), [[[40700, 7400, 'other']]]);
  const next = must(inventoryValuationCreate(w.ctx, { asOf: '2026-12-31', idempotencyKey: 'd2' }), 'draft 2').run;
  assert.equal(must(inventoryValuationPost(w.ctx, { runId: next.id, idempotencyKey: 'p2' }), 'post 2').run.deltaRappen, -33300);
});

test("another company's cancelled receipt changes nothing here", () => {
  const w = world();
  w.cancel(w.receive(5, 740, '2026-11-02'));
  const { gr_id, reversal_movement_id } = w.store.db.prepare('SELECT gr_id, reversal_movement_id FROM goods_receipt_doc_line').get();
  const other = w.book('Zweite Firma AG');
  const itemId = must(createItem(other, { name: 'Winkel', defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: 'i' }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(other), 'place').location.id;
  must(inventoryMove(other, { itemId, locationId, qty: 5, movementType: 'receipt', unitCostMinor: 300, effectiveDate: '2026-11-02', idempotencyKey: 'a' }), 'in');
  must(inventoryMove(other, { itemId, locationId, qty: -2, movementType: 'return', effectiveDate: '2026-11-03', sourceDocumentType: 'goods_receipt', sourceDocumentId: gr_id, idempotencyKey: 'b' }), 'out');
  assert.notEqual(reversal_movement_id, null);
  const v = must(inventoryValuationPreview(other, { asOf: '2026-12-31', itemIds: [itemId], methodOverride: 'fifo' }), 'preview').items[0];
  assert.deepEqual([v.totalValueMinor, v.warnings], [900, []]);
  const draft = must(inventoryValuationCreate(other, { asOf: '2026-11-30', idempotencyKey: 'd' }), 'draft').run;
  assert.doesNotMatch(other.store.db.prepare('SELECT ledger_fingerprint AS f FROM inventory_valuation_run WHERE id = ?').get(draft.id).f, /cr:/);
});

const line = (id, qty, over = {}) => ({
  id, qty, movedAt: '2026-11-02', unitCostMinor: qty > 0 ? 740 : null, costAmountMinor: null, refMovementId: null,
  movementType: qty > 0 ? 'receipt' : 'return', locationId: 'l1', transferGroupId: null, lotId: null, serialId: null, ...over,
});
const at = (movements, method) => calculateItemValue({ itemId: 'i', itemName: 'i', method, standardCostMinor: null, movements }, { asOf: '2026-12-31' });

test('freight stated on a cancelled receipt goes with it, whatever day its own way back carries', () => {
  const movements = [
    line('r1', 10), line('b1', -10, { takesBackReceiptId: 'r1' }),
    line('f', 0, { movementType: 'landed_cost', costAmountMinor: 500, refMovementId: 'r1', unitCostMinor: null }),
    line('r2', 10, { unitCostMinor: 100 }),
  ];
  for (const method of ['weighted_average', 'fifo']) {
    const v = at(movements, method);
    assert.deepEqual([v.totalValueMinor, v.warnings], [1000, []], method);
  }
});

test('only the whole receipt at its own place, lot and serial is a pair; anything else is read as before and warned about', () => {
  for (const over of [{ qty: -9 }, { locationId: 'l2' }, { lotId: 'x' }, { serialId: 's' }, { takesBackReceiptId: 'nobody' }]) {
    const movements = [line('r1', 10), line('b1', -10, { takesBackReceiptId: 'r1', ...over })];
    const pairs = cancellations(movements);
    assert.deepEqual([[...pairs.neverCameIds], pairs.unpairedCancellationIds], [[], ['b1']], JSON.stringify(over));
  }
  const twice = cancellations([line('r1', 10), line('b1', -10, { takesBackReceiptId: 'r1' }), line('b2', -10, { takesBackReceiptId: 'r1' })]);
  assert.deepEqual([[...twice.neverCameIds], twice.unpairedCancellationIds], [['r1', 'b1'], ['b2']]);
});

// --- goods moved before the cancelling (FIFO carries the cost with the goods) --------------------------------------------

const perPlace = (w, method) =>
  must(inventoryValuationPreview(w.ctx, { asOf: '2026-12-31', itemIds: [w.itemId], methodOverride: method, valueByLocation: true }), 'preview').items
    .map((i) => [i.qtyOnHand, i.totalValueMinor, i.warnings]).sort((a, b) => a[0] - b[0]);

for (const [name, replacedOn, price] of [['the same day', '2026-11-02', 500], ['a day later', '2026-11-03', 500], ['at another price', '2026-11-02', 74]]) {
  test(`goods of the wrong receipt moved to a second place, the right receipt ${name}: they carry its price`, () => {
    const w = world();
    const second = must(upsertStockLocation(w.ctx, { name: 'Aussenlager', idempotencyKey: 'l2' }), 'place 2').location.id;
    const wrong = w.receive(100, price === 500 ? 500 : 740, '2026-11-02');
    must(inventoryTransfer(w.ctx, { itemId: w.itemId, fromLocationId: w.place, toLocationId: second, qty: 40, effectiveDate: '2026-11-02', idempotencyKey: 'tr' }), 'transfer');
    w.receive(90, price, replacedOn);
    w.cancel(wrong);
    for (const method of ['weighted_average', 'fifo']) {
      assert.deepEqual([w.value(method).totalValueMinor, w.value(method).warnings], [90 * price, []], method);
      assert.deepEqual(perPlace(w, method), [[40, 40 * price, []], [50, 50 * price, []]], method);
    }
  });
}

test('a receipt cancelled after the cut-off leaves an earlier draft as it is', () => {
  const w = world();
  w.receive(10, 100, '2026-11-02');
  const draft = must(inventoryValuationCreate(w.ctx, { asOf: '2026-11-30', idempotencyKey: 'd1' }), 'draft').run;
  w.cancel(w.receive(5, 900, '2026-12-10'));
  assert.equal(must(inventoryValuationPost(w.ctx, { runId: draft.id, idempotencyKey: 'p1' }), 'post').run.deltaRappen, 1000);
});

const R = (id, qty, unitCostMinor, day, locationId = 'A') => line(id, qty, { unitCostMinor, movedAt: day, locationId });
const T = (g, qty, day, from, to) => [
  line(`${g}o`, -qty, { movementType: 'transfer_out', transferGroupId: g, movedAt: day, locationId: from }),
  line(`${g}i`, qty, { movementType: 'transfer_in', transferGroupId: g, movedAt: day, locationId: to, unitCostMinor: null }),
];
const back = (id, of, qty, day, locationId = 'A') => line(id, -qty, { takesBackReceiptId: of, movedAt: day, locationId });
const D = (n) => `2026-11-${String(n).padStart(2, '0')}`;

test('goods that wait are run in turn, and come home without a cost', () => {
  // 100 wrong; 60 go to B, 20 of them are sold there; then 30 at 1.00 and 90 at 2.00 come to A.
  const sold = [
    R('w', 100, 999, D(1)), ...T('t', 60, D(1), 'A', 'B'), back('b', 'w', 100, D(1)),
    line('s', -20, { movementType: 'issue', movedAt: D(2), locationId: 'B' }), R('r1', 30, 100, D(3)), R('r2', 90, 200, D(4)),
  ];
  const v = at(sold, 'fifo');
  assert.deepEqual([v.qtyOnHand, v.warnings], [100, []]);
  // Sold were the oldest of the waiting goods, so the first 30 cover the 20 sold and 10 in B.
  assert.equal(v.totalValueMinor, 10 * 100 + 90 * 200);
  // Out and back before the right goods come: nothing is owed any more.
  const home = [R('r', 10, 500, D(1)), R('w', 50, 500, D(2)), ...T('t1', 25, D(2), 'A', 'B'), ...T('t2', 25, D(2), 'B', 'A'), back('b', 'w', 50, D(2))];
  assert.deepEqual([at(home, 'fifo').totalValueMinor, at(home, 'fifo').warnings], [5000, []]);
  // Nothing comes for them: a shortfall, said aloud, never a price out of nowhere.
  const never = [R('w', 10, 500, D(1)), ...T('t', 4, D(1), 'A', 'B'), back('b', 'w', 10, D(1)), line('u', 6, { unitCostMinor: null, movedAt: D(2), locationId: 'A' })];
  assert.equal(at(never, 'fifo').totalValueMinor, 0);
  assert.ok(at(never, 'fifo').warnings.includes('insufficient_layers'));
});

const issue = (id, qty, day, locationId = 'A') => line(id, -qty, { movementType: 'issue', movedAt: day, locationId });
const read = (movements) => { const v = at(movements, 'fifo'); return [v.qtyOnHand, v.totalValueMinor, v.warnings]; };
const readPlaces = (movements, method = 'fifo') =>
  calculateItemByLocation({ itemId: 'i', itemName: 'i', method, standardCostMinor: null, movements }, { asOf: '2026-12-31' }, ['A', 'B']).map((v) => [v.qtyOnHand, v.totalValueMinor, v.warnings]);

test('goods gone early twice, with a receipt in between: every unit keeps its price', () => {
  // One day: 20 wrong, 11 sold, 20 right, 26 moved, 30 right.
  const oneDay = [R('w', 20, 500, D(1)), issue('s', 11, D(1)), R('r1', 20, 500, D(1)), ...T('t', 26, D(1), 'A', 'B'), R('r2', 30, 500, D(1)), back('b', 'w', 20, D(1))];
  assert.deepEqual(read(oneDay), [39, 19500, []]);
  assert.deepEqual(readPlaces(oneDay), [[13, 6500, []], [26, 13000, []]]);
  // Over days, the wrong price on the wrong receipt.
  const days = [R('w', 50, 740, D(1)), back('b', 'w', 50, D(1)), ...T('t1', 40, D(2), 'A', 'B'), R('r1', 40, 500, D(3)), ...T('t2', 40, D(4), 'A', 'B'), R('r2', 60, 500, D(5))];
  assert.deepEqual(read(days), [100, 50000, []]);
  for (const method of ['fifo', 'weighted_average']) assert.deepEqual(readPlaces(days, method), [[20, 10000, []], [80, 40000, []]], method);
});

test('goods that come home are free to leave again, and no cost is missing for the way', () => {
  const twice = [R('w', 10, 740, D(1)), back('b', 'w', 10, D(1)), ...T('t1', 10, D(2), 'A', 'B'), ...T('t2', 10, D(2), 'B', 'A'), ...T('t3', 10, D(3), 'A', 'B'), R('r', 10, 500, D(4))];
  assert.deepEqual(read(twice), [10, 5000, []]);
  const partly = [R('w', 50, 740, D(1)), back('b', 'w', 50, D(1)), ...T('t1', 28, D(1), 'A', 'B'), ...T('t2', 23, D(1), 'B', 'A'), R('r', 70, 500, D(1))];
  for (const method of ['fifo', 'weighted_average']) assert.deepEqual(readPlaces(partly, method), [[65, 32500, []], [5, 2500, []]], method);
});

test('no more waits than the cancelled receipt brought: the rest is a shortfall, as before', () => {
  for (const moves of [[15], [10, 5]]) {
    const ms = [R('w', 10, 500, D(1)), back('b', 'w', 10, D(1)), ...moves.flatMap((q, i) => T(`t${i}`, q, D(2), 'A', 'B')), R('r', 40, 500, D(3))];
    // A holds 25 and B 15, of which 5 left before any goods for them were there.
    assert.deepEqual(readPlaces(ms).map(([q, v]) => [q, v]), [[25, 12500], [15, 5000]], String(moves));
    assert.ok(at(ms, 'fifo').warnings.includes('insufficient_layers'));
  }
});

test('goods that run late keep their exact total, their order, and the way they came', () => {
  // 3 for 10.00 in all: no unit price says it.
  const exact = [R('w', 3, 740, D(1)), back('b', 'w', 3, D(1)), ...T('t', 3, D(1), 'A', 'B'), line('r', 3, { unitCostMinor: 333, totalCostMinor: 1000, movedAt: D(2), locationId: 'A' })];
  assert.deepEqual(read(exact), [3, 1000, []]);
  // Paid in two parts, 1.00 first: the first sale in B takes the first part.
  const parts = [R('w', 20, 740, D(1)), back('b', 'w', 20, D(1)), ...T('t', 20, D(1), 'A', 'B'), R('r1', 10, 100, D(2)), R('r2', 10, 200, D(3)), issue('s', 10, D(4), 'B')];
  assert.deepEqual(read(parts), [10, 2000, []]);
  // Two wrong receipts: A sends on to C, B fills A with goods that left early too, the right goods come to B.
  const chain = [
    R('w1', 10, 740, D(1)), R('w2', 10, 740, D(1), 'B'), back('b1', 'w1', 10, D(1)), back('b2', 'w2', 10, D(1), 'B'),
    ...T('t1', 10, D(2), 'A', 'C'), ...T('t2', 10, D(2), 'B', 'A'), R('r', 10, 500, D(3), 'B'),
  ];
  assert.deepEqual(read(chain), [10, 5000, []]);
  const built = buildLayersByLocation(chain);
  assert.deepEqual(['t1i', 't2i'].map((leg) => built.inheritedByLeg.get(leg).map((l) => [l.sourceMovementId, l.remainingQty, l.unitCostMinor])), [[['r', 10, 500]], [['r', 10, 500]]]);
  // Nothing came: no layer without a source.
  const never = buildLayersByLocation([R('w', 10, 500, D(1)), ...T('t', 4, D(1), 'A', 'B'), back('b', 'w', 10, D(1)), line('u', 6, { unitCostMinor: null, movedAt: D(2), locationId: 'A' })]);
  assert.deepEqual([never.merged, never.shortfall], [[], 4]);
});

test('what waits runs in its order, only what is missing waits, and what never ran is said aloud', () => {
  // 50 moved, then 50 sold: the first 50 that come are the moved ones.
  const order = [R('w', 100, 999, D(1)), back('b', 'w', 100, D(1)), ...T('t', 50, D(2), 'A', 'B'), issue('s', 50, D(3)), R('r1', 50, 100, D(4)), R('r2', 50, 200, D(5))];
  assert.deepEqual(readPlaces(order), [[0, 0, []], [50, 5000, []]]);
  // 7 of the 10 sold were there, without a price: only 3 wait.
  const partly = [line('u', 7, { unitCostMinor: null, movedAt: D(1), locationId: 'A' }), R('w', 7, 1000, D(1)), back('b', 'w', 7, D(1)), issue('s', 10, D(2)), R('r1', 6, 600, D(3)), R('r2', 11, 500, D(4))];
  assert.deepEqual(read(partly).slice(0, 2), [14, 3 * 600 + 11 * 500]);
  // Out and back, nothing comes: no cost is missing for goods that are not there.
  const passed = [R('w', 10, 500, D(1)), back('b', 'w', 10, D(1)), ...T('t1', 4, D(2), 'A', 'B'), ...T('t2', 4, D(3), 'B', 'A')];
  for (const method of ['fifo', 'weighted_average']) for (const [qty, value, warnings] of readPlaces(passed, method)) assert.deepEqual([qty, value, warnings.filter((x) => x !== 'zero_quantity')], [0, 0, []], method);
  // Moved away and never covered, while B got goods of its own: A was short, and the item says so.
  const short = [R('w', 10, 500, D(1)), back('b', 'w', 10, D(1)), ...T('t', 4, D(2), 'A', 'B'), R('r', 9, 100, D(3), 'B')];
  assert.ok(at(short, 'fifo').warnings.includes('insufficient_layers'));
  assert.deepEqual([...buildLayersByLocation(short).shortfallByLocation].filter(([, n]) => n > 0), [['A', 4]]);
});

test('goods without a price are goods: what they cover does not wait for the next purchase', () => {
  const gain = (day) => line('g', 10, { movementType: 'adjustment', unitCostMinor: null, movedAt: day, locationId: 'A' });
  // Sold 10 of 40 wrong, counted 10 in, then 20 at 8.00: the purchase is whole.
  const after = [R('w', 40, 800, D(1)), back('b', 'w', 40, D(1)), issue('s', 10, D(2)), gain(D(3)), R('r', 20, 800, D(4))];
  assert.deepEqual(read(after).slice(0, 2), [20, 16000]);
  // They stood there before the sale: the sale took them, as in a book without the wrong receipt.
  const before = [gain(D(1)), R('w', 40, 800, D(1)), back('b', 'w', 40, D(1)), issue('s', 10, D(2)), R('r', 20, 800, D(4))];
  assert.deepEqual(at(before, 'fifo'), at(before.filter((m) => m.id !== 'w' && m.id !== 'b'), 'fifo'));
  assert.deepEqual(read(before).slice(0, 2), [20, 16000]);
});

test('the way out of "some of it is sold": a stocktake counts the goods back in, the receipt is cancelled, the next one keeps its value', () => {
  const w = world();
  const wrong = w.receive(40, 800, '2026-11-02');
  w.move(-10, 'issue', '2026-11-03');
  assert.equal(goodsReceiptReverse(w.ctx, { grId: wrong, idempotencyKey: 'early' }).error, 'insufficient_stock');
  w.move(10, 'adjustment', '2026-11-04', { reason: 'count' });
  w.cancel(wrong);
  w.receive(20, 800, '2026-11-10');
  for (const method of ['weighted_average', 'fifo']) assert.deepEqual([w.value(method).qtyOnHand, w.value(method).totalValueMinor], [20, 16000], method);
});

test('any prices, unpriced goods too: where the standing goods cover every movement, the pair changes nothing at all', () => {
  let s = 11;
  const r = (n) => { s = (s * 48271) % 2147483647; return s % n; };
  let checked = 0;
  for (let round = 0; round < 6000; round++) {
    const ms = [];
    for (let k = 0; k < 4 + r(8); k++) {
      const place = 'AB'[r(2)];
      const what = r(10);
      const q = 1 + r(20);
      if (what < 4) ms.push(line(`m${k}`, q * 3, { movementType: ['receipt', 'adjustment', 'return'][r(3)], unitCostMinor: r(3) ? 100 * (1 + r(9)) : null, movedAt: D(k + 1), locationId: place }));
      else if (what < 6) ms.push(issue(`m${k}`, q, D(k + 1), place));
      else if (what < 8) ms.push(...T(`m${k}`, q, D(k + 1), place, place === 'A' ? 'B' : 'A'));
      else ms.push(R(`m${k}`, q * 2, 999, D(k + 1), place), back(`b${k}`, `m${k}`, q * 2, D(k + 1), place));
    }
    const without = ms.filter((m) => !(m.takesBackReceiptId || ms.some((b) => b.takesBackReceiptId === m.id)));
    const there = { A: 0, B: 0 };
    if (without.length === ms.length || without.some((m) => (there[m.locationId] += m.qty) < 0)) continue;
    checked++;
    for (const method of ['fifo', 'weighted_average']) {
      assert.deepEqual(at(ms, method), at(without, method), JSON.stringify(ms));
      assert.deepEqual(readPlaces(ms, method), readPlaces(without, method), JSON.stringify(ms));
    }
  }
  assert.ok(checked > 500, `${checked} streams`);
});

test('one price, any order of receipts, moves, issues and cancellings: quantity x price, unless goods leave before they came', () => {
  let s = 7;
  const r = (n) => { s = (s * 48271) % 2147483647; return s % n; };
  let checked = 0;
  let moved = 0;
  for (let round = 0; round < 6000; round++) {
    const ms = [];
    const stock = { A: 0, B: 0, C: 0 };
    const receipts = [];
    for (let k = 0; k < 4 + r(8); k++) {
      const day = D(1 + r(4));
      const place = 'ABC'[r(3)];
      const what = r(10);
      if (what < 4) { const q = (1 + r(5)) * 10; receipts.push([`m${k}`, q, day, place]); ms.push(R(`m${k}`, q, 500, day, place)); stock[place] += q; }
      else if (what < 5) { const q = 1 + r(10); if (stock[place] >= q) { ms.push(line(`m${k}`, -q, { movementType: 'issue', movedAt: day, locationId: place })); stock[place] -= q; } }
      else if (what < 7) { const q = 1 + r(30); const to = 'ABC'['ABC'.indexOf(place) === 2 ? 0 : 2]; if (stock[place] >= q) { ms.push(...T(`m${k}`, q, day, place, to)); stock[place] -= q; stock[to] += q; } }
      else { const i = receipts.findIndex(([, q, , p]) => stock[p] >= q); if (i >= 0) { const [[id, q, d, p]] = receipts.splice(i, 1); ms.push(back(`m${k}`, id, q, d, p)); stock[p] -= q; } }
    }
    if (!ms.some((m) => m.takesBackReceiptId)) continue;
    const order = new Map(ms.map((m, i) => [m, i]));
    ms.sort((a, b) => (a.movedAt < b.movedAt ? -1 : a.movedAt > b.movedAt ? 1 : order.get(a) - order.get(b)));
    // Out only what was there on the day, the wrong goods included: they were there until they went back.
    const there = { A: 0, B: 0, C: 0 };
    if (ms.some((m) => !m.takesBackReceiptId && (there[m.locationId] += m.qty) < 0)) continue;
    const v = at(ms, 'fifo');
    assert.deepEqual(v.warnings.filter((w) => w !== 'zero_quantity'), [], JSON.stringify(ms));
    checked++;
    if (ms.some((m) => m.transferGroupId)) moved++;
    assert.equal(v.totalValueMinor, v.qtyOnHand * 500, JSON.stringify(ms));
  }
  assert.ok(checked > 1500 && moved > 300, `${checked} streams, ${moved} with moves`);
});
