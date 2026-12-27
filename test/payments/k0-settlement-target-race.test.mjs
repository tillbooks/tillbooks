// @ts-nocheck
/**
 * K0 re-critic R2-H1 (lane ruling R22: the second FAIL of one class, so the approach changed): every kind of target
 * a settlement can name is judged again under the write lock through ONE table (`payments/settlementTargets.ts`), and
 * a target another process moved between the plan and the write refuses `status_changed` with nothing written.
 *
 * One probe per kind in the table, the same shape each time: two connections on one book file (D12); process B moves
 * the target in the gap between A's plan and A's write transaction; A must refuse and post nothing. The sales
 * document rows (an invoice, a partly paid invoice, a credit note's refund payout) live in `k0-pay-cancel-race.test.mjs`
 * and the critic's R2-A2. The mirror order (the settlement commits first, then a void planned before it) is held for
 * the two purchase documents whose void judged its guards before the lock.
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
import { createContact, createDocument, transitionDocument } from '../../dist/core/sales/index.js';
import { targetsStillHold } from '../../dist/core/payments/settlementTargets.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { recordPayment, allocatePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun, reverseDunningFee } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import {
  createVendorBill,
  postVendorBill,
  voidVendorBill,
  correctVendorBill,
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
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setup, issueInvoice } from './support.mjs';

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-k0-targets-'));
  const location = join(dir, 'book.db');
  const t = setup({ location });
  const storeB = new SqliteStore({ location, clock: t.clock });
  const b = makeContext(storeB, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: t.workspaceId, ids: systemIdGen }) });
  return { t, b, close: () => { t.store.close(); storeB.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** Run `interloper` once, just before A's next write transaction opens (after A's plan, before its lock). */
function atNextTransaction(store, interloper) {
  const orig = store.tx.bind(store);
  let armed = true;
  store.tx = (fn) => {
    if (armed) {
      armed = false;
      interloper();
    }
    return orig(fn);
  };
  return () => { store.tx = orig; };
}

/** Every row of every table, to prove that a refusal wrote nothing. */
function rowsOf(store) {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) => [name, store.db.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(r)).sort()]));
}

/** A's call with B's write landing in the gap; B must succeed for the probe to mean anything. */
function race(w, interloper, act) {
  const restore = atNextTransaction(w.t.store, () => {
    const b = interloper();
    assert.equal(b.ok, true, `writer B: ${JSON.stringify(b).slice(0, 300)}`);
  });
  try {
    return act();
  } finally {
    restore();
  }
}

const okr = (res, label) => {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res).slice(0, 300)}`);
  return res;
};
const one = (t, sql, ...args) => t.store.db.prepare(sql).get(t.workspaceId, ...args);
const count = (t, table) => one(t, `SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).n;
const entries = (t) => count(t, 'journal_entry');
const statusIn = (t, table, id) => one(t, `SELECT status FROM ${table} WHERE workspace_id = ? AND id = ?`, id).status;

function refused(res, kind) {
  assert.equal(res.ok, false, `a settlement landed on a ${kind} moved under it: ${JSON.stringify(res).slice(0, 300)}`);
  assert.equal(res.error, 'status_changed', JSON.stringify(res).slice(0, 300));
  assert.equal(res.targetKind, kind);
}

/** A supplier and a posted bill of CHF 500.00 (no VAT, on 6500). */
function postedBill(t, seed, vendorId) {
  const vendor = vendorId ?? okr(createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Lieferant GmbH', idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const bill = okr(
    createVendorBill(t.ctx, { vendorId: vendor, billDate: '2026-07-10', amountMinor: 50000, amountIsGross: false, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: `${seed}-bill` }),
    'bill',
  );
  okr(postVendorBill(t.ctx, { vendorBillId: bill.vendorBillId, idempotencyKey: `${seed}-post` }), 'post bill');
  return { vendorId: vendor, billId: bill.vendorBillId };
}

/** A posted Lieferantengutschrift of CHF 100.00 correcting a posted bill. */
function postedCredit(t, seed) {
  const { vendorId, billId } = postedBill(t, seed);
  const credit = okr(createVendorCredit(t.ctx, { creditDate: '2026-07-12', amountMinor: 10000, correctsBillId: billId, idempotencyKey: `${seed}-vc` }), 'credit').vendorCreditId;
  okr(postVendorCredit(t.ctx, { vendorCreditId: credit, idempotencyKey: `${seed}-vcp` }), 'post credit');
  return { vendorId, billId, creditId: credit };
}

