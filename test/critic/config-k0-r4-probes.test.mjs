// @ts-nocheck
/**
 * K0 re-critic round 4 (non-author): probes against slice K0 as narrowed by lane ruling R34.
 *
 * R4-X1 is a race OUTSIDE the K0 claims (the credit cover of an invoice is neither its status nor its settled amount,
 * the two facts `targetsStillHold` and `assertPlanStillHolds` re-judge under the lock). It predates K0 and K0 does not
 * make it worse, so it is marked todo against slice K0L by name, not counted in the K0 verdict. The end-state probe
 * shows the books do not drift: the race lands the state one connection reaches in the other order.
 *
 * SYNTHETIC BY CONSTRUCTION: every customer, account and amount here is invented.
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
import { createCreditNote, transitionDocument } from '../../dist/core/sales/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setup, issueInvoice, accountBalance } from '../payments/support.mjs';

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-k0-r4-'));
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

/** B credits CHF 500.00 of the invoice (a partial credit note, issued). */
function creditHalf(ctx, invoiceId, seed) {
  const cn = createCreditNote(ctx, { fromInvoiceId: invoiceId, mode: 'partial', amountMinor: 50000, idempotencyKey: `${seed}-cn` });
  if (!cn.ok) return cn;
  return transitionDocument(ctx, { documentId: cn.document.id, to: 'issued', idempotencyKey: `${seed}-cn-issue` });
}

/** A pays CHF 540.50 and writes off CHF 540.50: the whole CHF 1'081.00, half of it written off. */
function payWithWriteOff(t, ctx, invoiceId, key) {
  return recordPayment(ctx, {
    direction: 'incoming', date: '2026-07-19', amountMinor: 54050, bankAccountId: t.bankId, counterpartyId: t.customerId,
    allocations: [{ documentId: invoiceId, amountMinor: 54050, writeOffMinor: 54050 }], intent: PAYMENT_INTENTS.record, idempotencyKey: key,
  });
}

test('R4-X1 control: on one connection a write-off past the principal beside a live credit note is refused', () => {
  const t = setup();
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'x1c' });
  okr(creditHalf(t.ctx, inv.id, 'x1c'), 'credit');
  const res = payWithWriteOff(t, t.ctx, inv.id, 'x1c-pay');
  assert.equal(res.ok, false, JSON.stringify(res).slice(0, 300));
  assert.equal(res.error?.code ?? res.error, 'write_off_exceeds_principal');
});

test('R4-X1: a write-off planned before B credits the invoice answers as one connection does (guard 1 refuses)', { todo: 'K0L: R4-X1' }, () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'x1' });
    const res = race(w, () => creditHalf(w.b, inv.id, 'x1'), () => payWithWriteOff(t, t.ctx, inv.id, 'x1-pay'));
    // Guard 1 (write_off_exceeds_principal) is judged before the lock against the credit cover, and the cover is
    // neither the status nor the settled amount the lock re-judges, so a credit issued in the gap is never seen.
    assert.equal(res.ok, false, `A landed: ${JSON.stringify(res).slice(0, 200)}`);
  } finally {
    w.close();
  }
});

// --- the census (R3-L1, claimed closed in K0) -------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

test('R4-L1: the census pattern catches the plural and other names a set-off or netting table is already written under', { todo: 'R4-L1' }, () => {
  const ROOT = new URL('../../', import.meta.url).pathname;
  const census = readFileSync(join(ROOT, 'test/payments/settlement-targets-census.test.mjs'), 'utf8');
  const src = /const CENSUS_PATTERN = (\/.*\/g);/.exec(census);
  assert.ok(src, 'CENSUS_PATTERN not found in the census');
  const pattern = new RegExp(src[1].slice(1, -2), 'g');
  // Each of these is written today by a verb that sets money off against something open, or nets a refund against a
  // Guthaben: payroll/payout.ts (an advance set off against net pay), payments/payment.ts via the bank booking (a refund
  // netted against a customer's Guthaben). The census neither catches nor classifies them.
  const written = {
    payroll_advance_offsets: 'src/core/payroll/payout.ts',
    payroll_settlements: 'src/core/payroll',
    payment_refund_netting: 'src/core/payments/payment.ts',
  };
  for (const [table, where] of Object.entries(written)) {
    const caught = [...`INSERT INTO ${table} (id)`.matchAll(pattern)].length > 0;
    const classified = new RegExp(`\\b${table}\\s*:`).test(census);
    assert.ok(caught || classified, `${table} (written in ${where}) slips past the census: neither caught by its pattern nor classified`);
  }
});

/** The balances a write-off of half and a credit of the other half leave, by account number. */
const balances = (t) =>
  Object.fromEntries(
    t.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? ORDER BY number').all(t.workspaceId)
      .map((a) => [a.number, accountBalance(t.store, t.workspaceId, a.number)])
      .filter(([, v]) => v !== 0),
  );

test('R4-X1 end state: the race lands exactly the books one connection reaches in the other order (write-off, then credit), so nothing drifts', () => {
  const one = setup();
  const inv1 = issueInvoice(one.ctx, { contactId: one.customerId, key: 'x1e' });
  okr(payWithWriteOff(one, one.ctx, inv1.id, 'x1e-pay'), 'write-off first');
  okr(creditHalf(one.ctx, inv1.id, 'x1e'), 'credit after the write-off (guard 2 admits the cash half)');
  const legal = balances(one);
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'x1e' });
    race(w, () => creditHalf(w.b, inv.id, 'x1e'), () => payWithWriteOff(t, t.ctx, inv.id, 'x1e-pay'));
    assert.deepEqual(balances(t), legal);
  } finally {
    w.close();
  }
});
