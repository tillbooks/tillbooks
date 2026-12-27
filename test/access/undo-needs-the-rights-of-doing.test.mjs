// @ts-nocheck
/**
 * Taking a booking back asks for the rights that making it asked for (`ledger/undoRights.ts`). For each act: whoever holds
 * only what the undoing verb asks by itself is refused with the missing right and writes nothing, and whoever may make it
 * may take it back. An ordinary entry still needs `post` alone.
 *
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented; the IBANs are computed or published examples.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { ok, err } from '../../dist/core/result.js';
import { handleRest } from '../../dist/api/rest.js';
import { reverseEntry } from '../../dist/core/ledger/reverseEntry.js';
import { undoRightMissing, takesPaymentBack } from '../../dist/core/ledger/undoRights.js';
import { postEntry } from '../../dist/core/ledger/index.js';

import * as pay from '../payroll/payout-support.mjs';
import { payrollPayoutProfileSet, payrollNetPay, payrollAdvancePost, listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';

import * as wages from '../payroll/lohn-l1c-support.mjs';

import * as people from '../hr/support.mjs';
import { approveClaim, reimburseClaim, payAdvance, settleDebt, createClaim, submitClaim, upsertLine } from '../../dist/core/hr/index.js';
import { reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

import { world as bankWorld } from '../banking/bank-inbox-support.mjs';
import { createContact, createItem } from '../../dist/core/sales/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { applySupplierPrepayment, applyVendorCredit, createSupplierPrepayment, createVendorCredit, getVendorBill, postVendorCredit, recordExpense, voidVendorCredit } from '../../dist/core/purchase/index.js';

import { poUpsert, poSend } from '../../dist/core/purchase/purchaseOrders.js';
import { inventoryEnsureDefaultLocation } from '../../dist/core/inventory/index.js';
import { goodsReceiptCreate, goodsReceiptUpsertLines, goodsReceiptPost, goodsReceiptGet, goodsReceiptReverse, landedCostVoucherCreate, landedCostAllocateConfirm, landedCostGet } from '../../dist/core/procurement/index.js';

let n = 0;
const k = () => `undo-${(n += 1)}`;
const must = (r, what = '') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
/** The same company, seen by somebody who may cancel bookings and holds exactly `rights` beside. */
const as = (ctx, rights) =>
  makeContext(ctx.store, { workspaceId: ctx.workspaceId, actor: 'somebody', clock: ctx.clock, ids: ctx.ids, periods: ctx.periods, capabilities: { assert: (c) => (c === 'cancel_bookings' || rights.includes(c) ? ok() : err('permission_denied', { capability: c })) } });
const entries = (ctx) => ctx.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(ctx.workspaceId).n;
const refused = (ctx, call, right) => {
  const before = entries(ctx);
  const r = call();
  assert.deepEqual([r.ok, r.error, r.capability], [false, 'permission_denied', right], JSON.stringify(r));
  assert.equal(entries(ctx), before, 'a refused undo writes nothing');
};

function payroll() {
  const t = pay.world({ advances: true });
  const employeeId = pay.addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'e').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId, iban: pay.IBAN_A, idempotencyKey: k() }));
  return { t, employeeId };
}

test('a net pay run: whoever may only book does not take it back, nor its mirror', () => {
  const { t, employeeId } = payroll();
  const { entryId } = must(payrollNetPay(t.ctx, { runMonth: '2026-11', bankAccountId: t.bankAccountId, lines: [{ employeeId, netMinor: 100000 }], confirm: true, idempotencyKey: k() }));
  refused(t.ctx, () => reverseEntry(as(t.ctx, ['post', 'pay']), { entryId, idempotencyKey: k() }), 'hr.payroll');
  refused(t.ctx, () => reverseEntry(as(t.ctx, ['post', 'hr.payroll']), { entryId, idempotencyKey: k() }), 'pay');
  assert.equal(must(listPayrollNetPayRuns(t.ctx)).runs[0].status, 'standing');
  const { reversalId } = must(reverseEntry(as(t.ctx, ['post', 'pay', 'hr.payroll']), { entryId, idempotencyKey: k() }));
  assert.equal(must(listPayrollNetPayRuns(t.ctx)).runs[0].status, 'reversed');
  refused(t.ctx, () => reverseEntry(as(t.ctx, ['post', 'pay']), { entryId: reversalId, idempotencyKey: k() }), 'hr.payroll');
});

