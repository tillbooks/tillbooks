// A day that does not exist (2026-02-30) is refused when somebody states it, and the refusal names the field that person
// can change. A document an older book already carries on such a day can still be taken back, on the same day, so nothing
// is left in stock; a repeated call still gets its first answer. Invented data only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { lastRealDay } from '../../dist/core/instance/dates.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { seedTaxCodes } from '../../dist/core/vat/taxCodes.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { recordStockMove, stocktakeOpen, stocktakeCount, stocktakeCommit } from '../../dist/core/stock/index.js';
import {
  inventoryMove, inventoryTransfer, inventoryEnsureDefaultLocation, inventoryValuationReport, locationCreate,
  inventoryStocktakeCreate, inventoryStocktakeCount, inventoryStocktakeApproveLines, inventoryStocktakeCommit,
} from '../../dist/core/inventory/index.js';
import {
  goodsReceiptCreate, goodsReceiptUpsertLines, goodsReceiptPost, goodsReceiptGet, goodsReceiptReverse, goodsReceiptAcceptLines,
  landedCostVoucherCreate,
} from '../../dist/core/procurement/index.js';
import { supplierReturnCreate, supplierReturnUpdate, supplierReturnSend, supplierReturnReverse } from '../../dist/core/procurement/supplierReturn.js';
import { createPlan } from '../../dist/core/migration/plan.js';
import { ACTIONS } from '../../dist/api/registry.js';

const NO_DAY = '2026-02-30';
const DAY = '2026-02-27';

function must(r, label) {
  assert.equal(r.ok, true, `${label}: ${JSON.stringify(r)}`);
  return r;
}
const refused = (r, field, label) => assert.deepEqual([r.ok, r.error, r.field], [false, 'invalid_input', field], `${label}: ${JSON.stringify(r)}`);

function world() {
  const clock = fixedClock('2026-08-11T09:00:00.000Z');
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Muster Handel AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  must(seedTaxCodes(ctx), 'tax codes');
  const item = must(createItem(ctx, { name: 'Winkel', defaultUnitPriceMinor: 4000, trackStock: true, idempotencyKey: 'i' }), 'item').item.id;
  const place = must(inventoryEnsureDefaultLocation(ctx), 'place').location.id;
  const db = store.db;
  return {
    ctx, item, place,
    rows: () => db.prepare('SELECT qty, moved_at AS day FROM stock_movement ORDER BY rowid').all().map((r) => [r.qty, r.day]),
    one: (sql) => Object.values(db.prepare(sql).get())[0],
    /** What an older version left behind: the row stands on the day it was given. */
    older(table, column, day) {
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table)) db.exec(`DROP TRIGGER ${t.name}`);
      db.prepare(`UPDATE ${table} SET ${column} = ?`).run(day);
    },
  };
}

/** A draft receipt of 5 pieces, on an order of 5. */
function draftReceipt(w) {
  const vendor = must(createContact(w.ctx, { partyRole: 'vendor', name: 'Beispiel Lieferant', idempotencyKey: 'v' }), 'vendor').contact.id;
  const po = must(poUpsert(w.ctx, { supplierContactId: vendor, lines: [{ itemId: w.item, qty: 5, unitPriceRappen: 1000, taxCode: 'VST-M' }], idempotencyKey: 'po' }), 'po');
  must(poSend(w.ctx, { poId: po.poId, idempotencyKey: 'po-send' }), 'send');
  const poLineId = w.one('SELECT id FROM po_line');
  refused(goodsReceiptCreate(w.ctx, { poId: po.poId, receivedAt: NO_DAY, idempotencyKey: 'gr-bad' }), 'receivedAt', 'receipt');
  refused(goodsReceiptCreate(w.ctx, { poId: po.poId, receivedAt: DAY, expectedAt: NO_DAY, idempotencyKey: 'gr-bad2' }), 'expectedAt', 'expected');
  const id = must(goodsReceiptCreate(w.ctx, { poId: po.poId, receivedAt: DAY, defaultLocationId: w.place, idempotencyKey: 'gr' }), 'receipt').goodsReceipt.id;
  must(goodsReceiptUpsertLines(w.ctx, { grId: id, ops: [{ op: 'add', poLineId, qty: 5 }], idempotencyKey: 'gr-l' }), 'lines');
  return id;
}
function postedReceipt(w) {
  const id = draftReceipt(w);
  must(goodsReceiptPost(w.ctx, { grId: id, idempotencyKey: 'gr-p' }), 'post');
  return id;
}

test('a receipt an older book holds on a day that does not exist is reversed on that day', () => {
  const w = world();
  const id = postedReceipt(w);
  w.older('stock_movement', 'moved_at', NO_DAY);
  w.older('goods_receipt_doc', 'received_at', NO_DAY);
  must(goodsReceiptReverse(w.ctx, { grId: id, reason: 'falsch', idempotencyKey: 'gr-r' }), 'reverse');
  assert.deepEqual(w.rows(), [[5, NO_DAY], [-5, NO_DAY]]);
  assert.equal(w.one('SELECT received_qty FROM po_line'), 0);
  for (const asOf of ['2026-02-28', '2026-03-01', '2026-12-31']) {
    assert.equal(must(inventoryValuationReport(w.ctx, { asOf }), asOf).totalValueRappen, 0, asOf);
  }
});

