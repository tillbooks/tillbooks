// A44 step 1 (S1), FR11.04 THE GOLDEN TEST (US-A44.142): in a book with no stored rule, the engine's TILL-Standard
// route says exactly what each live site does today. Each site is driven through its own code below, at and on
// either side of its threshold, under «ab» (`from`, the default) and «über» (`above`), and under its four-eyes and
// agent keys; `approval_route_preview` must agree with the site every time. Every name and amount is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { standardRow } from '../../dist/core/approvals/standard.js';
import { poNeedsApproval } from '../../dist/core/purchase/purchaseOrders.js';
import { readPo } from '../../dist/core/purchase/poShared.js';
import { createVendorBill, postVendorBill } from '../../dist/core/purchase/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { requisitionUpsert, requisitionSubmit, requisitionGet } from '../../dist/core/procurement/index.js';
import { setCreditorBankProfile, createPaymentBatch, generatePain001 } from '../../dist/core/banking/index.js';
import { world, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { seedRate } from '../payments/support.mjs';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { bookToday } from '../../dist/core/time/day.js';

const call = (deps, name, input) => getAction(name).run(deps, input);
const COMPARISONS = ['from', 'above'];
const AROUND = (threshold) => [threshold - 1, threshold, threshold + 1];
/** Below, at and above under «ab» route [no, yes, yes]; under «über» [no, no, yes]: the golden test is never vacuous. */
const EXPECTED = { from: [false, true, true], above: [false, false, true] };

function preview(deps, workspaceId, input) {
  const r = call(deps, 'approval_route_preview', { workspaceId, ...input });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.preview;
}

let keyN = 0;
const set = (ctx, key, value) => must(settingsSet(ctx, { key, value, idempotencyKey: `g-${key}-${String(value)}-${(keyN += 1)}` }), `settings_set ${key}`);

// --- Site 4, the purchase order -----------------------------------------------------------------------------------

function orderBook(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId } = mintWorkspace(deps, 'Golden Holz AG', `g-${seed}`);
  const vendor = must(call(deps, 'create_contact', { workspaceId, partyRole: 'vendor', name: 'Leim Beispiel GmbH', idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const product = must(call(deps, 'create_item', { workspaceId, name: 'Leimholz', defaultUnitPriceMinor: 100, idempotencyKey: `${seed}-p` }), 'item').item.id;
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  return { deps, workspaceId, vendor, product, ctx };
}

function draftOrder(b, key, netRappen) {
  return must(call(b.deps, 'po_upsert', { workspaceId: b.workspaceId, supplierContactId: b.vendor, lines: [{ itemId: b.product, qty: 1, unitPriceRappen: netRappen }], idempotencyKey: `${key}-po` }), 'po').poId;
}

test('site 4, the order: the preview routes exactly the orders po_send refuses, at and around the threshold, «ab» and «über»', () => {
  const threshold = 500000;
  for (const comparison of COMPARISONS) {
    const b = orderBook(`po-${comparison}`);
    set(b.ctx, 'purchasing.approval_threshold_rappen', threshold);
    set(b.ctx, 'approvals.threshold_rule', comparison);
    for (const net of AROUND(threshold)) {
      const poId = draftOrder(b, `${comparison}-${net}`, net);
      const live = poNeedsApproval(b.ctx, readPo(b.ctx, poId));
      const p = preview(b.deps, b.workspaceId, { kind: 'purchase_order', documentId: poId });
      assert.equal(p.route.source, 'standard');
      assert.equal(p.document.amountBaseMinor, readPo(b.ctx, poId).total_base_rappen);
      assert.equal(p.route.outcome === 'route', live, `${comparison} ${net}: preview ${p.route.outcome}, site needs approval ${live}`);
      assert.equal(live, EXPECTED[comparison][net - threshold + 1]);
      const sent = call(b.deps, 'po_send', { workspaceId: b.workspaceId, poId, idempotencyKey: `${comparison}-${net}-send` });
      assert.equal(sent.error === 'approval_required', live, `${comparison} ${net}: po_send ${JSON.stringify(sent.error)}`);
    }
  }
});

test('site 4, the order: excludeSubmitter follows purchasing.approve_by_other and the agent follows agent.money_release, as po_approve does', () => {
  for (const [byOther, money] of [['off', 'allowed'], ['off', 'person_only'], ['other_person', 'person_only']]) {
    const b = orderBook(`po4e-${byOther}-${money}`);
    set(b.ctx, 'purchasing.approval_threshold_rappen', 1000);
    set(b.ctx, 'purchasing.approve_by_other', byOther);
    set(b.ctx, 'agent.money_release', money);
    const poId = draftOrder(b, `4e-${byOther}`, 5000);
    must(call(b.deps, 'po_submit', { workspaceId: b.workspaceId, poId, idempotencyKey: `4e-${byOther}-sub` }), 'submit');
    const p = preview(b.deps, b.workspaceId, { kind: 'purchase_order', documentId: poId });
    assert.equal(p.route.outcome, 'route');

    b.deps.actor = 'agent';
    const agent = call(b.deps, 'po_approve', { workspaceId: b.workspaceId, poId, decision: 'approve', idempotencyKey: `4e-${byOther}-ag` });
    b.deps.actor = 'studio';
    assert.equal(p.route.agent === 'refused', agent.ok === false, `agent: preview ${p.route.agent}, site ${JSON.stringify(agent.error)}`);
    assert.equal(agent.ok, money === 'allowed');
    if (agent.ok) continue; // the agent approved; the order is decided
    const own = call(b.deps, 'po_approve', { workspaceId: b.workspaceId, poId, decision: 'approve', idempotencyKey: `4e-${byOther}-own` });
    assert.equal(p.route.steps[0].excludeSubmitter, own.ok === false, `creator: preview excludeSubmitter ${p.route.steps[0].excludeSubmitter}, site ${JSON.stringify(own.error)}`);
    assert.equal(own.ok, byOther === 'off', 'under other_person the creator is refused, under off they approve');
  }
});

// --- Site 1, the supplier bill; site 2, the payment run -----------------------------------------------------------

function draftBill(t, seed, grossMinor) {
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: `Papier Muster ${seed}`, idempotencyKey: `gv-${seed}` }), 'vendor').contact.id;
  const bill = must(
    createVendorBill(t.ctx, { taxCode: 'none', vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: grossMinor, expenseAccountId: t.acc('6500'), idempotencyKey: `gb-${seed}` }),
    'createVendorBill',
  );
  return { vendorId: vendor, vendorBillId: bill.vendorBillId };
}

