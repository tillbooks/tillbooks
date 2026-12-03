// D236 Einkauf, slice LC: Bezugskosten that book what they say (I03 landed cost). Every assertion is on
// ROWS (journal lines, stock movements, voucher status), never on a returned `ok:true` alone, and each
// refusal is shown to write zero rows. Fixtures are synthetic by construction (invented names, amounts).
//
//   ek-lc-import-vat  deductible Einfuhrsteuer never reaches the inventory account; only the non-deductible
//                     part (Saldo, not registered, Vorsteuerkürzung) joins the landed cost
//   ek-lc-fx          a foreign voucher without a rate is refused
//   ek-lc-variance    the workspace variance account fills a voucher that names none
//   ek-lc-manual      manual shares split what they say; none sent is refused in words
//   ek-lc-weight      by weight only with a measure on every line, refused otherwise (no silent by value)
//   ek-lc-draft       a draft holds nothing and can be discarded; only an allocated voucher holds a line
//   ek-use-reverse-lc a receipt reversal takes its landed cost along by reversing entry
//   ek-lc-reason      the reversal keeps the given reason
//   ek-lc-from-bill   source bills are validated against A17 (posted), the supplier is taken from the bill
//   ek-lc-many        several cost lines and receipts in one voucher
//   ek-lc-estimate    off: no true-up; on: the true-up clears the estimate in one transaction
//   ek-lc-default-method, ek-ch-evv, ek-agent-events
//   invariants        one balanced entry per confirm, idempotent on retry, exact-mirror reversal, §H-TENANT

import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace, setVatMethod } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { createItem, createContact } from '../../dist/core/sales/index.js';
import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { makePeriodPort, lockPeriod } from '../../dist/core/ledger/index.js';
import { inventoryEnsureDefaultLocation, inventoryValuationPreview, inventoryMove } from '../../dist/core/inventory/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { AUTOMATION_EVENTS } from '../../dist/core/automation/events.js';
import {
  goodsReceiptCreate,
  goodsReceiptUpsertLines,
  goodsReceiptPost,
  goodsReceiptGet,
  goodsReceiptReverse,
  landedCostVoucherCreate,
  landedCostAllocatePreview,
  landedCostAllocateConfirm,
  landedCostReverse,
  landedCostGet,
  landedCostList,
  landedCostVoucherCancel,
  landedCostSetEvv,
  landedCostsMissingEvv,
  landedCostSources,
} from '../../dist/core/procurement/index.js';

const AT = '2026-08-11T00:00:00.000Z';
const RECEIVED_AT = '2026-03-04';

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
  return { ctx, store, clock, ids };
}

const accId = (ctx, number) =>
  ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number).id;
const count = (ctx, table, where = '1=1', ...params) =>
  ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND ${where}`).get(ctx.workspaceId, ...params).n;
const itemValue = (ctx, itemId) => must(inventoryValuationPreview(ctx, { itemIds: [itemId] }), 'valuation').items[0].totalValueMinor;
const journalLines = (ctx, entryId) =>
  ctx.store.db.prepare('SELECT account_id, debit_minor, credit_minor FROM journal_line WHERE entry_id = ?').all(entryId);
const netOn = (ctx, number) =>
  ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.account_id = ?`,
    )
    .get(ctx.workspaceId, accId(ctx, number)).n;
/** Every row a confirm or create could write, so a refusal can be shown to write none. */
const footprint = (ctx) => ({
  vouchers: count(ctx, 'landed_cost_voucher'),
  lines: count(ctx, 'landed_cost_line'),
  targets: count(ctx, 'landed_cost_target'),
  moves: count(ctx, 'stock_movement', "movement_type = 'landed_cost'"),
  journals: count(ctx, 'journal_entry'),
});

