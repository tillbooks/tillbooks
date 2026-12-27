// A17 §10: the open francs of a foreign bill are what account 2000 holds for it, to the Rappen, after any part payment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, addVendor, billInput, accountBalance, seedRate, secondWorkspace } from './support.mjs';
import { postEntry } from '../../dist/core/ledger/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { PAYMENT_INTENTS, recordPayment, reversePayment } from '../../dist/core/payments/index.js';
import { createMigratedVendorBill } from '../../dist/core/purchase/vendorBill.js';
import { exportVendorBills, getVendorBill, listVendorBills, recordExpense, vendorAging, vendorStatement, workspaceBaseOpenMinor, writeOffMigratedVendorBill, correctVendorBillVat, reclassifyVendorBill } from '../../dist/core/purchase/index.js';

function world(rate, laterRate = rate) {
  const t = setup();
  let k = 0;
  const next = () => `k${(k += 1)}`;
  seedRate(t.ctx, { currency: 'EUR', rate, asOf: '2026-07-01' });
  seedRate(t.ctx, { currency: 'EUR', rate: laterRate, asOf: '2026-07-14' });
  assert.equal(settingsSet(t.ctx, { key: 'bills.skonto_part_payment', value: 'pro_rata', idempotencyKey: next() }).ok, true);
  const vendorId = addVendor(t.ctx, 'Seilerei Morgentau GmbH');
  const payAs = (counterpartyId, vendorBillId, amountMinor, skontoMinor = 0) =>
    recordPayment(t.ctx, {
      direction: 'outgoing', counterpartyKind: 'supplier', counterpartyId, date: '2026-07-15', currency: 'EUR', amountMinor, method: 'transfer', bankAccountId: t.acc('1020'),
      allocations: [{ targetKind: 'vendor_bill', targetId: vendorBillId, amountMinor, ...(skontoMinor > 0 ? { skontoMinor } : {}) }], idempotencyKey: next(), intent: PAYMENT_INTENTS.record,
    });
  return {
    ...t,
    book: (amountMinor) => recordExpense(t.ctx, billInput(t, vendorId, { currency: 'EUR', amountMinor, vendorReference: next(), idempotencyKey: next() })).vendorBillId,
    pay: (vendorBillId, amountMinor, skontoMinor = 0) => payAs(vendorId, vendorBillId, amountMinor, skontoMinor),
    payAs,
    undo: (paymentId, date) => reversePayment(t.ctx, { paymentId, date, idempotencyKey: next(), intent: PAYMENT_INTENTS.reverse }),
    open: (id) => getVendorBill(t.ctx, { vendorBillId: id }).vendorBill,
    owed: () => 0 - accountBalance(t.store, t.workspaceId, '2000'),
  };
}

/** Every read that names the open francs says what 2000 holds. */
function agrees(w, id, what) {
  const owed = w.owed();
  assert.equal(w.open(id).baseOpenMinor, owed, `${what}: the bill`);
  const list = listVendorBills(w.ctx, {});
  assert.deepEqual([list.baseTotalOpenMinor, list.reconciliationDifferenceMinor, list.reconciled], [owed, 0, true], `${what}: the list`);
  assert.equal(vendorAging(w.ctx, {}).totalMinor, owed, `${what}: the aging`);
}

/**
 * The bill loses its VAT code after a Skonto. TILL refuses that today (D342), but a book from before holds it, so the
 * entry and its row are written here as that version wrote them.
 */
