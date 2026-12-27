// @ts-nocheck
/**
 * J02 US-J02.9, B02 US-B02.36 (row stock-job): goods taken from the store for a customer's job.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - the project's goods cost is what J03 gives exactly those issues, and J03 splits every Rappen bought in into what is
 *    in the store and what the issues carry (random streams, no movement below zero);
 *  - one purchase is one cost, by order line, by bill and by matched bill;
 *  - a movement is billed at most once on ROWS, and only what stayed out;
 *  - §H-IDEMPOTENT on rows, §H-TENANT on every read. Synthetic books only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { computeComponents } from '../../dist/core/costing/components.js';
import { calculateIssueCosts, calculateItemValue } from '../../dist/core/inventory/valuation.js';
import { enqueueDraftedAction } from '../../dist/core/agent/index.js';
import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { seatOrigin } from '../../dist/core/origin.js';
import { book, invoiceLines } from '../sales/so-w0-support.mjs';

const count = (w, table, where = '1 = 1') => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ? AND ${where}`).pluck().get(w.workspaceId);
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });

/** A book with a store holding 10 units at 20.00 and 10 at 26.00, and an active project of its customer. */
function job(opts = {}) {
  const w = book(opts.book);
  if (opts.on !== false) set(w, 'stock.on_projects', 'on');
  if (opts.propose) set(w, 'stock.project_billing', 'propose');
  if (opts.method) {
    if (opts.method === 'standard_cost') w.must('inventory_valuation_method_set_enabled', { method: 'standard_cost', enabled: true, idempotencyKey: w.key('en') });
    w.must('inventory_valuation_set_default', { method: opts.method === 'standard_cost' ? 'fifo' : opts.method, effectiveFrom: '2026-01-01', idempotencyKey: w.key('m') });
  }
  const itemId = w.must('create_item', { name: 'Lärchenbrett', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: w.key('i') }).item.id;
  if (opts.method === 'standard_cost') {
    w.must('inventory_valuation_set_item_method', { itemId, method: 'standard_cost', standardCostMinor: 2200, effectiveFrom: '2026-01-01', idempotencyKey: w.key('im') });
  }
  const locationId = w.must('stock_location_upsert', { name: 'Werkstatt', idempotencyKey: w.key('l') }).location.id;
  const move = (qty, movementType, extra = {}) =>
    w.run('inventory_move', { itemId, locationId, qty, movementType, effectiveDate: '2026-07-06', idempotencyKey: w.key('mv'), ...extra });
  const moved = (...a) => {
    const r = move(...a);
    assert.ok(r.ok, JSON.stringify(r));
    return r;
  };
  if (opts.stock !== false) {
    moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-01' });
    moved(10, 'receipt', { unitCostMinor: 2600, effectiveDate: '2026-07-02' });
  }
  const project = (extra = {}) => {
    const id = w.must('project_create', { name: 'Terrasse Moser', contactId: w.contactId, idempotencyKey: w.key('p'), ...extra }).project.id;
    w.must('project_set_status', { projectId: id, status: 'active', idempotencyKey: w.key('ps') });
    return id;
  };
  const projectId = project();
  const take = (qty, extra = {}) => move(-qty, 'issue', { projectId, ...extra });
  const back = (qty, extra = {}) => move(qty, 'return', { projectId, effectiveDate: '2026-07-08', ...extra });
  const card = (id = projectId, extra = {}) => w.must('costing_project_pl', { projectId: id, ...extra });
  const bill = (ids, extra = {}) =>
    w.run('billing_generate_invoice', { contactId: w.contactId, rebill: ids.map((id) => ({ source: 'stock', id })), idempotencyKey: w.key('b'), ...extra });
  const open = () => w.must('billing_unbilled_preview', { contactId: w.contactId }).expenses ?? [];
  return { w, itemId, locationId, projectId, project, move, moved, take, back, card, bill, open };
}
const must = (r) => {
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};

test('off is as before: no field is accepted, nothing new is answered', () => {
  const j = job({ on: false });
  const rows = count(j.w, 'stock_movement');
  for (const extra of [{ projectId: j.projectId }, { phaseId: 'x' }, { projectReason: 'y' }]) {
    const r = j.move(-1, 'issue', extra);
    assert.deepEqual([r.error, r.setting, r.field], ['feature_off', 'stock.on_projects', Object.keys(extra)[0]]);
  }
  assert.equal(count(j.w, 'stock_movement'), rows);
  const plain = j.moved(-1, 'issue');
  assert.equal('projectId' in plain.movement, false);
  const card = j.card();
  assert.deepEqual(['goodsWithoutCost' in card, 'goodsMinor' in card.costBreakdown, 'goodsMinor' in card.revenueBreakdown], [false, false, false]);
});