/** A posted Anzahlung of CHF 300.00 to a supplier (the book adds 1190 first: the KMU seed has none). */
function postedPrepayment(t, seed) {
  okr(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: `${seed}-1190` }), '1190');
  const vendorId = okr(createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Werkstatt GmbH', idempotencyKey: `${seed}-v` }), 'vendor').contact.id;
  const prepaymentId = okr(
    createSupplierPrepayment(t.ctx, { vendorId, amountMinor: 30000, date: '2026-07-02', bankAccountId: t.acc('1020'), idempotencyKey: `${seed}-sp` }),
    'prepayment',
  ).supplierPrepaymentId;
  return { vendorId, prepaymentId };
}

// --- vendor_bill -------------------------------------------------------------------------------------------------

test('vendor_bill: an outgoing payment planned before B voids the bill is refused status_changed, nothing posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId } = postedBill(t, 'vb');
    const before = { payments: count(t, 'payment'), entries: entries(t) };
    const res = race(w, () => voidVendorBill(w.b, { vendorBillId: billId, idempotencyKey: 'vb-b' }), () =>
      recordPayment(t.ctx, {
        direction: 'outgoing', date: '2026-07-19', amountMinor: 50000, bankAccountId: t.bankId, counterpartyId: vendorId,
        allocations: [{ vendorBillId: billId, amountMinor: 50000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'vb-pay',
      }),
    );
    refused(res, 'vendor_bill');
    assert.equal(res.expected, 'posted');
    assert.equal(res.current, 'void');
    assert.equal(statusIn(t, 'vendor_bill', billId), 'void');
    assert.equal(count(t, 'payment'), before.payments);
    assert.equal(entries(t), before.entries + 1, 'only B\'s reversal posted');
  } finally {
    w.close();
  }
});

test('vendor_bill: a parked supplier credit allocated to a bill B voids meanwhile is refused, the credit stays parked', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId } = postedBill(t, 'vba');
    // An outgoing payment with nothing allocated parks as a credit with the supplier.
    const parked = okr(
      recordPayment(t.ctx, {
        direction: 'outgoing', date: '2026-07-18', amountMinor: 50000, bankAccountId: t.bankId, counterpartyId: vendorId,
        allocations: [], intent: PAYMENT_INTENTS.record, idempotencyKey: 'vba-park',
      }),
      'parked payment',
    );
    const allocations = count(t, 'payment_allocation');
    const res = race(w, () => voidVendorBill(w.b, { vendorBillId: billId, idempotencyKey: 'vba-b' }), () =>
      allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: [{ vendorBillId: billId, amountMinor: 50000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'vba-alloc' }),
    );
    refused(res, 'vendor_bill');
    assert.equal(count(t, 'payment_allocation'), allocations);
  } finally {
    w.close();
  }
});

// --- dunning_fee -------------------------------------------------------------------------------------------------

test('dunning_fee: a payment of a booked Mahngebühr planned before B reverses the fee is refused status_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    okr(
      setCreditorProfile(t.ctx, {
        creditorName: 'Muster Grafik GmbH',
        address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
        qrIban: 'CH4431999123000889012',
      }),
      'creditor',
    );
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'df-inv' });
    okr(
      setDunningConfig(t.ctx, {
        levels: [
          { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: t.acc('3200') },
          { level: 2, daysOverdue: 20, feeMinor: 0 },
          { level: 3, daysOverdue: 30, feeMinor: 0 },
        ],
        idempotencyKey: 'df-cfg',
      }),
      'dunning config',
    );
    const proposed = okr(proposeDunningRun(t.ctx, { idempotencyKey: 'df-propose' }), 'propose');
    const issued = okr(issueDunningRun(t.ctx, { runId: proposed.runId, confirmed: true, idempotencyKey: 'df-issue' }), 'issue run');
    const item = issued.items.find((i) => i.documentId === inv.id);
    assert.equal(item.feeBooked, true);
    const before = count(t, 'payment');
    const res = race(w, () => reverseDunningFee(w.b, { runId: proposed.runId, idempotencyKey: 'df-b' }), () =>
      recordPayment(t.ctx, {
        direction: 'incoming', date: '2026-07-19', amountMinor: 2000, bankAccountId: t.bankId, counterpartyId: t.customerId,
        allocations: [{ dunningItemId: item.id, amountMinor: 2000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'df-pay',
      }),
    );
    refused(res, 'dunning_fee');
    assert.equal(res.expected, 'booked');
    assert.equal(res.current, 'reversed');
    assert.equal(count(t, 'payment'), before);
  } finally {
    w.close();
  }
});

// --- vendor_credit -----------------------------------------------------------------------------------------------

