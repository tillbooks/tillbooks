// @ts-nocheck
/**
 * K0 round-3 code critic R3-H4 and R3-L3 (lane ruling R34): the money guards the fix round put UNDER the write lock
 * were right in code but no slice test reached them (mutants M6, M9, M11, M13, M15, M17 and M18 survived all 122
 * slice tests). These are the critic's probes carried into the slice, one per mutant, each named after the mutant it
 * kills. Closes a test gap, no behaviour.
 *
 * The shape is the same each time: two connections on one book file (D12); process B writes in the gap between A's
 * plan and A's write transaction; A must refuse with nothing written. The pre-lock half of each guard is tested
 * elsewhere in the slice; on one connection none of these orders can happen.
 *
 * SYNTHETIC BY CONSTRUCTION: every supplier, customer, account and amount here is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { createContact, transitionDocument } from '../../dist/core/sales/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import {
  createVendorBill,
  postVendorBill,
  createVendorCredit,
  postVendorCredit,
  applyVendorCredit,
  refundVendorCredit,
  voidVendorCredit,
  createSupplierPrepayment,
  applySupplierPrepayment,
  refundSupplierPrepayment,
  voidSupplierPrepayment,
} from '../../dist/core/purchase/index.js';
import { setup, issueInvoice } from './support.mjs';

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-k0-lock-'));
  const location = join(dir, 'book.db');
  const t = setup({ location });
  const storeB = new SqliteStore({ location, clock: t.clock });
  const b = makeContext(storeB, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: t.workspaceId, ids: systemIdGen }) });
  return { t, b, close: () => { t.store.close(); storeB.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** B's write lands once, just before A's next write transaction opens (after A's plan, before its lock). */
function race(w, interloper, act) {
  const store = w.t.store;
  const orig = store.tx.bind(store);
  let armed = true;
  store.tx = (fn) => {
    if (armed) {
      armed = false;
      const b = interloper();
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 300)}`);
    }
    return orig(fn);
  };
  try {
    return act();
  } finally {
    store.tx = orig;
  }
}

const okr = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res).slice(0, 400)}`);
  return res;
};
const one = (t, sql, ...args) => t.store.db.prepare(sql).get(t.workspaceId, ...args);
const docStatus = (t, id) => one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', id).status;

/** A posted bill of CHF 500.00 and a draft Lieferantengutschrift of CHF 100.00 against it. */
function draftCredit(t, seed, amountMinor = 10000) {
  const vendorId = okr(createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH', idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const billId = okr(
    createVendorBill(t.ctx, { vendorId, billDate: '2026-07-10', amountMinor: 50000, amountIsGross: false, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: `${seed}-bill` }),
    'bill',
  ).vendorBillId;
  okr(postVendorBill(t.ctx, { vendorBillId: billId, idempotencyKey: `${seed}-post` }), 'post bill');
  const creditId = okr(createVendorCredit(t.ctx, { creditDate: '2026-07-12', amountMinor, correctsBillId: billId, idempotencyKey: `${seed}-vc` }), 'credit').vendorCreditId;
  return { vendorId, billId, creditId };
}

/** An Anzahlung of CHF 300.00 to the vendor, paid from 1020. */
function prepayment(t, seed, vendorId) {
  okr(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: `${seed}-1190` }), '1190');
  return okr(
    createSupplierPrepayment(t.ctx, { vendorId, amountMinor: 30000, date: '2026-07-02', bankAccountId: t.acc('1020'), idempotencyKey: `${seed}-sp` }),
    'prepayment',
  ).supplierPrepaymentId;
}

function billPay(t, vendorId, billId, key, ctx) {
  return recordPayment(ctx, {
    direction: 'outgoing', date: '2026-07-19', amountMinor: 50000, bankAccountId: t.bankId, counterpartyId: vendorId,
    allocations: [{ vendorBillId: billId, amountMinor: 50000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: key,
  });
}
const billSettled = (t, billId) =>
  one(t, `SELECT COALESCE(SUM(a.amount_minor), 0) AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
           WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND p.status = 'posted'`, billId).n +
  one(t, 'SELECT COALESCE(SUM(amount_minor), 0) AS n FROM vendor_credit_application WHERE workspace_id = ? AND vendor_bill_id = ?', billId).n +
  one(t, 'SELECT COALESCE(SUM(amount_minor), 0) AS n FROM supplier_prepayment_application WHERE workspace_id = ? AND vendor_bill_id = ?', billId).n;

// --- the open-amount re-checks under the lock in the two set-off verbs ---------------------------------------------

test('M6 (R3-H4a): apply_vendor_credit re-checks the open amount under the lock: a set-off planned before B pays the bill in full refuses open_amount_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId, creditId } = draftCredit(t, 'm6');
    okr(postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'm6-vcp' }), 'post credit');
    const res = race(w, () => billPay(t, vendorId, billId, 'm6-pay', w.b), () =>
      applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'm6-apply' }),
    );
    assert.equal(res.ok, false, `a CHF 100.00 set-off landed on a bill of CHF 500.00 paid in full: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(billSettled(t, billId), 50000);
  } finally {
    w.close();
  }
});

test('M9 (R3-H4b): apply_supplier_prepayment re-checks the open amount under the lock: an Anzahlung set-off planned before B pays the bill in full refuses open_amount_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId } = draftCredit(t, 'm9');
    const prepaymentId = prepayment(t, 'm9', vendorId);
    const res = race(w, () => billPay(t, vendorId, billId, 'm9-pay', w.b), () =>
      applySupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, vendorBillId: billId, amountMinor: 30000, date: '2026-07-19', idempotencyKey: 'm9-apply' }),
    );
    assert.equal(res.ok, false, `a CHF 300.00 Anzahlung set-off landed on a bill of CHF 500.00 paid in full: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(billSettled(t, billId), 50000);
  } finally {
    w.close();
  }
});