test('the job shows what exactly these goods cost, under every method', () => {
  // 4 plain units leave first; the job then takes 8 of 10 at 20.00 and 10 at 26.00.
  for (const [method, expected] of [['fifo', 6 * 2000 + 2 * 2600], ['weighted_average', 8 * 2300], ['standard_cost', 8 * 2200]]) {
    const j = job({ method });
    j.moved(-4, 'issue', { effectiveDate: '2026-07-03' });
    must(j.take(8));
    const card = j.card();
    assert.deepEqual([card.costBreakdown.goodsMinor, card.costMinor, card.goodsWithoutCost], [expected, expected, []], method);
    const drill = j.w.must('costing_drilldown', { projectId: j.projectId, component: 'goods' });
    assert.deepEqual([drill.totalMinor, drill.rows.length, drill.rows[0].qty, drill.rows[0].itemName], [expected, 1, 8, 'Lärchenbrett'], method);
    assert.equal(j.card(j.projectId, { asOf: '2026-07-05' }).costBreakdown.goodsMinor, 0, 'not taken yet on that day');
  }
});

test('goods that come back leave the job as if they had never gone, and nothing is posted', () => {
  const j = job({ method: 'fifo' });
  const out = must(j.take(12)).movement;
  assert.equal(j.card().costBreakdown.goodsMinor, 10 * 2000 + 2 * 2600);
  const back = must(j.back(5)).movement;
  assert.deepEqual([back.projectId, back.refMovementId ?? j.w.store.db.prepare('SELECT ref_movement_id FROM stock_movement WHERE id = ?').pluck().get(back.id)], [j.projectId, out.id]);
  assert.equal(j.card().costBreakdown.goodsMinor, 7 * 2000);
  const over = j.back(8);
  assert.deepEqual([over.error, over.open[0].openQty], ['project_return_unmatched', 7]);
  assert.equal(j.back(1, { unitCostMinor: 5 }).error, 'invalid_input');
  must(j.back(7));
  assert.deepEqual([j.card().costBreakdown.goodsMinor, count(j.w, 'journal_entry')], [0, 0]);
});

test('J03 splits what was bought in into the store and the issues, to the Rappen, over random streams', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 150; run += 1) {
    const movements = [];
    const out = [];
    let have = 0;
    let bought = 0;
    for (let i = 0; i < 14; i += 1) {
      const base = { id: `m${String(i).padStart(2, '0')}`, itemId: 'i', locationId: 'l', lotId: null, serialId: null, movedAt: `2026-01-${String(i + 10)}`, createdAt: `2026-01-${String(i + 10)}T00:00:00.000Z`, refMovementId: null, unitCostMinor: null };
      const pick = rnd(3);
      const openIssue = out.find((o) => o.open > 0);
      if (pick === 0 || have === 0) {
        const qty = 1 + rnd(9);
        const unitCostMinor = 1 + rnd(997);
        movements.push({ ...base, movementType: 'receipt', qty, unitCostMinor });
        have += qty;
        bought += qty * unitCostMinor;
      } else if (pick === 1 && openIssue !== undefined) {
        const qty = 1 + rnd(openIssue.open);
        movements.push({ ...base, movementType: 'return', reason: 'return', qty, refMovementId: openIssue.id });
        openIssue.open -= qty;
        have += qty;
      } else {
        const qty = 1 + rnd(have);
        movements.push({ ...base, movementType: 'issue', reason: 'issue', qty: -qty });
        out.push({ id: base.id, open: qty });
        have -= qty;
      }
    }
    for (const method of ['fifo', 'weighted_average']) {
      const snapshot = { itemId: 'i', itemName: 'Brett', method, movements, standardCostMinor: null };
      const value = calculateItemValue(snapshot, { asOf: '2026-12-31' });
      const costs = [...calculateIssueCosts(snapshot).values()];
      const carried = costs.reduce((s, c) => s + c.costMinor, 0);
      assert.equal(carried + value.totalValueMinor, bought, `${method} run ${run}`);
      assert.deepEqual(costs.filter((c) => c.costedQty !== c.qty), []);
    }
  }
});

test('goods J03 knows no cost for are named and count nothing', () => {
  const j = job({ stock: false });
  j.moved(5, 'receipt', { effectiveDate: '2026-07-01' });
  const m = must(j.take(2)).movement;
  const card = j.card();
  assert.equal(card.costBreakdown.goodsMinor, 0);
  assert.deepEqual(card.goodsWithoutCost, [{ movementId: m.id, itemId: j.itemId, itemName: 'Lärchenbrett', qty: 2 }]);
});