test('a wage advance: the rights that paid it out', () => {
  const { t, employeeId } = payroll();
  const { entryId } = must(payrollAdvancePost(t.ctx, { employeeId, amountMinor: 50000, date: '2026-11-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: k() }));
  refused(t.ctx, () => reverseEntry(as(t.ctx, ['post', 'pay']), { entryId, idempotencyKey: k() }), 'hr.payroll');
  must(reverseEntry(as(t.ctx, ['post', 'pay', 'hr.payroll']), { entryId, idempotencyKey: k() }));
});

test('what somebody owes of their pay: a list that only settles it, and an amount written off; money paid in needs `post` alone', () => {
  const t = wages.book({ claimOnly: 'post' });
  const claimRun = must(wages.pay(t, '2026-03', [{ employeeId: t.P, netMinor: -8000 }], k()));
  assert.ok(claimRun.claimRunId, 'the list pays nobody');
  const { claimId } = wages.claimOf(t, t.P, '2026-03');
  const undo = (entryId, rights) => () => reverseEntry(as(t.ctx, rights), { entryId, idempotencyKey: k() });
  const settled = (more) => must(wages.settle(t, { claimId, amountMinor: 1000, date: '2026-04-20', idempotencyKey: k(), ...more })).entryId;
  const off = settled({ kind: 'written_off', reason: 'Kulanz' });
  refused(t.ctx, undo(off, ['post']), 'hr.payroll');
  must(undo(off, ['post', 'hr.payroll'])());
  const paidIn = wages.handRepayment(t, 1000, '2026-04-20', k());
  must(wages.settle(t, { claimId, kind: 'paid_in', amountMinor: 1000, entryId: paidIn, payerConfirmed: true, reason: 'Bar am Schalter', idempotencyKey: k() }));
  must(undo(paidIn, ['post'])(), 'paid in');
  refused(t.ctx, undo(claimRun.entryId, ['post', 'pay']), 'hr.payroll');
  refused(t.ctx, undo(claimRun.entryId, ['post', 'hr.payroll']), 'pay');
  must(undo(claimRun.entryId, ['post', 'hr.payroll', 'pay'])());
});

test('money an employee paid back for a private part: the right that settles it', () => {
  const t = people.setup();
  const account = (number) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number).id;
  for (const [key, value] of [['spesen.card_paid_by', 'on'], ['spesen.card_account', '1000'], ['spesen.eigenbeleg_max_minor', 100000], ['spesen.person_debt', 'paid_in']]) must(settingsSet(t.ctx, { key, value, idempotencyKey: k() }), key);
  const { employeeId } = people.addEmployee(t.ctx, {}, 'emp');
  const claimant = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'claimant', clock: t.ctx.clock, ids: t.ctx.ids });
  const { claimId } = must(createClaim(claimant, { employeeId, title: 'Hotel Bern', idempotencyKey: k() }));
  must(upsertLine(claimant, { claimId, line: { expenseDate: '2026-06-15', category: 'lodging', taxCode: null, ownNote: 'Beleg im Ordner', amountMinor: 1500, paidBy: 'company', private: true }, idempotencyKey: k() }));
  must(submitClaim(claimant, { claimId, idempotencyKey: k() }));
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: k() }));
  const { entryId } = must(settleDebt(t.ctx, { claimId, way: 'paid_in', bankAccountId: account('1000'), amountMinor: 500, confirm: true, idempotencyKey: k() }));
  refused(t.ctx, () => reverseEntry(as(t.ctx, ['post']), { entryId, idempotencyKey: k() }), 'spesen.approve');
  must(reverseEntry(as(t.ctx, ['post', 'spesen.approve']), { entryId, idempotencyKey: k() }));
});

test('the records of another company say nothing about an entry', () => {
  const { t, employeeId } = payroll();
  const { entryId } = must(payrollAdvancePost(t.ctx, { employeeId, amountMinor: 50000, date: '2026-11-10', bankAccountId: t.bankAccountId, confirm: true, idempotencyKey: k() }));
  const other = makeContext(t.ctx.store, { workspaceId: 'ws-other', actor: 'somebody', clock: t.ctx.clock, ids: t.ctx.ids, capabilities: { assert: (c) => err('permission_denied', { capability: c }) } });
  assert.deepEqual([undoRightMissing(as(t.ctx, ['post']), entryId)?.capability, takesPaymentBack(t.ctx, entryId)], ['hr.payroll', true]);
  assert.deepEqual([undoRightMissing(other, entryId), takesPaymentBack(other, entryId)], [null, false]);
});

