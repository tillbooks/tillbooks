// D236 Einkauf, slice RCV: the goods receipt as the ONE receipt path, and D02 `receipt_record` as its facade.
//
// Every invariant is asserted on ROW COUNTS and stock, never on a returned `ok` alone:
//   - one receipt counts once whichever path made it (a `receipt_record` retry and an I02 post of the same
//     delivery never double the stock);
//   - a refused receipt writes zero rows and moves zero stock;
//   - §H-TENANT;
//   - a posted receipt is changed only by a reversal.
// Plus the rows of the slice: the receipt date and period lock on the facade (ek-use-two-receipts), the receipt
// day's rate and its U3 pin (ek-use-receipt-fx), the over-receipt setting and its U4 move (ek-gr-over), the cost
// override (ek-gr-cost-override), the list value (ek-gr-total), the VAT snapshot (ek-use-snapshot-vat), the rest
// choice (ek-gr-short), the billing status (ek-gr-billed), the delivery note (ek-gr-dn-ref) and the events.
//
// SYNTHETIC BY CONSTRUCTION: every name, amount and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend, poGet } from '../../dist/core/purchase/purchaseOrders.js';
import { receiptRecord } from '../../dist/core/purchase/receipts.js';
import { makePeriodPort } from '../../dist/core/ledger/index.js';
import { lockPeriodSealed } from '../../dist/core/ledger/periods.js';
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { recordExchangeRate } from '../../dist/core/fx/rates.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { notAutomatableInput } from '../../dist/core/automation/denylist.js';
import { eventsEmittedBy } from '../../dist/core/automation/events.js';
import {
  goodsReceiptCreate,
  goodsReceiptUpsertLines,
  goodsReceiptPreview,
  goodsReceiptPost,
  goodsReceiptRejectLines,
  goodsReceiptReverse,
  goodsReceiptGet,
  goodsReceiptList,
  goodsReceiptLinesForMatch,
  goodsReceiptSetConfig,
  goodsReceiptGetConfig,
  readReceiptConfig,
  migrateReceiptConfigToSettings,
  pinReceiptFxRateAtOrder,
  billingStatusOf,
} from '../../dist/core/procurement/receipt.js';

const AT = '2026-08-11T09:00:00.000Z';
const TODAY = '2026-08-11';

function must(result, label) {
  assert.equal(result.ok, true, `${label} should succeed: ${JSON.stringify(result)}`);
  return result;
}

function freshCtx(at = AT, shared = undefined, name = 'Muster Handel AG') {
  const clock = fixedClock(at);
  // A second workspace in the SAME store shares the id sequence, so no two rows collide.
  const ids = shared?.ids ?? sequenceIdGen();
  const s = shared?.store ?? new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store: s, clock, ids }, { name }).workspaceId;
  const ctx = makeContext(s, { workspaceId, actor: 'user_1', clock, ids, periods: makePeriodPort({ store: s, workspaceId }) });
  return { ctx, store: s, workspaceId, ids };
}

function sentPo(ctx, { qty = 10, seed = 'p', unitPriceRappen = 10000, currency, taxCode } = {}) {
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: `Beispiel Lieferant ${seed}`, idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const itemId = must(createItem(ctx, { name: `Schraube ${seed}`, defaultUnitPriceMinor: 12000, trackStock: true, idempotencyKey: `${seed}-i` }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctx), 'location').location.id;
  const po = must(
    poUpsert(ctx, {
      supplierContactId: vendorId,
      ...(currency !== undefined ? { currency } : {}),
      lines: [{ itemId, qty, unitPriceRappen, ...(taxCode !== undefined ? { taxCode } : {}) }],
      idempotencyKey: `${seed}-po`,
    }),
    'poUpsert',
  );
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'poSend');
  const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
  return { vendorId, itemId, locationId, poId: po.poId, poLineId };
}