function codeChanged(w, id) {
  assert.equal(correctVendorBillVat(w.ctx, { vendorBillId: id, taxCode: 'none', idempotencyKey: 'code' }).error, 'old_code_in_use');
  const b = w.store.db.prepare('SELECT * FROM vendor_bill WHERE id = ?').get(id);
  const entry = postEntry(w.ctx, { date: '2026-07-15', source: 'manual', description: 'MWST-Code geändert', idempotencyKey: 'older', lines: [{ account: b.expense_account_id, debit: b.base_tax_minor }, { account: w.acc('1170'), credit: b.base_tax_minor }] });
  assert.equal(entry.ok, true, JSON.stringify(entry));
  w.store.db.prepare(
    `INSERT INTO vendor_bill_correction (id, workspace_id, vendor_bill_id, kind, entry_id, old_expense_account_id, new_expense_account_id, old_tax_code, new_tax_code,
       new_net_minor, new_tax_minor, new_base_net_minor, new_base_tax_minor, actor, at) VALUES ('older', ?, ?, 'vat', ?, ?, ?, ?, 'none', ?, 0, ?, 0, 'studio', ?)`,
  ).run(w.workspaceId, id, entry.entryId, b.expense_account_id, b.expense_account_id, b.tax_code, b.gross_minor, b.base_gross_minor, w.ctx.clock.now());
}

test('three part payments with Skonto: every step equals account 2000, and the last one closes it', () => {
  let roundedApart = 0;
  for (let i = 0; i < 24; i += 1) {
    const w = world(`0.9${100 + i * 31}`, i % 3 === 0 ? `0.9${120 + i * 29}` : undefined);
    const id = w.book(1037 + i * 111);
    const booked = w.open(id).basePayableMinor;
    for (const share of [0.83, 0.6, 0.3]) {
      const open = w.open(id).openMinor;
      const amount = Math.floor(open * share);
      assert.equal(w.pay(id, amount, i % 2 === 0 ? 0 : Math.floor((open - amount) * 0.1)).ok, true);
      agrees(w, id, `bill ${i}`);
      const bill = w.open(id);
      if (bill.baseOpenMinor !== booked - Math.round((booked * bill.paidMinor) / bill.payableMinor)) roundedApart += 1;
    }
    assert.equal(w.pay(id, w.open(id).openMinor).ok, true);
    agrees(w, id, `bill ${i} paid`);
    assert.equal(w.owed(), 0);
  }
  assert.ok(roundedApart > 5, 'the cases do hold bills where one share of the sum is a Rappen beside the bookings');
});

test('a payment taken back later: each day says what 2000 held on it', () => {
  const w = world('0.9411', '0.9811');
  const id = w.book(6575);
  const first = w.pay(id, 4952);
  assert.equal(w.pay(id, 648).ok, true);
  const before = w.owed();
  assert.equal(w.undo(first.paymentId, '2026-07-18').ok, true);
  agrees(w, id, 'after the reversal');
  const then = listVendorBills(w.ctx, { openAsOf: '2026-07-16' });
  assert.deepEqual([then.baseTotalOpenMinor, then.reconciliationDifferenceMinor], [before, 0]);
  assert.equal(workspaceBaseOpenMinor(w.ctx, '2026-07-16'), before);
  const csv = exportVendorBills(w.ctx, { openAsOf: '2026-07-16' }).csv.split('\n');
  const at = csv[0].replace(/^\uFEFF/, '').split(',').indexOf('base_open_minor');
  assert.equal(Number(csv[1].split(',')[at]), before);
});

test('the realised exchange difference is no money on account, and another company sees nothing', () => {
  const w = world('0.9411', '0.9811');
  const id = w.book(6575);
  assert.equal(w.pay(id, 4952).ok, true);
  assert.notEqual(accountBalance(w.store, w.workspaceId, '4906'), 0);
  assert.equal(listVendorBills(w.ctx, {}).onAccountMinor, 0);
  assert.equal(listVendorBills(secondWorkspace(w).ctx, {}).baseTotalOpenMinor, 0);
});