test('an ordinary entry needs `post` alone, also in a company that pays wages', () => {
  const { t } = payroll();
  const { entryId } = must(postEntry(t.ctx, { date: '2026-11-03', source: 'manual', description: 'Bankspesen', lines: [{ account: t.acc('6500'), debit: 500 }, { account: t.acc('1020'), credit: 500 }], idempotencyKey: k() }));
  must(reverseEntry(as(t.ctx, ['post']), { entryId, idempotencyKey: k() }));
});

test('the payment of an expense claim or of an expense advance: reversing it also needs the right that approved it', () => {
  const t = people.setup();
  must(settingsSet(t.ctx, { key: 'spesen.advances', value: 'on', idempotencyKey: k() }));
  const { employeeId } = people.addEmployee(t.ctx, {}, 'emp');
  const { claimId } = people.submittedClaim(t.ctx, employeeId, {}, 'clm');
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: k() }));
  const claim = must(reimburseClaim(t.ctx, { claimId, bankAccountId: t.bankId, confirm: true, idempotencyKey: k() })).paymentId;
  const advance = must(payAdvance(t.ctx, { employeeId, amountMinor: 1500, bankAccountId: t.bankId, confirm: true, idempotencyKey: k() })).paymentId;
  for (const paymentId of [claim, advance]) {
    const undo = (rights) => reversePayment(as(t.ctx, rights), { paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: k() });
    refused(t.ctx, () => undo(['pay', 'post']), 'spesen.approve');
    if (paymentId === claim) assert.equal(people.claimRow(t.store, t.workspaceId, claimId).status, 'reimbursed');
    must(undo(['pay', 'post', 'spesen.approve']));
  }
  assert.equal(people.claimRow(t.store, t.workspaceId, claimId).status, 'approved');
});

function purchase() {
  const t = bankWorld({ realPeriods: true });
  const c = t.ctx;
  must(createAccount(c, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: k() }));
  const vendorId = must(createContact(c, { partyRole: 'vendor', name: 'Holzbau Beispiel AG', idempotencyKey: k() })).contact.id;
  const bill = must(recordExpense(c, { vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 108100, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), vendorReference: k(), idempotencyKey: k() })).vendorBillId;
  const open = () => must(getVendorBill(c, { vendorBillId: bill })).vendorBill.openMinor;
  return { t, c, vendorId, bill, open };
}

test('a prepayment set off against a bill: taking the set-off away needs `pay`, as setting it off did', () => {
  const w = purchase();
  const supplierPrepaymentId = must(createSupplierPrepayment(w.c, { vendorId: w.vendorId, amountMinor: 40000, date: '2026-07-02', bankAccountId: w.t.bankId, idempotencyKey: k() })).supplierPrepaymentId;
  const { entryId } = must(applySupplierPrepayment(w.c, { supplierPrepaymentId, vendorBillId: w.bill, amountMinor: 30000, date: '2026-07-05', idempotencyKey: k() }));
  const open = w.open();
  refused(w.c, () => reverseEntry(as(w.c, ['post']), { entryId, idempotencyKey: k() }), 'pay');
  assert.equal(w.open(), open);
  must(reverseEntry(as(w.c, ['post', 'pay']), { entryId, idempotencyKey: k() }));
  assert.equal(w.open(), open + 30000);
});