test('only a job that may take cost: the rules of hours', () => {
  const j = job();
  assert.equal(j.take(1, { projectId: 'nope' }).error, 'project_not_found');
  assert.equal(j.take(1, { phaseId: 'nope' }).error, 'phase_not_found');
  assert.equal(j.move(3, 'receipt', { projectId: j.projectId }).error, 'project_not_on_this_movement');
  assert.equal(j.move(-1, 'issue', { phaseId: 'x' }).error, 'invalid_input');
  j.w.store.db.prepare('UPDATE project SET is_template = 1 WHERE id = ?').run(j.projectId);
  assert.equal(j.take(1).error, 'project_is_template');
  j.w.store.db.prepare('UPDATE project SET is_template = 0 WHERE id = ?').run(j.projectId);
  j.w.must('project_set_status', { projectId: j.projectId, status: 'closed', idempotencyKey: j.w.key('cl') });
  const shut = j.take(1);
  assert.deepEqual([shut.error, shut.needs], ['project_not_open', 'projectReason']);
  assert.equal(must(j.take(1, { projectReason: 'Nachlieferung' })).movement.projectReason, 'Nachlieferung');
  set(j.w, 'time.closed_project', 'refuse');
  assert.equal(j.take(1, { projectReason: 'Nachlieferung' }).error, 'project_not_open');
});

test('the same key again is one row; another project under it is refused; both verbs and REST write the same', async () => {
  const j = job();
  const input = { workspaceId: j.w.workspaceId, itemId: j.itemId, locationId: j.locationId, qty: -2, movementType: 'issue', effectiveDate: '2026-07-06', projectId: j.projectId, idempotencyKey: 'once' };
  const first = must(j.w.run('inventory_move', input));
  const rows = count(j.w, 'stock_movement');
  assert.equal(must(j.w.run('inventory_move', input)).movement.id, first.movement.id);
  assert.equal(j.w.run('inventory_move', { ...input, projectId: j.project() }).ok, false);
  assert.equal(count(j.w, 'stock_movement'), rows);
  const rest = await handleRest('inventory_move', { ...input, idempotencyKey: 'rest' }, { store: j.w.store, clock: j.w.ctx.clock, ids: j.w.ids });
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.equal(rest.body.movement.projectId, j.projectId);
  must(j.w.run('stock_move', { itemId: j.itemId, locationId: j.locationId, qty: 3, reason: 'issue', movedAt: '2026-07-06', projectId: j.projectId, idempotencyKey: 'd01' }));
  assert.equal(count(j.w, 'stock_movement', `project_id = '${j.projectId}'`), 3);
  assert.equal(j.w.must('costing_drilldown', { projectId: j.projectId, component: 'goods' }).rows.reduce((s, r) => s + r.qty, 0), 7);
});

test('§H-TENANT: another book sees neither the project nor the goods', () => {
  const j = job({ propose: true });
  const m = must(j.take(2)).movement;
  const other = job({ propose: true, book: { name: 'Schreinerei Nord AG', store: j.w.store, ids: j.w.ids } });
  assert.equal(other.take(1, { projectId: j.projectId }).error, 'project_not_found');
  assert.equal(other.bill([m.id]).error, 'expense_not_billable');
  assert.deepEqual(other.open(), []);
  assert.equal(count(other.w, 'stock_movement_billing'), 0);
});

/** An order of ten boards for the job at 21.00, received into the workshop. */
function boughtFor(j) {
  const vendor = j.w.must('create_contact', { partyRole: 'vendor', name: 'Sägerei Tannwald AG', idempotencyKey: j.w.key('v') }).contact.id;
  const po = j.w.must('po_upsert', { supplierContactId: vendor, lines: [{ itemId: j.itemId, qty: 10, unitPriceRappen: 2100, taxCode: 'VST-M', projectId: j.projectId }], idempotencyKey: j.w.key('po') });
  j.w.must('po_send', { poId: po.poId, idempotencyKey: j.w.key('send') });
  const line = j.w.must('po_get', { poId: po.poId }).lines[0].id;
  const gr = j.w.must('goods_receipt_create', { poId: po.poId, receivedAt: '2026-07-03', defaultLocationId: j.locationId, idempotencyKey: j.w.key('gr') }).goodsReceipt.id;
  j.w.must('goods_receipt_upsert_lines', { grId: gr, ops: [{ op: 'add', poLineId: line, qty: 10 }], idempotencyKey: j.w.key('gl') });
  j.w.must('goods_receipt_post', { grId: gr, idempotencyKey: j.w.key('gp') });
  return { vendor, poId: po.poId };
}
const account = (w, number) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').pluck().get(w.workspaceId, number);

