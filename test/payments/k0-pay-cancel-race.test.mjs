// @ts-nocheck
/**
 * K0 critic H1: a payment planned on an issued invoice must not land after another process cancelled that invoice.
 *
 * Two connections on one book file (D12). Process B cancels the invoice in the gap between A's plan and A's write
 * transaction. Before the fix the amount check passed (nothing was paid), the payment posted against the reversed
 * receivable, and the status guard compared a status read inside the same transaction, so `cancelled` became
 * `settled`. Now both payment doors (`recordPayment`, `allocatePayment`) re-read the document's status under the lock
 * against the status the plan was judged on and refuse `status_changed`, and nothing of the payment commits.
 *
 * Synthetic by construction: invented customer, CHF 1'081.00 invoice.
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
import { transitionDocument } from '../../dist/core/sales/index.js';
import { recordPayment, allocatePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setup, issueInvoice, GROSS_MINOR } from './support.mjs';

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-k0-pay-'));
  const location = join(dir, 'book.db');
  const t = setup({ location });
  const storeB = new SqliteStore({ location, clock: t.clock });
  const b = makeContext(storeB, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: t.workspaceId, ids: systemIdGen }) });
  return { t, b, close: () => { t.store.close(); storeB.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** Run `interloper` once, just before A's next write transaction opens. */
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

const one = (t, sql, ...args) => t.store.db.prepare(sql).get(t.workspaceId, ...args);
const statusOf = (t, id) => one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', id).status;
const allocationsOn = (t, id) => one(t, "SELECT COUNT(*) AS n FROM payment_allocation WHERE workspace_id = ? AND target_id = ?", id).n;

test('recordPayment: an invoice cancelled between plan and write is refused status_changed, no payment posts', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'rp-inv' });
    const paymentsBefore = one(t, 'SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').n;
    const restore = atNextTransaction(t.store, () => {
      assert.equal(transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'rp-b' }).ok, true);
    });
    let res;
    try {
      res = recordPayment(t.ctx, {
        direction: 'incoming', date: '2026-07-19', amountMinor: GROSS_MINOR, bankAccountId: t.bankId, counterpartyId: t.customerId,
        allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'rp-pay',
      });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
    assert.equal(res.error, 'status_changed');
    assert.equal(res.expected, 'issued');
    assert.equal(res.current, 'cancelled');
    assert.equal(statusOf(t, inv.id), 'cancelled');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').n, paymentsBefore, 'no payment row');
    assert.equal(allocationsOn(t, inv.id), 0);
  } finally {
    w.close();
  }
});

test('allocatePayment: a Guthaben applied to an invoice cancelled meanwhile is refused status_changed, the credit stays parked', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'ap-inv' });
    const parked = recordPayment(t.ctx, {
      direction: 'incoming', date: '2026-07-19', amountMinor: GROSS_MINOR, bankAccountId: t.bankId, counterpartyId: t.customerId,
      intent: PAYMENT_INTENTS.record, idempotencyKey: 'ap-park',
    });
    assert.equal(parked.ok, true, JSON.stringify(parked));
    const restore = atNextTransaction(t.store, () => {
      assert.equal(transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'ap-b' }).ok, true);
    });
    let res;
    try {
      res = allocatePayment(t.ctx, {
        paymentId: parked.paymentId, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'ap-alloc',
      });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
    assert.equal(res.error, 'status_changed');
    assert.equal(statusOf(t, inv.id), 'cancelled');
    assert.equal(allocationsOn(t, inv.id), 0);
  } finally {
    w.close();
  }
});

const pay = (t, ctx, invId, amountMinor, key) =>
  recordPayment(ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor, bankAccountId: t.bankId, counterpartyId: t.customerId,
    allocations: [{ documentId: invId, amountMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: key,
  });

test('K0 re-critic R2-H2: a second partial payment planned before B cancels the PARTLY PAID invoice is refused, nothing posts against the Storno', () => {
  // The guarded status write cannot catch this one: the plan judged `partially_paid` and derives `partially_paid` again,
  // so the write is a no-op. Only the plan check under the lock (`assertPlanStillHolds` through `targetsStillHold`) stands.
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'pp-inv' });
    assert.equal(pay(t, t.ctx, inv.id, 30000, 'pp-first').ok, true);
    assert.equal(statusOf(t, inv.id), 'partially_paid');
    const paymentsBefore = one(t, 'SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').n;
    const restore = atNextTransaction(t.store, () => {
      assert.equal(transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'pp-b' }).ok, true);
    });
    let res;
    try {
      res = pay(t, t.ctx, inv.id, 20000, 'pp-second');
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `a payment posted against an invoice cancelled under it: ${JSON.stringify(res).slice(0, 200)}`);
    assert.equal(res.error, 'status_changed');
    assert.equal(res.expected, 'partially_paid');
    assert.equal(res.current, 'cancelled');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').n, paymentsBefore, 'no second payment row');
    assert.equal(allocationsOn(t, inv.id), 1, 'only the first payment\'s allocation');
    assert.equal(statusOf(t, inv.id), 'cancelled');
  } finally {
    w.close();
  }
});

test('K0 re-critic R2-L2: the amount is judged before the status, so a racing payment answers open_amount_changed, one payment posts', () => {
  // B pays CHF 500.00 in the gap: the invoice's settled amount AND its status (issued -> partially_paid) moved. The
  // amount is checked first, so A hears what actually happened (another payment), never a status move.
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'or-inv' });
    const restore = atNextTransaction(t.store, () => {
      assert.equal(pay(t, w.b, inv.id, 50000, 'or-b').ok, true);
    });
    let res;
    try {
      res = pay(t, t.ctx, inv.id, GROSS_MINOR, 'or-a');
    } finally {
      restore();
    }
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
    assert.equal(res.error, 'open_amount_changed');
    assert.equal(res.plannedPaidMinor, 0);
    assert.equal(res.paidMinor, 50000);
    assert.equal(one(t, "SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ? AND status = 'posted'").n, 1);
    assert.equal(statusOf(t, inv.id), 'partially_paid');
  } finally {
    w.close();
  }
});

test('control: with no interloper the same payment settles the invoice (the guard refuses only a real move)', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'ok-inv' });
    const res = recordPayment(t.ctx, {
      direction: 'incoming', date: '2026-07-19', amountMinor: GROSS_MINOR, bankAccountId: t.bankId, counterpartyId: t.customerId,
      allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'ok-pay',
    });
    assert.equal(res.ok, true, JSON.stringify(res).slice(0, 200));
    assert.equal(statusOf(t, inv.id), 'settled');
  } finally {
    w.close();
  }
});