test('a carried-over euro bill, part paid, then written off: nothing of it stays on 2000', () => {
  const w = world('0.9411');
  const books = { netMinor: 6575, taxAmountMinor: 0, grossMinor: 6575, payableMinor: 6575, baseNetMinor: 6188, baseTaxMinor: 0, baseGrossMinor: 6188, basePayableMinor: 6188 };
  const vendorId = addVendor(w.ctx, 'Holzwerk Hinterau', 'v2');
  const made = createMigratedVendorBill(w.ctx, { vendorId, vendorReference: 'ALT-7', billDate: '2026-01-01', currency: 'EUR', taxCode: 'none', expenseAccountId: w.acc('6500'), ...books });
  assert.equal(made.ok, true);
  // The opening entry holds the debt; the migrated bill itself books nothing.
  assert.equal(postEntry(w.ctx, { date: '2026-07-01', source: 'manual', description: 'Eröffnung', idempotencyKey: 'open', lines: [{ account: w.acc('6500'), debit: 6188 }, { account: w.acc('2000'), credit: 6188 }] }).ok, true);
  for (const part of [4952, 648]) assert.equal(w.payAs(vendorId, made.vendorBillId, part).ok, true);
  agrees(w, made.vendorBillId, 'part paid');
  assert.notEqual(w.owed(), 6188 - Math.round((6188 * 5600) / 6575), 'one share of the sum is a Rappen beside it');
  const gone = writeOffMigratedVendorBill(w.ctx, { vendorBillId: made.vendorBillId, offsetAccountId: w.acc('6500'), reason: 'doppelt übernommen', date: '2026-07-15', idempotencyKey: 'wo' });
  assert.equal(gone.ok, true);
  assert.equal(w.owed(), 0);
  assert.equal(listVendorBills(w.ctx, {}).reconciliationDifferenceMinor, 0);
  const owes = (asOf) => vendorStatement(w.ctx, { vendorId, asOf }).balanceByCurrency.EUR ?? 0;
  assert.deepEqual([owes('2026-07-14') !== 0, owes('2026-07-15')], [true, 0], 'the statement speaks euros, not the francs of the entry');
});

test('a new VAT code after a Skonto moves nothing on 2000: the paid bill stays paid, on every day', () => {
  const w = world('0.9500');
  const id = w.book(108100);
  assert.equal(w.pay(id, 105938, 2000).ok, true);
  assert.deepEqual([w.open(id).openMinor, w.owed()], [0, 0]);
  codeChanged(w, id);
  agrees(w, id, 'after the new code');
  assert.equal(workspaceBaseOpenMinor(w.ctx, '2026-07-16'), 0);
});

test('a new VAT code between two payments with Skonto: the closing payment takes exactly what 2000 holds', () => {
  const w = world('0.9411');
  const id = w.book(108100);
  assert.equal(w.pay(id, 50000, 1000).ok, true);
  codeChanged(w, id);
  agrees(w, id, 'between');
  assert.equal(w.pay(id, w.open(id).openMinor - 1000, 1000).ok, true);
  assert.deepEqual([w.open(id).openMinor, w.owed()], [0, 0]);
  agrees(w, id, 'closed');
});

test('a new VAT code before the first Skonto: every payment counts at the new one, and 4906 takes no bill', () => {
  const w = world('0.9411');
  const id = w.book(108100);
  assert.equal(reclassifyVendorBill(w.ctx, { vendorBillId: id, expenseAccountId: w.acc('4906'), idempotencyKey: 'to-4906' }).reason, 'reserved_account');
  assert.equal(correctVendorBillVat(w.ctx, { vendorBillId: id, taxCode: 'VST-M26', idempotencyKey: 'code' }).ok, true);
  assert.equal(w.pay(id, 50000, 2000).ok, true);
  agrees(w, id, 'part paid');
  assert.equal(w.pay(id, w.open(id).openMinor).ok, true);
  assert.deepEqual([w.open(id).openMinor, w.owed()], [0, 0]);
  agrees(w, id, 'closed');
});

test('a reversal dated before its payment counts on its own day', () => {
  const w = world('0.9411');
  const id = w.book(6575);
  const paid = w.pay(id, 4952);
  assert.equal(w.undo(paid.paymentId, '2026-07-12').ok, true);
  assert.equal(workspaceBaseOpenMinor(w.ctx, '2026-07-13'), 6188 + Math.round((6188 * 4952) / 6575));
  agrees(w, id, 'after both');
});