test('a draft an older book holds on such a day is not booked, and the refusal names the field', () => {
  const w = world();
  const id = draftReceipt(w);
  w.older('goods_receipt_doc', 'received_at', NO_DAY);
  refused(goodsReceiptPost(w.ctx, { grId: id, idempotencyKey: 'gr-p' }), 'receivedAt', 'post');
  assert.deepEqual(w.rows(), []);
});

test('a line still held for inspection on an older posted receipt can be released', () => {
  const w = world();
  const id = draftReceipt(w);
  w.ctx.store.db.prepare("UPDATE goods_receipt_doc_line SET inspection_status = 'pending'").run();
  must(goodsReceiptPost(w.ctx, { grId: id, idempotencyKey: 'gr-p' }), 'post');
  w.older('goods_receipt_doc', 'received_at', NO_DAY);
  const lineId = goodsReceiptGet(w.ctx, { grId: id }).goodsReceipt.lines[0].id;
  must(goodsReceiptAcceptLines(w.ctx, { grId: id, lineIds: [lineId], idempotencyKey: 'gr-a' }), 'accept');
  assert.deepEqual(w.rows(), [[5, NO_DAY]]);
  must(goodsReceiptReverse(w.ctx, { grId: id, reason: 'falsch', idempotencyKey: 'gr-r' }), 'reverse');
  assert.deepEqual(w.rows(), [[5, NO_DAY], [-5, NO_DAY]]);
});

test('supplier returns: a stated day has to exist, a draft gets a real one, a sent one from before is taken back', () => {
  const w = world();
  const grId = postedReceipt(w);
  const grLineId = goodsReceiptGet(w.ctx, { grId }).goodsReceipt.lines[0].id;
  const create = (returnDate, idempotencyKey) => supplierReturnCreate(w.ctx, { grId, returnDate, reasonCode: 'defective', lines: [{ grLineId, qty: 2 }], idempotencyKey });
  refused(create(NO_DAY, 'rs-bad'), 'returnDate', 'create');
  const id = must(create(DAY, 'rs'), 'create').supplierReturn.id;
  assert.equal(must(create(NO_DAY, 'rs'), 'the repeat').supplierReturn.id, id);
  refused(supplierReturnUpdate(w.ctx, { returnId: id, returnDate: NO_DAY, idempotencyKey: 'rs-u' }), 'returnDate', 'update');

  w.older('supplier_return', 'return_date', NO_DAY);
  refused(supplierReturnSend(w.ctx, { returnId: id, idempotencyKey: 'rs-s1' }), 'returnDate', 'send');
  must(supplierReturnUpdate(w.ctx, { returnId: id, returnDate: DAY, idempotencyKey: 'rs-u2' }), 'a real day');
  must(supplierReturnSend(w.ctx, { returnId: id, idempotencyKey: 'rs-s2' }), 'send');

  w.older('supplier_return', 'return_date', NO_DAY);
  must(supplierReturnReverse(w.ctx, { returnId: id, reason: 'falsch', idempotencyKey: 'rs-r' }), 'reverse');
  assert.deepEqual(w.rows(), [[5, DAY], [-2, DAY], [2, NO_DAY]]);
});

test('landed cost and the migration plan take only a real day', () => {
  const w = world();
  const grId = postedReceipt(w);
  const grLineId = goodsReceiptGet(w.ctx, { grId }).goodsReceipt.lines[0].id;
  const account = (number) => w.one(`SELECT id FROM account WHERE number = '${number}'`);
  const voucher = (effectiveDate, idempotencyKey) =>
    landedCostVoucherCreate(w.ctx, { targetGrLineIds: [grLineId], inventoryAccountId: account('1200'), clearingAccountId: account('2300'), costLines: [{ componentType: 'freight', amountMinor: 500 }], effectiveDate, idempotencyKey });
  refused(voucher(NO_DAY, 'lc-bad'), 'effectiveDate', 'voucher');
  const first = must(voucher(DAY, 'lc'), 'voucher').voucher.id;
  assert.equal(must(voucher(NO_DAY, 'lc'), 'the repeat').voucher.id, first);
  refused(createPlan(w.ctx, { sourceSystem: 'csv', cutoverDate: NO_DAY, idempotencyKey: 'pl-bad' }), 'cutoverDate', 'plan');
  const plan = must(createPlan(w.ctx, { sourceSystem: 'csv', cutoverDate: DAY, idempotencyKey: 'pl' }), 'plan').planId;
  assert.equal(must(createPlan(w.ctx, { sourceSystem: 'csv', cutoverDate: NO_DAY, idempotencyKey: 'pl' }), 'the repeat').planId, plan);
});