const asDeps = (t) => ({ store: t.store, clock: t.clock, ids: t.ids, actor: t.ctx.actor, embedder: true });

test('site 1, the bill: the preview routes exactly the bills the posting chokepoint refuses, «ab» and «über»', () => {
  const threshold = 200000;
  for (const comparison of COMPARISONS) {
    const t = world();
    set(t.ctx, 'bills.approval_threshold_minor', threshold);
    set(t.ctx, 'approvals.threshold_rule', comparison);
    for (const gross of AROUND(threshold)) {
      const { vendorBillId } = draftBill(t, `${comparison}-${gross}`, gross);
      const p = preview(asDeps(t), t.workspaceId, { kind: 'vendor_bill', documentId: vendorBillId });
      assert.equal(p.document.amountBaseMinor, gross);
      const posted = postVendorBill(t.ctx, { vendorBillId, idempotencyKey: `gp-${comparison}-${gross}` });
      assert.equal(p.route.outcome === 'route', posted.error === 'needs_approval', `${comparison} ${gross}: preview ${p.route.outcome}, post ${JSON.stringify(posted.error ?? 'ok')}`);
      assert.equal(posted.error === 'needs_approval', EXPECTED[comparison][gross - threshold + 1]);
      assert.equal(p.route.steps[0]?.excludeSubmitter ?? true, true, 'the drafter never approves');
      assert.equal(p.route.agent, 'refused');
    }
  }
});