test('voiding a supplier credit that is set off needs `pay` too; one that is not, or no longer, needs `post` alone', () => {
  const w = purchase();
  const credit = () => {
    const { vendorCreditId } = must(createVendorCredit(w.c, { correctsBillId: w.bill, creditDate: '2026-07-10', amountMinor: 21620, idempotencyKey: k() }));
    must(postVendorCredit(w.c, { vendorCreditId, idempotencyKey: k() }));
    return vendorCreditId;
  };
  const undo = (vendorCreditId, rights) => voidVendorCredit(as(w.c, rights), { vendorCreditId, date: '2026-07-20', idempotencyKey: k() });
  must(undo(credit(), ['post']), 'never set off');
  const used = credit();
  const setOff = () => must(applyVendorCredit(w.c, { vendorCreditId: used, applications: [{ vendorBillId: w.bill, amountMinor: 10000 }], date: '2026-07-11', idempotencyKey: k() }));
  setOff();
  const open = w.open();
  refused(w.c, () => undo(used, ['post']), 'pay');
  assert.equal(w.open(), open);
  must(undo(used, ['post', 'pay']));
  assert.equal(w.open(), open + 10000);
});

/** The agent asks over REST: what it may do alone is done, anything else becomes a proposal that names the family it waits for. */
function byAgent(ctx, dial) {
  const deps = { store: ctx.store, clock: ctx.clock, ids: ctx.ids };
  for (const [capability, level] of Object.entries(dial)) must(handleRest('set_agent_dial', { workspaceId: ctx.workspaceId, capability, level, idempotencyKey: k() }, { ...deps, actor: 'studio' }).body, capability);
  return (verb, input) => {
    const r = handleRest(verb, { workspaceId: ctx.workspaceId, idempotencyKey: k(), ...input }, { ...deps, actor: 'agent' }).body;
    return r.drafted === true ? r.dialCapability : must(r, verb) && 'done';
  };
}

test('an agent that books alone and asks before paying: taking a set-off away asks as making it did', () => {
  const w = purchase();
  const supplierPrepaymentId = must(createSupplierPrepayment(w.c, { vendorId: w.vendorId, amountMinor: 40000, date: '2026-07-02', bankAccountId: w.t.bankId, idempotencyKey: k() })).supplierPrepaymentId;
  const { entryId } = must(applySupplierPrepayment(w.c, { supplierPrepaymentId, vendorBillId: w.bill, amountMinor: 30000, date: '2026-07-05', idempotencyKey: k() }));
  const credit = () => {
    const { vendorCreditId } = must(createVendorCredit(w.c, { correctsBillId: w.bill, creditDate: '2026-07-10', amountMinor: 21620, idempotencyKey: k() }));
    must(postVendorCredit(w.c, { vendorCreditId, idempotencyKey: k() }));
    return vendorCreditId;
  };
  const [used, unused] = [credit(), credit()];
  must(applyVendorCredit(w.c, { vendorCreditId: used, applications: [{ vendorBillId: w.bill, amountMinor: 10000 }], date: '2026-07-11', idempotencyKey: k() }));
  const plain = must(postEntry(w.c, { date: '2026-07-03', source: 'manual', description: 'Bankspesen', lines: [{ account: w.t.acc('6500'), debit: 500 }, { account: w.t.acc('1020'), credit: 500 }], idempotencyKey: k() })).entryId;
  const agent = byAgent(w.c, { post: 'auto', cancel: 'auto', pay: 'ask' });
  const open = w.open();
  assert.deepEqual([agent('reverse_entry', { entryId }), agent('void_vendor_credit', { vendorCreditId: used, date: '2026-07-20' })], ['pay', 'pay']);
  assert.equal(w.open(), open);
  assert.deepEqual([agent('reverse_entry', { entryId: plain }), agent('void_vendor_credit', { vendorCreditId: unused, date: '2026-07-20' })], ['done', 'done']);
  // The owner's word does not release what it may not release when the act is made, whichever family the proposal was filed under.
  byAgent(w.c, { post: 'ask', pay: 'ask' });
  for (const [key, value] of [['agent.approve_on_owner_word', 'on'], ['agent.owner_word_excluded', 'vat-file,plugin-install,share,pay']]) must(settingsSet(w.c, { key, value, reason: 'Testfall', idempotencyKey: k() }), key);
  const deps = { store: w.c.store, clock: w.c.clock, ids: w.c.ids, actor: 'agent' };
  const onWord = (verb, input) => {
    const { actionId } = handleRest(verb, { workspaceId: w.c.workspaceId, idempotencyKey: k(), ...input }, deps).body;
    const r = handleRest('approve_drafted_action', { workspaceId: w.c.workspaceId, actionId, ownerWord: { quote: 'Ja, das ist genehmigt, bitte ausführen.', saidAt: w.c.clock.now() } }, deps).body;
    return [r.ok, r.reason, r.family];
  };
  const stillOpen = w.open();
  assert.deepEqual(onWord('reverse_entry', { entryId }), [false, 'owner_word_excluded', 'pay']);
  assert.deepEqual(onWord('void_vendor_credit', { vendorCreditId: used, date: '2026-07-20' }), [false, 'owner_word_excluded', 'pay']);
  assert.equal(w.open(), stillOpen);
  // The mirror of the set-off is the set-off's too.
  const { reversalId } = must(reverseEntry(w.c, { entryId, idempotencyKey: k() }));
  assert.equal(takesPaymentBack(w.c, reversalId), true);
});

