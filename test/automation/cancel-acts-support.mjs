// @ts-nocheck
/**
 * Acts that take something booked back, each with a small book in which there is something to take back. Read by the rule suite
 * (`rule-cancel-posted-all.test.mjs`) and by the suite of the right (`test/access/right-to-cancel-bookings.test.mjs`).
 *
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented.
 */
import assert from 'node:assert/strict';

import { call, workspace } from './support.mjs';

export function book() {
  const w = workspace('cpa');
  let n = 0;
  const must = (verb, input = {}, actor = 'studio') => {
    const r = call({ ...w.deps, actor }, verb, { workspaceId: w.workspaceId, idempotencyKey: `cpa-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  const count = (sql, ...args) => w.deps.store.db.prepare(sql).pluck().get(w.workspaceId, ...args);
  const set = (key, value) => must('settings_set', { key, value, reason: 'Testfall' });
  return { ...w, must, count, set };
}
const itemWithStock = (b) => {
  const itemId = b.must('create_item', { name: 'Kupferrohr Erfunden', stockType: 'stocked', defaultUnitPriceMinor: 1000, currency: 'CHF' }).item.id;
  const locationId = b.must('stock_location_upsert', { name: 'Haupt', code: 'H' }).location.id;
  b.must('stock_move', { itemId, locationId, qty: 11, reason: 'receipt', unitCostRappen: 50 });
  return { itemId, locationId };
};
const asset = (b, more = {}) => {
  const category = b.must('asset_category_create', {
    code: 'FZ', name: 'Fahrzeuge', depreciationMethod: 'straight_line', usefulLifeMonths: 60,
    glAssetAccountId: b.accId('1500'), glAccumDeprAccountId: b.accId('1510'), glDeprExpenseAccountId: b.accId('6800'),
  }).category;
  const id = b.must('asset_create', { categoryId: category.id, name: 'Lieferwagen', acquisitionDate: '2026-01-01', acquisitionCostRappen: 6_000_000, ...more }).asset.id;
  b.must('asset_acquire', { assetId: id, date: '2026-01-01', acquisitionCostRappen: 6_000_000, creditAccountId: b.accId('1020') });
  return id;
};

/** A payment run that set a credit of the supplier off (or, without `credit`, set nothing off). */
export function paymentRun(b, { vendorBillId = false, credit = true }) {
  const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH' }).contact.id;
  b.must('set_creditor_bank_profile', { vendorId, iban: 'CH9300762011623852957' });
  const { bankAccountId } = b.must('create_bank_account', { name: 'Konto', iban: 'CH5604835012345678009', currency: 'CHF', ledgerAccountId: b.accId('1020') });
  const bill = b.must('create_vendor_bill', { vendorId, billDate: '2026-03-05', amountMinor: 50000, amountIsGross: false, taxCode: 'none', expenseAccountId: b.accId('6500') }).vendorBillId;
  b.must('post_vendor_bill', { vendorBillId: bill });
  if (credit) {
    const { vendorCreditId } = b.must('create_vendor_credit', { creditDate: '2026-03-06', amountMinor: 10000, correctsBillId: bill });
    b.must('post_vendor_credit', { vendorCreditId });
  }
  const { batchId } = b.must('create_payment_batch', { bankAccountId, items: [{ vendorBillId: bill }], executionDate: b.deps.clock.now().slice(0, 10) });
  assert.equal(b.count('SELECT COUNT(*) FROM vendor_credit_application WHERE workspace_id = ?'), credit ? 1 : 0);
  return {
    input: { batchId, ...(vendorBillId ? { vendorBillId: bill } : {}) },
    undone: () => b.count('SELECT COUNT(*) FROM vendor_credit_application_release WHERE workspace_id = ?'),
    discarded: () => b.count("SELECT COUNT(*) FROM payment_batch WHERE workspace_id = ? AND status = 'discarded'"),
  };
}

/** Each act: what it takes back, and how often that is taken back on the rows. */
export const ACTS = {
  reverse_entry: (b) => {
    const { entryId } = b.must('post_entry', { date: '2026-03-03', source: 'manual', description: 'Spesen', lines: [{ account: b.accId('6500'), debit: 500 }, { account: b.accId('1020'), credit: 500 }] });
    return { input: { entryId }, undone: () => b.count('SELECT COUNT(*) FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?', entryId) };
  },
  release_vendor_credit_application: (b) => {
    const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH' }).contact.id;
    const { vendorBillId } = b.must('create_vendor_bill', { vendorId, billDate: '2026-03-05', amountMinor: 50000, amountIsGross: false, taxCode: 'none', expenseAccountId: b.accId('6500') });
    b.must('post_vendor_bill', { vendorBillId });
    const { vendorCreditId } = b.must('create_vendor_credit', { creditDate: '2026-03-10', amountMinor: 10000, correctsBillId: vendorBillId });
    b.must('post_vendor_credit', { vendorCreditId });
    b.must('apply_vendor_credit', { vendorCreditId, applications: [{ vendorBillId, amountMinor: 10000 }], date: '2026-03-11' });
    const applicationId = b.count('SELECT id FROM vendor_credit_application WHERE workspace_id = ?');
    return { input: { applicationId }, undone: () => b.count('SELECT COUNT(*) FROM vendor_credit_application_release WHERE workspace_id = ?') };
  },
  release_supplier_prepayment_application: (b) => {
    const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH' }).contact.id;
    if (b.count("SELECT COUNT(*) FROM account WHERE workspace_id = ? AND number = '1190'") === 0) b.must('create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset' });
    const { vendorBillId } = b.must('create_vendor_bill', { vendorId, billDate: '2026-03-05', amountMinor: 50000, amountIsGross: false, taxCode: 'none', expenseAccountId: b.accId('6500') });
    b.must('post_vendor_bill', { vendorBillId });
    const { supplierPrepaymentId } = b.must('create_supplier_prepayment', { vendorId, amountMinor: 10000, date: '2026-03-06', bankAccountId: b.accId('1020') });
    const { applicationId } = b.must('apply_supplier_prepayment', { supplierPrepaymentId, vendorBillId, amountMinor: 10000, date: '2026-03-07' });
    return { input: { applicationId }, undone: () => b.count('SELECT COUNT(*) FROM supplier_prepayment_application_release WHERE workspace_id = ?') };
  },
  release_supplier_prepayment_use: (b) => {
    const vendorId = b.must('create_contact', { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH' }).contact.id;
    if (b.count("SELECT COUNT(*) FROM account WHERE workspace_id = ? AND number = '1190'") === 0) b.must('create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset' });
    const { supplierPrepaymentId } = b.must('create_supplier_prepayment', { vendorId, amountMinor: 10000, date: '2026-03-06', bankAccountId: b.accId('1020') });
    b.must('refund_supplier_prepayment', { supplierPrepaymentId, amountMinor: 10000, date: '2026-03-07', bankAccountId: b.accId('1020') });
    const useId = b.count('SELECT id FROM supplier_prepayment_refund WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1');
    return { input: { useId }, undone: () => b.count('SELECT COUNT(*) FROM supplier_prepayment_release WHERE workspace_id = ?') };
  },
  discard_payment_batch: (b) => paymentRun(b, {}),
  remove_payment_batch_item: (b) => paymentRun(b, { vendorBillId: true }),
  delivery_note_reverse: (b) => {
    const contactId = b.must('create_contact', { partyRole: 'customer', name: 'Beispiel Kunde AG' }).contact.id;
    const { itemId, locationId } = itemWithStock(b);
    const salesOrderId = b.must('sales_order_create', { contactId, lines: [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'none' }] }).salesOrder.id;
    b.must('sales_order_confirm', { salesOrderId });
    const deliveryNoteId = b.must('delivery_note_create', { salesOrderId, locationId }).deliveryNote.id;
    b.must('delivery_note_issue', { deliveryNoteId });
    return { input: { deliveryNoteId, reason: 'Falsch geliefert' }, undone: () => b.count("SELECT COUNT(*) FROM delivery_note WHERE workspace_id = ? AND status = 'reversed'") };
  },
  inventory_adjust_reverse: (b) => {
    const { itemId, locationId } = itemWithStock(b);
    const reasonCodeId = b.count("SELECT id FROM inventory_reason_code WHERE workspace_id = ? AND requires_note = 0 AND is_active = 1 LIMIT 1") ?? b.must('inventory_reason_create', { code: 'SCHWUND', name: 'Schwund', category: 'shrinkage' }).reason.id;
    b.must('inventory_adjust', { itemId, locationId, qtyDelta: -1, reasonCodeId });
    const adjustmentId = b.count('SELECT id FROM inventory_adjustment WHERE workspace_id = ?');
    return { input: { adjustmentId, reasonCodeId }, undone: () => b.count('SELECT COUNT(*) FROM inventory_adjustment WHERE workspace_id = ? AND reverses_adjustment_id IS NOT NULL') };
  },
  asset_depreciation_run_reverse: (b) => {
    const assetIds = [asset(b)];
    const runId = b.must('asset_depreciation_run_create', { period: '2026-02', assetIds }).run.id;
    b.must('asset_depreciation_run_post', { runId });
    return { input: { runId }, undone: () => b.count("SELECT COUNT(*) FROM asset_depreciation_run WHERE workspace_id = ? AND status = 'reversed'") };
  },
  asset_private_share_reverse: (b) => {
    b.set('assets.private_use', true);
    asset(b, { privateShareBp: 90 });
    b.must('asset_private_share_post', { period: '2026-02' });
    const postId = b.count('SELECT id FROM asset_private_share_post WHERE workspace_id = ?');
    return { input: { postId, reason: 'Falsch' }, undone: () => b.count('SELECT COUNT(*) FROM asset_private_share_reversal WHERE workspace_id = ?') };
  },
  stock_repeat_book: (b) => {
    b.set('stock.repeats', 'on');
    const { itemId, locationId } = itemWithStock(b);
    const on = b.deps.clock.now().slice(0, 10);
    const repeatId = b.must('stock_repeat_save', { name: 'Rohre fürs Lager', kind: 'issue', locationId, unit: 'week', startOn: on, lines: [{ itemId, qty: 4 }] }).repeat.id;
    b.must('stock_repeat_book', { repeatId, on });
    return { input: { repeatId, on, takeBack: true }, undone: () => b.count("SELECT COUNT(*) FROM stock_movement WHERE workspace_id = ? AND ref_kind = 'stock_repeat_day' AND qty > 0") };
  },
  stock_request_send: (b) => {
    b.set('stock.requests', 'on');
    const { itemId, locationId } = itemWithStock(b);
    const shop = b.must('stock_location_upsert', { name: 'Filiale', code: 'F' }).location.id;
    const requestId = b.must('stock_request_save', { toLocationId: shop, fromLocationId: locationId, lines: [{ itemId, qty: 4 }] }).request.id;
    b.must('stock_request_send', { requestId });
    return { input: { requestId, takeBack: true }, undone: () => b.count("SELECT COUNT(*) FROM stock_movement WHERE workspace_id = ? AND movement_type = 'transfer_out' AND location_id = ?", shop) };
  },
};