test('one purchase is one cost: ordered for the job, received, taken, billed, matched', () => {
  const j = job({ method: 'fifo', stock: false });
  const { poId } = boughtFor(j);
  assert.equal(j.card().costMinor, 21000, 'the order line counts');
  must(j.take(6));
  let card = j.card();
  assert.deepEqual([card.costBreakdown.accruedPurchasesMinor, card.costBreakdown.goodsMinor, card.costMinor], [21000, 0, 21000]);
  const drill = j.w.must('costing_drilldown', { projectId: j.projectId, component: 'goods' });
  assert.deepEqual(drill.rows.map((r) => [r.sourceKind, r.qty, r.amountMinor]).sort(), [['goods_from_purchase', 6, -12600], ['stock_movement', 6, 12600]]);
  const drafted = j.w.must('po_bill_draft', { poId, billDate: '2026-07-07', expenseAccountId: account(j.w, '4000'), idempotencyKey: j.w.key('bd') }).bills[0].vendorBillId;
  j.w.must('match_three_way_create', { billId: drafted, allowPartial: true, idempotencyKey: j.w.key('mt') });
  j.w.must('post_vendor_bill', { vendorBillId: drafted, idempotencyKey: j.w.key('post') });
  must(j.take(4));
  card = j.card();
  assert.deepEqual([card.costBreakdown.accruedPurchasesMinor, card.costBreakdown.goodsMinor, card.costMinor], [0, 0, 21000], JSON.stringify(card.costBreakdown));
});

test('one purchase is one cost: a bill whose own line names the job and the goods', () => {
  const j = job({ method: 'fifo' });
  const vendor = j.w.must('create_contact', { partyRole: 'vendor', name: 'Sägerei Tannwald AG', idempotencyKey: j.w.key('v') }).contact.id;
  const b = j.w.must('record_expense', {
    vendorId: vendor, billDate: '2026-07-02', amountIsGross: false,
    lines: [
      { text: 'Bretter', amountMinor: 20000, quantityMilli: 10000, unitPriceMinor: 2000, itemId: j.itemId, accountId: account(j.w, '4000'), taxCode: 'none', projectId: j.projectId },
      { text: 'Beratung', amountMinor: 10000, accountId: account(j.w, '4000'), taxCode: 'none', projectId: j.projectId },
    ],
    idempotencyKey: j.w.key('re'),
  });
  assert.ok(b.ok);
  assert.equal(j.card().costMinor, 30000);
  must(j.take(12));
  // 12 taken by FIFO: 10 x 20.00 + 2 x 26.00; the ten of the bill count once, the two others are new cost.
  assert.deepEqual([j.card().costBreakdown.goodsMinor, j.card().costMinor], [5200, 35200]);
});

test('one purchase is one cost after a supplier credit too: the bill counts less, the boards taken keep their price', () => {
  // 10 boards at 20.00 for the job; the supplier credits 100.00, for boards sent back or as a lower price.
  for (const [taken, goods, cost] of [[5, 0, 10000], [2, 0, 10000], [10, 0, 10000]]) {
    const j = job({ method: 'fifo', stock: false });
    j.moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-01' });
    billFor(j, '2026-07-02');
    const billId = j.w.store.db.prepare('SELECT id FROM vendor_bill WHERE workspace_id = ?').pluck().get(j.w.workspaceId);
    const credit = j.w.must('create_vendor_credit', { correctsBillId: billId, creditDate: '2026-07-04', amountMinor: 10000, idempotencyKey: j.w.key('vc') });
    j.w.must('post_vendor_credit', { vendorCreditId: credit.vendorCreditId ?? credit.vendorCredit?.id, idempotencyKey: j.w.key('pv') });
    assert.equal(j.card().costMinor, 10000);
    must(j.take(taken));
    const card = j.card();
    assert.deepEqual([card.costBreakdown.goodsMinor, card.costMinor], [goods, cost], `${taken} taken`);
  }
});

