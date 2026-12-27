// @ts-nocheck
/**
 * Round 5 on claude/fix-approval-race-1812 (18.12.2026), units 4 and 5: payments, two connections on one SQLite
 * file (the Studio and `till mcp`, D12). Synthetic data only, every name invented.
 *
 * Unit 4, `reverse_payment`. The status was read before the transaction. A second connection reversing the same
 * payment in between filed the Storno under the derived key `['payment_reversal', id]`, so the first call's
 * `reverseOwnedEntry` REPLAYED it as ok, the unguarded UPDATE stamped `reversed_at` again and a second audit row
 * was written. Now the status is read again inside the transaction, the UPDATE is guarded on `posted` with a row
 * count of 1, and a refusal throws. INVARIANT: exactly one reversal entry, one `reversed_at` (the first caller's)
 * and one `reverse` audit row.
 *
 * Unit 5, `allocate_payment` and `record_payment`. The plan was made before the transaction with nothing capping
 * the sum. Now every target's settled amount (and for an allocation, the parked credit) is read again inside the
 * transaction before anything is written. INVARIANT: the allocations of a payment never exceed its credit, and an
 * invoice is never settled past its total.
 *
 * MUTANTS, each run on 18.12.2026 (the src line weakened, `npm run build`, this file run, src restored and rebuilt;
 * never committed). Test numbers are this file's. No unique index, trigger or replay key stands behind the checks:
 * every attempt runs under its own new key, and nothing in the schema caps an allocation sum.
 *  - M4a reverse: the in-transaction re-read off AND the UPDATE unguarded (the old code): test 1 red (ok,
 *    `reversed_at` overwritten). The two layers were not measured one at a time: either alone is meant to refuse
 *    the second reversal, so a mutant of one layer only is expected to stay green, and says nothing.
 *  - M5a allocate: `assertPlanStillHolds` not called in allocatePayment: test 3 red (CHF 1'200 allocated against a
 *    CHF 1'000 credit).
 *  - M5b record: `assertPlanStillHolds` not called in recordPayment: test 4 red (an invoice settled twice).
 * Every mutant bit, each on the defect itself: M4a answered ok with reversedAt overwritten, M5a left onAccountMinor at
 * -20000 (CHF 1'200 allocated of CHF 1'000), M5b left the invoice at paidMinor 216200 of 108100.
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
import { recordPayment, allocatePayment, releasePaymentAllocation, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setup, issueInvoice, GROSS_MINOR } from './support.mjs';

const on = (store, t, actor) =>
  makeContext(store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids: systemIdGen }) });
const one = (t, sql, ...args) => t.store.db.prepare(sql).get(t.workspaceId, ...args);
const memo = (t, verb) => one(t, 'SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND verb = ?', verb).n;

/** Run `interloper` once, the moment `store` opens its next transaction (before the caller's own read in it). */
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
  return () => {
    store.tx = orig;
  };
}

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-pay-race-'));
  const location = join(dir, 'book.db');
  const t = setup({ location });
  const storeB = new SqliteStore({ location, clock: t.clock });
  return {
    t,
    writerB: on(storeB, t, 'user_1'),
    close: () => {
      t.store.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const pay = (t, ctx, { amountMinor, allocations = [], key }) =>
  recordPayment(ctx, {
    direction: 'incoming',
    date: '2026-07-19',
    amountMinor,
    bankAccountId: t.bankId,
    counterpartyId: t.customerId,
    allocations,
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: key,
  });

test('1. unit 4, two connections: B reverses the payment the moment A\'s reversal opens its transaction: A is refused, one Storno, one stamp, one audit row', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rv-inv' });
    const paid = pay(t, t.ctx, { amountMinor: GROSS_MINOR, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], key: 'rv-pay' });
    assert.equal(paid.ok, true, JSON.stringify(paid));
    const memo0 = memo(t, 'reverse_payment');
    const restore = atNextTransaction(t.store, () => {
      const b = reversePayment(w.writerB, { paymentId: paid.paymentId, date: '2026-07-19', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b)}`);
    });
    let res;
    try {
      res = reversePayment(t.ctx, { paymentId: paid.paymentId, date: '2026-07-20', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `a second reversal answered ok: ${JSON.stringify(res).slice(0, 300)}`);
    assert.equal(res.error, 'already_reversed');
    // The money invariant: exactly one reversal, one stamp (B's), one audit row.
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?', paid.entryId).n, 1, 'one Storno');
    const row = one(t, 'SELECT status, reversed_at FROM payment WHERE workspace_id = ? AND id = ?', paid.paymentId);
    assert.equal(row.status, 'reversed');
    assert.equal(row.reversed_at, '2026-07-19', 'the first reversal\'s date stands');
    assert.equal(one(t, "SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payment' AND entity_id = ? AND action = 'reverse'", paid.paymentId).n, 1, 'one audit row');
    assert.equal(memo(t, 'reverse_payment'), memo0 + 1, 'only B\'s reversal is memoised');
  } finally {
    w.close();
  }
});

test('1b. two connections: B moves the money to another invoice the moment A\'s reversal opens its transaction: both invoices are open again', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const first = issueInvoice(t.ctx, { contactId: t.customerId, key: 'mv-a' });
    const second = issueInvoice(t.ctx, { contactId: t.customerId, key: 'mv-b' });
    const before = one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', second.id).status;
    const paid = pay(t, t.ctx, { amountMinor: GROSS_MINOR, allocations: [{ documentId: first.id, amountMinor: GROSS_MINOR }], key: 'mv-pay' });
    const allocationId = one(t, 'SELECT id FROM payment_allocation WHERE workspace_id = ? AND payment_id = ?', paid.paymentId).id;
    const restore = atNextTransaction(t.store, () => {
      const off = releasePaymentAllocation(w.writerB, { allocationId, intent: PAYMENT_INTENTS.release, idempotencyKey: 'mv-off' });
      assert.equal(off.ok, true, JSON.stringify(off));
      const on = allocatePayment(w.writerB, { paymentId: paid.paymentId, allocations: [{ documentId: second.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'mv-on' });
      assert.equal(on.ok, true, JSON.stringify(on));
    });
    let res;
    try {
      res = reversePayment(t.ctx, { paymentId: paid.paymentId, date: '2026-07-20', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'mv-rev' });
    } finally {
      restore();
    }
    assert.equal(res.ok, true, JSON.stringify(res));
    for (const id of [first.id, second.id]) assert.equal(one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', id).status, before);
  } finally {
    w.close();
  }
});

test('2. unit 4: one connection, a second reversal under a new key is already_reversed and writes nothing; a replay answers the first', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rv2-inv' });
    const paid = pay(t, t.ctx, { amountMinor: GROSS_MINOR, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], key: 'rv2-pay' });
    const first = reversePayment(t.ctx, { paymentId: paid.paymentId, date: '2026-07-19', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv2-a' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(reversePayment(t.ctx, { paymentId: paid.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv2-a' }), first);
    const audit0 = one(t, 'SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?').n;
    const memo0 = memo(t, 'reverse_payment');
    assert.equal(reversePayment(t.ctx, { paymentId: paid.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rv2-b' }).error, 'already_reversed');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?').n, audit0, 'no audit row');
    assert.equal(memo(t, 'reverse_payment'), memo0, 'no memo');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?', paid.entryId).n, 1, 'one Storno');
  } finally {
    w.close();
  }
});

test('3. unit 5, two connections: B allocates CHF 600 of a CHF 1\'000 credit the moment A\'s CHF 600 opens its transaction: A is refused, the allocations never exceed the credit', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const i1 = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 60000, taxCode: 'none', key: 'al-i1' });
    const i2 = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 60000, taxCode: 'none', key: 'al-i2' });
    const parked = pay(t, t.ctx, { amountMinor: 100000, key: 'al-pay' });
    assert.equal(parked.ok, true, JSON.stringify(parked));
    assert.equal(parked.onAccountMinor, 100000);
    const memo0 = memo(t, 'allocate_payment');
    const restore = atNextTransaction(t.store, () => {
      const b = allocatePayment(w.writerB, { paymentId: parked.paymentId, allocations: [{ documentId: i2.id, amountMinor: 60000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'al-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b)}`);
    });
    let res;
    try {
      res = allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: [{ documentId: i1.id, amountMinor: 60000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'al-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `allocated past the credit: ${JSON.stringify(res).slice(0, 300)}`);
    assert.equal(res.error, 'credit_changed');
    assert.equal(res.plannedAvailableMinor, 100000);
    assert.equal(res.availableMinor, 40000);
    const allocated = one(t, 'SELECT COALESCE(SUM(payment_amount_minor), 0) AS n FROM payment_allocation WHERE workspace_id = ? AND payment_id = ?', parked.paymentId).n;
    assert.equal(allocated, 60000, 'the invariant: allocations never exceed the CHF 1\'000 credit');
    assert.equal(memo(t, 'allocate_payment'), memo0 + 1, 'only B\'s allocation is memoised');
    // Read again: the CHF 400 left goes to the first invoice under the same key.
    const rest = allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: [{ documentId: i1.id, amountMinor: 40000 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'al-a' });
    assert.equal(rest.ok, true, JSON.stringify(rest));
    assert.equal(rest.onAccountMinor, 0);
  } finally {
    w.close();
  }
});

test('4. unit 5, two connections: B records the full payment of an invoice the moment A\'s opens its transaction: A is refused, the invoice is settled once', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rp-inv' });
    const memo0 = memo(t, 'record_payment');
    const payments0 = one(t, 'SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').n;
    const restore = atNextTransaction(t.store, () => {
      const b = pay(t, w.writerB, { amountMinor: GROSS_MINOR, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], key: 'rp-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b)}`);
    });
    let res;
    try {
      res = pay(t, t.ctx, { amountMinor: GROSS_MINOR, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], key: 'rp-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `the invoice was settled twice: ${JSON.stringify(res).slice(0, 300)}`);
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(res.plannedPaidMinor, 0);
    assert.equal(res.paidMinor, GROSS_MINOR);
    const settled = one(
      t,
      `SELECT COALESCE(SUM(a.amount_minor), 0) AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_id = ? AND p.status = 'posted'`,
      inv.id,
    ).n;
    assert.equal(settled, GROSS_MINOR, 'the invariant: the invoice is settled exactly once');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').n, payments0 + 1, 'one payment, B\'s');
    assert.equal(memo(t, 'record_payment'), memo0 + 1);
  } finally {
    w.close();
  }
});