/** A posted receipt of `qty` units at `unitPriceRappen`, from its own synthetic supplier. */
function postedReceipt(ctx, { qty = 10, unitPriceRappen = 10000, seed = 'p' } = {}) {
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: `Lieferant ${seed}`, idempotencyKey: `${seed}-v` }), 'contact').contact.id;
  const itemId = must(createItem(ctx, { name: `Ware ${seed}`, defaultUnitPriceMinor: 12000, trackStock: true, idempotencyKey: `${seed}-i` }), 'item').item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctx), 'loc').location.id;
  const po = must(poUpsert(ctx, { supplierContactId: vendorId, lines: [{ itemId, qty, unitPriceRappen }], idempotencyKey: `${seed}-po` }), 'po');
  must(poSend(ctx, { poId: po.poId, idempotencyKey: `${seed}-send` }), 'send');
  const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
  const gr = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: RECEIVED_AT, defaultLocationId: locationId, idempotencyKey: `${seed}-gr` }), 'gr').goodsReceipt;
  must(goodsReceiptUpsertLines(ctx, { grId: gr.id, ops: [{ op: 'add', poLineId, qty }], idempotencyKey: `${seed}-ln` }), 'ln');
  must(goodsReceiptPost(ctx, { grId: gr.id, idempotencyKey: `${seed}-post` }), 'post');
  const line = must(goodsReceiptGet(ctx, { grId: gr.id }), 'get').goodsReceipt.lines[0];
  return { grId: gr.id, itemId, vendorId, grLineId: line.id, movementId: line.movementId, locationId };
}

function voucherInput(ctx, grLineIds, extra = {}) {
  return {
    costLines: [{ componentType: 'freight', amountMinor: 45000, description: 'Seefracht' }],
    targetGrLineIds: grLineIds,
    inventoryAccountId: accId(ctx, '1200'),
    clearingAccountId: accId(ctx, '2300'),
    idempotencyKey: `v-${grLineIds.join('-')}`,
    ...extra,
  };
}

function setSetting(ctx, key, value) {
  must(settingsSet(ctx, { key, value, idempotencyKey: `set-${key}-${value}` }), `settings_set ${key}`);
}

// --- ek-lc-import-vat -------------------------------------------------------------------------

test('D236 ek-lc-import-vat: under the effective method the deductible Einfuhrsteuer is refused and writes nothing', () => {
  const { ctx } = freshCtx();
  must(setVatMethod(ctx, { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'effektiv');
  const gr = postedReceipt(ctx);
  const before = footprint(ctx);
  const refused = landedCostVoucherCreate(
    ctx,
    voucherInput(ctx, [gr.grLineId], {
      costLines: [
        { componentType: 'freight', amountMinor: 45000 },
        { componentType: 'import_vat', amountMinor: 8100, description: 'Einfuhrsteuer laut Veranlagungsverfügung' },
      ],
    }),
  );
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'import_vat_not_capitalisable');
  assert.equal(refused.method, 'effektiv');
  assert.deepEqual(footprint(ctx), before, 'a refused create writes zero rows');

  // A duty line carrying a tax code of kind `import` is Einfuhrsteuer too (the code used to be stored only).
  must(seedTaxCodes(ctx), 'seed tax codes');
  const importCode = ctx.store.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind = 'import' LIMIT 1").get(ctx.workspaceId);
  assert.ok(importCode, 'the seeded chart carries an import tax code');
  const viaCode = landedCostVoucherCreate(
    ctx,
    voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'duty', amountMinor: 8100, taxCodeId: importCode.code }], idempotencyKey: 'v-code' }),
  );
  assert.equal(viaCode.error, 'import_vat_not_capitalisable');
  assert.deepEqual(footprint(ctx), before);
});

test('D236 ek-lc-import-vat: a Vorsteuerkürzung capitalises only the non-deductible part; the inventory debit never carries the deductible share', () => {
  const { ctx } = freshCtx();
  must(setVatMethod(ctx, { vatMethod: 'effektiv', vatAccounting: 'soll' }), 'effektiv');
  const gr = postedReceipt(ctx);
  // 8100.00 assessed, 60% deducted (mixed use): 3240.00 is a real cost, 4860.00 is Vorsteuer elsewhere.
  const v = must(
    landedCostVoucherCreate(
      ctx,
      voucherInput(ctx, [gr.grLineId], {
        costLines: [
          { componentType: 'freight', amountMinor: 45000 },
          { componentType: 'import_vat', amountMinor: 810000, deductibleShareBp: 6000 },
        ],
      }),
    ),
    'create',
  ).voucher;
  const ivLine = v.lines.find((l) => l.componentType === 'import_vat');
  assert.equal(ivLine.amountMinor, 810000, 'the assessed amount is kept as entered');
  assert.equal(ivLine.capitalisableMinor, 324000, 'only the non-deductible 40% joins the stock value');
  assert.equal(ivLine.vatMethod, 'effektiv');
  assert.equal(v.totalCostMinor, 45000 + 324000);
  const conf = must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c1' }), 'confirm');
  const lines = journalLines(ctx, conf.journalEntryId);
  const invDebit = lines.filter((l) => l.account_id === accId(ctx, '1200')).reduce((s, l) => s + l.debit_minor, 0);
  assert.equal(invDebit, 369000, 'inventory carries freight plus the non-deductible part, never the 486000 deducted');
  assert.equal(itemValue(ctx, gr.itemId), 100000 + 369000);
});

