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
  reclassifyVendorBill,
} from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { settingsSet as setSetting } from '../../dist/core/settings/settings.js';
import { createCostCenter } from '../../dist/core/accounts/costCenters.js';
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
  assert.equal(createVendorCredit(t.ctx, { vendorId: vendor, creditDate: '2026-07-10', amountMinor: 500, taxCode: 'none', expenseAccountId: t.acc('6500'), currency: 'EUR', idempotencyKey: 'x4' }).error, 'needs_fx_rate');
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

test('US-D00.14a: a credit on a bill with several accounts asks which one it reduces; a named one is credited; after a reclassification it is one again', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Holz AG', 'v-two');
  const two = (key) =>
    recordExpense(t.ctx, {
      vendorId: vendor, billDate: '2026-07-01', vendorReference: key, idempotencyKey: key,
      lines: [{ text: 'Leim', amountMinor: 108100, taxCode: 'VST-M', accountId: t.acc('6500') }, { text: 'Zuschnitt', amountMinor: 54050, taxCode: 'VST-M', accountId: t.acc('4400') }],
    }).vendorBillId;
  const bill = two('two');
  const ask = { correctsBillId: bill, creditDate: '2026-07-10', amountMinor: 54050, idempotencyKey: 'k' };
  const before = billCounts(t.store, t.workspaceId);
  const refused = createVendorCredit(t.ctx, ask);
  assert.deepEqual([refused.error, refused.field, refused.reason], ['needs_account', 'expenseAccountId', 'several_accounts']);
  // In the order of the account numbers (`tieOrder.ts`, 26.12.2026), no longer of the bill's lines: a book does not keep
  // the place of a line through every restore, and the company and its copy must name the accounts in one order.
  assert.deepEqual(refused.accounts, [{ accountId: t.acc('4400'), number: '4400', netMinor: 50000 }, { accountId: t.acc('6500'), number: '6500', netMinor: 100000 }]);
  assert.deepEqual(billCounts(t.store, t.workspaceId), before);
  assert.equal(listVendorCredits(t.ctx, {}).credits.length, 0);
  // Named (the same key: the refusal kept nothing): that account, and only it, is reduced.
  credit(t, { ...ask, expenseAccountId: t.acc('4400') });
  assert.deepEqual(['6500', '4400', '1170'].map((n) => accountBalance(t.store, t.workspaceId, n)), [100000, 0, 8100]);
  tied(t);
  // `bills.credit_account = 4900` names the account itself, as before.
  setSetting(t.ctx, { key: 'bills.credit_account', value: '4900', idempotencyKey: 's1' });
  assert.equal(createVendorCredit(t.ctx, { ...ask, amountMinor: 100, idempotencyKey: 'k4900' }).vendorCredit.expenseAccountId, t.acc('4900'));
  setSetting(t.ctx, { key: 'bills.credit_account', value: 'original_account', idempotencyKey: 's2' });
  // Moved to one account since: nothing to ask.
  const moved = two('moved');
  assert.equal(reclassifyVendorBill(t.ctx, { vendorBillId: moved, expenseAccountId: t.acc('6000'), reason: 'falsches Konto', idempotencyKey: 'rc' }).ok, true);
  assert.equal(createVendorCredit(t.ctx, { ...ask, correctsBillId: moved, idempotencyKey: 'k2' }).vendorCredit.expenseAccountId, t.acc('6000'));
  // An account whose lines cancel out carries none of the cost: it is no choice.
  const centre = (code) => createCostCenter(t.ctx, { code, name: code, idempotencyKey: `cc-${code}` }).costCenterId;
  const part = (accountId, more) => ({ amountMinor: 5000, taxCode: 'none', accountId, ...more });
  const cancelled = recordExpense(t.ctx, {
    vendorId: vendor, billDate: '2026-07-01', vendorReference: 'zero', idempotencyKey: 'zero',
    lines: [part(t.acc('6000')), part(t.acc('6500'), { costCenterId: centre('A') }), part(t.acc('6500'), { kind: 'discount', costCenterId: centre('B') })],
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
  assert.equal(createVendorCredit(t.ctx, { ...ask, correctsBillId: cancelled.vendorBillId, amountMinor: 1000, idempotencyKey: 'k5' }).vendorCredit.expenseAccountId, t.acc('6000'));
  // Also when the bill's head names the account that cancelled out.
  const headGone = recordExpense(t.ctx, {
    vendorId: vendor, billDate: '2026-07-01', vendorReference: 'zero-head', idempotencyKey: 'zero-head',
    lines: [part(t.acc('6500')), part(t.acc('6500'), { kind: 'discount' }), part(t.acc('6000'))],
  });
  assert.equal(createVendorCredit(t.ctx, { ...ask, correctsBillId: headGone.vendorBillId, amountMinor: 1000, idempotencyKey: 'k6' }).vendorCredit.expenseAccountId, t.acc('6000'));
  // Two lines on one account are one account.
  const same = recordExpense(t.ctx, { vendorId: vendor, billDate: '2026-07-01', vendorReference: 'same', idempotencyKey: 'same', lines: [{ amountMinor: 10810, taxCode: 'VST-M', accountId: t.acc('4400') }, { amountMinor: 5405, taxCode: 'VST-M', accountId: t.acc('4400') }] }).vendorBillId;
  assert.equal(createVendorCredit(t.ctx, { ...ask, correctsBillId: same, amountMinor: 1081, idempotencyKey: 'k3' }).vendorCredit.expenseAccountId, t.acc('4400'));
});

test('an old credit note still open stays in the list, past a thousand newer ones', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Papier AG', 'v-many');
  const credit = (i, creditDate) =>
    createVendorCredit(t.ctx, { vendorId: vendor, creditDate, amountMinor: 1081, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: `many-${i}` });
  const old = credit('old', '2026-01-05');
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: old.vendorCreditId, idempotencyKey: 'many-post' }).ok, true);
  for (let i = 0; i < 1000; i += 1) assert.equal(credit(i, '2026-06-20').ok, true);
  const all = listVendorCredits(t.ctx, {});
  assert.deepEqual([all.total, all.credits.length], [1001, 1001]);
  assert.ok(listVendorCredits(t.ctx, { openOnly: true }).credits.some((c) => c.id === old.vendorCreditId));
});
