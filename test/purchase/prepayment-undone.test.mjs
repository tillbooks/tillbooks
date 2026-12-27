// @ts-nocheck
/**
 * US-A49.6 and A47: a prepayment's set-off is not pulled away under a live payment run, and an undone set-off or refund is
 * not undone back past its record. After every step 2000 equals the open list and 1190 the open prepayments.
 * SYNTHETIC BY CONSTRUCTION: every name and amount is invented; the IBANs are the published examples of the shared world.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { accountBalance } from './support.mjs';
import { createContact } from '../../dist/core/sales/index.js';
import { createAccount } from '../../dist/core/accounts/accounts.js';
import { createPaymentBatch, discardPaymentBatch, generatePain001, markBatchPaid, setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { postEntry } from '../../dist/core/ledger/index.js';
import { reverseEntry, reversalOwnerOf } from '../../dist/core/ledger/reverseEntry.js';
import {
  applySupplierPrepayment,
  createSupplierPrepayment,
  createVendorCredit,
  getVendorBill,
  listSupplierPrepayments,
  listVendorBills,
  postVendorCredit,
  recordExpense,
  refundSupplierPrepayment,
  refundVendorCredit,
} from '../../dist/core/purchase/index.js';

let n = 0;
const k = () => `undone-${(n += 1)}`;

function book() {
  const t = world({ realPeriods: true });
  const c = t.ctx;
  must(createAccount(c, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: k() }));
  const vendorId = must(createContact(c, { partyRole: 'vendor', name: 'Holzbau Beispiel AG', idempotencyKey: k() })).contact.id;
  must(setCreditorBankProfile(c, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: k() }));
  const bill = must(recordExpense(c, { vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 108100, amountIsGross: true, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), vendorReference: k(), idempotencyKey: k() })).vendorBillId;
  const prepayment = must(createSupplierPrepayment(c, { vendorId, amountMinor: 40000, date: '2026-07-02', bankAccountId: t.bankId, idempotencyKey: k() })).supplierPrepaymentId;
  const setOff = (amountMinor = 30000, date = '2026-07-05') => must(applySupplierPrepayment(c, { supplierPrepaymentId: prepayment, vendorBillId: bill, amountMinor, date, idempotencyKey: k() })).entryId;
  const run = () => must(createPaymentBatch(c, { bankAccountId: t.bankAccountId, items: [{ vendorBillId: bill, skontoMinor: 1000, skontoReason: 'abgemacht' }], executionDate: '2026-07-20', idempotencyKey: k() })).batchId;
  const undo = (entryId, more = {}) => reverseEntry(c, { entryId, idempotencyKey: k(), ...more });
  const open = () => must(getVendorBill(c, { vendorBillId: bill })).vendorBill.openMinor;
  const entries = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
  return { t, c, vendorId, bill, prepayment, setOff, run, undo, open, entries };
}

function ties(w) {
  const list = listVendorBills(w.c, {});
  assert.equal(list.reconciled, true, `2000 and the open list differ by ${list.reconciliationDifferenceMinor}`);
  assert.equal(accountBalance(w.t.store, w.t.workspaceId, '1190'), listSupplierPrepayments(w.c, {}).openMinor, '1190 and the open prepayments differ');
}

const owned = (r, verb) => assert.deepEqual([r.ok, r.error, r.verb], [false, 'owned_by', verb]);

test('a prepayment set off against a bill in a live run is not taken away; the paid run books, and before or after a run it goes', () => {
  const w = book();
  const entryId = w.setOff();
  const batchId = w.run();
  for (const state of ['draft', 'generated']) {
    if (state === 'generated') must(generatePain001(w.c, { batchId, idempotencyKey: k() }));
    const before = w.entries();
    const r = w.undo(entryId);
    assert.deepEqual([r.ok, r.error, r.batchId, r.vendorBillId, r.entryId], [false, 'in_payment_run', batchId, w.bill, entryId], state);
    assert.match(r.hint, /remove_payment_batch_item/);
    assert.equal(w.entries(), before);
  }
  must(markBatchPaid(w.c, { batchId, confirmation: true, valueDate: '2026-07-19', idempotencyKey: k() }));
  assert.equal(w.open(), 0);
  ties(w);
  // The run is paid and no longer live: the set-off may go, and the bill is open by it again.
  must(w.undo(entryId));
  assert.equal(w.open(), 30000);
  ties(w);
});

test('a discarded run holds nothing back, and a retry of the reversal answers the same while a new run is live', () => {
  const w = book();
  const entryId = w.setOff();
  const batchId = w.run();
  must(discardPaymentBatch(w.c, { batchId, confirmation: true, idempotencyKey: k() }));
  const first = must(reverseEntry(w.c, { entryId, idempotencyKey: 'once' }));
  w.run();
  assert.deepEqual(reverseEntry(w.c, { entryId, idempotencyKey: 'once' }), first);
  assert.equal(w.undo(entryId).error, 'already_reversed');
  // Other entries of the book are no business of the run.
  const other = must(postEntry(w.c, { date: '2026-07-10', source: 'manual', description: 'Umbuchung', lines: [{ account: w.t.acc('6500'), debit: 500 }, { account: w.t.acc('6000'), credit: 500 }], idempotencyKey: k() })).entryId;
  must(w.undo(other));
  ties(w);
});

test('a person who lifts the hold of a data migration step is asked for the live run as well, and the hold stands', () => {
  const w = book();
  const entryId = w.setOff();
  const batchId = w.run();
  w.t.store.db.prepare("INSERT INTO migration_tieout_entry (id, workspace_id, step_id, entry_id, recorded_at, released_at) VALUES ('hold', ?, 'step', ?, '2026-07-05T00:00:00.000Z', NULL)").run(w.t.workspaceId, entryId);
  const released = () => w.t.store.db.prepare("SELECT released_at FROM migration_tieout_entry WHERE id = 'hold'").get().released_at;
  const r = w.undo(entryId, { overrideReason: 'Saldo stimmt nicht' });
  assert.deepEqual([r.ok, r.error, r.batchId], [false, 'in_payment_run', batchId]);
  assert.equal(released(), null);
  must(discardPaymentBatch(w.c, { batchId, idempotencyKey: k() }));
  must(w.undo(entryId, { overrideReason: 'Saldo stimmt nicht' }));
  assert.notEqual(released(), null);
  ties(w);
});

test('a run another process made while the reversal waited for the lock still refuses it', (t) => {
  const w = book();
  const entryId = w.setOff();
  const tx = w.t.store.tx.bind(w.t.store);
  let batchId;
  // The other process commits its run after our first look and before our transaction begins.
  const mock = t.mock.method(w.t.store, 'tx', (fn) => {
    if (batchId === undefined) {
      batchId = null;
      batchId = w.run();
    }
    return tx(fn);
  });
  const r = w.undo(entryId);
  mock.mock.restore();
  assert.deepEqual([r.ok, r.error, r.batchId], [false, 'in_payment_run', batchId]);
  ties(w);
});

test('an undone set-off is done anew, never undone back: 2000 and 1190 stay equal to their lists', () => {
  const w = book();
  const undone = must(w.undo(w.setOff())).reversalId;
  owned(w.undo(undone), 'apply_supplier_prepayment');
  assert.equal(reversalOwnerOf(w.c, undone).verb, 'apply_supplier_prepayment', 'get_entry says it before anyone tries');
  ties(w);
  // The reversal is of today: until then the first set-off counted, so the new one is not dated before (US-A47.2).
  w.setOff(30000, '2026-07-19');
  assert.equal(w.open(), 78100);
  ties(w);
});

test('an undone refund of a prepayment or of a supplier credit is done anew as well', () => {
  const w = book();
  const back = must(refundSupplierPrepayment(w.c, { supplierPrepaymentId: w.prepayment, amountMinor: 10000, bankAccountId: w.t.bankId, date: '2026-07-06', idempotencyKey: k() })).entryId;
  assert.equal(reversalOwnerOf(w.c, back), null, 'the refund itself is still reversed here');
  owned(w.undo(must(w.undo(back)).reversalId), 'refund_supplier_prepayment');
  const credit = must(createVendorCredit(w.c, { vendorId: w.vendorId, creditDate: '2026-07-02', amountMinor: 20000, taxCode: 'VST-M', expenseAccountId: w.t.acc('6500'), vendorReference: k(), idempotencyKey: k() })).vendorCreditId;
  must(postVendorCredit(w.c, { vendorCreditId: credit, idempotencyKey: k() }));
  const paid = must(refundVendorCredit(w.c, { vendorCreditId: credit, amountMinor: 20000, bankAccountId: w.t.bankId, date: '2026-07-06', idempotencyKey: k() })).entryId;
  owned(w.undo(must(w.undo(paid)).reversalId), 'refund_vendor_credit');
  ties(w);
});

test('a book that undid an undoing before this rule is repaired by reversing the last entry', () => {
  const w = book();
  const undone = must(w.undo(w.setOff())).reversalId;
  // As the engine before 24.12.2026 let it: the mirror of the mirror, posted past `reverse_entry`.
  const lines = w.t.store.db.prepare('SELECT account_id, debit_minor, credit_minor FROM journal_line WHERE entry_id = ? ORDER BY rowid').all(undone);
  const back = must(postEntry(w.c, { date: '2026-07-19', source: 'reversal', reversesEntryId: undone, idempotencyKey: k(), lines: lines.map((l) => (l.debit_minor > 0 ? { account: l.account_id, credit: l.debit_minor } : { account: l.account_id, debit: l.credit_minor })) })).entryId;
  assert.equal(listVendorBills(w.c, {}).reconciliationDifferenceMinor, 30000);
  assert.equal(reversalOwnerOf(w.c, back), null);
  must(w.undo(back));
  ties(w);
});
