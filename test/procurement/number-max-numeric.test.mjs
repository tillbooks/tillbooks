// @ts-nocheck
/**
 * K0 fix-number-max (configuration benchmark, finding F2): the year series of goods receipts (GR-YYYY-NNNN),
 * requisitions (REQ-), supplier returns (RS-) and landed-cost vouchers (LC-) took their last number by
 * `ORDER BY number DESC`, a TEXT order: with GR-2026-9999 and GR-2026-10000 stored it read GR-2026-9999 and
 * minted GR-2026-10000 a second time. Goods receipts and landed-cost vouchers then refused every further document of
 * that year on their unique index; requisitions (no unique index) took a duplicate number. Landed-cost vouchers were
 * not in the benchmark's row and carried the same statement; they are fixed with the others.
 *
 * Now the series reads the numeric maximum of the sequence part (`procurement/yearSeries.ts`). Each case stores the
 * two numbers either side of the four-digit boundary and creates the next document through its real verb.
 * Synthetic data only, every name invented.
 */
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
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { seedTaxCodes } from '../../dist/core/vat/taxCodes.js';
import {
  goodsReceiptCreate,
  goodsReceiptUpsertLines,
  goodsReceiptPost,
  goodsReceiptGet,
  requisitionUpsert,
  requisitionList,
  landedCostVoucherCreate,
} from '../../dist/core/procurement/index.js';
import { supplierReturnCreate } from '../../dist/core/procurement/supplierReturn.js';

const AT = '2026-08-11T09:00:00.000Z';
const TODAY = '2026-08-11';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function freshCtx() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Beispiel Handel AG' }).workspaceId;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store, workspaceId }) });
  must(seedTaxCodes(ctx), 'tax codes');
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  return ctx;
}

const accId = (ctx, number) => ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number).id;

/** A sent order and a posted receipt of `qty` units; `post: false` leaves the receipt a draft. */
function receipt(ctx, seed, { qty = 10, post = true } = {}) {
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: `Lieferant ${seed}`, idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const itemId = must(createItem(ctx, { name: `Winkel ${seed}`, defaultUnitPriceMinor: 4000, trackStock: true, idempotencyKey: `${seed}-i` }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctx), 'location').location.id;
  const po = must(poUpsert(ctx, { supplierContactId: vendorId, lines: [{ itemId, qty, unitPriceRappen: 2500, taxCode: 'VST-M' }], idempotencyKey: `${seed}-po` }), 'po');
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'poSend');
  const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
  const gr = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: TODAY, defaultLocationId: locationId, idempotencyKey: `${seed}-gr` }), 'gr').goodsReceipt;
  if (!post) return { gr };
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: `${seed}-grl` }), 'gr lines');
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: `${seed}-grp` }), 'gr post');
  const grLine = goodsReceiptGet(ctx, { grId: gr.id }).goodsReceipt.lines[0];
  return { gr, grLineId: grLine.id };
}

/** Renumber two stored rows to the numbers either side of the four-digit boundary (synthetic history). */
function storeBoundary(ctx, table, ids, prefix) {
  const set = ctx.store.db.prepare(`UPDATE ${table} SET number = ? WHERE workspace_id = ? AND id = ?`);
  set.run(`${prefix}9999`, ctx.workspaceId, ids[0]);
  set.run(`${prefix}10000`, ctx.workspaceId, ids[1]);
}

const numbersOf = (ctx, table) =>
  ctx.store.db.prepare(`SELECT number FROM ${table} WHERE workspace_id = ? ORDER BY rowid`).all(ctx.workspaceId).map((r) => r.number);

test('goods receipts: after GR-2026-9999 and GR-2026-10000 the next receipt is GR-2026-10001', () => {
  const ctx = freshCtx();
  const a = receipt(ctx, 'g1', { post: false }).gr;
  const b = receipt(ctx, 'g2', { post: false }).gr;
  storeBoundary(ctx, 'goods_receipt_doc', [a.id, b.id], 'GR-2026-');
  const c = receipt(ctx, 'g3', { post: false }).gr;
  assert.equal(c.number, 'GR-2026-10001');
  assert.deepEqual(numbersOf(ctx, 'goods_receipt_doc'), ['GR-2026-9999', 'GR-2026-10000', 'GR-2026-10001']);
});

