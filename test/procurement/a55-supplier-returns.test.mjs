// A55, Rücksendung an Lieferanten (D236 ek-ret-doc, ek-ret-credit, ek-ret-reasons, ek-ret-replace, ek-ret-bonus).
//
// Every invariant is asserted on ROW COUNTS, stock and the order counters, never on a returned `ok` alone:
//   - the return quantity of a receipt line never exceeds what it received, across returns and inside the send;
//   - every refusal writes zero rows (all five A55 tables, the movements, the trail and the order counters);
//   - a replayed key writes nothing; a second send is refused;
//   - a sent return is frozen, and its correction is a reversal that edits nothing;
//   - §H-TENANT;
//   - the stock leaves at the receipt line's cost;
//   - reopen versus close, and the trail sum equals received_qty either way;
//   - the bonus is split by the VAT codes of the volume, one round per line.
//
// SYNTHETIC BY CONSTRUCTION: every name, amount and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact, mergeContacts } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/vendorBill.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { lockPeriodSealed } from '../../dist/core/ledger/periods.js';
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { eventsEmittedBy } from '../../dist/core/automation/events.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { computeLineTax } from '../../dist/core/vat/applyVat.js';
import { seedTaxCodes } from '../../dist/core/vat/taxCodes.js';
import {
  goodsReceiptCreate,
  goodsReceiptUpsertLines,
  goodsReceiptPost,
  goodsReceiptReverse,
  goodsReceiptGet,
} from '../../dist/core/procurement/receipt.js';
import {
  supplierReturnCreate,
  supplierReturnUpdate,
  supplierReturnSend,
  supplierReturnCancel,
  supplierReturnReverse,
  supplierReturnLinkCredit,
  supplierReturnClose,
  supplierReturnReopen,
  supplierReturnGet,
  supplierReturnList,
  supplierReturnReturnable,
  supplierBonusAgreementSet,
  linkSupplierReturnCredit,
} from '../../dist/core/procurement/supplierReturn.js';

const AT = '2026-08-11T09:00:00.000Z';
const TODAY = '2026-08-11';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function refused(result, code, label) {
  assert.equal(result.ok, false, `${label} should be refused: ${JSON.stringify(result)}`);
  assert.equal(result.error, code, `${label}: ${JSON.stringify(result)}`);
  return result;
}

function freshCtx(shared = undefined, name = 'Muster Handel AG') {
  const clock = fixedClock(AT);
  const ids = shared?.ids ?? sequenceIdGen();
  const s = shared?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store: s, clock, ids }, { name }).workspaceId;
  const ctx = makeContext(s, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store: s, workspaceId }) });
  must(seedTaxCodes(ctx), 'tax codes');
  s.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll', vat_registered = 1 WHERE id = ?").run(workspaceId);
  return { ctx, store: s, ids };
}