/** A posted bill of 10 boards at 20.00 for the job. */
function billFor(j, day) {
  const vendor = j.w.must('create_contact', { partyRole: 'vendor', name: 'Sägerei Tannwald AG', idempotencyKey: j.w.key('v') }).contact.id;
  j.w.must('record_expense', {
    vendorId: vendor, billDate: day, amountIsGross: false,
    lines: [{ text: 'Bretter', quantityMilli: 10000, unitPriceMinor: 2000, amountMinor: 20000, itemId: j.itemId, accountId: account(j.w, '4000'), taxCode: 'none', projectId: j.projectId }],
    idempotencyKey: j.w.key('re'),
  });
}

test('months add up: whichever comes first, the bill or the taking, the purchase stands in one of them', () => {
  for (const [billDay, takeDay] of [['2026-06-10', '2026-07-05'], ['2026-07-05', '2026-06-10']]) {
    const j = job({ method: 'fifo', stock: false });
    j.moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-06-01' });
    billFor(j, billDay);
    must(j.take(10, { effectiveDate: takeDay }));
    const slice = (from, asOf) => computeComponents(j.w.ctx, j.projectId, { basis: 'cost', rates: undefined, statuses: ['approved'], from, asOf });
    const sum = (c) => c.expensesMinor + c.purchasesMinor + c.goodsMinor;
    const [june, july, all] = [slice('2026-06-01', '2026-06-30'), slice('2026-07-01', '2026-07-31'), slice(undefined, '2026-07-31')].map(sum);
    assert.deepEqual([june, july, all], [20000, 0, 20000], `${billDay} ${takeDay}`);
  }
});

test('taken, brought back and taken again still covers the purchase once', () => {
  const j = job({ method: 'fifo', stock: false });
  j.moved(10, 'receipt', { unitCostMinor: 2000, effectiveDate: '2026-07-01' });
  billFor(j, '2026-07-02');
  must(j.take(10));
  must(j.back(10));
  must(j.take(10, { effectiveDate: '2026-07-09' }));
  assert.equal(j.card().costMinor, 20000);
});

test('the phase carries the cost of its goods', () => {
  const j = job({ method: 'fifo' });
  const phaseId = j.w.must('project_phase_add', { projectId: j.projectId, name: 'Montage', budgetMinor: 50000, idempotencyKey: j.w.key('ph') }).phase.id;
  must(j.take(2, { phaseId }));
  const answer = j.w.must('project_budget_actual', { projectId: j.projectId });
  assert.deepEqual([answer.breakdown.goodsMinor, answer.phases[0].actualCostMinor ?? answer.phases[0].actualMinor], [4000, 4000], JSON.stringify(answer.phases));
});

test('billing: by hand proposes nothing; propose offers the goods at the price and code of the item, on their own day', () => {
  const hand = job();
  const m0 = must(hand.take(1)).movement;
  assert.deepEqual(hand.open(), []);
  assert.equal(hand.bill([m0.id]).error, 'expense_not_billable');

  const j = job({ propose: true });
  const m = must(j.take(3)).movement;
  const [offer] = j.open();
  assert.deepEqual([offer.source, offer.id, offer.quantityMilli, offer.unitPriceMinor, offer.priceMinor, offer.day], ['stock', m.id, 3000, 5000, 15000, '2026-07-06']);
  const drafted = must(j.bill([m.id]));
  const [line] = invoiceLines(j.w, drafted.invoiceId);
  assert.deepEqual([line.item_id, line.quantity_milli, line.unit_price_minor, line.tax_code, line.supply_date], [j.itemId, 3000, 5000, 'UST81', '2026-07-06']);
  assert.deepEqual([drafted.totalRappen, j.open()], [15000, []]);
  must(j.w.run('issue_invoice', { invoiceId: drafted.invoiceId, idempotencyKey: j.w.key('iss') }));
  const card = j.card();
  assert.deepEqual([card.revenueMinor, card.revenueBreakdown.goodsMinor], [15000, 15000]);
  assert.equal(count(j.w, 'stock_movement'), 3, 'an invoice moves nothing');
});

test('the price is the customer\'s own; internal and fixed-fee projects are never offered', () => {
  const j = job({ propose: true });
  const list = j.w.must('price_lists_upsert', { name: 'Moser', currency: 'CHF', contactId: j.w.contactId, idempotencyKey: j.w.key('pl') });
  j.w.must('price_lists_set_price', { priceListId: list.priceList.id, itemId: j.itemId, priceMinor: 4400, validFrom: '2026-01-01', idempotencyKey: j.w.key('pli') });
  must(j.take(2));
  assert.equal(j.open()[0].unitPriceMinor, 4400);
  for (const [column, value] of [['billing_method', 'fixed'], ['billing_method', 'non_billable'], ['kind', 'internal']]) {
    const before = j.w.store.db.prepare(`SELECT ${column} FROM project WHERE id = ?`).pluck().get(j.projectId);
    j.w.store.db.prepare(`UPDATE project SET ${column} = ? WHERE id = ?`).run(value, j.projectId);
    assert.deepEqual(j.open(), [], value);
    j.w.store.db.prepare(`UPDATE project SET ${column} = ? WHERE id = ?`).run(before, j.projectId);
  }
});