// --- the open-amount re-checks under the lock in the two refund verbs ----------------------------------------------

test('M17 (R3-H4c): refund_vendor_credit re-checks the open amount under the lock: a refund planned before B sets the whole credit off refuses open_amount_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, creditId } = draftCredit(t, 'm17');
    okr(postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'm17-vcp' }), 'post credit');
    const res = race(
      w,
      () => applyVendorCredit(w.b, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'm17-apply' }),
      () => refundVendorCredit(t.ctx, { vendorCreditId: creditId, amountMinor: 10000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'm17-refund' }),
    );
    assert.equal(res.ok, false, `a CHF 100.00 credit was set off AND paid back: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM vendor_credit_refund WHERE workspace_id = ? AND credit_id = ?', creditId).n, 0);
  } finally {
    w.close();
  }
});

test('M18 (R3-H4d): refund_supplier_prepayment re-checks the open amount under the lock: a refund planned before B sets the Anzahlung off in full refuses open_amount_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId } = draftCredit(t, 'm18');
    const prepaymentId = prepayment(t, 'm18', vendorId);
    const res = race(
      w,
      () => applySupplierPrepayment(w.b, { supplierPrepaymentId: prepaymentId, vendorBillId: billId, amountMinor: 30000, date: '2026-07-19', idempotencyKey: 'm18-apply' }),
      () => refundSupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, amountMinor: 30000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'm18-refund' }),
    );
    assert.equal(res.ok, false, `a CHF 300.00 Anzahlung was set off AND paid back: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM supplier_prepayment_refund WHERE workspace_id = ? AND prepayment_id = ?', prepaymentId).n, 0);
  } finally {
    w.close();
  }
});

// --- the Vorschlag pin judged again under the lock -----------------------------------------------------------------

test('M13 (R3-H4e): void_vendor_credit judges the pin again under the lock: a void pinned on "posted, nothing set off" refuses status_changed when B sets the credit off in the gap', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, creditId } = draftCredit(t, 'm13');
    okr(postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'm13-vcp' }), 'post credit');
    const res = race(
      w,
      () => applyVendorCredit(w.b, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'm13-apply' }),
      () => voidVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'm13-void', expectStatus: 'posted', expectSettledMinor: 0 }),
    );
    // The release decided on a credit with nothing set off; voiding now would silently re-open the CHF 100.00 on the bill.
    assert.equal(res.ok, false, `the pinned void released a set-off it never saw: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'status_changed');
    assert.equal(one(t, 'SELECT status FROM vendor_credit WHERE workspace_id = ? AND id = ?', creditId).status, 'posted');
  } finally {
    w.close();
  }
});

test('M15 (R3-H4f): transition_document judges the pin again under the lock: a cancel pinned on "partly paid, CHF 500.00 settled" refuses status_changed when B pays more in the gap', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'm15-inv' });
    const pay = (amountMinor, key, ctx) =>
      recordPayment(ctx, {
        direction: 'incoming', date: '2026-07-19', amountMinor, bankAccountId: t.bankId, counterpartyId: t.customerId,
        allocations: [{ documentId: inv.id, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: key,
      });
    okr(pay(50000, 'm15-p1', t.ctx), 'first part');
    assert.equal(docStatus(t, inv.id), 'partially_paid');
    const res = race(
      w,
      () => pay(10000, 'm15-p2', w.b),
      () => transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'm15-cancel', expectStatus: 'partially_paid', expectSettledMinor: 50000 }),
    );
    // The status did not move (still partly paid); only the pinned amount did (CHF 500.00 -> CHF 600.00).
    assert.equal(res.ok, false, `the pinned cancel ran on an invoice that took CHF 100.00 more: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'status_changed');
    assert.equal(docStatus(t, inv.id), 'partially_paid');
  } finally {
    w.close();
  }
});

// --- void_supplier_prepayment's status re-check under the lock -----------------------------------------------------

test('M11 (R3-L3): void_supplier_prepayment re-checks the status under the lock: a void planned before B voids the same Anzahlung refuses; one reversal, one audit row, one void date', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const vendorId = okr(createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Werkstatt GmbH', idempotencyKey: 'm11-v' }), 'vendor').contact.id;
    const prepaymentId = prepayment(t, 'm11', vendorId);
    const res = race(
      w,
      () => voidSupplierPrepayment(w.b, { supplierPrepaymentId: prepaymentId, date: '2026-07-19', idempotencyKey: 'm11-b' }),
      () => voidSupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, date: '2026-07-20', idempotencyKey: 'm11-a' }),
    );
    assert.equal(res.ok, false, `the second void answered ok on an Anzahlung another process voided: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(one(t, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'reverse'", prepaymentId).n, 1);
    assert.equal(one(t, 'SELECT void_date FROM supplier_prepayment WHERE workspace_id = ? AND id = ?', prepaymentId).void_date, '2026-07-19');
  } finally {
    w.close();
  }
});