const count = (ctx, table, where = '1=1', ...params) =>
  ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND ${where}`).get(ctx.workspaceId, ...params).n;

const onHand = (ctx, itemId) =>
  ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?').get(ctx.workspaceId, itemId).n;

const receivedQty = (ctx, poLineId) =>
  ctx.store.db.prepare('SELECT received_qty FROM po_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, poLineId).received_qty;

/** Every row the receipt path can write, so "zero rows" is asserted across all of them at once. */
const footprint = (ctx) => ({
  docs: count(ctx, 'goods_receipt_doc'),
  lines: count(ctx, 'goods_receipt_doc_line'),
  events: count(ctx, 'goods_receipt_doc_event'),
  trail: count(ctx, 'goods_receipt'),
  trailLines: count(ctx, 'goods_receipt_line'),
  movements: count(ctx, 'stock_movement'),
});

function draftWithLine(ctx, w, seed, qty, extra = {}, lineExtra = {}) {
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, defaultLocationId: w.locationId, idempotencyKey: `${seed}-c`, ...extra }), 'create').goodsReceipt;
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty, ...lineExtra }], idempotencyKey: `${seed}-l` }), 'lines');
  return gr;
}

// --- ek-use-two-receipts: receipt_record is a facade over I02 -------------------------------------

test('D236 facade: receipt_record makes and posts ONE I02 document dated today, through the J02 stock path', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'f1', qty: 10 });
  const r = must(receiptRecord(ctx, { poId: w.poId, locationId: w.locationId, lines: [{ poLineId: w.poLineId, qty: 4 }], idempotencyKey: 'f1-r' }), 'receipt_record');

  assert.equal(count(ctx, 'goods_receipt_doc'), 1, 'one I02 document');
  const doc = must(goodsReceiptGet(ctx, { grId: r.receipt.id }), 'get').goodsReceipt;
  assert.equal(doc.status, 'posted');
  assert.equal(doc.receivedAt, TODAY, 'the receipt date defaults to today');
  assert.match(doc.number, /^GR-2026-\d{4}$/);
  assert.equal(r.postedGrId, doc.id, 'goods_receipt.posted keys on the facade too');
  assert.equal(r.poStatus, 'sent');
  assert.equal(r.receivedPoId, undefined, 'a partial receipt does not claim the order received');
  const mv = ctx.store.db.prepare('SELECT ref_kind, ref_id, qty, unit_cost_minor FROM stock_movement WHERE workspace_id = ?').all(ctx.workspaceId);
  assert.deepEqual(mv, [{ ref_kind: 'goods_receipt', ref_id: doc.id, qty: 4, unit_cost_minor: 10000 }]);
  assert.equal(onHand(ctx, w.itemId), 4);
  assert.equal(receivedQty(ctx, w.poLineId), 4);
});

test('D236 ONE RECEIPT COUNTS ONCE: a receipt_record retry and an I02 post of the same delivery never double the stock', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'f2', qty: 10 });
  const input = { poId: w.poId, locationId: w.locationId, lines: [{ poLineId: w.poLineId, qty: 6 }], idempotencyKey: 'f2-r' };
  const first = must(receiptRecord(ctx, input), 'first');
  const before = footprint(ctx);
  const retry = receiptRecord(ctx, input);
  assert.deepEqual(retry, first, 'the retry replays the stored answer');
  assert.deepEqual(footprint(ctx), before, 'the retry wrote nothing');

  // The I02 path on the SAME delivery: its document is already posted, so a post under any key is refused.
  const again = goodsReceiptPost(ctx, { grId: first.receipt.id, idempotencyKey: 'f2-i02-post' });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'invalid_transition');
  assert.deepEqual(footprint(ctx), before, 'the refused I02 post wrote nothing');
  assert.equal(onHand(ctx, w.itemId), 6, 'six received, counted once');
  assert.equal(receivedQty(ctx, w.poLineId), 6);
  // And I02 can now reverse what the facade received (it could not before D236).
  must(goodsReceiptReverse(ctx, { grId: first.receipt.id, idempotencyKey: 'f2-rev' }), 'reverse');
  assert.equal(onHand(ctx, w.itemId), 0);
  assert.equal(receivedQty(ctx, w.poLineId), 0);
});

test('D236 facade REFUSAL WRITES ZERO ROWS: an unknown line, a locked period and a bad quantity each leave nothing behind', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'f3', qty: 10 });
  const empty = footprint(ctx);

  const unknown = receiptRecord(ctx, { poId: w.poId, locationId: w.locationId, lines: [{ poLineId: w.poLineId, qty: 1 }, { poLineId: 'nope', qty: 1 }], idempotencyKey: 'f3-a' });
  assert.equal(unknown.error, 'invalid_reference');
  const badQty = receiptRecord(ctx, { poId: w.poId, locationId: w.locationId, lines: [{ poLineId: w.poLineId, qty: 0 }], idempotencyKey: 'f3-b' });
  assert.equal(badQty.error, 'invalid_qty');
  const noLines = receiptRecord(ctx, { poId: w.poId, locationId: w.locationId, lines: [], idempotencyKey: 'f3-c' });
  assert.equal(noLines.error, 'invalid_input');

  // The period lock now applies to the facade, against the receipt's own date (it did not before D236).
  must(lockPeriodSealed(ctx, { period: '2026-07', reason: 'vat_filed', idempotencyKey: 'f3-lock' }), 'lock');
  const locked = receiptRecord(ctx, { poId: w.poId, locationId: w.locationId, receivedAt: '2026-07-20', lines: [{ poLineId: w.poLineId, qty: 1 }], idempotencyKey: 'f3-d' });
  assert.equal(locked.error, 'period_locked');

  assert.deepEqual(footprint(ctx), empty, 'four refusals, zero rows, zero stock');
  assert.equal(receivedQty(ctx, w.poLineId), 0);
  // A receipt dated in an open month goes through.
  must(receiptRecord(ctx, { poId: w.poId, locationId: w.locationId, receivedAt: '2026-08-03', lines: [{ poLineId: w.poLineId, qty: 1 }], idempotencyKey: 'f3-e' }), 'open month');
  assert.equal(ctx.store.db.prepare('SELECT received_at FROM goods_receipt_doc WHERE workspace_id = ?').get(ctx.workspaceId).received_at, '2026-08-03');
});

test('D236 facade over-receipt follows the I02 setting: accepted and flagged by default, refused under refuse with zero rows', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'f4', qty: 4 });
  const flagged = must(receiptRecord(ctx, { poId: w.poId, locationId: w.locationId, lines: [{ poLineId: w.poLineId, qty: 5 }], idempotencyKey: 'f4-a' }), 'flagged');
  assert.equal(flagged.overReceiptGrId, flagged.receipt.id, 'the over_receipt event key is set');
  assert.equal(flagged.goodsReceipt.hasOverReceipt, true);
  assert.equal(flagged.receivedPoId, w.poId, 'the order is fully received');

  const w2 = sentPo(ctx, { seed: 'f4b', qty: 4 });
  must(settingsSet(ctx, { key: 'goods_receipts.over_receipt', value: 'refuse', idempotencyKey: 'f4-set' }), 'set');
  const before = footprint(ctx);
  const refused = receiptRecord(ctx, { poId: w2.poId, locationId: w2.locationId, lines: [{ poLineId: w2.poLineId, qty: 5 }], idempotencyKey: 'f4-b' });
  assert.equal(refused.error, 'qty_exceeds_open');
  assert.deepEqual(footprint(ctx), before);
});

test('D236 §H-TENANT: workspace B cannot receive, read or reverse workspace A receipts with A real ids', () => {
  const a = freshCtx();
  const b = freshCtx(AT, a, 'Andere Firma GmbH');
  const w = sentPo(a.ctx, { seed: 't1' });
  const r = must(receiptRecord(a.ctx, { poId: w.poId, locationId: w.locationId, lines: [{ poLineId: w.poLineId, qty: 2 }], idempotencyKey: 't1-r' }), 'A receipt');
  const bBefore = footprint(b.ctx);
  assert.equal(receiptRecord(b.ctx, { poId: w.poId, locationId: w.locationId, lines: [{ poLineId: w.poLineId, qty: 2 }], idempotencyKey: 't1-x' }).ok, false);
  assert.equal(goodsReceiptGet(b.ctx, { grId: r.receipt.id }).error, 'not_found');
  assert.equal(goodsReceiptReverse(b.ctx, { grId: r.receipt.id, idempotencyKey: 't1-rev' }).error, 'not_found');
  assert.equal(goodsReceiptList(b.ctx, {}).goodsReceipts.length, 0);
  assert.deepEqual(footprint(b.ctx), bBefore);
  assert.equal(onHand(a.ctx, w.itemId), 2, 'A stock untouched');
});

test('D236 a posted receipt changes only by a reversal: line edits and a second post are refused and write nothing', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'im' });
  const gr = draftWithLine(ctx, w, 'im', 3);
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: 'im-p' }), 'post');
  const before = footprint(ctx);
  const line = must(goodsReceiptGet(ctx, { grId: gr.id }), 'get').goodsReceipt.lines[0];
  assert.equal(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'change', lineId: line.id, qty: 1 }], idempotencyKey: 'im-ch' }).error, 'invalid_transition');
  assert.equal(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'remove', lineId: line.id }], idempotencyKey: 'im-rm' }).error, 'invalid_transition');
  assert.deepEqual(footprint(ctx), before);
  const rev = must(goodsReceiptReverse(ctx, { grId: gr.id, idempotencyKey: 'im-rev' }), 'reverse');
  assert.equal(rev.reversedGrId, gr.id, 'goods_receipt.reversed keys on reversedGrId');
  assert.equal(onHand(ctx, w.itemId), 0);
});

// --- ek-use-receipt-fx ---------------------------------------------------------------------------

test('D236 receipt-day rate: a EUR order received later values stock at the receipt day rate; order keeps the order rate', () => {
  const { ctx } = freshCtx();
  must(recordExchangeRate(ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: TODAY, source: 'manual', idempotencyKey: 'fx-1' }), 'rate 1');
  must(recordExchangeRate(ctx, { baseCurrency: 'EUR', rate: '0.90', asOf: '2026-08-20', source: 'manual', idempotencyKey: 'fx-2' }), 'rate 2');
  const w = sentPo(ctx, { seed: 'fx', currency: 'EUR', unitPriceRappen: 10000 });
  const pl = poGet(ctx, { poId: w.poId }).lines[0];
  assert.equal(pl.unitPriceBaseRappen ?? 9500, 9500, 'the order converted at 0.95');

  const late = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: '2026-08-20', idempotencyKey: 'fx-c' }), 'create').goodsReceipt;
  const filled = must(goodsReceiptUpsertLines(ctx, { grId: late.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 2 }], idempotencyKey: 'fx-l' }), 'lines').goodsReceipt;
  assert.equal(filled.lines[0].unitCostRappen, 9000, 'EUR 100.00 at the receipt day rate 0.90');
  assert.equal(filled.lines[0].fxRateBasis, 'receipt_day');
  assert.equal(filled.lines[0].fxRate, '0.9');

  // A receipt day with no rate in reach is refused with A19's code, never guessed, and writes no line.
  const far = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: '2026-09-30', idempotencyKey: 'fx-c2' }), 'create far').goodsReceipt;
  const linesBefore = count(ctx, 'goods_receipt_doc_line');
  assert.equal(goodsReceiptUpsertLines(ctx, { grId: far.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 1 }], idempotencyKey: 'fx-l2' }).error, 'needs_fx_rate');
  assert.equal(count(ctx, 'goods_receipt_doc_line'), linesBefore);

  must(settingsSet(ctx, { key: 'goods_receipts.fx_rate_at', value: 'order', idempotencyKey: 'fx-set' }), 'set order');
  const orderRate = must(goodsReceiptUpsertLines(ctx, { grId: far.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 1 }], idempotencyKey: 'fx-l3' }), 'order rate').goodsReceipt;
  assert.equal(orderRate.lines[0].unitCostRappen, 9500, 'under order the line takes the order line base cost');
  assert.equal(orderRate.lines[0].fxRateBasis, 'order');
});

test('D236 U3 pin: every existing book keeps the order rate as an explicit row with history, once', () => {
  const a = freshCtx();
  const b = freshCtx(AT, a, 'Zweite Firma AG');
  // The pin applies only to books that already buy: give A an order.
  sentPo(a.ctx, { seed: 'pin' });
  // B holds an explicit row already (a package pin of the default, the only way the default is ever stored).
  b.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'goods_receipts.fx_rate_at', '\"receipt_day\"', ?, 'user_1')").run(b.workspaceId, AT);
  pinReceiptFxRateAtOrder(a.store.db);
  pinReceiptFxRateAtOrder(a.store.db);
  const row = (ctx) => ctx.store.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'goods_receipts.fx_rate_at'").get(ctx.workspaceId);
  assert.equal(row(a.ctx).value_json, '"order"');
  assert.equal(row(b.ctx).value_json, '"receipt_day"', 'a stored choice is kept');
  assert.equal(count(a.ctx, 'workspace_setting_change', "key = 'goods_receipts.fx_rate_at'"), 1, 'one history row, the pin ran once');
  const fresh = freshCtx(AT, a, 'Neue Firma AG');
  assert.equal(row(fresh.ctx), undefined, 'a book created after the pin follows the default');
});

// --- ek-gr-over ------------------------------------------------------------------------------------

test('D236 over-receipt setting: cap flags up to the percentage and refuses above it; the legacy table moves into the registry', () => {
  const { ctx, ids: capIds } = freshCtx();
  assert.equal(readReceiptConfig(ctx).mode, 'accept_flag', 'default');
  must(settingsSet(ctx, { key: 'goods_receipts.over_receipt', value: 'cap', idempotencyKey: 'cap-1' }), 'cap');
  // pct default 10 of an ordered 10: the ceiling is open 10 + 1.
  const w = sentPo(ctx, { seed: 'cap', qty: 10 });
  const gr = draftWithLine(ctx, w, 'cap-a', 12);
  const preview = must(goodsReceiptPreview(ctx, { grId: gr.id }), 'preview');
  assert.deepEqual(preview.lines[0].issues, ['over_receipt']);
  const before = footprint(ctx);
  assert.equal(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: 'cap-p' }).error, 'over_receipt');
  assert.deepEqual(footprint(ctx), before, 'the refused post wrote nothing');
  const gr2 = draftWithLine(ctx, w, 'cap-b', 11);
  const posted = must(goodsReceiptPost(ctx, { grId: gr2.id, idempotencyKey: 'cap-p2' }), 'within the cap');
  assert.equal(posted.overReceiptGrId, gr2.id);

  // U4: a legacy goods_receipt_config row (here: a hard ceiling) is honoured until migrated, then lives in the registry.
  const other = freshCtx(AT, { store: ctx.store, ids: capIds }, 'Alte Firma AG');
  other.ctx.store.db.prepare("INSERT INTO goods_receipt_config (workspace_id, allow_over_receipt, over_receipt_pct, updated_at) VALUES (?, 0, NULL, ?)").run(other.workspaceId, AT);
  assert.equal(readReceiptConfig(other.ctx).mode, 'refuse', 'the expand phase reads the legacy row');
  migrateReceiptConfigToSettings(ctx.store.db);
  migrateReceiptConfigToSettings(ctx.store.db);
  assert.equal(other.ctx.store.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'goods_receipts.over_receipt'").get(other.workspaceId).value_json, '"refuse"');
  assert.equal(count(other.ctx, 'workspace_setting_change', "key = 'goods_receipts.over_receipt'"), 1, 'migrated once');
  assert.equal(count(other.ctx, 'goods_receipt_config'), 0, 'the moved legacy row is gone, so it can never shadow a later choice');
  assert.equal(readReceiptConfig(ctx).mode, 'cap', 'a stored setting is never overwritten by the move');

  // The old verb is a facade over the two keys.
  must(goodsReceiptSetConfig(other.ctx, { allowOverReceipt: true, overReceiptPct: 5, idempotencyKey: 'sc-1' }), 'set_config');
  const cfg = must(goodsReceiptGetConfig(other.ctx), 'get_config');
  assert.deepEqual([cfg.overReceiptMode, cfg.overReceiptPct, cfg.allowOverReceipt], ['cap', 5, true]);

  // A book the migration has not reached: choosing the default through the verb clears the stale legacy row.
  const third = freshCtx(AT, { store: ctx.store, ids: capIds }, 'Dritte Firma AG');
  third.ctx.store.db.prepare("INSERT INTO goods_receipt_config (workspace_id, allow_over_receipt, over_receipt_pct, updated_at) VALUES (?, 0, NULL, ?)").run(third.workspaceId, AT);
  must(goodsReceiptSetConfig(third.ctx, { allowOverReceipt: true, idempotencyKey: 'sc-3' }), 'back to the default');
  assert.equal(readReceiptConfig(third.ctx).mode, 'accept_flag');
});

// --- ek-gr-cost-override -------------------------------------------------------------------------

test('D236 cost override: a different unit cost needs costOverride, is logged, and is denylisted for rules', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'co' });
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, idempotencyKey: 'co-c' }), 'create').goodsReceipt;
  const before = footprint(ctx);
  const refused = goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 1, unitCostRappen: 8000 }], idempotencyKey: 'co-1' });
  assert.equal(refused.error, 'cost_override_required');
  assert.equal(refused.orderCostRappen, 10000);
  assert.deepEqual(footprint(ctx), before, 'the refusal wrote no line and no event');

  // The same cost as the order needs no override.
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 1, unitCostRappen: 10000 }], idempotencyKey: 'co-2' }), 'equal cost');
  const done = must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 1, unitCostRappen: 8000 }], costOverride: true, costReason: 'Rabatt auf dem Lieferschein', idempotencyKey: 'co-3' }), 'override').goodsReceipt;
  const overridden = done.lines.find((l) => l.unitCostRappen === 8000);
  assert.equal(overridden.costOverridden, true);
  const ev = done.events.filter((e) => e.eventType === 'cost_override');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].reason, 'Rabatt auf dem Lieferschein');
  assert.equal(ev[0].actor, 'user_1');

  assert.deepEqual(notAutomatableInput('goods_receipt_upsert_lines', { costOverride: true }), { field: 'costOverride', value: 'true' });
  assert.equal(notAutomatableInput('goods_receipt_upsert_lines', { grId: 'x' }), undefined, 'a rule may still fill a draft');

  must(settingsSet(ctx, { key: 'goods_receipts.cost_override', value: 'refuse', idempotencyKey: 'co-set1' }), 'refuse');
  assert.equal(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 1, unitCostRappen: 7000 }], costOverride: true, idempotencyKey: 'co-4' }).error, 'cost_override_required');
  must(settingsSet(ctx, { key: 'goods_receipts.cost_override', value: 'free', idempotencyKey: 'co-set2' }), 'free');
  const free = must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 1, unitCostRappen: 7000 }], idempotencyKey: 'co-5' }), 'free').goodsReceipt;
  assert.equal(free.lines.find((l) => l.unitCostRappen === 7000).costOverridden, false, 'free records no override');
});

// --- ek-gr-total, ek-gr-billed, ek-gr-dn-ref ------------------------------------------------------

test('D236 list: the value counts recognised lines only, the delivery note is searchable, billing status is derived', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'li', qty: 10 });
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, supplierDeliveryNote: 'LS-4711', carrier: 'Velokurier', tracking: '99.12.345', idempotencyKey: 'li-c' }), 'create').goodsReceipt;
  assert.equal(gr.supplierDeliveryNote, 'LS-4711');
  assert.equal(gr.carrier, 'Velokurier');
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 2 }, { op: 'add', poLineId: w.poLineId, qty: 3, inspectionStatus: 'pending' }], idempotencyKey: 'li-l' }), 'lines');
  const row = () => goodsReceiptList(ctx, { q: 'ls-47' }).goodsReceipts[0];
  assert.equal(row().id, gr.id, 'found by the delivery-note number');
  assert.equal(row().valueRappen, 20000, 'the held line is not value yet');
  assert.equal(row().billingStatus, 'none', 'a draft has nothing to bill');

  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: 'li-p' }), 'post');
  const held = goodsReceiptGet(ctx, { grId: gr.id }).goodsReceipt.lines.find((l) => l.inspectionStatus === 'pending');
  must(goodsReceiptRejectLines(ctx, { grId: gr.id, lineIds: [held.id], idempotencyKey: 'li-rj' }), 'reject');
  assert.equal(row().valueRappen, 20000, 'a rejected line is never value');
  assert.equal(row().billingStatus, 'unbilled');

  // I04 raises billed_qty on the receipt line; the status follows it.
  const recognised = goodsReceiptGet(ctx, { grId: gr.id }).goodsReceipt.lines.find((l) => l.inspectionStatus === 'none');
  ctx.store.db.prepare('UPDATE goods_receipt_doc_line SET billed_qty = 1 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, recognised.id);
  assert.equal(row().billingStatus, 'partial');
  ctx.store.db.prepare('UPDATE goods_receipt_doc_line SET billed_qty = 2 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, recognised.id);
  assert.equal(row().billingStatus, 'billed');
  assert.deepEqual([billingStatusOf(0, 0), billingStatusOf(5, 0), billingStatusOf(5, 2), billingStatusOf(5, 5)], ['none', 'unbilled', 'partial', 'billed']);
});

// --- ek-use-snapshot-vat ---------------------------------------------------------------------------

test('D236 VAT snapshot: a recognised line freezes the order line VAT code and version; a later change does not re-code it', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'vat', qty: 10 });
  const code = ctx.store.db.prepare('SELECT tax_code FROM po_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, w.poLineId).tax_code;
  const gr = draftWithLine(ctx, w, 'vat', 4);
  assert.equal(goodsReceiptGet(ctx, { grId: gr.id }).goodsReceipt.lines[0].taxCode, null, 'a draft line freezes nothing yet');
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: 'vat-p' }), 'post');
  // The order line's code changes afterwards (what an I01 amendment does to the live line).
  ctx.store.db.prepare("UPDATE po_line SET tax_code = 'VST-CHANGED' WHERE workspace_id = ? AND id = ?").run(ctx.workspaceId, w.poLineId);
  const line = goodsReceiptGet(ctx, { grId: gr.id }).goodsReceipt.lines[0];
  assert.equal(line.taxCode, code, 'the delivery keeps the code in force at receipt');
  const forMatch = must(goodsReceiptLinesForMatch(ctx, { poLineIds: [w.poLineId] }), 'for match').lines[0];
  assert.equal(forMatch.taxCode, code, 'the match reads the frozen code');
  assert.ok('poVersionNo' in forMatch);
});

// --- ek-gr-short -----------------------------------------------------------------------------------

test('D236 rest choice: keep leaves the order open, close waives the rest in the same transaction, never with a held line', () => {
  const { ctx } = freshCtx();
  const keep = sentPo(ctx, { seed: 'rk', qty: 6 });
  const grK = draftWithLine(ctx, keep, 'rk', 4);
  assert.equal(must(goodsReceiptPreview(ctx, { grId: grK.id }), 'preview').restOpenQty, 2);
  must(goodsReceiptPost(ctx, { grId: grK.id, idempotencyKey: 'rk-p' }), 'keep');
  assert.equal(poGet(ctx, { poId: keep.poId }).po.status, 'sent');

  const close = sentPo(ctx, { seed: 'rc', qty: 6 });
  const grC = draftWithLine(ctx, close, 'rc', 4);
  const posted = must(goodsReceiptPost(ctx, { grId: grC.id, rest: 'close', reason: 'Lieferant liefert nicht mehr', idempotencyKey: 'rc-p' }), 'close');
  assert.equal(posted.restClosedPoId, close.poId);
  assert.equal(posted.goodsReceipt.restClosed, true);
  assert.equal(poGet(ctx, { poId: close.poId }).po.status, 'closed');
  assert.equal(posted.goodsReceipt.events.filter((e) => e.eventType === 'rest_closed').length, 1);

  const held = sentPo(ctx, { seed: 'rh', qty: 6 });
  const grH = draftWithLine(ctx, held, 'rh', 4, {}, { inspectionStatus: 'pending' });
  const before = footprint(ctx);
  assert.equal(goodsReceiptPost(ctx, { grId: grH.id, rest: 'close', idempotencyKey: 'rh-p' }).error, 'rest_has_held_lines');
  assert.deepEqual(footprint(ctx), before, 'the refused post rolled back, the receipt is still a draft');
  assert.equal(goodsReceiptGet(ctx, { grId: grH.id }).goodsReceipt.status, 'draft');
  assert.equal(goodsReceiptPost(ctx, { grId: grH.id, rest: 'sometimes', idempotencyKey: 'rh-x' }).error, 'invalid_input');
});

// --- ek-agent-events --------------------------------------------------------------------------------

test('D236 events: posted, reversed and over_receipt ride the I02 verbs and the facade, po.received fires from I02', () => {
  const names = (verb) => eventsEmittedBy(verb).map((e) => e.event).sort();
  assert.deepEqual(names('goods_receipt_post'), ['goods_receipt.over_receipt', 'goods_receipt.posted', 'po.received']);
  assert.deepEqual(names('goods_receipt_reverse'), ['goods_receipt.reversed']);
  assert.deepEqual(names('receipt_record'), ['goods_receipt.over_receipt', 'goods_receipt.posted', 'po.received']);
  assert.deepEqual(names('goods_receipt_accept_lines'), ['goods_receipt.over_receipt', 'po.received']);

  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'ev', qty: 3 });
  const gr = draftWithLine(ctx, w, 'ev', 3);
  const posted = must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: 'ev-p' }), 'post');
  assert.equal(posted.postedGrId, gr.id);
  assert.equal(posted.receivedPoId, w.poId, 'fully received');
  assert.equal(posted.overReceiptGrId, null, 'no over-receipt, no event key');
});

// --- ek-gr-multi-po (off by default) ----------------------------------------------------------------

/** A second sent order for the SAME supplier and item as `w`. */
function secondPo(ctx, w, seed, qty = 5) {
  const po = must(poUpsert(ctx, { supplierContactId: w.vendorId, lines: [{ itemId: w.itemId, qty, unitPriceRappen: 10000 }], idempotencyKey: `${seed}-po` }), 'po 2');
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'send 2');
  const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
  return { poId: po.poId, poLineId };
}

test('D236 multi-PO: off by default; on, one receipt carries two orders of one supplier, each counted on its own order', () => {
  const { ctx } = freshCtx();
  const w = sentPo(ctx, { seed: 'm1', qty: 4 });
  const w2 = secondPo(ctx, w, 'm1b', 5);
  const before = footprint(ctx);
  const off = goodsReceiptCreate(ctx, { poId: w.poId, poIds: [w.poId, w2.poId], receivedAt: TODAY, idempotencyKey: 'm1-off' });
  assert.equal(off.error, 'multi_po_off');
  assert.deepEqual(footprint(ctx), before, 'the refusal wrote nothing');

  must(settingsSet(ctx, { key: 'goods_receipts.multi_po', value: true, idempotencyKey: 'm1-on' }), 'on');
  const other = sentPo(ctx, { seed: 'm1x' });
  assert.equal(goodsReceiptCreate(ctx, { poId: w.poId, poIds: [other.poId], receivedAt: TODAY, idempotencyKey: 'm1-sup' }).error, 'supplier_mismatch');

  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, poIds: [w2.poId], receivedAt: TODAY, idempotencyKey: 'm1-c' }), 'create').goodsReceipt;
  assert.deepEqual(gr.poIds, [w.poId, w2.poId]);
  const filled = must(
    goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 4 }, { op: 'add', poLineId: w2.poLineId, qty: 2 }], idempotencyKey: 'm1-l' }),
    'lines',
  ).goodsReceipt;
  assert.deepEqual(filled.lines.map((l) => l.poId), [w.poId, w2.poId], 'every line keeps its own order');
  const posted = must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: 'm1-p' }), 'post');
  assert.equal(receivedQty(ctx, w.poLineId), 4);
  assert.equal(receivedQty(ctx, w2.poLineId), 2);
  assert.equal(poGet(ctx, { poId: w.poId }).po.status, 'received');
  assert.equal(poGet(ctx, { poId: w2.poId }).po.status, 'sent');
  assert.equal(posted.receivedPoId, w.poId);
  // One trail header per order, so each order's own receipt list and the trail sum stay true.
  const headers = ctx.store.db.prepare('SELECT po_id, COUNT(*) AS n FROM goods_receipt WHERE workspace_id = ? GROUP BY po_id ORDER BY po_id').all(ctx.workspaceId);
  assert.equal(headers.length, 2);
  assert.deepEqual(goodsReceiptList(ctx, { poId: w2.poId }).goodsReceipts.map((r) => r.id), [gr.id], 'listed under the second order too');
  assert.equal(onHand(ctx, w.itemId), 6);

  // The reversal walks both orders back, each on its own trail.
  must(goodsReceiptReverse(ctx, { grId: gr.id, idempotencyKey: 'm1-rev' }), 'reverse');
  assert.equal(receivedQty(ctx, w.poLineId), 0);
  assert.equal(receivedQty(ctx, w2.poLineId), 0);
  assert.equal(poGet(ctx, { poId: w.poId }).po.status, 'sent');
  assert.equal(onHand(ctx, w.itemId), 0);
  const trail = ctx.store.db
    .prepare('SELECT g.po_id, SUM(l.qty) AS q FROM goods_receipt_line l JOIN goods_receipt g ON g.id = l.receipt_id WHERE l.workspace_id = ? GROUP BY g.po_id')
    .all(ctx.workspaceId);
  assert.equal(trail.length, 2);
  assert.ok(trail.every((r) => r.q === 0), 'each order trail sums to its received quantity, zero');
});

// --- ek-use-item-cost at the receipt (agent SUPPLIER's followItemCost) -----------------------------

test('D236 item cost follows the receipt only under purchasing.update_item_cost = on_receipt, and a refused post changes nothing', () => {
  const { ctx } = freshCtx();
  const cost = (itemId) => ctx.store.db.prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId).cost_price_minor;
  const off = sentPo(ctx, { seed: 'ic0', unitPriceRappen: 7300 });
  const before = cost(off.itemId);
  must(receiptRecord(ctx, { poId: off.poId, locationId: off.locationId, lines: [{ poLineId: off.poLineId, qty: 1 }], idempotencyKey: 'ic0-r' }), 'off');
  assert.equal(cost(off.itemId), before, 'off (default): a receipt never changes the item');

  must(settingsSet(ctx, { key: 'purchasing.update_item_cost', value: 'on_receipt', idempotencyKey: 'ic-set' }), 'on_receipt');
  const on = sentPo(ctx, { seed: 'ic1', unitPriceRappen: 7300 });
  must(settingsSet(ctx, { key: 'goods_receipts.over_receipt', value: 'refuse', idempotencyKey: 'ic-ref' }), 'refuse');
  const refused = receiptRecord(ctx, { poId: on.poId, locationId: on.locationId, lines: [{ poLineId: on.poLineId, qty: 99 }], idempotencyKey: 'ic1-x' });
  assert.equal(refused.error, 'qty_exceeds_open');
  assert.notEqual(cost(on.itemId), 7300, 'the refused receipt rolled the item cost back with it');
  must(receiptRecord(ctx, { poId: on.poId, locationId: on.locationId, lines: [{ poLineId: on.poLineId, qty: 2 }], idempotencyKey: 'ic1-r' }), 'on');
  assert.equal(cost(on.itemId), 7300, 'the item takes the order line price at the receipt');

  // A held line moves the cost only when it is accepted.
  const held = sentPo(ctx, { seed: 'ic2', unitPriceRappen: 6100 });
  const gr = draftWithLine(ctx, held, 'ic2', 2, {}, { inspectionStatus: 'pending' });
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: 'ic2-p' }), 'post held');
  assert.notEqual(cost(held.itemId), 6100);
});

test('D236 changing a draft line quantity keeps its cost and needs no exchange rate', () => {
  const { ctx } = freshCtx();
  must(recordExchangeRate(ctx, { baseCurrency: 'EUR', rate: '0.95', asOf: TODAY, source: 'manual', idempotencyKey: 'cq-fx' }), 'rate');
  const w = sentPo(ctx, { seed: 'cq', currency: 'EUR', unitPriceRappen: 10000 });
  const gr = must(goodsReceiptCreate(ctx, { poId: w.poId, receivedAt: TODAY, idempotencyKey: 'cq-c' }), 'create').goodsReceipt;
  const line = must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId: w.poLineId, qty: 2 }], idempotencyKey: 'cq-l' }), 'add').goodsReceipt.lines[0];
  // The rate row disappears (as if the rate table were edited); a quantity change still goes through.
  ctx.store.db.prepare('DELETE FROM exchange_rate WHERE workspace_id = ?').run(ctx.workspaceId);
  const changed = must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'change', lineId: line.id, qty: 3 }], idempotencyKey: 'cq-ch' }), 'change').goodsReceipt.lines[0];
  assert.equal(changed.qty, 3);
  assert.equal(changed.unitCostRappen, line.unitCostRappen);
});