test('requisitions: after REQ-2026-9999 and REQ-2026-10000 the next requisition is REQ-2026-10001, never a duplicate', () => {
  const ctx = freshCtx();
  const req = (key) =>
    must(
      requisitionUpsert(ctx, {
        neededBy: '2026-09-01',
        urgency: 'normal',
        description: 'Werkstattbedarf',
        lines: [{ description: 'Schmiermittel', qtyMilli: 2000, estimatedUnitCostRappen: 5000 }],
        idempotencyKey: key,
      }),
      key,
    ).requisition;
  const a = req('r1');
  const b = req('r2');
  storeBoundary(ctx, 'requisition', [a.id, b.id], 'REQ-2026-');
  assert.equal(req('r3').number, 'REQ-2026-10001');
  const numbers = numbersOf(ctx, 'requisition');
  assert.equal(new Set(numbers).size, numbers.length, `no duplicate number: ${numbers.join(', ')}`);
});

test('supplier returns: after RS-2026-9999 and RS-2026-10000 the next return is RS-2026-10001', () => {
  const ctx = freshCtx();
  const w = receipt(ctx, 's');
  const ret = (key) => must(supplierReturnCreate(ctx, { grId: w.gr.id, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 1 }], idempotencyKey: key }), key).supplierReturn;
  const a = ret('s1');
  const b = ret('s2');
  storeBoundary(ctx, 'supplier_return', [a.id, b.id], 'RS-2026-');
  assert.equal(ret('s3').number, 'RS-2026-10001');
});

test('landed-cost vouchers: after LC-2026-9999 and LC-2026-10000 the next voucher is LC-2026-10001', () => {
  const ctx = freshCtx();
  const w = receipt(ctx, 'l');
  const voucher = (key) =>
    must(
      landedCostVoucherCreate(ctx, {
        costLines: [{ componentType: 'freight', amountMinor: 4500, description: 'Fracht' }],
        targetGrLineIds: [w.grLineId],
        inventoryAccountId: accId(ctx, '1200'),
        clearingAccountId: accId(ctx, '2300'),
        allocationMethod: 'by_value',
        idempotencyKey: key,
      }),
      key,
    ).voucher;
  const a = voucher('l1');
  const b = voucher('l2');
  storeBoundary(ctx, 'landed_cost_voucher', [a.id, b.id], 'LC-2026-');
  assert.equal(voucher('l3').number, 'LC-2026-10001');
});

test('below the boundary nothing changes: the series still pads to four digits and counts on', () => {
  const ctx = freshCtx();
  assert.equal(receipt(ctx, 'p1', { post: false }).gr.number, 'GR-2026-0001');
  assert.equal(receipt(ctx, 'p2', { post: false }).gr.number, 'GR-2026-0002');
});

test('K0 critic L2: the requisition list orders by the number, REQ-2026-10000 above REQ-2026-9999, and a later year above both', () => {
  const ctx = freshCtx();
  const req = (key) =>
    must(
      requisitionUpsert(ctx, {
        neededBy: '2026-09-01',
        urgency: 'normal',
        description: 'Lagerbedarf',
        lines: [{ description: 'Kabelbinder', qtyMilli: 1000, estimatedUnitCostRappen: 1200 }],
        idempotencyKey: key,
      }),
      key,
    ).requisition;
  const a = req('l1');
  const b = req('l2');
  const c = req('l3');
  storeBoundary(ctx, 'requisition', [a.id, b.id], 'REQ-2026-');
  ctx.store.db.prepare('UPDATE requisition SET number = ? WHERE workspace_id = ? AND id = ?').run('REQ-2027-0001', ctx.workspaceId, c.id);
  const listed = must(requisitionList(ctx, {}), 'list').requisitions.map((r) => r.number);
  assert.deepEqual(listed, ['REQ-2027-0001', 'REQ-2026-10000', 'REQ-2026-9999']);
});
