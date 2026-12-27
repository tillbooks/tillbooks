// D342 point 6 (bills-nobill, A17 US-A17.35): something to pay that no supplier billed: a tax, a deposit, a private
// draw. It owes 2000 against the chosen account without VAT, and the payment run pays it like a bill.
import test from 'node:test';
import assert from 'node:assert/strict';

import { billRow, payablesBalance, secondWorkspace } from './support.mjs';
import { world as bankWorld, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { createAccount } from '../../dist/core/accounts/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createContact } from '../../dist/core/sales/index.js';
import { createBankAccount, createPaymentBatch, generatePain001, markBatchPaid, listPayableOpenItems, setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { bonusVolume } from '../../dist/core/procurement/supplierBonus.js';
import { correctVendorBill, correctVendorBillVat, suggestVendorBillCoding, createVendorBill, getVendorBill, listVendorBills, prevalidateRecordExpense, recordExpense, updateVendorBillDraft, voidVendorBill } from '../../dist/core/purchase/index.js';

let n = 0;
const key = () => `k${(n += 1)}`;
function world(on = true) {
  const t = bankWorld();
  if (on) must(settingsSet(t.ctx, { key: 'creditor_payments.without_bill', value: 'on', idempotencyKey: key() }));
  const vendorId = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Steueramt Lindental', idempotencyKey: key() })).contact.id;
  must(setCreditorBankProfile(t.ctx, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: key() }));
  const account = (number, type) => {
    const found = t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number);
    return found?.id ?? must(createAccount(t.ctx, { number, name: `Konto ${number}`, type, idempotencyKey: key() })).accountId;
  };
  const item = (extra = {}) => ({
    vendorId, withoutBill: true, title: 'Gewinnsteuer 2025', billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: 420000,
    expenseAccountId: account('2208', 'liability'), idempotencyKey: key(), ...extra,
  });
  const legs = (entryId) => t.store.db.prepare('SELECT a.number, l.debit_minor AS debit, l.credit_minor AS credit, l.tax_code AS code FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid').all(entryId);
  const rows = () => t.store.db.prepare('SELECT (SELECT COUNT(*) FROM vendor_bill) AS bills, (SELECT COUNT(*) FROM journal_entry) AS entries').get();
  return { ...t, vendorId, account, item, legs, rows, owed: () => payablesBalance(t.store, t.workspaceId) };
}

test('off (default): refused by the name of the setting, and nothing is written', () => {
  const w = world(false);
  const before = w.rows();
  for (const act of [recordExpense, createVendorBill]) {
    const r = act(w.ctx, w.item());
    assert.deepEqual([r.error, r.setting], ['setting_off', 'creditor_payments.without_bill']);
  }
  assert.equal(prevalidateRecordExpense(w.ctx, w.item()).error, 'setting_off');
  assert.deepEqual(w.rows(), before);
  assert.equal(recordExpense(w.ctx, w.item({ withoutBill: undefined, taxCode: 'none' })).reason, 'not_an_expense_or_asset_account', 'a bill still books cost or an asset');
});

test('a tax owed: 2208 against 2000 without VAT, in the run, paid, and 2000 is even again', () => {
  const w = world();
  const input = w.item({ paymentReferenceKind: 'scor', paymentReference: 'RF18539007547034' });
  const r = must(recordExpense(w.ctx, input));
  assert.deepEqual(w.legs(r.entryId), [
    { number: '2208', debit: 420000, credit: 0, code: null },
    { number: '2000', debit: 0, credit: 420000, code: null },
  ]);
  assert.equal(w.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(r.entryId).description, 'Zahlung ohne Rechnung: Gewinnsteuer 2025');
  assert.deepEqual([r.vendorBill.withoutBill, r.vendorBill.payableMinor, r.vendorBill.taxAmountMinor], [true, 420000, 0]);
  const rows = w.rows();
  assert.equal(must(recordExpense(w.ctx, input)).vendorBillId, r.vendorBillId);
  assert.deepEqual(w.rows(), rows, 'the same key writes no second row');
  assert.equal(must(listPayableOpenItems(w.ctx, {})).items.find((i) => i.billId === r.vendorBillId).blockedBy, null);
  const run = must(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: [r.vendorBillId], executionDate: '2026-07-20', idempotencyKey: key() }));
  must(generatePain001(w.ctx, { batchId: run.batchId, idempotencyKey: key() }));
  must(markBatchPaid(w.ctx, { batchId: run.batchId, confirmation: true, valueDate: '2026-07-22', idempotencyKey: key() }));
  assert.equal(w.owed(), 0);
  assert.equal(getVendorBill(w.ctx, { vendorBillId: r.vendorBillId }).vendorBill.openMinor, 0);
  assert.throws(() => w.store.db.prepare('UPDATE vendor_bill SET without_bill = 0 WHERE id = ?').run(r.vendorBillId), /immutable/);
});