test('D236 ek-lc-import-vat: under the Saldosteuersatz and for a book not registered, the whole Einfuhrsteuer is a landed cost', () => {
  for (const method of ['saldo', 'none']) {
    const { ctx } = freshCtx();
    must(setVatMethod(ctx, { vatMethod: method, vatAccounting: 'soll' }), method);
    const gr = postedReceipt(ctx);
    const v = must(
      landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'import_vat', amountMinor: 8100 }] })),
      `create ${method}`,
    ).voucher;
    assert.equal(v.totalCostMinor, 8100, `${method}: the assessed tax is a real cost`);
    // A stated deduction share is a contradiction under a method without deduction: refused, not ignored.
    const contradiction = landedCostVoucherCreate(
      ctx,
      voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'import_vat', amountMinor: 8100, deductibleShareBp: 5000 }], idempotencyKey: `x-${method}` }),
    );
    assert.equal(contradiction.error, 'invalid_input');
  }
});

test('D236 ek-lc-import-vat: a confirm on a date another VAT method era governs is refused, zero rows', () => {
  const { ctx } = freshCtx();
  must(setVatMethod(ctx, { vatMethod: 'saldo', vatAccounting: 'soll' }), 'saldo');
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'import_vat', amountMinor: 8100 }] })), 'create').voucher;
  // The book moved to the effective method since (a direct row change stands in for a dated era here).
  ctx.store.db.prepare("UPDATE workspace SET vat_method = 'effektiv' WHERE id = ?").run(ctx.workspaceId);
  const before = footprint(ctx);
  const r = landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c-era' });
  assert.equal(r.error, 'import_vat_not_capitalisable');
  assert.equal(r.reason, 'method_era_differs');
  assert.deepEqual(footprint(ctx), before);
});

// --- ek-lc-fx ---------------------------------------------------------------------------------

test('D236 ek-lc-fx: a voucher in EUR without a rate is refused needs_fx_rate; with one it converts once', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const before = footprint(ctx);
  const r = landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { currency: 'EUR' }));
  assert.equal(r.error, 'needs_fx_rate');
  assert.equal(r.currency, 'EUR');
  assert.deepEqual(footprint(ctx), before, 'zero rows');
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { currency: 'EUR', fxRate: '0.9412', idempotencyKey: 'v-eur' })), 'eur').voucher;
  assert.equal(v.totalCostMinor, 42354, '450.00 EUR x 0.9412 = 423.54 CHF');
  // A base-currency voucher carries no rate even when one is stated.
  const chf = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { currency: 'CHF', fxRate: '2', idempotencyKey: 'v-chf' })), 'chf').voucher;
  assert.equal(chf.fxRate, null);
  assert.equal(chf.totalCostMinor, 45000);
});

// --- ek-lc-variance ---------------------------------------------------------------------------