test('site 1, the bill: a bill under no threshold (0, today) passes, as it posts', () => {
  const t = world();
  const { vendorBillId } = draftBill(t, 'nothr', 99999999);
  const p = preview(asDeps(t), t.workspaceId, { kind: 'vendor_bill', documentId: vendorBillId });
  assert.equal(p.route.outcome, 'auto');
  assert.equal(p.route.reason, 'no_threshold');
  assert.equal(postVendorBill(t.ctx, { vendorBillId, idempotencyKey: 'nothr-p' }).ok, true);
});

test('site 2, the payment run: the preview routes exactly the runs generatePain001 holds for a release, «ab» and «über»', () => {
  const threshold = 100000;
  for (const comparison of COMPARISONS) {
    for (const sum of AROUND(threshold)) {
      const t = world();
      const seed = `run-${comparison}-${sum}`;
      const bill = draftBill(t, seed, sum);
      must(postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: `${seed}-p` }), 'post');
      set(t.ctx, 'creditor_payments.release_threshold_minor', threshold);
      set(t.ctx, 'approvals.threshold_rule', comparison);
      must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: `${seed}-cbp` }), 'iban');
      const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: `${seed}-b` }), 'batch');
      const p = preview(asDeps(t), t.workspaceId, { kind: 'payment_run', documentId: batch.batchId });
      assert.equal(p.document.amountBaseMinor, sum);
      const gen = generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: `${seed}-g` });
      assert.equal(p.route.outcome === 'route', gen.error === 'needs_release', `${comparison} ${sum}: preview ${p.route.outcome}, generate ${JSON.stringify(gen.error ?? 'ok')}`);
      assert.equal(gen.error === 'needs_release', EXPECTED[comparison][sum - threshold + 1]);
    }
  }
});

// --- Site 6, the requisition ---------------------------------------------------------------------------------------

test('site 6, the requisition: the preview routes exactly the requisitions submit leaves pending, «ab» and «über», default threshold 1', () => {
  for (const comparison of COMPARISONS) {
    for (const threshold of [1, 50000]) {
      const deps = freshDeps();
      const { workspaceId } = mintWorkspace(deps, 'Golden Werkstatt AG', `gr-${comparison}-${threshold}`);
      const ctx = makeContext(deps.store, { workspaceId, actor: 'user_1', clock: deps.clock, ids: deps.ids });
      if (threshold !== 1) set(ctx, 'requisitions.approval_threshold_rappen', threshold);
      set(ctx, 'approvals.threshold_rule', comparison);
      for (const cost of AROUND(threshold)) {
        const key = `${comparison}-${threshold}-${cost}`;
        const up = requisitionUpsert(ctx, { neededBy: '2026-12-15', urgency: 'normal', lines: [{ description: 'Schleifpapier', qtyMilli: 1000, uom: 'Stk', estimatedUnitCostRappen: cost }], idempotencyKey: `${key}-up` });
        assert.equal(up.ok, true, JSON.stringify(up));
        const id = up.requisition.id;
        const p = preview({ ...deps, actor: 'user_1' }, workspaceId, { kind: 'requisition', documentId: id });
        must(requisitionSubmit(ctx, { requisitionId: id, idempotencyKey: `${key}-sub` }), 'submit');
        const status = requisitionGet(ctx, { requisitionId: id }).requisition.status;
        assert.equal(p.route.outcome === 'route', status === 'pending_approval', `${key}: preview ${p.route.outcome}, site ${status}`);
        assert.equal(status === 'pending_approval', EXPECTED[comparison][cost - threshold + 1]);
      }
    }
  }
});

// --- Sites 7 to 12: the declared rows follow their keys ------------------------------------------------------------

