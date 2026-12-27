// @ts-nocheck
/**
 * D237 / A47 (area 07 Kreditoren und Zahlungen): the Anzahlung to a supplier, row kr-cr-prepay. Money path: the
 * Anzahlung books 1190 against the bank and names its supplier; the set-off books 2000 against 1190 and lowers the
 * bill's open amount (the Vorsteuer is not booked again); a refund books the bank against 1190; after any sequence
 * 1190 equals the open Anzahlungen and 2000 the open list; a reversed set-off reopens both; idempotent on rows.
 * Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, billCounts, accountBalance, secondWorkspace } from './support.mjs';
import {
  recordExpense,
  listVendorBills,
  getVendorBill,
  createSupplierPrepayment,
  applySupplierPrepayment,
  refundSupplierPrepayment,
  voidSupplierPrepayment,
  listSupplierPrepayments,
} from '../../dist/core/purchase/index.js';
import { openPrepaymentsOfVendors } from '../../dist/core/purchase/supplierPrepayment.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';

// The shipped KMU chart has no account for prepayments made (A39 D178 point 1): the book adds 1190 first.
const world = ({ with1190 = true } = {}) => {
  const t = setup();
  if (with1190) {
    const a = createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'acc-1190' });
    assert.equal(a.ok, true, JSON.stringify(a));
  }
  const vendor = addVendor(t.ctx, 'Synthetica Maschinen AG', 'v-pre');
  return { t, vendor };
};

test('kr-cr-prepay: without a 1190 in the chart the Anzahlung is refused needs_anzahlung_account, nothing booked', () => {
  const { t, vendor } = world({ with1190: false });
  const entries = billCounts(t.store, t.workspaceId).entries;
  const res = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 100, date: '2026-06-20', bankAccountId: t.acc('1020'), idempotencyKey: 'no-1190' });
  assert.equal(res.error, 'needs_anzahlung_account');
  assert.equal(billCounts(t.store, t.workspaceId).entries, entries);
});

const tied = (t) => {
  const list = listVendorBills(t.ctx, {});
  assert.equal(list.reconciled, true, `2000 and the open list drifted by ${list.reconciliationDifferenceMinor}`);
  const pre = listSupplierPrepayments(t.ctx, {});
  assert.equal(accountBalance(t.store, t.workspaceId, '1190'), pre.openMinor, '1190 holds exactly the open Anzahlungen');
};

test('kr-cr-prepay: an Anzahlung books 1190 against the bank and is set off against the bill; idempotent on rows; 2000 and 1190 tie', () => {
  const { t, vendor } = world();
  const bank0 = accountBalance(t.store, t.workspaceId, '1020');
  const input = { vendorId: vendor, amountMinor: 50000, date: '2026-06-20', bankAccountId: t.acc('1020'), text: 'Anzahlung Fräse', idempotencyKey: 'pre-1' };
  const pre = createSupplierPrepayment(t.ctx, input);
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.equal(accountBalance(t.store, t.workspaceId, '1190'), 50000);
  assert.equal(accountBalance(t.store, t.workspaceId, '1020'), bank0 - 50000);
  const counts = billCounts(t.store, t.workspaceId);
  assert.deepEqual(createSupplierPrepayment(t.ctx, input), pre);
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts, 'a replay writes no row');
  tied(t);

  const bill = recordExpense(t.ctx, billInput(t, vendor, { idempotencyKey: 'pre-bill' }));
  const vst = accountBalance(t.store, t.workspaceId, '1170');
  const applied = applySupplierPrepayment(t.ctx, { supplierPrepaymentId: pre.supplierPrepaymentId, vendorBillId: bill.vendorBillId, amountMinor: 50000, date: '2026-07-05', idempotencyKey: 'pre-a' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(accountBalance(t.store, t.workspaceId, '1190'), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), vst, 'the Vorsteuer is claimed on the bill, never again on the Anzahlung');
  const read = getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill;
  assert.equal(read.openMinor, 108100 - 50000);
  assert.equal(read.settlementStatus, 'partly_paid');
  tied(t);

  // The way back: reversing the set-off entry reopens the bill and the Anzahlung together.
  assert.equal(reverseEntry(t.ctx, { entryId: applied.entryId, idempotencyKey: 'pre-rev' }).ok, true);
  assert.equal(getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill.openMinor, 108100);
  tied(t);
});

test('kr-cr-prepay: a refund clears 1190; above the open amount, another supplier, a non-vendor and a void of a set-off one are refused; §H-TENANT', () => {
  const { t, vendor } = world();
  const pre = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 30000, date: '2026-06-20', bankAccountId: t.acc('1020'), idempotencyKey: 'r-1' });
  const other = addVendor(t.ctx, 'Andere AG', 'v-oth');
  const otherBill = recordExpense(t.ctx, billInput(t, other, { idempotencyKey: 'r-ob' }));
  assert.equal(applySupplierPrepayment(t.ctx, { supplierPrepaymentId: pre.supplierPrepaymentId, vendorBillId: otherBill.vendorBillId, amountMinor: 100, idempotencyKey: 'r-x' }).error, 'invalid_input');
  assert.equal(refundSupplierPrepayment(t.ctx, { supplierPrepaymentId: pre.supplierPrepaymentId, amountMinor: 30001, bankAccountId: t.acc('1020'), date: '2026-06-25', idempotencyKey: 'r-y' }).error, 'invalid_input');
  const customer = addVendor(t.ctx, 'Kunde AG', 'c-1', 'customer');
  assert.equal(createSupplierPrepayment(t.ctx, { vendorId: customer, amountMinor: 100, date: '2026-06-20', bankAccountId: t.acc('1020'), idempotencyKey: 'r-z' }).error, 'needs_vendor');

  const part = refundSupplierPrepayment(t.ctx, { supplierPrepaymentId: pre.supplierPrepaymentId, amountMinor: 10000, bankAccountId: t.acc('1020'), date: '2026-06-25', idempotencyKey: 'r-2' });
  assert.equal(part.ok, true, JSON.stringify(part));
  assert.equal(accountBalance(t.store, t.workspaceId, '1190'), 20000);
  tied(t);
  assert.equal(voidSupplierPrepayment(t.ctx, { supplierPrepaymentId: pre.supplierPrepaymentId, idempotencyKey: 'r-v' }).error, 'already_settled');
  const raw = reverseEntry(t.ctx, { entryId: pre.entryId, idempotencyKey: 'r-raw' });
  assert.equal(raw.error, 'owned_by');

  const ws2 = secondWorkspace(t);
  assert.equal(listSupplierPrepayments(ws2.ctx, {}).total, 0);
  assert.equal(voidSupplierPrepayment(ws2.ctx, { supplierPrepaymentId: pre.supplierPrepaymentId, idempotencyKey: 'r-w' }).error, 'not_found');

  const clean = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 5000, date: '2026-06-21', bankAccountId: t.acc('1020'), idempotencyKey: 'r-3' });
  assert.equal(voidSupplierPrepayment(t.ctx, { supplierPrepaymentId: clean.supplierPrepaymentId, date: '2026-06-22', idempotencyKey: 'r-4' }).ok, true);
  tied(t);
});

test('the open total and the list hold every Anzahlung, past a thousand of them, and equal account 1190; the payment run sees the oldest open one', () => {
  const { t, vendor } = world();
  const old = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 70_000, date: '2026-01-05', bankAccountId: t.acc('1020'), idempotencyKey: 'old' });
  assert.equal(old.ok, true, JSON.stringify(old));
  for (let i = 0; i < 1000; i += 1) {
    const r = createSupplierPrepayment(t.ctx, { vendorId: vendor, amountMinor: 100, date: '2026-06-20', bankAccountId: t.acc('1020'), idempotencyKey: `n-${i}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const all = listSupplierPrepayments(t.ctx, {});
  assert.deepEqual([all.prepayments.length, all.total, all.openMinor], [1001, 1001, 170_000]);
  assert.equal(all.openMinor, accountBalance(t.store, t.workspaceId, '1190'));
  assert.ok(openPrepaymentsOfVendors(t.ctx, [vendor]).some((p) => p.prepaymentId === old.supplierPrepaymentId), 'the oldest open one is offered to the payment run');
});