test('goods without a price in the project\'s currency, or without a VAT code, are named and never guessed', () => {
  const j = job({ propose: true });
  const m = must(j.take(1)).movement;
  j.w.store.db.prepare("UPDATE item SET currency = 'EUR' WHERE id = ?").run(j.itemId);
  assert.deepEqual([j.open()[0].priceMinor, j.open()[0].sale.noPrice], [null, 'price_in_other_currency']);
  const r = j.bill([m.id]);
  assert.deepEqual([r.error, r.items[0].reason], ['goods_without_price', 'price_in_other_currency']);
  j.w.store.db.prepare("UPDATE item SET currency = 'CHF', default_tax_code = NULL WHERE id = ?").run(j.itemId);
  const code = j.w.store.db.prepare('SELECT a.vat_code_default FROM item i LEFT JOIN account a ON a.id = i.revenue_account_id WHERE i.id = ?').pluck().get(j.itemId);
  if (code === null || code === undefined) assert.equal(j.bill([m.id]).error, 'vat_code_missing');
  assert.equal(count(j.w, 'stock_movement_billing'), 0);
});

test('a rewritten draft keeps the goods on the line that stays and frees them with the line that goes', () => {
  const j = job({ propose: true });
  const m = must(j.take(3)).movement;
  const drafted = must(j.bill([m.id]));
  const [l] = invoiceLines(j.w, drafted.invoiceId);
  const same = { id: l.id, itemId: l.item_id, description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, supplyDate: l.supply_date };
  const own = { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 4000, taxCode: 'UST81' };
  must(j.w.run('update_document', { documentId: drafted.invoiceId, patch: { lines: [own, same] }, lines: undefined, idempotencyKey: j.w.key('u') }));
  const now = invoiceLines(j.w, drafted.invoiceId);
  assert.equal(j.w.store.db.prepare('SELECT invoice_line_id FROM stock_movement_billing WHERE movement_id = ?').pluck().get(m.id), now[1].id);
  assert.deepEqual(j.open(), []);
  must(j.w.run('update_document', { documentId: drafted.invoiceId, patch: { lines: [own] }, lines: undefined, idempotencyKey: j.w.key('u') }));
  assert.equal(j.open().length, 1);
});

test('billed once on rows: two open drafts, and the row itself refuses a second live claim', () => {
  const j = job({ propose: true });
  const m = must(j.take(3)).movement;
  const first = must(j.bill([m.id]));
  const again = j.bill([m.id]);
  assert.deepEqual([again.error, count(j.w, 'stock_movement_billing'), count(j.w, 'document', "type = 'invoice'")], ['expense_not_billable', 1, 1]);
  assert.throws(
    () => j.w.store.db.prepare("INSERT INTO stock_movement_billing (id, workspace_id, movement_id, project_id, invoice_id, invoice_line_id, qty, claimed_at, claimed_by) SELECT 'x', workspace_id, movement_id, project_id, invoice_id, invoice_line_id, qty, claimed_at, claimed_by FROM stock_movement_billing").run(),
    /UNIQUE/,
  );
  must(j.w.run('transition_document', { documentId: first.invoiceId, to: 'cancelled', idempotencyKey: j.w.key('x') }));
  assert.equal(j.open().length, 1, 'a cancelled draft gives the goods back');
  must(j.bill([m.id]));
  assert.deepEqual([count(j.w, 'stock_movement_billing'), count(j.w, 'stock_movement_billing', 'released_at IS NULL')], [2, 1]);
});

test('only what stayed out is billed: back before, back on a draft, back after the invoice', () => {
  const j = job({ propose: true });
  const m = must(j.take(5)).movement;
  must(j.back(2));
  assert.equal(j.open()[0].quantityMilli, 3000);
  const drafted = must(j.bill([m.id]));
  const back = must(j.back(1));
  assert.deepEqual([back.warnings[0].code, back.warnings[0].invoiceId], ['goods_already_billed', drafted.invoiceId]);
  const held = j.w.run('issue_invoice', { invoiceId: drafted.invoiceId, idempotencyKey: j.w.key('iss') });
  assert.deepEqual([held.error, held.lines[0].stillOut, count(j.w, 'journal_entry')], ['goods_came_back', 2, 0]);
  must(j.w.run('billing_release_time', { invoiceId: drafted.invoiceId, idempotencyKey: j.w.key('rel') }));
  assert.equal(j.open()[0].quantityMilli, 2000);
  assert.equal(j.w.run('issue_invoice', { invoiceId: drafted.invoiceId, idempotencyKey: j.w.key('iss') }).error, 'goods_released', 'the line still bills three');
});