test('D236 ek-lc-variance: the workspace variance account books the remainder of a voucher that names none', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  must(inventoryMove(ctx, { itemId: gr.itemId, locationId: gr.locationId, qty: -5, movementType: 'issue', effectiveDate: '2026-03-05', idempotencyKey: 'iss' }), 'issue');
  const v1 = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'v-no-acc' })), 'create').voucher;
  const before = footprint(ctx);
  const refused = landedCostAllocateConfirm(ctx, { voucherId: v1.id, idempotencyKey: 'c-no' });
  assert.equal(refused.error, 'variance_account_required');
  assert.deepEqual(footprint(ctx), before, 'refused confirm writes zero rows');

  setSetting(ctx, 'landed_costs.variance_account', '4200');
  const conf = must(landedCostAllocateConfirm(ctx, { voucherId: v1.id, idempotencyKey: 'c-yes' }), 'confirm with setting');
  const lines = journalLines(ctx, conf.journalEntryId);
  assert.equal(lines.find((l) => l.account_id === accId(ctx, '4200')).debit_minor, 22500, 'half the units are gone: half to 4200');
  assert.equal(conf.voucher.varianceAccountId, accId(ctx, '4200'), 'the resolved account is stored for the mirror');
  must(landedCostReverse(ctx, { voucherId: v1.id, idempotencyKey: 'r' }), 'reverse');
  assert.equal(netOn(ctx, '4200'), 0, 'the mirror credits the same variance account');
});

// --- ek-lc-manual -----------------------------------------------------------------------------

test('D236 ek-lc-manual: manual shares split what they say; none sent is manual_shares_required, zero rows', () => {
  const { ctx } = freshCtx();
  const a = postedReceipt(ctx, { seed: 'a' });
  const b = postedReceipt(ctx, { seed: 'b' });
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [a.grLineId, b.grLineId], { allocationMethod: 'manual' })), 'create').voucher;
  const before = footprint(ctx);
  assert.equal(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c0' }).error, 'manual_shares_required');
  assert.deepEqual(footprint(ctx), before);
  const [ta, tb] = v.targets;
  const conf = must(landedCostAllocateConfirm(ctx, { voucherId: v.id, manualShares: { [ta.id]: 0.8, [tb.id]: 0.2 }, idempotencyKey: 'c1' }), 'confirm');
  assert.deepEqual(conf.voucher.targets.map((t) => t.allocatedMinor), [36000, 9000]);
});

// --- ek-lc-weight -----------------------------------------------------------------------------

test('D236 ek-lc-weight: by weight is refused missing_measure without a measure, and splits by it with one', () => {
  const { ctx } = freshCtx();
  const a = postedReceipt(ctx, { seed: 'a' });
  const b = postedReceipt(ctx, { seed: 'b' });
  const before = footprint(ctx);
  const r = landedCostVoucherCreate(ctx, voucherInput(ctx, [a.grLineId, b.grLineId], { allocationMethod: 'by_weight' }));
  assert.equal(r.error, 'missing_measure');
  assert.deepEqual(r.goodsReceiptLineIds, [a.grLineId, b.grLineId]);
  assert.deepEqual(footprint(ctx), before);
  const v = must(
    landedCostVoucherCreate(
      ctx,
      voucherInput(ctx, [a.grLineId, b.grLineId], {
        allocationMethod: 'by_weight',
        targetMeasures: { [a.grLineId]: { weightMilli: 3000 }, [b.grLineId]: { weightMilli: 1000 } },
        idempotencyKey: 'v-w',
      }),
    ),
    'create by weight',
  ).voucher;
  const p = must(landedCostAllocatePreview(ctx, { voucherId: v.id }), 'preview');
  assert.equal(p.effectiveMethod, 'by_weight', 'never a silent fall back to by value');
  assert.deepEqual(p.lines.map((l) => l.allocatedMinor), [33750, 11250]);
  // Switching to by volume at preview with no volume is refused, not silently valued.
  assert.equal(landedCostAllocatePreview(ctx, { voucherId: v.id, method: 'by_volume' }).error, 'missing_measure');
});

// --- ek-lc-draft ------------------------------------------------------------------------------