test('a goods receipt whose landed cost is booked: taking it back needs the landed cost right as well', () => {
  const { ctx } = pay.world();
  const vendorId = must(createContact(ctx, { partyRole: 'vendor', name: 'Lieferant Muster', idempotencyKey: k() })).contact.id;
  const itemId = must(createItem(ctx, { name: 'Ware', defaultUnitPriceMinor: 12000, trackStock: true, idempotencyKey: k() })).item.id;
  const locationId = must(inventoryEnsureDefaultLocation(ctx)).location.id;
  const accId = (number) => ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number).id;
  const receipt = () => {
    const po = must(poUpsert(ctx, { supplierContactId: vendorId, lines: [{ itemId, qty: 10, unitPriceRappen: 10000, taxCode: 'none' }], idempotencyKey: k() }));
    must(poSend(ctx, { poId: po.poId, idempotencyKey: k() }));
    const poLineId = ctx.store.db.prepare('SELECT id FROM po_line WHERE workspace_id = ? AND po_id = ?').get(ctx.workspaceId, po.poId).id;
    const grId = must(goodsReceiptCreate(ctx, { poId: po.poId, receivedAt: '2026-11-04', defaultLocationId: locationId, idempotencyKey: k() })).goodsReceipt.id;
    must(goodsReceiptUpsertLines(ctx, { grId, ops: [{ op: 'add', poLineId, qty: 10 }], idempotencyKey: k() }));
    must(goodsReceiptPost(ctx, { grId, idempotencyKey: k() }));
    return { grId, line: must(goodsReceiptGet(ctx, { grId })).goodsReceipt.lines[0].id };
  };
  const plain = receipt();
  const loaded = receipt();
  const draftOnly = receipt();
  must(landedCostVoucherCreate(ctx, { costLines: [{ componentType: 'freight', amountMinor: 100, description: 'Fracht' }], targetGrLineIds: [draftOnly.line], inventoryAccountId: accId('1200'), clearingAccountId: accId('2300'), allocationMethod: 'by_value', idempotencyKey: k() }));
  const voucherId = must(landedCostVoucherCreate(ctx, { costLines: [{ componentType: 'freight', amountMinor: 4500, description: 'Fracht' }], targetGrLineIds: [loaded.line], inventoryAccountId: accId('1200'), clearingAccountId: accId('2300'), allocationMethod: 'by_value', idempotencyKey: k() })).voucher.id;
  must(landedCostAllocateConfirm(ctx, { voucherId, idempotencyKey: k() }));
  const undo = (grId, rights) => goodsReceiptReverse(as(ctx, rights), { grId, idempotencyKey: k() });
  must(undo(plain.grId, ['manage_master_data']), 'no landed cost on it');
  refused(ctx, () => undo(loaded.grId, ['manage_master_data', 'post']), 'procurement.landed_cost');
  const agent = byAgent(ctx, { stock: 'auto', cancel: 'auto', post: 'ask' });
  assert.equal(agent('goods_receipt_reverse', { grId: loaded.grId }), 'post');
  assert.equal(agent('goods_receipt_reverse', { grId: receipt().grId }), 'done');
  assert.equal(agent('goods_receipt_reverse', { grId: draftOnly.grId }), 'done', 'a landed cost that is only a draft booked nothing');
  assert.equal(must(landedCostGet(ctx, { voucherId })).voucher.status, 'allocated');
  assert.equal(must(goodsReceiptGet(ctx, { grId: loaded.grId })).goodsReceipt.status, 'posted');
  must(undo(loaded.grId, ['manage_master_data', 'post', 'procurement.landed_cost']));
});