test('sites 7 to 12: each declared row follows its keys (Spesen, time, cash count, stocktake, review, migration)', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Golden Treuhand AG', 'g-rows');
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });

  const claim = standardRow(ctx, 'expense_claim');
  assert.deepEqual([claim.gate.type, claim.excludeSubmitter, claim.alone, claim.right], ['always', true, 'locked', 'spesen.approve']);
  set(ctx, 'spesen.self_approval', 'allow_with_reason');
  assert.equal(standardRow(ctx, 'expense_claim').alone, 'self_confirmed');

  const time = standardRow(ctx, 'time_sheet');
  assert.deepEqual([time.gate.on, time.excludeSubmitter, time.approverOf], [true, false, 'right'], 'time.approval required, four eyes off, by role');
  set(ctx, 'time.approval', 'off');
  set(ctx, 'time.four_eyes', 'on');
  set(ctx, 'time.approval_route', 'project_manager');
  const time2 = standardRow(ctx, 'time_sheet');
  assert.deepEqual([time2.gate.on, time2.excludeSubmitter, time2.approverOf, time2.alone], [false, true, 'project_manager', 'locked']);

  const cash = standardRow(ctx, 'cash_count');
  assert.deepEqual([cash.gate.on, cash.agent], [false, 'refused']);
  set(ctx, 'cash.count_second_person', true);
  set(ctx, 'cash.agent_counts', 'granted');
  assert.deepEqual([standardRow(ctx, 'cash_count').gate.on, standardRow(ctx, 'cash_count').agent], [true, 'allowed']);

  assert.deepEqual([standardRow(ctx, 'stocktake_difference').gate.type, standardRow(ctx, 'stocktake_difference').right], ['always', 'manage_master_data']);
  assert.equal(standardRow(ctx, 'review_entry').gate.type, 'voluntary');
  assert.deepEqual([standardRow(ctx, 'migration_step').right, standardRow(ctx, 'migration_step').alone], ['manage_import', 'self']);
  assert.equal(standardRow(ctx, 'manual_journal').gate.type, 'none', 'a kind with no site today asks nobody');
});

test('the four-eyes keys of sites 2 and 6 flip excludeSubmitter in the route', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, 'Golden Vier Augen AG', 'g-4e');
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  assert.equal(standardRow(ctx, 'payment_run').excludeSubmitter, false);
  assert.equal(standardRow(ctx, 'requisition').excludeSubmitter, false);
  set(ctx, 'creditor_payments.release_by_other', 'on');
  set(ctx, 'requisitions.self_approve', 'forbidden');
  assert.equal(standardRow(ctx, 'payment_run').excludeSubmitter, true);
  assert.equal(standardRow(ctx, 'payment_run').alone, 'locked');
  assert.equal(standardRow(ctx, 'requisition').excludeSubmitter, true);
});

// --- M3 (critic 20.12.2026): the paths the first golden test did not reach ------------------------------------------