test('D236 ek-lc-draft: a draft holds nothing, can be discarded, and only an allocated voucher holds a line', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const d1 = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'd1' })), 'd1').voucher;
  const d2 = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'd2' })), 'd2 on the same line').voucher;
  const cancelled = must(landedCostVoucherCancel(ctx, { voucherId: d1.id, reason: 'doppelt erfasst', idempotencyKey: 'cx' }), 'cancel');
  assert.equal(cancelled.voucher.status, 'cancelled');
  assert.equal(cancelled.voucher.cancelReason, 'doppelt erfasst');
  assert.equal(landedCostAllocateConfirm(ctx, { voucherId: d1.id, idempotencyKey: 'c-x' }).error, 'invalid_transition', 'a discarded draft never confirms');

  const d3 = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'd3' })), 'd3').voucher;
  must(landedCostAllocateConfirm(ctx, { voucherId: d2.id, idempotencyKey: 'c2' }), 'confirm d2');
  const before = footprint(ctx);
  const held = landedCostAllocateConfirm(ctx, { voucherId: d3.id, idempotencyKey: 'c3' });
  assert.equal(held.error, 'already_allocated');
  assert.equal(held.voucherId, d2.id);
  assert.deepEqual(footprint(ctx), before, 'the refused confirm writes zero rows');
  assert.equal(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'd4' })).error, 'already_allocated');
  assert.equal(landedCostVoucherCancel(ctx, { voucherId: d2.id, idempotencyKey: 'c-al' }).error, 'invalid_transition', 'an allocated voucher is reversed, never cancelled');
  assert.equal(must(landedCostList(ctx, { status: 'cancelled' }), 'list').total, 1);
});

// --- ek-use-reverse-lc, ek-lc-reason -------------------------------------------------------------

test('D236 ek-use-reverse-lc: reversing a receipt reverses its allocated landed cost by mirror entry and discards a draft', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'v1' })), 'create').voucher;
  const draft = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'v2', costLines: [{ componentType: 'insurance', amountMinor: 1000 }] })), 'draft').voucher;
  const conf = must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c1' }), 'confirm');

  must(goodsReceiptReverse(ctx, { grId: gr.grId, reason: 'falsche Lieferung', idempotencyKey: 'gr-rev' }), 'receipt reverse');
  const after = must(landedCostGet(ctx, { voucherId: v.id }), 'get').voucher;
  assert.equal(after.status, 'reversed');
  assert.equal(after.reverseReason, 'falsche Lieferung', 'the receipt reversal reason travels with it');
  assert.equal(must(landedCostGet(ctx, { voucherId: draft.id }), 'get d').voucher.status, 'cancelled');
  // The mirror: same accounts, sides swapped, amounts equal.
  const fwd = journalLines(ctx, conf.journalEntryId);
  const rev = journalLines(ctx, after.reverseJournalEntryId);
  const key = (l) => `${l.account_id}:${l.debit_minor}:${l.credit_minor}`;
  assert.deepEqual(rev.map((l) => `${l.account_id}:${l.credit_minor}:${l.debit_minor}`).sort(), fwd.map(key).sort(), 'exact mirror');
  assert.equal(netOn(ctx, '1200'), 0, 'no landed cost left on goods that went back');
  assert.equal(itemValue(ctx, gr.itemId), 0, 'stock and its value are both gone');
});

test('D236 ek-use-reverse-lc: when the voucher cannot be reversed (sealed period) the whole receipt reversal is refused, zero rows', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { effectiveDate: '2026-04-15' })), 'create').voucher;
  must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c1' }), 'confirm');
  must(lockPeriod(ctx, { period: '2026-04', kind: 'soft', idempotencyKey: 'lock' }), 'lock');
  const before = { ...footprint(ctx), returns: count(ctx, 'stock_movement', "movement_type = 'return'") };
  const r = goodsReceiptReverse(ctx, { grId: gr.grId, idempotencyKey: 'gr-rev' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'period_locked');
  assert.deepEqual({ ...footprint(ctx), returns: count(ctx, 'stock_movement', "movement_type = 'return'") }, before);
  assert.equal(must(landedCostGet(ctx, { voucherId: v.id }), 'get').voucher.status, 'allocated');
});

test('D236 ek-lc-reason: a reversal keeps the given reason, on the voucher and in the entry text', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId])), 'create').voucher;
  must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c1' }), 'confirm');
  const rev = must(landedCostReverse(ctx, { voucherId: v.id, reason: 'Fracht doppelt verrechnet', idempotencyKey: 'r1' }), 'reverse');
  assert.equal(rev.voucher.reverseReason, 'Fracht doppelt verrechnet');
  assert.equal(rev.reversedVoucherId, v.id);
  const entry = ctx.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(rev.reverseJournalEntryId);
  assert.match(entry.description, /Fracht doppelt verrechnet/);
  assert.doesNotMatch(entry.description, /Landed Costs surface/);
});

