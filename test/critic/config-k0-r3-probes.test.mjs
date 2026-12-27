// @ts-nocheck
/**
 * K0 re-critic round 3 (non-author): probes of the settlement class (a settlement or its undoing judged before the
 * write lock against a target another process moves in the gap). Two connections on one book file (D12); B writes in
 * the gap between A's plan and A's write transaction. A probe that fails on the branch is marked `todo` with its
 * finding id; a passing probe stays as a regression test.
 *
 * SYNTHETIC BY CONSTRUCTION: every supplier, customer, account and amount here is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { createContact, transitionDocument } from '../../dist/core/sales/index.js';
import { recordPayment, allocatePayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setDunningConfig, proposeDunningRun, issueDunningRun, reverseDunningFee } from '../../dist/core/dunning/index.js';
import { setCreditorProfile } from '../../dist/core/setup/index.js';
import { createVendorBill, postVendorBill, createVendorCredit, postVendorCredit, voidVendorBill, voidVendorCredit } from '../../dist/core/purchase/index.js';
import { setup, issueInvoice } from '../payments/support.mjs';
import { createBankAccount, setCreditorBankProfile, createPaymentBatch } from '../../dist/core/banking/index.js';
import { applyVendorCredit, refundVendorCredit, createSupplierPrepayment, applySupplierPrepayment, refundSupplierPrepayment, voidSupplierPrepayment } from '../../dist/core/purchase/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-k0r3-'));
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
const balanceOf = (t, number) =>
  one(
    t,
    `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
       JOIN account a ON a.id = l.account_id
      WHERE e.workspace_id = ? AND a.number = ?`,
    number,
  ).n;

function dunningBook(t, seed) {
  okr(
    setCreditorProfile(t.ctx, {
      creditorName: 'Muster Grafik GmbH',
      address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
      qrIban: 'CH4431999123000889012',
    }),
    'creditor',
  );
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: `${seed}-inv` });
  okr(
    setDunningConfig(t.ctx, {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: t.acc('3200') },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: `${seed}-cfg`,
    }),
    'dunning config',
  );
  const proposed = okr(proposeDunningRun(t.ctx, { idempotencyKey: `${seed}-propose` }), 'propose');
  const issued = okr(issueDunningRun(t.ctx, { runId: proposed.runId, confirmed: true, idempotencyKey: `${seed}-issue` }), 'issue run');
  const item = issued.items.find((i) => i.documentId === inv.id);
  assert.equal(item.feeBooked, true);
  return { inv, runId: proposed.runId, item };
}

function feePayment(t, item, key, ctx = t.ctx) {
  return recordPayment(ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor: 2000, bankAccountId: t.bankId, counterpartyId: t.customerId,
    allocations: [{ dunningItemId: item.id, amountMinor: 2000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: key,
  });
}

// --- R3-H1: dunning_fee, the mirror order (settle first, then the reversal planned before it) ----------------------

test('R3-H1 control: one connection, a paid Mahngebühr refuses its reversal fee_settled (today)', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { runId, item } = dunningBook(t, 'h1c');
    okr(feePayment(t, item, 'h1c-pay'), 'pay fee');
    const res = reverseDunningFee(t.ctx, { runId, idempotencyKey: 'h1c-rev' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'fee_settled');
  } finally {
    w.close();
  }
});

test('R3-H1: a fee reversal planned before B pays the Mahngebühr is refused, the paid fee is not reversed', { todo: 'K0L: R3-H1' }, () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { runId, item } = dunningBook(t, 'h1');
    const entriesBefore = one(t, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').n;
    const res = race(w, () => feePayment(t, item, 'h1-pay', w.b), () => reverseDunningFee(t.ctx, { runId, idempotencyKey: 'h1-rev' }));
    const entriesAfter = one(t, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').n;
    // The payment of CHF 20.00 is on the fee; a reversal on top would credit 1100 a second time for the same CHF 20.00.
    assert.equal(res.ok, false, `the paid fee was reversed: ${JSON.stringify(res).slice(0, 300)}; entries ${entriesBefore} -> ${entriesAfter}`);
    assert.equal(entriesAfter, entriesBefore + 1, 'only the payment entry is new');
  } finally {
    w.close();
  }
});

// --- R3-H2: a vendor credit posted twice from two connections -----------------------------------------------------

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

test('R3-H2: a draft Lieferantengutschrift posted on two connections at once books ONE entry', { todo: 'K0L: R3-H2' }, () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { creditId } = draftCredit(t, 'h2');
    const before = balanceOf(t, '2000');
    const res = race(w, () => postVendorCredit(w.b, { vendorCreditId: creditId, idempotencyKey: 'h2-b' }), () =>
      postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'h2-a' }),
    );
    const moved = balanceOf(t, '2000') - before;
    const entries = one(t, "SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND description LIKE 'Lieferantengutschrift%'").n;
    assert.equal(entries, 1, `the credit of CHF 100.00 is booked ${entries} times (2000 moved by ${moved}); A answered ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(moved, 10000);
  } finally {
    w.close();
  }
});

// --- R3-H3: reverse_payment, the mirror order of allocate_payment (the parked credit allocated in the gap) ---------

function parked(t, key, ctx = t.ctx) {
  return recordPayment(ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor: 108100, bankAccountId: t.bankId, counterpartyId: t.customerId,
    allocations: [], intent: PAYMENT_INTENTS.record, idempotencyKey: key,
  });
}
const docStatus = (t, id) => one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', id).status;
const liveSettled = (t, id) =>
  one(
    t,
    `SELECT COALESCE(SUM(a.amount_minor), 0) AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
      WHERE a.workspace_id = ? AND a.target_kind = 'document' AND a.target_id = ? AND p.status = 'posted'`,
    id,
  ).n;

test('R3-H3 control: one connection, reversing an allocated parked payment re-opens the invoice', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'h3c-inv' });
    const pay = okr(parked(t, 'h3c-pay'), 'parked payment');
    okr(allocatePayment(t.ctx, { paymentId: pay.paymentId, allocations: [{ documentId: inv.id, amountMinor: 108100 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'h3c-alloc' }), 'allocate');
    assert.equal(docStatus(t, inv.id), 'settled');
    okr(reversePayment(t.ctx, { paymentId: pay.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'h3c-rev' }), 'reverse');
    assert.equal(liveSettled(t, inv.id), 0);
    assert.notEqual(docStatus(t, inv.id), 'settled');
  } finally {
    w.close();
  }
});

test('R3-H3: a reversal planned before B allocates the parked credit leaves no invoice settled by a reversed payment', { todo: 'K0L: R3-H3' }, () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'h3-inv' });
    const pay = okr(parked(t, 'h3-pay'), 'parked payment');
    const res = race(
      w,
      () => allocatePayment(w.b, { paymentId: pay.paymentId, allocations: [{ documentId: inv.id, amountMinor: 108100 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'h3-alloc' }),
      () => reversePayment(t.ctx, { paymentId: pay.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'h3-rev' }),
    );
    const status = docStatus(t, inv.id);
    const settled = liveSettled(t, inv.id);
    // Either the reversal refuses (the payment moved under it), or it re-opens what it un-settles. Never both: an
    // invoice of CHF 1'081.00 that nothing pays any more, still marked settled (refused for a real payment later).
    assert.ok(!(res.ok && status === 'settled' && settled === 0), `reversal ok=${res.ok}, invoice status ${status}, live settled ${settled}`);
    if (res.ok) {
      const next = recordPayment(t.ctx, {
        direction: 'incoming', date: '2026-07-20', amountMinor: 108100, bankAccountId: t.bankId, counterpartyId: t.customerId,
        allocations: [{ documentId: inv.id, amountMinor: 108100 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'h3-next',
      });
      assert.equal(next.ok, true, `the customer's real payment is refused: ${JSON.stringify(next).slice(0, 200)}`);
    }
  } finally {
    w.close();
  }
});

// --- R3-M1: a payment run (pain.001) is a settlement plan too: run creation against a set-off, both orders ---------

const IBAN = 'CH93 0076 2011 6238 5295 7';
function runBook(t, seed) {
  const { vendorId, billId, creditId } = draftCredit(t, seed);
  okr(postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: `${seed}-vcp` }), 'post credit');
  const bankAccountId = okr(createBankAccount(t.ctx, { name: `Konto ${seed}`, iban: IBAN, ledgerAccountId: t.acc('1020'), idempotencyKey: `${seed}-ba` }), 'bank account').bankAccountId;
  okr(setCreditorBankProfile(t.ctx, { vendorId, iban: IBAN, idempotencyKey: `${seed}-cbp` }), 'creditor');
  return { vendorId, billId, creditId, bankAccountId };
}
const runOf = (t, batchId, billId) => one(t, 'SELECT amount_minor FROM payment_batch_item WHERE workspace_id = ? AND batch_id = ? AND vendor_bill_id = ?', batchId, billId);
const billOpen = (t, billId) =>
  one(t, 'SELECT payable_minor FROM vendor_bill WHERE workspace_id = ? AND id = ?', billId).payable_minor -
  one(t, 'SELECT COALESCE(SUM(amount_minor), 0) AS n FROM vendor_credit_application WHERE workspace_id = ? AND vendor_bill_id = ?', billId).n;

test('R3-M1 control: one connection, a bill in a live run refuses a set-off (in_payment_run), and a set-off bill runs for its open amount', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, creditId, bankAccountId } = runBook(t, 'm1c');
    const batch = okr(createPaymentBatch(t.ctx, { bankAccountId, itemIds: [billId], executionDate: '2026-07-25', openCredits: 'name', idempotencyKey: 'm1c-run' }), 'run');
    const res = applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'm1c-apply' });
    assert.equal(res.error, 'in_payment_run', JSON.stringify(res).slice(0, 200));
    assert.equal(runOf(t, batch.batchId ?? batch.batch?.id, billId).amount_minor, 50000);
  } finally {
    w.close();
  }
});

test('R3-M1a: a set-off planned before B puts the bill in a payment run is refused; the run never pays more than is open', { todo: 'K0L: R3-M1' }, () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, creditId, bankAccountId } = runBook(t, 'm1a');
    let batchId;
    const res = race(
      w,
      () => {
        const r = createPaymentBatch(w.b, { bankAccountId, itemIds: [billId], executionDate: '2026-07-25', openCredits: 'name', idempotencyKey: 'm1a-run' });
        batchId = r.batchId ?? r.batch?.id;
        return r;
      },
      () => applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'm1a-apply' }),
    );
    const runPays = runOf(t, batchId, billId).amount_minor;
    // Bill CHF 500.00; credit CHF 100.00 set off; the run transfers CHF 500.00 for a debt of CHF 400.00.
    assert.ok(runPays <= billOpen(t, billId), `set-off ok=${res.ok}; the run pays ${runPays} on an open ${billOpen(t, billId)}`);
  } finally {
    w.close();
  }
});

test('R3-M1b: a run planned before B sets a credit off against the bill never pays more than is open', { todo: 'K0L: R3-M1' }, () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, creditId, bankAccountId } = runBook(t, 'm1b');
    const res = race(
      w,
      () => applyVendorCredit(w.b, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'm1b-apply' }),
      () => createPaymentBatch(t.ctx, { bankAccountId, itemIds: [billId], executionDate: '2026-07-25', openCredits: 'name', idempotencyKey: 'm1b-run' }),
    );
    if (res.ok) {
      const runPays = runOf(t, res.batchId ?? res.batch?.id, billId).amount_minor;
      assert.ok(runPays <= billOpen(t, billId), `the run pays ${runPays} on an open ${billOpen(t, billId)}`);
    }
  } finally {
    w.close();
  }
});

test('R3-M1c: a run planned before B voids the bill is refused; no run carries a void bill', { todo: 'K0L: R3-M1' }, () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, bankAccountId } = runBook(t, 'm1v');
    const res = race(
      w,
      () => voidVendorBill(w.b, { vendorBillId: billId, idempotencyKey: 'm1v-void' }),
      () => createPaymentBatch(t.ctx, { bankAccountId, itemIds: [billId], executionDate: '2026-07-25', openCredits: 'name', idempotencyKey: 'm1v-run' }),
    );
    assert.equal(res.ok, false, `a payment run was created for a void bill: ${JSON.stringify(res).slice(0, 200)}`);
  } finally {
    w.close();
  }
});

// --- R3-L1: the census lets a settlement slip past (static, reads the source) --------------------------------------

const SRC = new URL('../../src/', import.meta.url).pathname;
// The census's own pattern and classification, read from its source (closed by the fixer: the census widened its
// pattern and classifies both tables).
const CENSUS = readFileSync(new URL('../payments/settlement-targets-census.test.mjs', import.meta.url), 'utf8');
const censusPattern = /const CENSUS_PATTERN = \/(.+)\/g;/.exec(CENSUS);
assert.ok(censusPattern, 'the census no longer declares CENSUS_PATTERN: point this probe at its new home');
const CENSUS_PATTERN = new RegExp(censusPattern[1], 'g');

test('R3-L1: the census pattern sees every table that sets money off against an open item or plans its payment', () => {
  // Each of these is written by a verb that settles or plans to settle an open item, judged before the write lock.
  const expected = [
    ['core/hr/advances.ts', 'expense_advance_offset'],
    ['core/banking/pain001.ts', 'payment_batch_item'],
  ];
  const missed = expected.filter(([file, table]) => {
    const text = readFileSync(join(SRC, file), 'utf8');
    assert.match(text, new RegExp(`INSERT INTO ${table}\\b`), `${file} no longer writes ${table}: the probe is stale`);
    return ![...text.matchAll(CENSUS_PATTERN)].some((m) => m[1] === table);
  });
  assert.deepEqual(missed, [], `the census never classifies: ${missed.map(([, t]) => t).join(', ')}`);
  for (const [, table] of expected) assert.match(CENSUS, new RegExp(`\\n  ${table}:`), `the census catches ${table} but does not classify it`);
});


// --- R3-H4: the open-amount re-checks under the lock in the two set-off verbs (mutants M6 and M9 survived) ----------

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

test('R3-H4a: a set-off planned before B pays the bill in full is refused open_amount_changed; the bill is never over-settled', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { vendorId, billId, creditId } = draftCredit(t, 'h4a');
    okr(postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'h4a-vcp' }), 'post credit');
    const res = race(w, () => billPay(t, vendorId, billId, 'h4a-pay', w.b), () =>
      applyVendorCredit(t.ctx, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'h4a-apply' }),
    );
    assert.equal(res.ok, false, `a CHF 100.00 set-off landed on a bill of CHF 500.00 paid in full: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(billSettled(t, billId), 50000);
  } finally {
    w.close();
  }
});

test('R3-H4b: an Anzahlung set-off planned before B pays the bill in full is refused open_amount_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    okr(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'h4b-1190' }), '1190');
    const { vendorId, billId } = draftCredit(t, 'h4b');
    const prepaymentId = okr(
      createSupplierPrepayment(t.ctx, { vendorId, amountMinor: 30000, date: '2026-07-02', bankAccountId: t.acc('1020'), idempotencyKey: 'h4b-sp' }),
      'prepayment',
    ).supplierPrepaymentId;
    const res = race(w, () => billPay(t, vendorId, billId, 'h4b-pay', w.b), () =>
      applySupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, vendorBillId: billId, amountMinor: 30000, date: '2026-07-19', idempotencyKey: 'h4b-apply' }),
    );
    assert.equal(res.ok, false, `a CHF 300.00 Anzahlung set-off landed on a bill of CHF 500.00 paid in full: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(billSettled(t, billId), 50000);
  } finally {
    w.close();
  }
});

test('R3-H4c: a credit refund planned before B sets the whole credit off is refused open_amount_changed; the credit is used once', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, creditId } = draftCredit(t, 'h4c');
    okr(postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'h4c-vcp' }), 'post credit');
    const res = race(
      w,
      () => applyVendorCredit(w.b, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'h4c-apply' }),
      () => refundVendorCredit(t.ctx, { vendorCreditId: creditId, amountMinor: 10000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'h4c-refund' }),
    );
    assert.equal(res.ok, false, `a CHF 100.00 credit was set off AND paid back: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
  } finally {
    w.close();
  }
});

test('R3-H4d: an Anzahlung refund planned before B sets it off in full is refused open_amount_changed', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    okr(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'h4d-1190' }), '1190');
    const { vendorId, billId } = draftCredit(t, 'h4d');
    const prepaymentId = okr(
      createSupplierPrepayment(t.ctx, { vendorId, amountMinor: 30000, date: '2026-07-02', bankAccountId: t.acc('1020'), idempotencyKey: 'h4d-sp' }),
      'prepayment',
    ).supplierPrepaymentId;
    const res = race(
      w,
      () => applySupplierPrepayment(w.b, { supplierPrepaymentId: prepaymentId, vendorBillId: billId, amountMinor: 30000, date: '2026-07-19', idempotencyKey: 'h4d-apply' }),
      () => refundSupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, amountMinor: 30000, bankAccountId: t.acc('1020'), date: '2026-07-19', idempotencyKey: 'h4d-refund' }),
    );
    assert.equal(res.ok, false, `a CHF 300.00 Anzahlung was set off AND paid back: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'open_amount_changed');
  } finally {
    w.close();
  }
});

// --- R3-L3: void_supplier_prepayment's in-lock status re-check did not bite (mutant M11 survived the slice) ---------

test('R3-L3: a void planned before B voids the same Anzahlung refuses; one reversal, one audit row, one void date', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    okr(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'l3-1190' }), '1190');
    const vendorId = okr(createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Werkstatt GmbH', idempotencyKey: 'l3-v' }), 'vendor').contact.id;
    const prepaymentId = okr(
      createSupplierPrepayment(t.ctx, { vendorId, amountMinor: 30000, date: '2026-07-02', bankAccountId: t.acc('1020'), idempotencyKey: 'l3-sp' }),
      'prepayment',
    ).supplierPrepaymentId;
    const res = race(
      w,
      () => voidSupplierPrepayment(w.b, { supplierPrepaymentId: prepaymentId, date: '2026-07-19', idempotencyKey: 'l3-b' }),
      () => voidSupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaymentId, date: '2026-07-20', idempotencyKey: 'l3-a' }),
    );
    assert.equal(res.ok, false, `the second void answered ok on an Anzahlung another process voided: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(one(t, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'reverse'", prepaymentId).n, 1);
    assert.equal(one(t, 'SELECT void_date FROM supplier_prepayment WHERE workspace_id = ? AND id = ?', prepaymentId).void_date, '2026-07-19');
  } finally {
    w.close();
  }
});

// --- R3-H4e: the pinned void of a credit, judged again under the lock (mutant M13 survived the slice) ---------------

test('R3-H4e: a void pinned on "posted, nothing set off" refuses status_changed when B sets the credit off in the gap', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const { billId, creditId } = draftCredit(t, 'h4e');
    okr(postVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'h4e-vcp' }), 'post credit');
    const res = race(
      w,
      () => applyVendorCredit(w.b, { vendorCreditId: creditId, applications: [{ vendorBillId: billId, amountMinor: 10000 }], idempotencyKey: 'h4e-apply' }),
      () => voidVendorCredit(t.ctx, { vendorCreditId: creditId, idempotencyKey: 'h4e-void', expectStatus: 'posted', expectSettledMinor: 0 }),
    );
    // The release decided on a credit with nothing set off; voiding now would silently re-open the CHF 100.00 on the bill.
    assert.equal(res.ok, false, `the pinned void released a set-off it never saw: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'status_changed');
    assert.equal(one(t, 'SELECT status FROM vendor_credit WHERE workspace_id = ? AND id = ?', creditId).status, 'posted');
  } finally {
    w.close();
  }
});

// --- R3-H4f: the pinned cancel of a partly paid invoice, judged again under the lock (mutant M15 survived) -----------

test('R3-H4f: a cancel pinned on "partly paid, CHF 500.00 settled" refuses status_changed when B pays more in the gap', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'h4f-inv' });
    const pay = (amountMinor, key, ctx) =>
      recordPayment(ctx, {
        direction: 'incoming', date: '2026-07-19', amountMinor, bankAccountId: t.bankId, counterpartyId: t.customerId,
        allocations: [{ documentId: inv.id, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: key,
      });
    okr(pay(50000, 'h4f-p1', t.ctx), 'first part');
    assert.equal(docStatus(t, inv.id), 'partially_paid');
    const res = race(
      w,
      () => pay(10000, 'h4f-p2', w.b),
      () => transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'h4f-cancel', expectStatus: 'partially_paid', expectSettledMinor: 50000 }),
    );
    // The status did not move (still partly paid); only the pinned amount did (CHF 500.00 -> CHF 600.00).
    assert.equal(res.ok, false, `the pinned cancel ran on an invoice that took CHF 100.00 more: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'status_changed');
    assert.equal(docStatus(t, inv.id), 'partially_paid');
  } finally {
    w.close();
  }
});