test('site 5, the order change: the preview by typed values routes exactly the changes po_amendment_apply holds, CHF and EUR, raise and cut, «ab» and «über»', () => {
  // Rate 1.5: a delta of 33'333 converts to 49'999.5, which half away from zero makes 50'000 for a raise AND for a cut
  // (a float `Math.round` of the signed product gave 49'999 for the cut). The threshold sits on that edge.
  const threshold = 50000;
  let routed = 0;
  let passed = 0;
  for (const comparison of COMPARISONS) {
    for (const currency of ['CHF', 'EUR']) {
      const deltas = currency === 'CHF' ? [...AROUND(threshold), ...AROUND(threshold).map((d) => -d)] : [33332, 33333, 33334, -33332, -33333, -33334, 33335, -33335];
      for (const delta of deltas) {
        const seed = `am-${comparison}-${currency}-${delta}`;
        const b = orderBook(seed);
        if (currency === 'EUR') seedRate(b.ctx, { currency: 'EUR', rate: '1.5', asOf: bookToday(b.ctx), key: `${seed}-rate` });
        set(b.ctx, 'purchasing.amendment_approval_rappen', threshold);
        set(b.ctx, 'approvals.threshold_rule', comparison);
        const unit = 200000;
        const po = must(call(b.deps, 'po_upsert', { workspaceId: b.workspaceId, supplierContactId: b.vendor, currency, lines: [{ itemId: b.product, qty: 1, unitPriceRappen: unit }], idempotencyKey: `${seed}-po` }), 'po').poId;
        must(call(b.deps, 'po_send', { workspaceId: b.workspaceId, poId: po, idempotencyKey: `${seed}-send` }), 'send');
        const lineId = must(call(b.deps, 'po_get', { workspaceId: b.workspaceId, poId: po }), 'po_get').lines[0].id;
        const a = must(call(b.deps, 'po_amendment_start', { workspaceId: b.workspaceId, poId: po, idempotencyKey: `${seed}-start` }), 'start').amendment.id;
        must(call(b.deps, 'po_amendment_update_lines', { workspaceId: b.workspaceId, amendmentId: a, changes: [{ op: 'change', poLineId: lineId, unitPriceRappen: unit + delta }], idempotencyKey: `${seed}-upd` }), 'update');
        const impact = must(call(b.deps, 'po_amendment_preview', { workspaceId: b.workspaceId, amendmentId: a }), 'impact');
        assert.equal(impact.impact.committedValueDeltaRappen, delta, 'the change moves the committed value by exactly the delta');
        const typed = { kind: 'po_amendment', amountMinor: impact.impact.committedValueDeltaRappen, currency: impact.currency, ...(impact.fxRate !== null ? { fxRate: impact.fxRate } : {}) };
        const p = preview(b.deps, b.workspaceId, typed);
        const applied = call(b.deps, 'po_amendment_apply', { workspaceId: b.workspaceId, amendmentId: a, idempotencyKey: `${seed}-apply` });
        const live = applied.error === 'approval_required';
        assert.ok(applied.ok || live, `${seed}: apply ${JSON.stringify(applied.error)}`);
        assert.equal(p.route.outcome === 'route', live, `${seed}: preview ${p.route.outcome} on ${p.route.amountBaseMinor}, site holds it ${live}`);
        assert.equal(Math.sign(p.route.amountBaseMinor), Math.sign(delta), `${seed}: the sign of a cut is kept`);
        if (live) routed += 1;
        else passed += 1;
      }
    }
  }
  assert.ok(routed > 0 && passed > 0, `never vacuous: ${routed} held, ${passed} applied`);
});

test('site 1, the bill: a EUR bill priced by the rate table of the bill date previews exactly as the chokepoint decides, «ab» and «über»', () => {
  // 0.95: EUR 1'052.62, 1'052.63 and 1'052.64 are CHF 999.99, 1'000.00 and 1'000.01 after the bill's rounding.
  const threshold = 100000;
  for (const comparison of COMPARISONS) {
    const t = world();
    seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01', key: `eur-${comparison}` });
    set(t.ctx, 'bills.approval_threshold_minor', threshold);
    set(t.ctx, 'approvals.threshold_rule', comparison);
    for (const [i, gross] of [105262, 105263, 105264].entries()) {
      const seed = `eur-${comparison}-${gross}`;
      const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: `Holz Beispiel ${seed}`, idempotencyKey: `gv-${seed}` }), 'vendor').contact.id;
      const bill = must(createVendorBill(t.ctx, { taxCode: 'none', vendorId: vendor, currency: 'EUR', billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: gross, expenseAccountId: t.acc('6500'), idempotencyKey: `gb-${seed}` }), 'bill');
      const p = preview(asDeps(t), t.workspaceId, { kind: 'vendor_bill', documentId: bill.vendorBillId });
      assert.equal(p.document.amountBaseMinor, threshold - 1 + i, `${seed}: the CHF amount at the table rate`);
      const typed = preview(asDeps(t), t.workspaceId, { kind: 'vendor_bill', amountMinor: gross, currency: 'EUR', fxRate: '0.95' });
      assert.equal(typed.route.amountBaseMinor, p.document.amountBaseMinor, 'typed values convert as the bill does');
      const posted = postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: `gp-${seed}` });
      assert.equal(p.route.outcome === 'route', posted.error === 'needs_approval', `${seed}: preview ${p.route.outcome} (${p.route.reason}), post ${JSON.stringify(posted.error ?? 'ok')}`);
      assert.equal(posted.error === 'needs_approval', EXPECTED[comparison][i]);
    }
  }
});