test('a repeated call gets its first answer, also where its day would be refused today', () => {
  const w = world();
  const second = must(locationCreate(w.ctx, { warehouseId: w.one('SELECT warehouse_id FROM stock_location'), code: 'ZWEI', name: 'Zwei', idempotencyKey: 'l' }), 'place').location.id;
  const receipt = (effectiveDate) => inventoryMove(w.ctx, { itemId: w.item, locationId: w.place, qty: 9, movementType: 'receipt', unitCostMinor: 100, effectiveDate, idempotencyKey: 'm' });
  const adjust = (movedAt) => recordStockMove(w.ctx, { itemId: w.item, locationId: w.place, qty: -1, reason: 'adjust', movedAt, idempotencyKey: 's' });
  const over = (effectiveDate) => inventoryTransfer(w.ctx, { itemId: w.item, fromLocationId: w.place, toLocationId: second, qty: 1, effectiveDate, idempotencyKey: 't' });
  const open = (frozenAt) => stocktakeOpen(w.ctx, { frozenAt, idempotencyKey: 'c' });
  const create = (freezeAt) => inventoryStocktakeCreate(w.ctx, { freezeAt, idempotencyKey: 'n' });
  const first = [receipt, adjust, over, open, create].map((call) => must(call(DAY), call.name));
  const before = w.rows().length;
  const again = [receipt, adjust, over, open, create].map((call) => must(call(NO_DAY), `${call.name} again`));
  assert.equal(w.rows().length, before);
  assert.equal(again[0].movement.id, first[0].movement.id);
  assert.equal(again[1].movements[0].id, first[1].movements[0].id);
  assert.equal(again[3].session.id, first[3].session.id);
  assert.equal(again[4].session.id, first[4].session.id);
});

test('an open count from before books its differences on the last real day', () => {
  const w = world();
  must(inventoryMove(w.ctx, { itemId: w.item, locationId: w.place, qty: 9, movementType: 'receipt', unitCostMinor: 100, effectiveDate: DAY, idempotencyKey: 'm' }), 'receipt');
  const a = must(inventoryStocktakeCreate(w.ctx, { freezeAt: '2026-02-28', idempotencyKey: 'n' }), 'open');
  must(inventoryStocktakeCount(w.ctx, { sessionId: a.session.id, lines: [{ itemId: w.item, locationId: w.place, countedQty: 8 }], idempotencyKey: 'n-c' }), 'count');
  w.older('cycle_count_session', 'freeze_at', NO_DAY);
  must(inventoryStocktakeApproveLines(w.ctx, { sessionId: a.session.id, lineIds: 'all_review_required', idempotencyKey: 'n-a' }), 'approve');
  must(inventoryStocktakeCommit(w.ctx, { sessionId: a.session.id, idempotencyKey: 'n-b' }), 'commit');
  assert.deepEqual(w.rows(), [[9, DAY], [-1, '2026-02-28']]);
});

test('an open count of the older engine too; one on a text that is no day at all is refused by name', () => {
  for (const [day, booked] of [[NO_DAY, '2026-02-28'], ['31.12.2026', null]]) {
    const w = world();
    must(inventoryMove(w.ctx, { itemId: w.item, locationId: w.place, qty: 9, movementType: 'receipt', unitCostMinor: 100, effectiveDate: DAY, idempotencyKey: 'm' }), 'receipt');
    const b = must(stocktakeOpen(w.ctx, { frozenAt: '2026-02-28', idempotencyKey: 'c' }), 'open');
    must(stocktakeCount(w.ctx, { sessionId: b.session.id, itemId: w.item, locationId: w.place, countedQty: 7, idempotencyKey: 'c-c' }), 'count');
    w.older('stocktake_session', 'frozen_at', day);
    const r = stocktakeCommit(w.ctx, { sessionId: b.session.id, idempotencyKey: 'c-b' });
    if (booked === null) refused(r, 'frozenAt', day);
    else must(r, day);
    assert.deepEqual(w.rows(), booked === null ? [[9, DAY]] : [[9, DAY], [-2, booked]]);
  }
});

test('no verb passes the engine word on: a caller who writes storedDay is refused like everybody', () => {
  const w = world();
  const move = ACTIONS.find((a) => a.name === 'inventory_move');
  const input = { workspaceId: w.ctx.workspaceId, itemId: w.item, locationId: w.place, qty: 1, movementType: 'receipt', unitCostMinor: 1, effectiveDate: NO_DAY, idempotencyKey: 'x', storedDay: true };
  assert.equal(JSON.stringify(move.inputSchema ?? move.schema ?? {}).includes('storedDay'), false);
  refused(inventoryMove(w.ctx, input), 'effectiveDate', 'move');
  assert.deepEqual(w.rows(), []);
});

test('lastRealDay', () => {
  for (const [from, to] of [
    ['2026-02-27', '2026-02-27'], ['2026-02-30', '2026-02-28'], ['2028-02-31', '2028-02-29'], ['2026-04-31', '2026-04-30'], ['2026-13-01', '2026-12-31'],
    ['2026-00-10', '2025-12-31'], ['2026-03-00', '2026-02-28'], ['2026-01-00', '2025-12-31'], ['31.12.2026', null], ['', null],
  ]) assert.equal(lastRealDay(from), to, from);
});
