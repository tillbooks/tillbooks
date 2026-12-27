// A supplier return that is taken back never left: the stock value reads as if the goods had stayed (A55, D01 §11, J03).
//
// Before, the goods came back as a new purchase: 100 at 1.00 and 100 at 9.00, 50 of the second sent back and taken back, was
// worth 1160.00 by average and 1400.00 by FIFO instead of 1000.00. The pair is read from the return's own line, so a book
// from before the repair is right as well.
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
import { inventoryEnsureDefaultLocation, inventoryMove, inventoryTransfer, inventoryValuationCreate, inventoryValuationPost, inventoryValuationPreview } from '../../dist/core/inventory/index.js';
import { upsertStockLocation } from '../../dist/core/stock/index.js';
import { goodsReceiptCreate, goodsReceiptUpsertLines, goodsReceiptPost, goodsReceiptReverse } from '../../dist/core/procurement/receipt.js';
import { supplierReturnCreate, supplierReturnReverse, supplierReturnSend } from '../../dist/core/procurement/supplierReturn.js';

const must = (r, label) => {
  assert.equal(r.ok, true, `${label}: ${JSON.stringify(r)}`);
  return r;
};
const METHODS = ['weighted_average', 'fifo'];

function world(name = 'Muster Handel AG', shared = undefined) {
  const clock = fixedClock('2026-12-20T09:00:00.000Z');
  const ids = shared?.ctx.ids ?? sequenceIdGen();
  const store = shared?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  const vendor = must(createContact(ctx, { partyRole: 'vendor', name: 'Beispiel Lieferant', idempotencyKey: 'v' }), 'vendor').contact.id;
  const itemId = must(createItem(ctx, { name: 'Winkel', defaultUnitPriceMinor: 2000, trackStock: true, idempotencyKey: 'i' }), 'item').item.id;
  const place = must(inventoryEnsureDefaultLocation(ctx), 'place').location.id;
  let n = 0;
  const receive = (qty, price, day) => {
    const k = `r${++n}`;
    const po = must(poUpsert(ctx, { supplierContactId: vendor, lines: [{ itemId, qty, unitPriceRappen: price }], idempotencyKey: `${k}-po` }), 'po');
    must(poSend(ctx, { poId: po.poId, idempotencyKey: `${k}-s` }), 'send');
    const poLineId = store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(workspaceId, po.poId).id;
    const grId = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: day, defaultLocationId: place, idempotencyKey: `${k}-g` }), 'gr').goodsReceipt.id;
    must(goodsReceiptUpsertLines(ctx, { grId, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: `${k}-l` }), 'lines');
    must(goodsReceiptPost(ctx, { grId, idempotencyKey: `${k}-p` }), 'post');
    return grId;
  };
  const sendBack = (grId, qty, returnDate) => {
    const k = `b${++n}`;
    const grLineId = store.db.prepare('SELECT id FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ?').get(workspaceId, grId).id;
    const id = must(supplierReturnCreate(ctx, { grId, returnDate, lines: [{ grLineId, qty }], idempotencyKey: k }), 'return').supplierReturn.id;
    must(supplierReturnSend(ctx, { returnId: id, idempotencyKey: `${k}-s` }), 'send back');
    return id;
  };
  const takeBack = (returnId) => must(supplierReturnReverse(ctx, { returnId, idempotencyKey: `t-${returnId}` }), 'take back');
  const issue = (qty, day) => must(inventoryMove(ctx, { itemId, locationId: place, qty: -qty, movementType: 'issue', effectiveDate: day, idempotencyKey: `m${++n}` }), 'issue');
  const value = (method, asOf = '2026-12-31') => must(inventoryValuationPreview(ctx, { asOf, itemIds: [itemId], methodOverride: method }), 'preview').items[0];
  const reads = (asOf) => METHODS.map((m) => { const v = value(m, asOf); return [v.qtyOnHand, v.totalValueMinor, v.warnings]; });
  return { ctx, store, itemId, place, receive, sendBack, takeBack, issue, reads };
}

test('50 of 200 sent back and taken back: worth what it was before, by every method', () => {
  const w = world();
  w.receive(100, 100, '2026-11-02');
  const second = w.receive(100, 900, '2026-11-03');
  const before = w.reads();
  w.takeBack(w.sendBack(second, 50, '2026-11-10'));
  assert.deepEqual(w.reads(), before);
  assert.deepEqual(before, [[200, 100000, []], [200, 100000, []]]);
});

test('sold and bought in between, and one return that stands: only the one taken back is undone', () => {
  const run = (alsoTakenBack) => {
    const w = world();
    const first = w.receive(100, 100, '2026-11-02');
    w.receive(100, 900, '2026-11-03');
    if (alsoTakenBack) { const r = w.sendBack(first, 30, '2026-11-05'); w.issue(20, '2026-11-06'); w.receive(10, 400, '2026-11-07'); w.takeBack(r); }
    else { w.issue(20, '2026-11-06'); w.receive(10, 400, '2026-11-07'); }
    w.sendBack(first, 5, '2026-11-08');
    return w.reads();
  };
  assert.deepEqual(run(true), run(false));
});