test('site 1, the bill: a bill with a Garantierückbehalt previews on the payable less the retention, as the chokepoint compares', () => {
  const threshold = 100000;
  let routed = 0;
  let passed = 0;
  for (const comparison of COMPARISONS) {
    const t = world();
    must(createAccount(t.ctx, { number: '2980', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: `ret-acc-${comparison}` }), 'account');
    set(t.ctx, 'bills.retention_account', '2980');
    set(t.ctx, 'bills.approval_threshold_minor', threshold);
    set(t.ctx, 'approvals.threshold_rule', comparison);
    for (const gross of [108100, 111110, 111111, 111112, 111113, 120000]) {
      const seed = `ret-${comparison}-${gross}`;
      const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: `Bau Muster ${seed}`, idempotencyKey: `gv-${seed}` }), 'vendor').contact.id;
      const bill = must(createVendorBill(t.ctx, { taxCode: 'none', vendorId: vendor, billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: gross, retentionRateBp: 1000, expenseAccountId: t.acc('6500'), idempotencyKey: `gb-${seed}` }), 'bill');
      const p = preview(asDeps(t), t.workspaceId, { kind: 'vendor_bill', documentId: bill.vendorBillId });
      assert.ok(p.document.amountBaseMinor < gross, `${seed}: the retention is taken off (${p.document.amountBaseMinor})`);
      const posted = postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: `gp-${seed}` });
      assert.ok(posted.ok || posted.error === 'needs_approval', `${seed}: ${JSON.stringify(posted.error)}`);
      assert.equal(p.route.outcome === 'route', posted.error === 'needs_approval', `${seed}: preview ${p.route.outcome} on ${p.document.amountBaseMinor}, post ${JSON.stringify(posted.error ?? 'ok')}`);
      if (posted.ok) passed += 1;
      else routed += 1;
    }
  }
  assert.ok(routed > 0 && passed > 0, `never vacuous: ${routed} held, ${passed} posted`);
});

test('site 2, the payment run: a EUR run waits for a release whatever its sum (the foreignAlways row), as generatePain001 holds it', () => {
  for (const sum of [100, 500000]) {
    const t = world();
    const seed = `eur-run-${sum}`;
    seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01', key: `${seed}-rate` });
    const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: `Lauf Beispiel ${seed}`, idempotencyKey: `gv-${seed}` }), 'vendor').contact.id;
    const bill = must(createVendorBill(t.ctx, { taxCode: 'none', vendorId: vendor, currency: 'EUR', billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: sum, expenseAccountId: t.acc('6500'), idempotencyKey: `gb-${seed}` }), 'bill');
    must(postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: `${seed}-p` }), 'post');
    set(t.ctx, 'creditor_payments.release_threshold_minor', 1000000);
    must(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: SAVINGS_IBAN, idempotencyKey: `${seed}-cbp` }), 'iban');
    const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', confirmConversion: true, idempotencyKey: `${seed}-b` }), 'batch');
    const p = preview(asDeps(t), t.workspaceId, { kind: 'payment_run', documentId: batch.batchId });
    assert.equal(p.document.currency, 'EUR');
    const gen = generatePain001(t.ctx, { batchId: batch.batchId, idempotencyKey: `${seed}-g` });
    assert.equal(gen.error, 'needs_release', `${seed}: a foreign run below the CHF threshold still waits: ${JSON.stringify(gen.error ?? 'ok')}`);
    assert.equal(p.route.outcome, 'route', `${seed}: preview ${p.route.outcome} (${p.route.reason})`);
    assert.equal(p.route.reason, 'foreign_currency');
  }
});