const issue = (j, invoiceId) => j.w.run('issue_invoice', { invoiceId, idempotencyKey: j.w.key('iss') });
const cancel = (j, documentId) => j.w.run('transition_document', { documentId, to: 'cancelled', idempotencyKey: j.w.key('x') });
const income = (j) => j.w.store.db.prepare("SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number LIKE '3%'").pluck().get(j.w.workspaceId);

test('goods released by hand leave on one invoice only: the draft that keeps their line is not issued', () => {
  const j = job({ propose: true });
  const m = must(j.take(3)).movement;
  const first = must(j.bill([m.id]));
  must(j.w.run('billing_release_time', { invoiceId: first.invoiceId, idempotencyKey: j.w.key('rel') }));
  const second = must(j.bill([m.id]));
  must(issue(j, second.invoiceId));
  const [line] = invoiceLines(j.w, first.invoiceId);
  const held = issue(j, first.invoiceId);
  assert.deepEqual([held.error, held.lines], ['goods_released', [{ lineId: line.id, position: line.position }]]);
  assert.deepEqual([income(j), j.card().revenueMinor], [15000, 15000]);
  // Without the line there is nothing to hold it back.
  must(j.w.run('update_document', { documentId: first.invoiceId, patch: { lines: [{ description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 4000, taxCode: 'UST81' }] }, idempotencyKey: j.w.key('u') }));
  must(issue(j, first.invoiceId));
  assert.deepEqual([income(j), j.card().revenueMinor], [19000, 15000]);
});

test('a cancelled invoice opens its goods again and is no revenue of the job', () => {
  const j = job({ propose: true });
  const m = must(j.take(3)).movement;
  const first = must(j.bill([m.id]));
  must(issue(j, first.invoiceId));
  assert.equal(j.card().revenueMinor, 15000);
  must(cancel(j, first.invoiceId));
  assert.deepEqual([j.open().map((o) => o.quantityMilli), j.card().revenueMinor, income(j)], [[3000], 0, 0]);
  must(issue(j, must(j.bill([m.id])).invoiceId));
  assert.deepEqual([j.card().revenueMinor, income(j), count(j.w, 'stock_movement_billing', 'released_at IS NULL')], [15000, 15000, 1]);
});

test('a cancelled credit note takes its goods back; billed again, it is not cancelled', () => {
  for (const again of [false, true]) {
    const j = job({ propose: true });
    set(j.w, 'billing.credit_note_time', 'always');
    const m = must(j.take(3)).movement;
    const first = must(j.bill([m.id]));
    must(issue(j, first.invoiceId));
    const cn = must(j.w.run('create_credit_note', { fromInvoiceId: first.invoiceId, idempotencyKey: j.w.key('cn') }));
    const creditNoteId = cn.document?.id ?? cn.creditNote?.id;
    must(j.w.run('transition_document', { documentId: creditNoteId, to: 'issued', idempotencyKey: j.w.key('ci') }));
    assert.deepEqual([j.open().length, j.card().revenueMinor], [1, 0]);
    if (again) {
      const second = must(j.bill([m.id]));
      const refused = cancel(j, creditNoteId);
      assert.deepEqual([refused.error, refused.movementIds], ['billed_again', [m.id]]);
      must(cancel(j, second.invoiceId));
    }
    must(cancel(j, creditNoteId));
    assert.deepEqual([j.open().length, j.card().revenueMinor, income(j)], [0, 15000, 15000]);
    assert.equal(j.bill([m.id]).ok, false, 'billed once');
    assert.equal(count(j.w, 'stock_movement_billing', 'released_at IS NULL'), 1);
    // And from there the invoice itself can still be cancelled.
    must(cancel(j, first.invoiceId));
    assert.equal(j.open().length, 1);
  }
});