const count = (ctx, table, where = '1=1', ...params) =>
  ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND ${where}`).get(ctx.workspaceId, ...params).n;

const onHand = (ctx, itemId) =>
  ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?').get(ctx.workspaceId, itemId).n;

const receivedQty = (ctx, poLineId) =>
  ctx.store.db.prepare('SELECT received_qty FROM po_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, poLineId).received_qty;

const trailSum = (ctx, poLineId) =>
  ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM goods_receipt_line WHERE workspace_id = ? AND po_line_id = ?').get(ctx.workspaceId, poLineId).n;

const poStatus = (ctx, poId) => ctx.store.db.prepare('SELECT status FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, poId).status;

/** Every row the return path can write, so "zero rows" is asserted across all of them at once. */
const footprint = (ctx, poLineId) => ({
  returns: count(ctx, 'supplier_return'),
  lines: count(ctx, 'supplier_return_line'),
  credits: count(ctx, 'supplier_return_credit'),
  events: count(ctx, 'supplier_return_event'),
  agreements: count(ctx, 'supplier_bonus_agreement'),
  movements: count(ctx, 'stock_movement'),
  trail: count(ctx, 'goods_receipt'),
  trailLines: count(ctx, 'goods_receipt_line'),
  received: poLineId === undefined ? null : receivedQty(ctx, poLineId),
  statuses: ctx.store.db.prepare('SELECT group_concat(status) AS s FROM (SELECT status FROM supplier_return WHERE workspace_id = ? ORDER BY id)').get(ctx.workspaceId).s,
});

/** A sent order of `qty` units at `unitPriceRappen`, fully received on one posted receipt. */
function receivedWorld(ctx, { seed = 'w', qty = 10, unitPriceRappen = 2500, taxCode = 'VST-M', receive = qty } = {}) {
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: `Beispiel Lieferant ${seed}`, idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const itemId = must(createItem(ctx, { name: `Winkel ${seed}`, defaultUnitPriceMinor: 4000, trackStock: true, idempotencyKey: `${seed}-i` }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctx), 'location').location.id;
  const po = must(poUpsert(ctx, { supplierContactId: vendorId, lines: [{ itemId, qty, unitPriceRappen, taxCode }], idempotencyKey: `${seed}-po` }), 'po');
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'poSend');
  const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
  const gr = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: TODAY, defaultLocationId: locationId, idempotencyKey: `${seed}-gr` }), 'gr').goodsReceipt;
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty: receive }], idempotencyKey: `${seed}-grl` }), 'gr lines');
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: `${seed}-grp` }), 'gr post');
  const grLine = goodsReceiptGet(ctx, { grId: gr.id }).goodsReceipt.lines[0];
  return { vendorId, itemId, locationId, poId: po.poId, poLineId, grId: gr.id, grLineId: grLine.id, unitCost: grLine.unitCostRappen };
}

function draft(ctx, w, key, qty, extra = {}) {
  return must(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty }], idempotencyKey: key, ...extra }), `create ${key}`)
    .supplierReturn;
}

// --- ek-ret-doc: the return, stock out at the receipt cost ------------------------------------------------------

test('A55 send: stock leaves through J02 at the receipt line cost, dated the return date, and the order reopens', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 's1', qty: 10 });
  assert.equal(poStatus(ctx, w.poId), 'received');
  const before = onHand(ctx, w.itemId);
  const r = draft(ctx, w, 's1-c', 3, { reasonCode: 'defective' });
  assert.equal(r.status, 'draft');
  assert.match(r.number, /^RS-2026-0001$/);
  assert.equal(onHand(ctx, w.itemId), before, 'a draft moves nothing');
  assert.equal(receivedQty(ctx, w.poLineId), 10, 'a draft reopens nothing');

  const sent = must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 's1-s' }), 'send');
  assert.equal(sent.sentReturnId, r.id);
  assert.equal(sent.transmitted, false);
  assert.equal(sent.supplierReturn.status, 'sent');
  assert.equal(sent.supplierReturn.reopenMode, 'reopen');
  assert.equal(onHand(ctx, w.itemId), before - 3, 'three units left the warehouse');

  // THE COST INVARIANT: the movement out is minus the returned quantity at the receipt line's own unit cost.
  const mv = ctx.store.db
    .prepare("SELECT qty, unit_cost_minor, moved_at, movement_type, ref_kind, ref_id FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'supplier_return'")
    .all(ctx.workspaceId);
  assert.equal(mv.length, 1);
  assert.equal(mv[0].qty, -3);
  assert.equal(mv[0].unit_cost_minor, w.unitCost);
  assert.equal(mv[0].movement_type, 'return');
  assert.equal(mv[0].moved_at.slice(0, 10), TODAY);
  assert.equal(mv[0].ref_id, r.id);

  // ek-ret-replace: the quantity is open again and the trail still sums to received_qty.
  assert.equal(receivedQty(ctx, w.poLineId), 7);
  assert.equal(trailSum(ctx, w.poLineId), 7);
  assert.equal(poStatus(ctx, w.poId), 'sent', 'the order walks back from received to sent');
  const line = sent.lines[0];
  assert.equal(line.reopenedQty, 3);
  assert.equal(line.unitCostRappen, w.unitCost);
  assert.equal(line.reasonCode, 'defective', 'the line takes the header reason');

  // The replacement is an ordinary receipt against the reopened quantity.
  const gr2 = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, defaultLocationId: w.locationId, idempotencyKey: 's1-gr2' }), 'gr2').goodsReceipt;
  must(goodsReceiptUpsertLines(ctx, { grId: gr2.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 3 }], idempotencyKey: 's1-gr2l' }), 'gr2 lines');
  const p2 = must(goodsReceiptPost(ctx, { grId: gr2.id, idempotencyKey: 's1-gr2p' }), 'gr2 post');
  assert.equal(p2.overReceiptGrId, null, 'the replacement is not an over-receipt');
  assert.equal(receivedQty(ctx, w.poLineId), 10);
  assert.equal(trailSum(ctx, w.poLineId), 10);
  assert.equal(poStatus(ctx, w.poId), 'received');
});

test('A55 expected credit: net pro rata of the order line, VAT from the receipt line code, base at receipt cost', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'ec', qty: 10, unitPriceRappen: 2500, taxCode: 'VST-M' });
  const r = draft(ctx, w, 'ec-c', 3);
  const tax = must(computeLineTax(ctx, { amountMinor: 7500, amountIsGross: false, taxCode: 'VST-M', supplyDate: TODAY }), 'tax');
  assert.equal(tax.kind, 'input');
  assert.ok(tax.taxMinor > 0, 'VST-M carries a rate');
  const got = must(supplierReturnGet(ctx, { returnId: r.id }), 'get');
  assert.equal(got.lines[0].taxCode, 'VST-M');
  assert.equal(got.lines[0].expectedNetMinor, 7500);
  assert.equal(got.lines[0].expectedTaxMinor, tax.taxMinor);
  assert.equal(got.supplierReturn.expectedGrossMinor, 7500 + tax.taxMinor);
  assert.equal(got.supplierReturn.expectedBaseNetRappen, 3 * w.unitCost);
});

// --- the quantity bound -------------------------------------------------------------------------------------------

test('A55 bound: a return above received minus returned is refused and writes zero rows, at create and inside send', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'b1', qty: 5 });
  const empty = footprint(ctx, w.poLineId);
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 6 }], idempotencyKey: 'b1-x' }), 'return_exceeds_received', 'six of five');
  assert.deepEqual(footprint(ctx, w.poLineId), empty);

  // Two drafts of 4 each: drafts reserve nothing, the second SEND is the one refused.
  const a = draft(ctx, w, 'b1-a', 4);
  const b = draft(ctx, w, 'b1-b', 4);
  must(supplierReturnSend(ctx, { returnId: a.id, idempotencyKey: 'b1-as' }), 'send a');
  const afterA = footprint(ctx, w.poLineId);
  refused(supplierReturnSend(ctx, { returnId: b.id, idempotencyKey: 'b1-bs' }), 'return_exceeds_received', 'send b');
  assert.deepEqual(footprint(ctx, w.poLineId), afterA, 'the refused send wrote nothing and moved nothing');
  assert.equal(supplierReturnGet(ctx, { returnId: b.id }).supplierReturn.status, 'draft');

  // A third draft above the rest is refused at create.
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 2 }], idempotencyKey: 'b1-c' }), 'return_exceeds_received', 'two of one');
  const ret = must(supplierReturnReturnable(ctx, { grId: w.grId }), 'returnable');
  assert.equal(ret.lines[0].receivedQty, 5);
  assert.equal(ret.lines[0].returnedQty, 4);
  assert.equal(ret.lines[0].returnableQty, 1);
});

test('A55 refusals write zero rows: unposted receipt, unknown line, reason off the list, date before receipt, locked period, nothing left', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'z1', qty: 4, receive: 3 });
  const base = footprint(ctx, w.poLineId);
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, defaultLocationId: w.locationId, idempotencyKey: 'z1-draftgr' }), 'draft gr').goodsReceipt;
  const withDraftGr = footprint(ctx, w.poLineId);
  refused(supplierReturnCreate(ctx, { grId: gr.id, returnDate: TODAY, lines: [], idempotencyKey: 'z1-a' }), 'receipt_not_posted', 'draft receipt');
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: 'nope', qty: 1 }], idempotencyKey: 'z1-b' }), 'invalid_reference', 'unknown line');
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, reasonCode: 'weil', lines: [{ grLineId: w.grLineId, qty: 1 }], idempotencyKey: 'z1-c' }), 'unknown_reason', 'reason');
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: '2026-08-10', lines: [{ grLineId: w.grLineId, qty: 1 }], idempotencyKey: 'z1-d' }), 'return_before_receipt', 'before receipt');
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 0 }], idempotencyKey: 'z1-e' }), 'invalid_input', 'qty 0');
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 1 }, { grLineId: w.grLineId, qty: 1 }], idempotencyKey: 'z1-f' }), 'invalid_input', 'duplicate');
  assert.deepEqual(footprint(ctx, w.poLineId), withDraftGr);

  // A custom reason on the list is accepted.
  must(settingsSet(ctx, { key: 'supplier_returns.reasons', value: 'defective, Kratzer', idempotencyKey: 'z1-rs' }), 'reasons');
  const ok1 = draft(ctx, w, 'z1-g', 3, { reasonCode: 'Kratzer' });
  must(supplierReturnSend(ctx, { returnId: ok1.id, idempotencyKey: 'z1-gs' }), 'send');
  const afterAll = footprint(ctx, w.poLineId);
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 1 }], idempotencyKey: 'z1-h' }), 'nothing_returnable', 'nothing left');
  assert.deepEqual(footprint(ctx, w.poLineId), afterAll);
  assert.ok(base.returns === 0);
});

test('A55 period: a return dated into a sealed period is refused, zero rows', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'pl', qty: 4 });
  const r = draft(ctx, w, 'pl-c', 1);
  must(lockPeriodSealed(ctx, { period: '2026', reason: 'year_close', idempotencyKey: 'pl-lock' }), 'lock');
  const before = footprint(ctx, w.poLineId);
  refused(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'pl-s' }), 'period_locked', 'send into a sealed month');
  refused(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 1 }], idempotencyKey: 'pl-c2' }), 'period_locked', 'create');
  assert.deepEqual(footprint(ctx, w.poLineId), before);
});

test('A55 period, D327: a filed VAT return lets the goods go back (stock only, no VAT); `periods.vat_filed_lock` = all refuses it', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'vf', qty: 4 });
  const r = draft(ctx, w, 'vf-c', 1);
  must(lockPeriodSealed(ctx, { period: '2026-08', reason: 'vat_filed', idempotencyKey: 'vf-lock' }), 'lock');
  const vatLines = () =>
    ctx.store.db
      .prepare("SELECT COUNT(*) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND (l.tax_code IS NOT NULL OR a.number IN ('1170', '1171', '2200', '2201') OR a.number LIKE '3%')")
      .get(ctx.workspaceId).n;
  const vatBefore = vatLines();
  const before = footprint(ctx, w.poLineId);
  must(settingsSet(ctx, { key: 'periods.vat_filed_lock', value: 'all', reason: 'Test', idempotencyKey: 'vf-all' }), 'setting');
  refused(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'vf-s1' }), 'period_locked', 'send under all');
  assert.deepEqual(footprint(ctx, w.poLineId), before);
  must(settingsSet(ctx, { key: 'periods.vat_filed_lock', value: 'closing_entries', reason: 'Test', idempotencyKey: 'vf-default' }), 'setting');
  must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'vf-s2' }), 'send');
  assert.equal(onHand(ctx, w.itemId), 3);
  assert.equal(vatLines(), vatBefore, 'nothing the return reads moved');
});

// --- idempotency and the frozen document --------------------------------------------------------------------------

test('A55 idempotent: a replayed create and send write nothing; a second send under another key is invalid_transition', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'id', qty: 6 });
  const r1 = draft(ctx, w, 'id-c', 2);
  const afterCreate = footprint(ctx, w.poLineId);
  const r2 = must(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 2 }], idempotencyKey: 'id-c' }), 'replay').supplierReturn;
  assert.equal(r2.id, r1.id);
  assert.deepEqual(footprint(ctx, w.poLineId), afterCreate, 'the replayed create wrote nothing');

  must(supplierReturnSend(ctx, { returnId: r1.id, idempotencyKey: 'id-s' }), 'send');
  const afterSend = footprint(ctx, w.poLineId);
  must(supplierReturnSend(ctx, { returnId: r1.id, idempotencyKey: 'id-s' }), 'replayed send');
  assert.deepEqual(footprint(ctx, w.poLineId), afterSend, 'the replayed send wrote nothing');
  refused(supplierReturnSend(ctx, { returnId: r1.id, idempotencyKey: 'id-s2' }), 'invalid_transition', 'second send');
  assert.deepEqual(footprint(ctx, w.poLineId), afterSend);
  assert.equal(onHand(ctx, w.itemId), 4, 'two units out, once');
});

test('A55 frozen once sent: update and cancel refuse, lines and header unchanged; a draft edits and cancels', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'fz', qty: 6 });
  const d = draft(ctx, w, 'fz-c', 2);
  const edited = must(supplierReturnUpdate(ctx, { returnId: d.id, note: 'Kiste 2', lines: [{ grLineId: w.grLineId, qty: 3, reasonCode: 'excess' }], idempotencyKey: 'fz-u' }), 'draft edit');
  assert.equal(edited.lines.length, 1);
  assert.equal(edited.lines[0].qty, 3);
  assert.equal(edited.lines[0].reasonCode, 'excess');
  assert.equal(edited.supplierReturn.note, 'Kiste 2');
  must(supplierReturnSend(ctx, { returnId: d.id, idempotencyKey: 'fz-s' }), 'send');
  const snap = JSON.stringify(ctx.store.db.prepare('SELECT * FROM supplier_return_line WHERE workspace_id = ? ORDER BY id').all(ctx.workspaceId));
  const head = JSON.stringify(ctx.store.db.prepare('SELECT * FROM supplier_return WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, d.id));
  refused(supplierReturnUpdate(ctx, { returnId: d.id, note: 'anders', idempotencyKey: 'fz-u2' }), 'invalid_transition', 'update sent');
  refused(supplierReturnCancel(ctx, { returnId: d.id, idempotencyKey: 'fz-x' }), 'invalid_transition', 'cancel sent');
  assert.equal(JSON.stringify(ctx.store.db.prepare('SELECT * FROM supplier_return_line WHERE workspace_id = ? ORDER BY id').all(ctx.workspaceId)), snap);
  assert.equal(JSON.stringify(ctx.store.db.prepare('SELECT * FROM supplier_return WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, d.id)), head);

  const d2 = draft(ctx, w, 'fz-c2', 1);
  const cancelled = must(supplierReturnCancel(ctx, { returnId: d2.id, reason: 'doch behalten', idempotencyKey: 'fz-x2' }), 'cancel draft');
  assert.equal(cancelled.supplierReturn.status, 'cancelled');
  assert.equal(cancelled.supplierReturn.number, 'RS-2026-0002', 'a cancelled draft keeps its number');
  assert.equal(draft(ctx, w, 'fz-c3', 1).number, 'RS-2026-0003', 'the series has no gap');
});

// --- the reversal -------------------------------------------------------------------------------------------------

test('A55 reverse: compensations of equal magnitude, received restored, nothing edited; refused once a credit is linked', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'rv', qty: 8 });
  const r = draft(ctx, w, 'rv-c', 3);
  must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'rv-s' }), 'send');
  const outRow = JSON.stringify(ctx.store.db.prepare("SELECT * FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'supplier_return'").all(ctx.workspaceId));
  // The receipt cannot be reversed as a whole while the return stands.
  const grBefore = count(ctx, 'stock_movement');
  refused(goodsReceiptReverse(ctx, { grId: w.grId, idempotencyKey: 'rv-grr' }), 'receipt_has_returns', 'receipt reverse');
  assert.equal(count(ctx, 'stock_movement'), grBefore);

  const rev = must(supplierReturnReverse(ctx, { returnId: r.id, reason: 'Lieferant nimmt nicht zurück', idempotencyKey: 'rv-r' }), 'reverse');
  assert.equal(rev.reversedReturnId, r.id);
  assert.equal(rev.supplierReturn.status, 'reversed');
  const mvs = ctx.store.db.prepare("SELECT qty, unit_cost_minor FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'supplier_return' ORDER BY qty").all(ctx.workspaceId);
  assert.deepEqual(mvs.map((m) => m.qty), [-3, 3], 'the original stays, the compensation mirrors it');
  assert.equal(mvs[1].unit_cost_minor, w.unitCost);
  assert.equal(onHand(ctx, w.itemId), 8);
  assert.equal(receivedQty(ctx, w.poLineId), 8);
  assert.equal(trailSum(ctx, w.poLineId), 8);
  assert.equal(poStatus(ctx, w.poId), 'received');
  assert.ok(JSON.stringify(ctx.store.db.prepare("SELECT * FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'supplier_return' AND qty < 0").all(ctx.workspaceId)) === outRow);
  refused(supplierReturnReverse(ctx, { returnId: r.id, idempotencyKey: 'rv-r2' }), 'invalid_transition', 'second reverse');
  // Once reversed, the receipt reverses again.
  must(goodsReceiptReverse(ctx, { grId: w.grId, idempotencyKey: 'rv-grr2' }), 'receipt reverse after the return reversal');

  const { ctx: c2 } = freshCtx();
  const w2 = receivedWorld(c2, { seed: 'rc', qty: 8 });
  const r2 = draft(c2, w2, 'rc-c', 1);
  must(supplierReturnSend(c2, { returnId: r2.id, idempotencyKey: 'rc-s' }), 'send');
  must(supplierReturnLinkCredit(c2, { returnId: r2.id, creditRef: 'GS-1', amountMinor: 100, idempotencyKey: 'rc-l' }), 'partial credit');
  const before = footprint(c2, w2.poLineId);
  refused(supplierReturnReverse(c2, { returnId: r2.id, idempotencyKey: 'rc-r' }), 'return_has_credit', 'reverse with credit');
  assert.deepEqual(footprint(c2, w2.poLineId), before);
});

// --- ek-ret-replace: close ----------------------------------------------------------------------------------------

test('A55 close posture: the order stays as received, no trail row, the stock still leaves', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'cl', qty: 5 });
  must(settingsSet(ctx, { key: 'supplier_returns.reopen_on_return', value: 'close', idempotencyKey: 'cl-set' }), 'close');
  const trailBefore = count(ctx, 'goods_receipt_line');
  const r = draft(ctx, w, 'cl-c', 2);
  const sent = must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'cl-s' }), 'send');
  assert.equal(sent.supplierReturn.reopenMode, 'close');
  assert.equal(sent.lines[0].reopenedQty, 0);
  assert.equal(receivedQty(ctx, w.poLineId), 5);
  assert.equal(trailSum(ctx, w.poLineId), 5);
  assert.equal(count(ctx, 'goods_receipt_line'), trailBefore);
  assert.equal(poStatus(ctx, w.poId), 'received');
  assert.equal(onHand(ctx, w.itemId), 3);
  must(supplierReturnReverse(ctx, { returnId: r.id, idempotencyKey: 'cl-r' }), 'reverse');
  assert.equal(receivedQty(ctx, w.poLineId), 5, 'a close-mode reversal takes back no quantity it never gave');
  assert.equal(onHand(ctx, w.itemId), 5);
});

// --- ek-ret-credit ------------------------------------------------------------------------------------------------

test('A55 credit: partial stays sent, covering makes it credited and emits; a bad entry writes zero rows; close', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'cr', qty: 4, unitPriceRappen: 1000, taxCode: 'VST-M' });
  const r = draft(ctx, w, 'cr-c', 2);
  refused(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-0', amountMinor: 10, idempotencyKey: 'cr-l0' }), 'invalid_transition', 'credit on a draft');
  const sent = must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'cr-s' }), 'send').supplierReturn;
  const gross = sent.expectedGrossMinor;
  assert.ok(gross > 2000);
  const before = footprint(ctx, w.poLineId);
  refused(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-X', amountMinor: 100, entryId: 'je_nope', idempotencyKey: 'cr-lx' }), 'invalid_reference', 'unknown entry');
  refused(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-X', amountMinor: 0, idempotencyKey: 'cr-ly' }), 'invalid_input', 'zero amount');
  assert.deepEqual(footprint(ctx, w.poLineId), before);

  const p = must(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-1', amountMinor: 1000, idempotencyKey: 'cr-l1' }), 'partial');
  assert.equal(p.supplierReturn.status, 'sent');
  assert.equal(p.creditedReturnId, null);
  assert.equal(p.supplierReturn.openCreditMinor, gross - 1000);
  refused(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-1', amountMinor: 5, idempotencyKey: 'cr-l1b' }), 'credit_already_linked', 'same ref');
  const full = must(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-2', amountMinor: gross - 1000, idempotencyKey: 'cr-l2' }), 'covering');
  assert.equal(full.supplierReturn.status, 'credited');
  assert.equal(full.creditedReturnId, r.id);
  assert.equal(full.credits.length, 2);
  assert.equal(count(ctx, 'journal_entry'), 0, 'the return posts nothing (P3)');
  const closed = must(supplierReturnClose(ctx, { returnId: r.id, idempotencyKey: 'cr-x' }), 'close');
  assert.equal(closed.supplierReturn.status, 'closed');

  // The A49 seam links with the credit note's own id.
  const r2 = draft(ctx, w, 'cr-c2', 1);
  must(supplierReturnSend(ctx, { returnId: r2.id, idempotencyKey: 'cr-s2' }), 'send 2');
  const seam = must(linkSupplierReturnCredit(ctx, { returnId: r2.id, creditRef: 'GS-9', amountMinor: 99999, vendorCreditId: 'vcr_1' }), 'seam');
  assert.equal(seam.credits[0].vendorCreditId, 'vcr_1');
  // The wire cannot set the A49 id.
  const r3 = draft(ctx, w, 'cr-c3', 1);
  must(supplierReturnSend(ctx, { returnId: r3.id, idempotencyKey: 'cr-s3' }), 'send 3');
  const wire = must(supplierReturnLinkCredit(ctx, { returnId: r3.id, creditRef: 'GS-W', amountMinor: 1, vendorCreditId: 'forged', idempotencyKey: 'cr-w' }), 'wire');
  assert.equal(wire.credits[0].vendorCreditId, null);

  const evs = eventsEmittedBy('supplier_return_link_credit').map((e) => e.event);
  assert.deepEqual(evs, ['supplier_return.credited']);
  assert.deepEqual(eventsEmittedBy('supplier_return_send').map((e) => e.event), ['supplier_return.sent']);
  assert.equal(isNotAutomatable('supplier_return_reverse'), true);
  assert.equal(isNotAutomatable('supplier_return_send'), false);
});

test('A55 request_credit none: a goods return closes at send', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'nc', qty: 3 });
  must(settingsSet(ctx, { key: 'supplier_returns.request_credit', value: 'none', idempotencyKey: 'nc-set' }), 'none');
  const r = draft(ctx, w, 'nc-c', 1);
  const sent = must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'nc-s' }), 'send');
  assert.equal(sent.supplierReturn.status, 'closed');
  assert.equal(sent.supplierReturn.creditMode, 'none');
  assert.equal(onHand(ctx, w.itemId), 2);
});

test('A55 number scheme count: RS-0001', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'ns', qty: 3 });
  must(settingsSet(ctx, { key: 'supplier_returns.number_scheme', value: 'count', idempotencyKey: 'ns-set' }), 'count');
  assert.equal(draft(ctx, w, 'ns-c', 1).number, 'RS-0001');
  assert.equal(draft(ctx, w, 'ns-c2', 1).number, 'RS-0002');
});

// --- §H-TENANT ----------------------------------------------------------------------------------------------------

test('A55 tenant: another workspace sees nothing and moves nothing', () => {
  const a = freshCtx();
  const w = receivedWorld(a.ctx, { seed: 'ta', qty: 4 });
  const r = draft(a.ctx, w, 'ta-c', 1);
  const b = freshCtx(a, 'Andere GmbH');
  refused(supplierReturnGet(b.ctx, { returnId: r.id }), 'not_found', 'foreign get');
  refused(supplierReturnSend(b.ctx, { returnId: r.id, idempotencyKey: 'tb-s' }), 'not_found', 'foreign send');
  refused(supplierReturnCreate(b.ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 1 }], idempotencyKey: 'tb-c' }), 'not_found', 'foreign receipt');
  refused(supplierReturnReturnable(b.ctx, { grId: w.grId }), 'not_found', 'foreign returnable');
  assert.equal(must(supplierReturnList(b.ctx, {}), 'list b').supplierReturns.length, 0);
  assert.equal(must(supplierReturnList(a.ctx, {}), 'list a').supplierReturns.length, 1);
  assert.equal(supplierReturnGet(a.ctx, { returnId: r.id }).supplierReturn.status, 'draft');
  assert.equal(onHand(a.ctx, w.itemId), 4);
});

// --- ek-ret-bonus -------------------------------------------------------------------------------------------------

function postedBill(ctx, vendorId, key, amountMinor, taxCode, billDate = '2026-03-10') {
  const acc = ctx.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '4200'").get(ctx.workspaceId).id;
  const b = must(createVendorBill(ctx, { vendorId, billDate, amountMinor, amountIsGross: false, taxCode, expenseAccountId: acc, idempotencyKey: `${key}-b` }), 'bill');
  must(postVendorBill(ctx, { vendorBillId: b.vendorBillId, idempotencyKey: `${key}-p` }), 'post bill');
}

test('A55 bonus: the request splits by the VAT codes of the volume, one round per line, and moves nothing', () => {
  const { ctx } = freshCtx();
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: 'Bonus Lieferant AG', idempotencyKey: 'bo-v' }), 'vendor').contact.id;
  postedBill(ctx, vendorId, 'bo1', 1_000_033, 'VST-M');
  postedBill(ctx, vendorId, 'bo2', 200_000, 'VST-M26');
  postedBill(ctx, vendorId, 'bo3', 500_000, 'VST-M', '2025-12-31'); // another year: not in the volume
  const a = must(supplierBonusAgreementSet(ctx, { supplierContactId: vendorId, year: 2026, rateBp: 250, thresholdRappen: 100_000, idempotencyKey: 'bo-a' }), 'agreement').agreement;
  const moves = count(ctx, 'stock_movement');
  const r = must(supplierReturnCreate(ctx, { kind: 'bonus', agreementId: a.id, returnDate: TODAY, idempotencyKey: 'bo-c' }), 'bonus').supplierReturn;
  const got = must(supplierReturnGet(ctx, { returnId: r.id }), 'get');
  const byCode = Object.fromEntries(got.lines.map((l) => [l.taxCode, l]));
  assert.equal(byCode['VST-M'].volumeBaseRappen, 1_000_033);
  assert.equal(byCode['VST-M'].expectedNetMinor, 25_001, '2.5 % of 10000.33, rounded once: 250.0083 -> 250.01');
  assert.equal(byCode['VST-M26'].expectedNetMinor, 5_000);
  const t81 = must(computeLineTax(ctx, { amountMinor: 25_001, amountIsGross: false, taxCode: 'VST-M', supplyDate: '2026-12-31' }), 't81').taxMinor;
  const t26 = must(computeLineTax(ctx, { amountMinor: 5_000, amountIsGross: false, taxCode: 'VST-M26', supplyDate: '2026-12-31' }), 't26').taxMinor;
  assert.equal(byCode['VST-M'].expectedTaxMinor, t81);
  assert.equal(byCode['VST-M26'].expectedTaxMinor, t26);
  assert.ok(t81 > t26, 'each code at its own rate');
  assert.equal(got.supplierReturn.expectedGrossMinor, 25_001 + 5_000 + t81 + t26, 'the total is the sum of the lines');
  must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'bo-s' }), 'send');
  assert.equal(supplierReturnGet(ctx, { returnId: r.id }).supplierReturn.status, 'sent', 'a bonus waits for its credit');
  assert.equal(count(ctx, 'stock_movement'), moves, 'a bonus moves no goods');
  refused(supplierReturnCreate(ctx, { kind: 'bonus', agreementId: a.id, returnDate: TODAY, idempotencyKey: 'bo-c2' }), 'bonus_already_requested', 'second request');
  refused(supplierBonusAgreementSet(ctx, { supplierContactId: vendorId, year: 2026, rateBp: 300, idempotencyKey: 'bo-a2' }), 'agreement_in_use', 'terms of a sent bonus');

  const high = must(supplierBonusAgreementSet(ctx, { supplierContactId: vendorId, year: 2025, rateBp: 100, thresholdRappen: 600_000, idempotencyKey: 'bo-a3' }), 'agreement 2025').agreement;
  const before = footprint(ctx);
  refused(supplierReturnCreate(ctx, { kind: 'bonus', agreementId: high.id, returnDate: TODAY, idempotencyKey: 'bo-c3' }), 'bonus_threshold_not_met', 'threshold');
  assert.deepEqual(footprint(ctx), before);
});

// --- the credit correction and the reopen (the way back of a link and of a close) ---------------------------------

test('A55 credit correction: a negative link names the one it corrects, the earlier link stays, the status follows', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'cc', qty: 4, unitPriceRappen: 1000, taxCode: 'VST-M' });
  const r = draft(ctx, w, 'cc-c', 2);
  const gross = must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'cc-s' }), 'send').supplierReturn.expectedGrossMinor;
  const linked = must(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-1', amountMinor: gross, idempotencyKey: 'cc-l' }), 'link');
  assert.equal(linked.supplierReturn.status, 'credited');
  const creditId = linked.credits[0].id;
  const before = footprint(ctx, w.poLineId);
  refused(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-1-K', amountMinor: -(gross + 1), correctsCreditId: creditId, idempotencyKey: 'cc-x' }), 'correction_exceeds_credit', 'too large');
  refused(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-1-K', amountMinor: -5, idempotencyKey: 'cc-y' }), 'invalid_input', 'negative without the link it corrects');
  refused(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-2', amountMinor: 5, idempotencyKey: 'cc-z' }), 'invalid_transition', 'a further credit on a credited return');
  assert.deepEqual(footprint(ctx, w.poLineId), before);

  const corrected = must(supplierReturnLinkCredit(ctx, { returnId: r.id, creditRef: 'GS-1-K', amountMinor: -gross, correctsCreditId: creditId, idempotencyKey: 'cc-k' }), 'correction');
  assert.equal(corrected.supplierReturn.status, 'sent', 'the correction took the credit back to nothing');
  assert.equal(corrected.supplierReturn.creditedGrossMinor, 0);
  assert.equal(corrected.creditedReturnId, null);
  assert.equal(corrected.credits.length, 2, 'the earlier link stays');
  assert.equal(corrected.credits[1].correctsCreditId, creditId);
  // With nothing credited any more, the return reverses again.
  must(supplierReturnReverse(ctx, { returnId: r.id, idempotencyKey: 'cc-r' }), 'reverse after the correction');
});

test('A55 close and reopen: a closed return goes back to sent, and the trail keeps both acts', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'ro', qty: 4 });
  const r = draft(ctx, w, 'ro-c', 1);
  must(supplierReturnSend(ctx, { returnId: r.id, idempotencyKey: 'ro-s' }), 'send');
  refused(supplierReturnReopen(ctx, { returnId: r.id, idempotencyKey: 'ro-o0' }), 'invalid_transition', 'reopen a sent return');
  must(supplierReturnClose(ctx, { returnId: r.id, reason: 'Lieferant lehnt ab', idempotencyKey: 'ro-x' }), 'close');
  const back = must(supplierReturnReopen(ctx, { returnId: r.id, idempotencyKey: 'ro-o' }), 'reopen');
  assert.equal(back.supplierReturn.status, 'sent');
  assert.equal(back.reopenedReturnId, r.id);
  assert.deepEqual(back.events.map((e) => e.eventType), ['created', 'sent', 'closed', 'reopened'], 'the trail is append-only');
});

test('A55 joined suppliers: a return from a receipt before the join names the one that stays, a sent one keeps its name', () => {
  const { ctx } = freshCtx();
  const w = receivedWorld(ctx, { seed: 'jn', qty: 10 });
  const sent = draft(ctx, w, 'jn-1', 2);
  must(supplierReturnSend(ctx, { returnId: sent.id, idempotencyKey: 'jn-s' }), 'send');
  const stays = must(createContact(ctx, { partyRole: 'vendor', name: 'Beispiel Lieferant neu', idempotencyKey: 'jn-v2' }), 'vendor').contact.id;
  must(mergeContacts(ctx, { sourceId: w.vendorId, targetId: stays, idempotencyKey: 'jn-m' }), 'merge');
  assert.equal(must(supplierReturnReturnable(ctx, { grId: w.grId }), 'returnable').supplierContactId, stays);
  const next = must(supplierReturnCreate(ctx, { grId: w.grId, returnDate: TODAY, lines: [{ grLineId: w.grLineId, qty: 3 }], idempotencyKey: 'jn-2' }), 'create');
  assert.deepEqual([next.supplierReturn.supplierContactId, next.supplierReturn.supplierName], [stays, 'Beispiel Lieferant neu']);
  assert.equal(supplierReturnGet(ctx, { returnId: sent.id }).supplierReturn.supplierContactId, w.vendorId, 'the supplier received it under that name');
  assert.equal(goodsReceiptGet(ctx, { grId: w.grId }).goodsReceipt.supplierContactId, w.vendorId, 'the receipt stays as posted');
  assert.equal(must(supplierReturnList(ctx, { supplierContactId: stays }), 'list').supplierReturns.length, 2);
});