// --- ek-lc-from-bill, ek-lc-many --------------------------------------------------------------

test('D236 ek-lc-from-bill: source bills must be posted A17 bills; the bill supplier becomes the line vendor', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const forwarder = must(createContact(ctx, { partyRole: 'vendor', name: 'Spedition Muster', idempotencyKey: 'fwd' }), 'fwd').contact.id;
  const draftBill = must(
    createVendorBill(ctx, { vendorId: forwarder, billDate: '2026-03-06', vendorReference: 'SP-1', amountMinor: 45000, expenseAccountId: accId(ctx, '4200'), idempotencyKey: 'b1' }),
    'bill',
  );
  const before = footprint(ctx);
  assert.equal(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { sourceBillIds: ['nope'] })).error, 'invalid_reference');
  const notPosted = landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { sourceBillIds: [draftBill.vendorBillId], idempotencyKey: 'v-np' }));
  assert.equal(notPosted.error, 'invalid_reference');
  assert.equal(notPosted.reason, 'bill_not_posted');
  assert.deepEqual(footprint(ctx), before);
  must(postVendorBill(ctx, { vendorBillId: draftBill.vendorBillId, idempotencyKey: 'b1-post' }), 'post bill');
  const src = must(landedCostSources(ctx), 'sources');
  const offered = src.bills.find((b) => b.id === draftBill.vendorBillId);
  assert.ok(offered, 'the posted bill is offered');
  assert.equal(offered.contactName, 'Spedition Muster');
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { sourceBillIds: [draftBill.vendorBillId], idempotencyKey: 'v-ok' })), 'create').voucher;
  assert.deepEqual(v.sourceBillIds, [draftBill.vendorBillId]);
  assert.equal(v.lines[0].vendorId, forwarder);
});

test('D236 ek-lc-many + ek-lc-picker: the sources read offers every posted line; one voucher takes several cost lines and receipts', () => {
  const { ctx } = freshCtx();
  const a = postedReceipt(ctx, { seed: 'a', qty: 10, unitPriceRappen: 10000 });
  const b = postedReceipt(ctx, { seed: 'b', qty: 5, unitPriceRappen: 20000 });
  const src = must(landedCostSources(ctx), 'sources');
  assert.deepEqual(src.receiptLines.map((l) => l.id).sort(), [a.grLineId, b.grLineId].sort());
  assert.ok(src.receiptLines.every((l) => l.heldBy === null));
  // D236 ek-lc-weight (slice C1): each line names its item's measure, null while Artikel carries none.
  assert.ok(src.receiptLines.every((l) => 'weightMilli' in l && 'volumeMilli' in l && l.weightMilli === null && l.volumeMilli === null));
  const v = must(
    landedCostVoucherCreate(
      ctx,
      voucherInput(ctx, [a.grLineId, b.grLineId], {
        costLines: [
          { componentType: 'freight', amountMinor: 30000 },
          { componentType: 'insurance', amountMinor: 2000 },
          { componentType: 'brokerage', amountMinor: 8000 },
        ],
      }),
    ),
    'create',
  ).voucher;
  assert.equal(v.lines.length, 3);
  assert.equal(v.totalCostMinor, 40000);
  const conf = must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c1' }), 'confirm');
  assert.deepEqual(conf.voucher.targets.map((t) => t.allocatedMinor), [20000, 20000], 'by value: 1000.00 each');
  const held = must(landedCostSources(ctx), 'sources after');
  assert.ok(held.receiptLines.every((l) => l.heldBy === v.number), 'the picker names the voucher that holds a line');
});

// --- ek-lc-estimate ---------------------------------------------------------------------------