test('a credit note gives the goods back as it gives hours back', () => {
  for (const mode of ['always', 'ask', 'never']) {
    const j = job({ propose: true });
    set(j.w, 'billing.credit_note_time', mode);
    const m = must(j.take(3)).movement;
    const drafted = must(j.bill([m.id]));
    must(j.w.run('issue_invoice', { invoiceId: drafted.invoiceId, idempotencyKey: j.w.key('iss') }));
    const cn = must(j.w.run('create_credit_note', { fromInvoiceId: drafted.invoiceId, idempotencyKey: j.w.key('cn') }));
    const creditNoteId = cn.document?.id ?? cn.creditNote?.id;
    must(j.w.run('transition_document', { documentId: creditNoteId, to: 'issued', idempotencyKey: j.w.key('ci') }));
    const release = () => j.w.run('billing_release_credited_time', { creditNoteId, idempotencyKey: j.w.key('rc') });
    if (mode === 'always') assert.equal(j.open().length, 1, mode);
    else {
      assert.equal(j.open().length, 0, mode);
      const r = release();
      if (mode === 'never') {
        assert.equal(r.error, 'credit_time_stays_billed');
        continue;
      }
      assert.deepEqual(must(r).releasedExpenseIds, [m.id]);
      assert.equal(j.open().length, 1, mode);
    }
    assert.equal(count(j.w, 'stock_movement_billing', `credit_note_id = '${creditNoteId}'`), 1);
    assert.equal(j.card().revenueMinor, 0, mode);
  }
});

test('the approval asks again when the job or a setting changed since the proposal, and names the job', () => {
  const changes = {
    closed: (j) => j.w.must('project_set_status', { projectId: j.projectId, status: 'closed', idempotencyKey: j.w.key('c') }),
    renamed: (j) => j.w.must('project_update', { projectId: j.projectId, patch: { name: 'Terrasse Moser, Los 2' }, idempotencyKey: j.w.key('n') }),
    'closed projects are refused now': (j) => set(j.w, 'time.closed_project', 'refuse'),
    'nothing changed': () => {},
  };
  for (const [name, change] of Object.entries(changes)) {
    const j = job({ propose: true });
    set(j.w, 'time.closed_project', 'allow');
    const agent = makeContext(j.w.store, { workspaceId: j.w.workspaceId, actor: 'agent', clock: j.w.ctx.clock, ids: j.w.ids, origin: seatOrigin('agent', 'mcp') });
    const r = must(enqueueDraftedAction(agent, { actionTool: 'inventory_move', payload: { workspaceId: j.w.workspaceId, itemId: j.itemId, locationId: j.locationId, qty: -2, movementType: 'issue', effectiveDate: '2026-07-06', projectId: j.projectId, idempotencyKey: 'ag' }, dialCapability: 'stock' }));
    const card = () => j.w.must('list_drafted_actions', {}).actions[0];
    assert.equal(card().payloadLabels.projectId, 'Terrasse Moser');
    change(j);
    const same = name === 'nothing changed';
    assert.equal(card().changedSinceProposal, !same, name);
    const rows = count(j.w, 'stock_movement');
    const done = j.w.run('approve_drafted_action', { actionId: r.actionId });
    assert.equal(done.ok ? 'done' : done.error, same ? 'done' : 'vorschlag_stale', name);
    assert.equal(count(j.w, 'stock_movement'), rows + (same ? 1 : 0), name);
  }
});

test('an agent\'s taking waits for the person, and does only what was shown', () => {
  const j = job();
  const agent = makeContext(j.w.store, { workspaceId: j.w.workspaceId, actor: 'agent', clock: j.w.ctx.clock, ids: j.w.ids, origin: seatOrigin('agent', 'mcp') });
  const propose = (key) =>
    must(enqueueDraftedAction(agent, { actionTool: 'inventory_move', payload: { workspaceId: j.w.workspaceId, itemId: j.itemId, locationId: j.locationId, qty: -2, movementType: 'issue', effectiveDate: '2026-07-06', projectId: j.projectId, idempotencyKey: key }, dialCapability: 'stock' }));
  const approve = (r) => j.w.run('approve_drafted_action', { actionId: r.action?.id ?? r.actionId ?? r.draftedActionId });
  const rows = count(j.w, 'stock_movement');
  const a = propose('ag-1');
  const b = propose('ag-2');
  assert.equal(count(j.w, 'stock_movement'), rows, 'a proposal moves nothing');
  must(approve(a));
  assert.equal(count(j.w, 'stock_movement'), rows + 1);
  j.w.must('project_set_status', { projectId: j.projectId, status: 'on_hold', idempotencyKey: j.w.key('oh') });
  assert.equal(approve(b).ok, false, 'the project moved under the proposal');
  assert.equal(count(j.w, 'stock_movement'), rows + 1);
});