test('vendor_credit: a refund planned before B voids the credit is refused status_changed, nothing posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { creditId } = postedCredit(t, 'vcr');
    const before = count(t, 'vendor_credit_refund');
    const res = race(w, () => voidVendorCredit(w.b, { vendorCreditId: creditId, idempotencyKey: 'vcr-b' }), () =>
      refundVendorCredit(t.ctx, { vendorCreditId: creditId, amountMinor: 10000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'vcr-refund' }),
    );
    refused(res, 'vendor_credit');
    assert.equal(res.current, 'void');
    assert.equal(count(t, 'vendor_credit_refund'), before);
  } finally {
    w.close();
  }
});

test('vendor_credit: a set-off against a bill B voids meanwhile is refused status_changed, nothing is set off', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { creditId, vendorId } = postedCredit(t, 'vca');
    const { billId } = postedBill(t, 'vca2', vendorId);
    const before = count(t, 'vendor_credit_application');
    const res = race(w, () => voidVendorBill(w.b, { vendorBillId: billId, idempotencyKey: 'vca-b' }), () =>
      applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], date: '2026-07-19', idempotencyKey: 'vca-apply' }),
    );
    refused(res, 'vendor_bill');
    assert.equal(count(t, 'vendor_credit_application'), before);
  } finally {
    w.close();
  }
});

test('vendor_credit: a set-off planned before B voids the CREDIT is refused status_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { creditId, vendorId } = postedCredit(t, 'vcc');
    const { billId } = postedBill(t, 'vcc2', vendorId);
    const before = count(t, 'vendor_credit_application');
    const res = race(w, () => voidVendorCredit(w.b, { vendorCreditId: creditId, idempotencyKey: 'vcc-b' }), () =>
      applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], date: '2026-07-19', idempotencyKey: 'vcc-apply' }),
    );
    refused(res, 'vendor_credit');
    assert.equal(count(t, 'vendor_credit_application'), before);
  } finally {
    w.close();
  }
});

for (const [how, move] of [
  ['voids', (b, billId) => voidVendorBill(b, { vendorBillId: billId, date: '2026-07-19', idempotencyKey: 'vcb-b' })],
  ['corrects', (b, billId) => correctVendorBill(b, { vendorBillId: billId, idempotencyKey: 'vcb-b' })],
]) {
  test(`vendor_credit: a draft booked while B ${how} its bill is refused, no entry posts (D340)`, () => {
    const w = twoConnections();
    try {
      const { t, b } = w;
      okr(settingsSet(t.ctx, { key: 'bills.correct_booked', value: 'booking_day', idempotencyKey: 'vcb-set' }), 'setting');
      const { billId } = postedBill(t, 'vcb');
      const creditId = okr(
        createVendorCredit(t.ctx, { creditDate: '2026-07-12', correctsBillId: billId, amountMinor: 5000, taxCode: 'none', expenseAccountId: t.acc('6500'), idempotencyKey: 'vcb-c' }),
        'draft credit',
      ).vendorCreditId;
      let after = null;
      const r = race(
        w,
        () => {
          const moved = move(b, billId);
          after = rowsOf(b.store);
          return moved;
        },
        () => postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'vcb-post' }),
      );
      assert.deepEqual([r.ok, r.error, r.field, r.status], [false, 'invalid_input', 'correctsBillId', 'void']);
      assert.deepEqual(rowsOf(t.store), after, 'A wrote nothing');
    } finally {
      w.close();
    }
  });
}

test('vendor_credit, the mirror order: a void planned before B refunds the credit is refused, no reversal posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { creditId } = postedCredit(t, 'vcm');
    const before = entries(t);
    const res = race(w, () => refundVendorCredit(w.b, { vendorCreditId: creditId, amountMinor: 10000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'vcm-b' }), () =>
      voidVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'vcm-void' }),
    );
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 300));
    assert.equal(res.error, 'already_refunded');
    assert.equal(statusIn(t, 'vendor_credit', creditId), 'posted');
    assert.equal(entries(t), before + 1, 'only B\'s refund posted');
  } finally {
    w.close();
  }
});

// --- supplier_prepayment -----------------------------------------------------------------------------------------

test('supplier_prepayment: a refund planned before B voids the Anzahlung is refused status_changed, nothing posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { prepaymentId } = postedPrepayment(t, 'spr');
    const before = count(t, 'supplier_prepayment_refund');
    const res = race(w, () => voidSupplierPrepayment(w.b, { supplierPrepaymentId: prepaymentId, idempotencyKey: 'spr-b' }), () =>
      refundSupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, amountMinor: 30000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'spr-refund' }),
    );
    refused(res, 'supplier_prepayment');
    assert.equal(res.current, 'void');
    assert.equal(count(t, 'supplier_prepayment_refund'), before);
  } finally {
    w.close();
  }
});

