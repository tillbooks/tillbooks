// @ts-nocheck
/**
 * D237 / A49 (area 07 Kreditoren und Zahlungen): the supplier credit note, rows kr-cr-credit, kr-cr-apply and
 * kr-cr-refund. Money path: a bill plus its full credit nets the Vorsteuer to zero in the trace; after every step
 * (post, set-off, refund, void) account 2000 equals the open list less the open credits; each write is idempotent
 * on rows; a credit cannot be paid by a run. Values asserted, not keys. Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, billCounts, accountBalance, secondWorkspace } from './support.mjs';
import {
  recordExpense,
  listVendorBills,
  getVendorBill,
  createVendorCredit,
  postVendorCredit,
  applyVendorCredit,
  refundVendorCredit,
  voidVendorCredit,
  listVendorCredits,
  getVendorCredit,
} from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';

const world = () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Holz AG', 'v-cr');
  const bill = recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'SH-1', idempotencyKey: 'cr-bill' }));
  assert.equal(bill.ok, true, JSON.stringify(bill));
  return { t, vendor, bill };
};

const tied = (t) => {
  const list = listVendorBills(t.ctx, {});
  assert.equal(list.reconciled, true, `2000 and the open list drifted by ${list.reconciliationDifferenceMinor}`);
};

const credit = (t, over = {}) => {
  const c = createVendorCredit(t.ctx, { creditDate: '2026-07-10', amountMinor: 21620, idempotencyKey: 'cr-1', ...over });
  assert.equal(c.ok, true, JSON.stringify(c));
  const p = postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: `${over.idempotencyKey ?? 'cr-1'}-post` });
  assert.equal(p.ok, true, JSON.stringify(p));
  return { ...c, entryId: p.entryId };
};

test('kr-cr-credit: a credit naming its bill takes the bill\'s code and account and books the mirror; 2000 ties', () => {
  const { t, bill } = world();
  const vst0 = accountBalance(t.store, t.workspaceId, '1170');
  const c = credit(t, { correctsBillId: bill.vendorBillId });
  // 216.20 gross at 8.1 %: net 200.00, Vorsteuer 16.20.
  const legs = t.store.db
    .prepare('SELECT a.number, l.debit_minor AS d, l.credit_minor AS c, l.tax_code, l.tax_base_minor AS b, l.tax_amount_minor AS x FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number')
    .all(c.entryId);
  assert.deepEqual(legs.map((l) => [l.number, l.d, l.c]), [['1170', 0, 1620], ['2000', 21620, 0], ['6500', 0, 20000]]);
  const tagged = legs.find((l) => l.tax_code !== null);
  assert.deepEqual([tagged.tax_code, tagged.b, tagged.x], ['VST-M', -20000, -1620]);
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), vst0 - 1620);
  assert.equal(getVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId }).vendorCredit.openMinor, 21620);
  tied(t);
});

test('kr-cr-credit: a full credit nets the Vorsteuer of its bill to zero in the trace; refusals name the cause', () => {
  const { t, vendor, bill } = world();
  const c = credit(t, { correctsBillId: bill.vendorBillId, amountMinor: 108100, idempotencyKey: 'full' });
  const trace = t.store.db
    .prepare('SELECT SUM(tax_base_minor) AS b, SUM(tax_amount_minor) AS x FROM journal_line WHERE entry_id IN (?, ?) AND tax_code IS NOT NULL')
    .get(bill.entryId, c.entryId);
  assert.deepEqual([trace.b, trace.x], [0, 0]);

  assert.equal(createVendorCredit(t.ctx, { correctsBillId: bill.vendorBillId, creditDate: '2026-07-10', amountMinor: 108101, idempotencyKey: 'x1' }).error, 'invalid_input');
  assert.equal(createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2026-07-10', amountMinor: 500, expenseAccountId: t.acc('6500'), idempotencyKey: 'x2' }).error, 'needs_tax_code');
  assert.equal(createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2026-07-10', amountMinor: 500, taxCode: 'UST81', expenseAccountId: t.acc('6500'), idempotencyKey: 'x3' }).error, 'needs_input_tax_code');
  assert.equal(createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2026-07-10', amountMinor: 500, taxCode: 'none', expenseAccountId: t.acc('6500'), currency: 'EUR', idempotencyKey: 'x4' }).error, 'unsupported');
});

test('kr-cr-apply: a credit set off against a bill lowers both open amounts with no entry; a run then pays only the rest; idempotent on rows', () => {
  const { t, bill } = world();
  const c = credit(t, { correctsBillId: bill.vendorBillId });
  const counts0 = billCounts(t.store, t.workspaceId);
  const input = { vendorCreditId: c.vendorCreditId, applications: [{ vendorBillId: bill.vendorBillId, amountMinor: 21620 }], date: '2026-07-11', idempotencyKey: 'ap-1' };
  const applied = applyVendorCredit(t.ctx, input);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const after = billCounts(t.store, t.workspaceId);
  assert.equal(after.entries, counts0.entries, 'a set-off books nothing');
  assert.deepEqual(applyVendorCredit(t.ctx, input), applied);
  assert.deepEqual(billCounts(t.store, t.workspaceId), after, 'a replay writes no row');

  const read = getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill;
  assert.equal(read.openMinor, 108100 - 21620);
  assert.equal(read.settlementStatus, 'partly_paid');
  assert.equal(getVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId }).vendorCredit.openMinor, 0);
  tied(t);

  // The rest is what a payment may settle: the full gross is now an over-allocation.
  const over = recordPayment(t.ctx, {
    direction: 'outgoing', date: '2026-07-12', amountMinor: 108100, bankAccountId: t.bankId,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 108100 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'ap-over',
  });
  assert.equal(over.ok, false);
  const rest = recordPayment(t.ctx, {
    direction: 'outgoing', date: '2026-07-12', amountMinor: 86480, bankAccountId: t.bankId,
    allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 86480 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'ap-rest',
  });
  assert.equal(rest.ok, true, JSON.stringify(rest));
  assert.equal(getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill.settlementStatus, 'paid');
  assert.equal(payablesBalance(t.store, t.workspaceId), 0, '2000 clears: bill, credit and payment');
  tied(t);
});

test('kr-cr-apply: another supplier, more than open and a second set-off are refused; the void releases the set-off and the bill reopens', () => {
  const { t, bill } = world();
  const other = addVendor(t.ctx, 'Anderer Lieferant AG', 'v-other');
  const otherBill = recordExpense(t.ctx, billInput(t, other, { idempotencyKey: 'cr-other' }));
  const c = credit(t, { correctsBillId: bill.vendorBillId });
  const apply = (apps, key) => applyVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, applications: apps, date: '2026-07-11', idempotencyKey: key });
  assert.equal(apply([{ vendorBillId: otherBill.vendorBillId, amountMinor: 100 }], 'a1').reason, 'another supplier\'s bill');
  assert.equal(apply([{ vendorBillId: bill.vendorBillId, amountMinor: 21621 }], 'a2').error, 'invalid_input');
  assert.equal(apply([{ vendorBillId: bill.vendorBillId, amountMinor: 21620 }], 'a3').ok, true);
  assert.equal(apply([{ vendorBillId: bill.vendorBillId, amountMinor: 1 }], 'a4').error, 'invalid_input');

  const voided = voidVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, date: '2026-07-13', idempotencyKey: 'v1' });
  assert.equal(voided.ok, true, JSON.stringify(voided));
  assert.equal(getVendorBill(t.ctx, { vendorBillId: bill.vendorBillId }).vendorBill.openMinor, 108100, 'the bill reopens in full');
  assert.equal(accountBalance(t.store, t.workspaceId, '1170'), 8100 + 8100, 'both bills\' Vorsteuer, the credit reversed');
  tied(t);
  const raw = reverseEntry(t.ctx, { entryId: c.entryId, idempotencyKey: 'raw' });
  assert.equal(raw.error, 'owned_by', 'a credit\'s posting is reversed only by its void');
});

test('kr-cr-refund: the supplier pays the credit back to the bank; a part keeps the rest open; a reversed refund reopens it; §H-TENANT', () => {
  const { t, bill } = world();
  const c = credit(t, { correctsBillId: bill.vendorBillId });
  const bank0 = accountBalance(t.store, t.workspaceId, '1020');
  const part = refundVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, amountMinor: 10000, bankAccountId: t.acc('1020'), date: '2026-07-12', idempotencyKey: 'rf-1' });
  assert.equal(part.ok, true, JSON.stringify(part));
  assert.equal(accountBalance(t.store, t.workspaceId, '1020'), bank0 + 10000);
  assert.equal(getVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId }).vendorCredit.openMinor, 11620);
  tied(t);
  assert.equal(refundVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, amountMinor: 11621, bankAccountId: t.acc('1020'), date: '2026-07-12', idempotencyKey: 'rf-2' }).error, 'invalid_input');
  assert.equal(voidVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'rf-v' }).error, 'already_refunded');

  assert.equal(reverseEntry(t.ctx, { entryId: part.entryId, idempotencyKey: 'rf-rev' }).ok, true);
  assert.equal(getVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId }).vendorCredit.openMinor, 21620, 'a reversed refund reopens the credit');
  tied(t);

  const other = secondWorkspace(t);
  assert.equal(getVendorCredit(other.ctx, { vendorCreditId: c.vendorCreditId }).error, 'not_found');
  assert.equal(listVendorCredits(other.ctx, {}).credits.length, 0);
  assert.equal(applyVendorCredit(other.ctx, { vendorCreditId: c.vendorCreditId, applications: [{ vendorBillId: bill.vendorBillId, amountMinor: 1 }], idempotencyKey: 'x' }).error, 'not_found');
});