test('a deposit is an asset and a private draw is equity; income and the accounts the engine books are refused', () => {
  const w = world();
  for (const [number, type] of [['1440', 'asset'], ['2850', 'equity'], ['6500', 'expense'], ['2201', 'liability']]) {
    const r = must(recordExpense(w.ctx, w.item({ expenseAccountId: w.account(number, type), title: `Zahlung ${number}` })));
    assert.deepEqual(w.legs(r.entryId).map((l) => l.number), [number, '2000']);
  }
  const before = w.rows();
  for (const number of ['3200', '2000', '1100', '1170', '2200', '1020']) {
    const r = recordExpense(w.ctx, w.item({ expenseAccountId: w.acc(number) }));
    assert.deepEqual([r.ok, r.error], [false, 'needs_account'], number);
  }
  assert.deepEqual(w.rows(), before);
  // An own bank account under a number the engine does not reserve.
  const own = w.account('1025', 'asset');
  must(createBankAccount(w.ctx, { name: 'Zweitkonto', iban: 'CH4389144123456789012', currency: 'CHF', ledgerAccountId: own, idempotencyKey: key() }));
  assert.equal(recordExpense(w.ctx, w.item({ expenseAccountId: own })).error, 'needs_account');
});

test('it carries nothing a bill would: no VAT code, lines, printed totals, retention or project, and it needs its purpose', () => {
  const w = world();
  const before = w.rows();
  const bad = { taxCode: 'VST-M', taxAmountMinor: 5, lines: [{ accountId: w.acc('6500'), amountMinor: 1 }], printedTotals: { grossMinor: 420000 }, retentionMinor: 100, projectId: 'project_1', title: ' ' };
  for (const [field, value] of Object.entries(bad)) {
    const r = recordExpense(w.ctx, w.item({ [field]: value }));
    assert.deepEqual([r.error, r.field], ['invalid_input', field], JSON.stringify(r));
  }
  assert.deepEqual(w.rows(), before);
});

test('drafted, changed, corrected and voided it stays what it is; the paper a bill needs is not asked for', () => {
  const w = world();
  must(settingsSet(w.ctx, { key: 'bills.required_on_post', value: 'receipt,vendor_reference,due_date', idempotencyKey: key() }));
  must(settingsSet(w.ctx, { key: 'bills.correct_booked', value: 'today', idempotencyKey: key() }));
  const draft = must(createVendorBill(w.ctx, w.item())).vendorBillId;
  assert.equal(updateVendorBillDraft(w.ctx, { vendorBillId: draft, withoutBill: false, idempotencyKey: key() }).error, 'invalid_input');
  for (const kept of [{ retentionMinor: 100 }, { retentionRateBp: 500 }]) {
    assert.equal(updateVendorBillDraft(w.ctx, { vendorBillId: draft, ...kept, idempotencyKey: key() }).reason, 'a retention needs a bill');
  }
  const edited = must(updateVendorBillDraft(w.ctx, { vendorBillId: draft, amountMinor: 430000, idempotencyKey: key() }));
  assert.deepEqual([edited.vendorBill.withoutBill, edited.vendorBill.payableMinor], [true, 430000]);
  const id = must(recordExpense(w.ctx, w.item())).vendorBillId;
  const copy = must(correctVendorBill(w.ctx, { vendorBillId: id, idempotencyKey: key() }));
  assert.deepEqual([copy.vendorBill.withoutBill, copy.vendorBill.status, w.owed()], [true, 'draft', 0]);
  const other = must(recordExpense(w.ctx, w.item({ title: 'Mietkaution' }))).vendorBillId;
  must(voidVendorBill(w.ctx, { vendorBillId: other, idempotencyKey: key() }));
  assert.equal(w.owed(), 0);
});

test('no Vorsteuer without a bill, by no later door, and it teaches the next bill nothing', () => {
  const w = world();
  const id = must(recordExpense(w.ctx, w.item())).vendorBillId;
  const before = w.rows();
  for (const taxCode of ['VST-M', 'VST-I', 'IMPORT']) {
    const r = correctVendorBillVat(w.ctx, { vendorBillId: id, taxCode, idempotencyKey: key() });
    assert.deepEqual([r.error, r.reason], ['unsupported', 'without_bill'], JSON.stringify(r));
  }
  assert.deepEqual(w.rows(), before);
  assert.equal(must(suggestVendorBillCoding(w.ctx, { vendorId: w.item().vendorId })).suggestion, null);
});

test('in euro it books at the rate of its day, and another company reaches nothing', () => {
  const w = world();
  assert.equal(recordExpense(w.ctx, w.item({ currency: 'EUR' })).error, 'needs_fx_rate');
  const r = must(recordExpense(w.ctx, w.item({ currency: 'EUR', fxRate: '0.95' })));
  assert.equal(billRow(w.store, w.workspaceId, r.vendorBillId).base_payable_minor, 399000);
  const foreign = secondWorkspace(w).ctx;
  must(settingsSet(foreign, { key: 'creditor_payments.without_bill', value: 'on', idempotencyKey: key() }));
  assert.equal(recordExpense(foreign, w.item()).error, 'needs_vendor');
  assert.equal(must(listVendorBills(foreign, {})).bills.length, 0);
});

test('what was paid without a bill is no purchase: it counts in no yearly bonus', () => {
  const w = world();
  const volume = () => bonusVolume(w.ctx, { supplier_contact_id: w.vendorId, year: 2026 }).reduce((n, r) => n + r.volume, 0);
  must(recordExpense(w.ctx, w.item()));
  assert.equal(volume(), 0);
  must(recordExpense(w.ctx, w.item({ withoutBill: undefined, taxCode: 'none', vendorReference: 'R-9', expenseAccountId: w.acc('6500') })));
  assert.equal(volume(), 420000);
});