test('supplier_prepayment: a set-off against a bill B voids meanwhile is refused status_changed, nothing is set off', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { prepaymentId, vendorId } = postedPrepayment(t, 'spa');
    const { billId } = postedBill(t, 'spa2', vendorId);
    const before = count(t, 'supplier_prepayment_application');
    const res = race(w, () => voidVendorBill(w.b, { vendorBillId: billId, idempotencyKey: 'spa-b' }), () =>
      applySupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, vendorBillId: billId, amountMinor: 30000, date: '2026-07-19', idempotencyKey: 'spa-apply' }),
    );
    refused(res, 'vendor_bill');
    assert.equal(count(t, 'supplier_prepayment_application'), before);
  } finally {
    w.close();
  }
});

test('supplier_prepayment, the mirror order: a void planned before B refunds the Anzahlung is refused, no reversal posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { prepaymentId } = postedPrepayment(t, 'spm');
    const before = entries(t);
    const res = race(w, () => refundSupplierPrepayment(w.b, { supplierPrepaymentId: prepaymentId, amountMinor: 30000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'spm-b' }), () =>
      voidSupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, idempotencyKey: 'spm-void' }),
    );
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 300));
    assert.equal(res.error, 'already_settled');
    assert.equal(statusIn(t, 'supplier_prepayment', prepaymentId), 'posted');
    assert.equal(entries(t), before + 1, 'only B\'s refund posted');
  } finally {
    w.close();
  }
});

// --- controls: nothing moved, everything settles -----------------------------------------------------------------

test('control: with no writer in the gap, every kind settles as before', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId } = postedBill(t, 'c1');
    okr(
      recordPayment(t.ctx, {
        direction: 'outgoing', date: '2026-07-19', amountMinor: 20000, bankAccountId: t.bankId, counterpartyId: vendorId,
        allocations: [{ vendorBillId: billId, amountMinor: 20000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'c1-pay',
      }),
      'bill payment',
    );
    const { creditId, vendorId: v2 } = postedCredit(t, 'c2');
    const { billId: bill2 } = postedBill(t, 'c2b', v2);
    okr(applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: bill2, amountMinor: 5000 }], date: '2026-07-19', idempotencyKey: 'c2-apply' }), 'credit set-off');
    okr(refundVendorCredit(t.ctx, { vendorCreditId: creditId, amountMinor: 5000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'c2-refund' }), 'credit refund');
    const { prepaymentId, vendorId: v3 } = postedPrepayment(t, 'c3');
    const { billId: bill3 } = postedBill(t, 'c3b', v3);
    okr(applySupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, vendorBillId: bill3, amountMinor: 10000, date: '2026-07-19', idempotencyKey: 'c3-apply' }), 'prepayment set-off');
    okr(refundSupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, amountMinor: 20000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'c3-refund' }), 'prepayment refund');
  } finally {
    w.close();
  }
});

// --- the table itself: both halves of the judgement bite -----------------------------------------------------------

test('targetsStillHold: a move between two settleable statuses still refuses (equality), a status nothing settles refuses (admits)', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'tbl-inv' });
  assert.equal(targetsStillHold(t.ctx, [{ kind: 'document', id: inv.id, expected: 'issued' }]), null, 'nothing moved');
  // issued -> sent: both admit a payment, but the plan judged `issued`, so the move refuses.
  okr(transitionDocument(t.ctx, { documentId: inv.id, to: 'sent', idempotencyKey: 'tbl-sent' }), 'send');
  const moved = targetsStillHold(t.ctx, [{ kind: 'document', id: inv.id, expected: 'issued' }]);
  assert.equal(moved?.error, 'status_changed');
  assert.equal(moved.current, 'sent');
  // A draft never admits a settlement, even when the caller expected exactly that status.
  const draft = okr(createDocument(t.ctx, { type: 'invoice', contactId: t.customerId, lines: [{ description: 'Beratung', unitPriceMinor: 1000, taxCode: 'UST81' }], idempotencyKey: 'tbl-draft' }), 'draft').document.id;
  const unsettleable = targetsStillHold(t.ctx, [{ kind: 'document', id: draft, expected: 'draft' }]);
  assert.equal(unsettleable?.error, 'status_changed');
  assert.equal(unsettleable.current, 'draft');
  // A gone row and an unknown kind refuse, never pass.
  for (const kind of ['document', 'vendor_bill', 'dunning_fee', 'vendor_credit', 'supplier_prepayment']) {
    const gone = targetsStillHold(t.ctx, [{ kind, id: 'gibt-es-nicht', expected: 'posted' }]);
    assert.equal(gone?.error, 'status_changed', kind);
    assert.equal(gone.current, null, kind);
  }
  assert.equal(targetsStillHold(t.ctx, [{ kind: 'erfunden', id: inv.id, expected: 'issued' }])?.reason, 'unknown_settlement_target');
  t.store.close();
});