test('some of it moved to a second place while the goods were out: both places read as if they had stayed', () => {
  const run = (sentAndTakenBack) => {
    const w = world();
    const second = must(upsertStockLocation(w.ctx, { name: 'Aussenlager', idempotencyKey: 'l2' }), 'place 2').location.id;
    const first = w.receive(100, 100, '2026-11-02');
    w.receive(100, 900, '2026-11-03');
    const back = sentAndTakenBack ? w.sendBack(first, 60, '2026-11-05') : null;
    must(inventoryTransfer(w.ctx, { itemId: w.itemId, fromLocationId: w.place, toLocationId: second, qty: 70, effectiveDate: '2026-11-06', idempotencyKey: 'tr' }), 'transfer');
    if (back !== null) w.takeBack(back);
    return METHODS.map((methodOverride) =>
      must(inventoryValuationPreview(w.ctx, { asOf: '2026-12-31', itemIds: [w.itemId], methodOverride, valueByLocation: true }), 'preview').items.map((i) => [i.qtyOnHand, i.totalValueMinor, i.warnings]));
  };
  assert.deepEqual(run(true), run(false));
  assert.deepEqual(run(true)[1].sort((a, b) => a[0] - b[0]), [[70, 7000, []], [130, 93000, []]]);
});

test('sent back, taken back, and then the receipt itself cancelled: only the other goods are left', () => {
  const w = world();
  w.receive(100, 100, '2026-11-02');
  const wrong = w.receive(100, 900, '2026-11-03');
  w.takeBack(w.sendBack(wrong, 10, '2026-11-10'));
  must(goodsReceiptReverse(w.ctx, { grId: wrong, idempotencyKey: 'c' }), 'cancel');
  assert.deepEqual(w.reads(), [[100, 10000, []], [100, 10000, []]]);
});

test('nothing is written for it, and a return that stands is read as before', () => {
  const w = world();
  const gr = w.receive(100, 100, '2026-11-02');
  w.takeBack(w.sendBack(gr, 10, '2026-11-10'));
  w.sendBack(gr, 20, '2026-11-12');
  const rows = w.store.db.prepare("SELECT qty, ref_movement_id FROM stock_movement WHERE workspace_id = ? AND movement_type = 'return' ORDER BY qty").all(w.ctx.workspaceId);
  assert.deepEqual(rows, [-20, -10, 10].map((qty) => ({ qty, ref_movement_id: null })));
  assert.deepEqual(w.reads(), [[80, 8000, []], [80, 8000, []]]);
});

test('a draft of the version before is calculated again, one that lies before the return is not', () => {
  const w = world();
  w.receive(100, 100, '2026-11-02');
  const second = w.receive(100, 900, '2026-11-03');
  const early = must(inventoryValuationCreate(w.ctx, { asOf: '2026-11-05', idempotencyKey: 'd0' }), 'draft').run;
  w.takeBack(w.sendBack(second, 50, '2026-11-10'));
  must(inventoryValuationPost(w.ctx, { runId: early.id, idempotencyKey: 'p0' }), 'post early');
  const draft = must(inventoryValuationCreate(w.ctx, { asOf: '2026-11-30', idempotencyKey: 'd1' }), 'draft').run;
  assert.equal(w.store.db.prepare("UPDATE inventory_valuation_run SET ledger_fingerprint = replace(ledger_fingerprint, '|sr:1', '') WHERE id = ?").run(draft.id).changes, 1);
  assert.equal(inventoryValuationPost(w.ctx, { runId: draft.id, idempotencyKey: 'p1' }).error, 'stale_draft');
  const again = must(inventoryValuationCreate(w.ctx, { asOf: '2026-11-30', idempotencyKey: 'd2' }), 'draft 2').run;
  assert.equal(must(inventoryValuationPost(w.ctx, { runId: again.id, idempotencyKey: 'p2' }), 'post').run.deltaRappen, 0);
});

test("another company's return taken back changes nothing here", () => {
  const w = world();
  w.takeBack(w.sendBack(w.receive(10, 100, '2026-11-02'), 5, '2026-11-10'));
  const other = world('Zweite Firma AG', w);
  other.receive(10, 100, '2026-11-02');
  const draft = must(inventoryValuationCreate(other.ctx, { asOf: '2026-11-30', idempotencyKey: 'd' }), 'draft').run;
  assert.doesNotMatch(w.store.db.prepare('SELECT ledger_fingerprint AS f FROM inventory_valuation_run WHERE id = ?').get(draft.id).f, /sr:/);
  assert.deepEqual(other.reads(), [[10, 1000, []], [10, 1000, []]]);
});
