// @ts-nocheck
/** A job that buys goods with real purchase verbs: order, receipt, bill (matched or not), supplier return, credit. Synthetic. */
import assert from 'node:assert/strict';

import { computeComponents } from '../../dist/core/costing/components.js';
import { recordExchangeRate } from '../../dist/core/fx/index.js';
import { book } from '../sales/so-w0-support.mjs';

export const must = (r) => {
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};

export function job({ goods = true, book: opts } = {}) {
  const w = book(opts);
  const key = () => w.key('k');
  const set = (name, value) => w.must('settings_set', { key: name, value, reason: 'Testfall', idempotencyKey: key() });
  if (goods) set('stock.on_projects', 'on');
  w.must('inventory_valuation_set_default', { method: 'fifo', effectiveFrom: '2026-01-01', idempotencyKey: key() });
  const item = (name = 'Lärchenbrett') => w.must('create_item', { name, defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81', trackStock: true, idempotencyKey: key() }).item.id;
  const itemId = item();
  const locationId = w.must('stock_location_upsert', { name: 'Werkstatt', idempotencyKey: key() }).location.id;
  const project = (name = 'Terrasse Moser') => {
    const id = w.must('project_create', { name, contactId: w.contactId, budgetMinor: 100000, idempotencyKey: key() }).project.id;
    w.must('project_set_status', { projectId: id, status: 'active', idempotencyKey: key() });
    return id;
  };
  const projectId = project();
  const vendorId = w.must('create_contact', { partyRole: 'vendor', name: 'Sägerei Tannwald AG', idempotencyKey: key() }).contact.id;
  const account = (n) => w.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').pluck().get(w.workspaceId, n);
  const move = (qty, movementType, extra) => w.must('inventory_move', { itemId, locationId, qty, movementType, effectiveDate: '2026-07-10', idempotencyKey: key(), ...extra });

  /** Goods already in the store, bought for nobody. */
  const stock = (qty, unitCostMinor) => move(qty, 'receipt', { unitCostMinor, effectiveDate: '2026-06-01' });
  const take = (qty, extra = {}) => move(-qty, 'issue', { projectId, ...extra });
  const order = (lines, extra = {}) => {
    const { poId } = w.must('po_upsert', {
      supplierContactId: vendorId, lines: lines.map((l) => ({ itemId, unitPriceRappen: 2000, taxCode: 'VST-M', projectId, ...l })), idempotencyKey: key(), ...extra,
    });
    w.must('po_send', { poId, idempotencyKey: key() });
    return { poId, lineIds: w.must('po_get', { poId }).lines.map((l) => l.id) };
  };
  /** `parts`: [order line, quantity] each; answers the receipt. */
  const receive = (po, parts, day = '2026-07-01') => {
    const grId = w.must('goods_receipt_create', { poId: po.poId, receivedAt: day, defaultLocationId: locationId, idempotencyKey: key() }).goodsReceipt.id;
    w.must('goods_receipt_upsert_lines', { grId, ops: parts.map(([poLineId, qty]) => ({ op: 'add', poLineId, qty })), idempotencyKey: key() });
    w.must('goods_receipt_post', { grId, idempotencyKey: key() });
    return grId;
  };
  const draft = (po, day = '2026-07-02') => w.must('po_bill_draft', { poId: po.poId, billDate: day, expenseAccountId: account('4000'), idempotencyKey: key() }).bills.map((b) => b.vendorBillId);
  const match = (billId, extra = {}) => w.must('match_three_way_create', { billId, allowPartial: true, idempotencyKey: key(), ...extra });
  const post = (billId) => w.must('post_vendor_bill', { vendorBillId: billId, idempotencyKey: key() });
  const edit = (billId, patch) => w.must('update_vendor_bill_draft', { vendorBillId: billId, idempotencyKey: key(), ...patch });
  /** Ordered, received and billed at once. */
  const buy = (qty, { price = 2000, matched = true, day = '2026-07-01', billDay = day, ...line } = {}, extra = {}) => {
    const po = order([{ qty, unitPriceRappen: price, ...line }], extra);
    const grId = receive(po, [[po.lineIds[0], qty]], day);
    const [billId] = draft(po, billDay);
    if (matched) match(billId);
    post(billId);
    return { ...po, grId, billId };
  };
  const byHand = (lines, day = '2026-07-02', extra = {}) =>
    w.must('record_expense', { vendorId, billDate: day, amountIsGross: false, lines: lines.map((l) => ({ text: 'Zeile', accountId: account('4000'), taxCode: 'none', projectId, ...l })), idempotencyKey: key(), ...extra }).vendorBillId;
  const goodsLine = (qty, price = 2000, extra = {}) => ({ text: 'Bretter', itemId, quantityMilli: qty * 1000, unitPriceMinor: price, amountMinor: qty * price, ...extra });
  const link = (billId, position, poLineId, extra = {}) =>
    w.must('link_bill_line', { lineId: w.store.db.prepare('SELECT id FROM vendor_bill_line WHERE vendor_bill_id = ? AND position = ?').pluck().get(billId, position), poLineId, idempotencyKey: key(), ...extra });
  const sendBack = (grId, qty, day = '2026-07-03') => {
    const grLineId = w.must('goods_receipt_get', { grId }).goodsReceipt.lines[0].id;
    const r = w.must('supplier_return_create', { grId, returnDate: day, lines: [{ grLineId, qty }], idempotencyKey: key() });
    const returnId = r.returnId ?? r.supplierReturn.id;
    w.must('supplier_return_send', { returnId, idempotencyKey: key() });
    return returnId;
  };
  /** `net` in the bill's currency: the credit is written gross where the bill carries VAT. */
  const credit = (billId, net, day = '2026-07-04') => {
    const taxed = w.store.db.prepare('SELECT gross_minor - net_minor FROM vendor_bill WHERE id = ?').pluck().get(billId) > 0;
    const c = w.must('create_vendor_credit', { correctsBillId: billId, creditDate: day, amountMinor: taxed ? Math.round(net * 1.081) : net, ...(taxed ? { taxCode: 'VST-M' } : {}), idempotencyKey: key() });
    w.must('post_vendor_credit', { vendorCreditId: c.vendorCreditId ?? c.vendorCredit.id, idempotencyKey: key() });
  };
  const rate = (currency, value, asOf) => must(recordExchangeRate(w.ctx, { baseCurrency: currency, rate: value, asOf, source: 'manual', method: 'daily', provenance: 'invented', idempotencyKey: key() }));
  const slice = (from, asOf, id = projectId) => {
    const c = computeComponents(w.ctx, id, { basis: 'cost', statuses: ['approved'], from, asOf });
    return c.expensesMinor + c.purchasesMinor + c.accruedPurchasesMinor + c.goodsMinor;
  };
  const card = (id = projectId, extra = {}) => w.must('costing_project_pl', { projectId: id, ...extra });

  /**
   * The cost of the job, the same on the card, in the list, in the budget and as the sum of its rows.
   * Answers { purchases, off, goods, cost }: what the purchases count, what is taken off them, what the store gave.
   */
  const figures = (id = projectId) => {
    const c = card(id);
    const rows = (component) => w.must('costing_drilldown', { projectId: id, component, limit: 200 });
    const listed = w.must('costing_pl_list', {});
    const row = (listed.projects ?? listed.rows).find((p) => (p.projectId ?? p.id) === id);
    assert.equal(row.costMinor, c.costMinor, 'the list');
    const budget = w.must('project_budget_actual', { projectId: id });
    assert.equal(budget.actualCostMinor ?? budget.actual?.costMinor ?? budget.actualMinor, c.costMinor, `the budget ${JSON.stringify(budget).slice(0, 400)}`);
    let sum = 0;
    for (const component of ['expenses', 'purchases', 'accrued_purchases', ...(goods ? ['goods'] : [])]) {
      const d = rows(component);
      assert.equal(d.rows.reduce((s, r) => s + r.amountMinor, 0), d.totalMinor, component);
      sum += d.totalMinor;
    }
    assert.equal(sum, c.costMinor, 'the rows');
    const goodsRows = goods ? rows('goods').rows : [];
    const of = (kind) => goodsRows.filter((r) => r.sourceKind === kind).reduce((s, r) => s + r.amountMinor, 0);
    const b = c.costBreakdown;
    return { purchases: b.expensesMinor + b.purchasesMinor + b.accruedPurchasesMinor, off: -of('goods_from_purchase') + 0, goods: of('stock_movement'), cost: c.costMinor };
  };
  return { w, key, set, item, itemId, locationId, projectId, project, vendorId, account, stock, take, order, receive, draft, match, post, edit, buy, byHand, goodsLine, link, sendBack, credit, rate, slice, card, figures };
}