test('D236 ek-lc-estimate: off refuses a true-up; on clears the estimate and books the actual in one transaction', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const est = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { isEstimated: true, idempotencyKey: 'est' })), 'estimate').voucher;
  must(landedCostAllocateConfirm(ctx, { voucherId: est.id, idempotencyKey: 'c-est' }), 'confirm estimate');
  const off = landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { trueUpOfVoucherId: est.id, idempotencyKey: 'tu-off' }));
  assert.equal(off.error, 'landed_cost_estimates_off');

  setSetting(ctx, 'landed_costs.estimates', 'on');
  const actual = must(
    landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { trueUpOfVoucherId: est.id, costLines: [{ componentType: 'freight', amountMinor: 52000 }], idempotencyKey: 'tu' })),
    'true-up',
  ).voucher;
  const conf = must(landedCostAllocateConfirm(ctx, { voucherId: actual.id, idempotencyKey: 'c-tu' }), 'confirm true-up');
  assert.equal(conf.clearedEstimateId, est.id);
  assert.equal(must(landedCostGet(ctx, { voucherId: est.id }), 'get est').voucher.status, 'reversed');
  assert.equal(itemValue(ctx, gr.itemId), 100000 + 52000, 'the stock carries the actual, the estimate is gone');
  assert.equal(netOn(ctx, '1200'), 52000);
});

// --- ek-lc-default-method, ek-ch-evv, ek-agent-events -----------------------------------------

test('D236 ek-lc-default-method: a voucher that names no split takes the setting of its cost type', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  assert.equal(must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'v0' })), 'v0').voucher.allocationMethod, 'by_value');
  setSetting(ctx, 'landed_costs.default_method.freight', 'by_qty');
  assert.equal(must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { idempotencyKey: 'v1' })), 'v1').voucher.allocationMethod, 'by_qty');
  const mixed = must(
    landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'freight', amountMinor: 1 }, { componentType: 'insurance', amountMinor: 1 }], idempotencyKey: 'v2' })),
    'v2',
  ).voucher;
  assert.equal(mixed.allocationMethod, 'by_value', 'mixed cost types keep by value');
});

test('D236 ek-ch-evv: off lists nothing; warn lists a voucher with Einfuhrsteuer and no Veranlagungsverfügung until one is filed', () => {
  const { ctx } = freshCtx();
  must(setVatMethod(ctx, { vatMethod: 'saldo', vatAccounting: 'soll' }), 'saldo');
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'import_vat', amountMinor: 8100 }] })), 'create').voucher;
  assert.deepEqual(landedCostsMissingEvv(ctx), []);
  setSetting(ctx, 'purchasing.evv_check', 'warn');
  assert.deepEqual(landedCostsMissingEvv(ctx).map((r) => r.voucherId), [v.id]);
  const filed = must(landedCostSetEvv(ctx, { voucherId: v.id, evvNumber: '26CHIM000123456', idempotencyKey: 'evv' }), 'evv');
  assert.equal(filed.voucher.evvNumber, '26CHIM000123456');
  assert.deepEqual(landedCostsMissingEvv(ctx), []);
});

test('D236 ek-agent-events: landed_cost.allocated and .reversed resolve from ids the verbs return only when they acted', () => {
  const byEvent = new Map(AUTOMATION_EVENTS.map((e) => [e.event, e]));
  assert.equal(byEvent.get('landed_cost.allocated').emittedBy, 'landed_cost_allocate_confirm');
  assert.equal(byEvent.get('landed_cost.reversed').emittedBy, 'landed_cost_reverse');
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId])), 'create').voucher;
  assert.equal(must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c1' }), 'confirm').allocatedVoucherId, v.id);
  assert.equal(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c2' }).allocatedVoucherId, undefined, 'a refused confirm carries no id');
});

// --- invariants ---------------------------------------------------------------------------------

test('D236 invariant: confirm posts exactly one balanced entry and a retry under the same key writes nothing', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'freight', amountMinor: 30000 }, { componentType: 'handling', amountMinor: 1234 }] })), 'create').voucher;
  const before = count(ctx, 'journal_entry');
  const conf = must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'same' }), 'confirm');
  assert.equal(count(ctx, 'journal_entry') - before, 1, 'exactly one entry');
  const lines = journalLines(ctx, conf.journalEntryId);
  assert.equal(lines.reduce((s, l) => s + l.debit_minor, 0), lines.reduce((s, l) => s + l.credit_minor, 0));
  assert.equal(lines.reduce((s, l) => s + l.debit_minor, 0), 31234);
  const snap = footprint(ctx);
  must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'same' }), 'retry');
  assert.deepEqual(footprint(ctx), snap, 'the retry writes zero rows');
});

test('D236 §H-TENANT: another workspace cannot cancel, file an eVV on, or see the sources of a voucher', () => {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const wsA = createWorkspace({ store, clock, ids }, { name: 'A AG' }).workspaceId;
  const wsB = createWorkspace({ store, clock, ids }, { name: 'B AG' }).workspaceId;
  const ctxA = makeContext(store, { workspaceId: wsA, actor: 'a', clock, ids, periods: makePeriodPort({ store, workspaceId: wsA }) });
  const ctxB = makeContext(store, { workspaceId: wsB, actor: 'b', clock, ids, periods: makePeriodPort({ store, workspaceId: wsB }) });
  const gr = postedReceipt(ctxA, { seed: 'a' });
  const v = must(landedCostVoucherCreate(ctxA, voucherInput(ctxA, [gr.grLineId])), 'create').voucher;
  assert.equal(landedCostVoucherCancel(ctxB, { voucherId: v.id, idempotencyKey: 'b1' }).error, 'not_found');
  assert.equal(landedCostSetEvv(ctxB, { voucherId: v.id, evvNumber: 'X', idempotencyKey: 'b2' }).error, 'not_found');
  const srcB = must(landedCostSources(ctxB), 'sources B');
  assert.deepEqual(srcB.receiptLines, []);
  // B cannot target A's receipt line either.
  assert.equal(landedCostVoucherCreate(ctxB, voucherInput(ctxB, [gr.grLineId])).error, 'invalid_reference');
  assert.equal(must(landedCostGet(ctxA, { voucherId: v.id }), 'A still sees it').voucher.status, 'draft');
});

test('D236 ek-use-reverse-lc setting: landed_costs.receipt_reversal = refuse refuses the receipt reversal while landed cost stands, zero rows', () => {
  const { ctx } = freshCtx();
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId])), 'create').voucher;
  must(landedCostAllocateConfirm(ctx, { voucherId: v.id, idempotencyKey: 'c1' }), 'confirm');
  setSetting(ctx, 'landed_costs.receipt_reversal', 'refuse');
  const before = { ...footprint(ctx), returns: count(ctx, 'stock_movement', "movement_type = 'return'") };
  const r = goodsReceiptReverse(ctx, { grId: gr.grId, idempotencyKey: 'gr-rev' });
  assert.equal(r.error, 'has_landed_cost');
  assert.deepEqual(r.voucherIds, [v.id]);
  assert.deepEqual({ ...footprint(ctx), returns: count(ctx, 'stock_movement', "movement_type = 'return'") }, before);
  must(landedCostReverse(ctx, { voucherId: v.id, idempotencyKey: 'r1' }), 'reverse the voucher first');
  must(goodsReceiptReverse(ctx, { grId: gr.grId, idempotencyKey: 'gr-rev-2' }), 'then the receipt');
  assert.equal(itemValue(ctx, gr.itemId), 0);
});

test('D236 ek-ch-evv: the Pendenz queue counts and lists the vouchers without a Veranlagungsverfügung only under warn', async () => {
  const { landedCostEvvProvider } = await import('../../dist/core/procurement/landedCostAttention.js');
  const { ctx } = freshCtx();
  must(setVatMethod(ctx, { vatMethod: 'none', vatAccounting: 'soll' }), 'none');
  const gr = postedReceipt(ctx);
  const v = must(landedCostVoucherCreate(ctx, voucherInput(ctx, [gr.grLineId], { costLines: [{ componentType: 'import_vat', amountMinor: 8100 }] })), 'create').voucher;
  assert.equal(landedCostEvvProvider.count(ctx), 0, 'off by default');
  setSetting(ctx, 'purchasing.evv_check', 'warn');
  assert.equal(landedCostEvvProvider.count(ctx), 1);
  const [item] = landedCostEvvProvider.list(ctx, { limit: 10 });
  assert.equal(item.entityId, v.id);
  assert.deepEqual(item.deepLink, { route: '/landed-costs', params: { voucher: v.id } });
  must(landedCostSetEvv(ctx, { voucherId: v.id, evvNumber: '26CHIM000000002', idempotencyKey: 'evv' }), 'file');
  assert.equal(landedCostEvvProvider.count(ctx), 0);
});
