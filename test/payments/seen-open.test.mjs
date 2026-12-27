/**
 * `seenOpen`: a receipt is booked against the open amount the person saw, or not at all (two critic FAILs, 23.12.2026).
 *
 * Seen before the repair: 1'000.00 open, 400.00 ready in two tabs; the first books, the second books 400.00 again, because
 * 600.00 is open and nothing refuses it. Every case counts the payment ROWS, not the answers.
 *
 * And the same receipt come in without an invoice: no open amount moves, so what is not assigned is compared too.
 * SYNTHETIC BY CONSTRUCTION: invented invoices of the A14 suites.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { suggestPaymentMatches, recordPayment, previewPayment, allocatePayment, reversePayment, PAYMENT_INTENTS as I } from '../../dist/core/payments/index.js';
import { createCreditNote, transitionDocument } from '../../dist/core/sales/index.js';
import { listOpenItems } from '../../dist/core/debtors/index.js';
import { setup, addCustomer, issueInvoice, counts, secondWorkspace, accountBalance, seedRate, GROSS_MINOR as G } from './support.mjs';

const DAY = '2026-07-19';
const later = (n) => new Date(Date.parse(`${DAY}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const on = (id, amountMinor) => [{ targetKind: 'document', targetId: id, amountMinor }];
const input = (t, amountMinor, allocations, extra = {}) => ({ direction: 'incoming', date: DAY, amountMinor, bankAccountId: t.bankId, counterpartyId: t.customerId, ...(allocations === null ? {} : { allocations }), ...extra });
const pay = (t, amountMinor, allocations, idempotencyKey, extra) => recordPayment(t.ctx, { ...input(t, amountMinor, allocations, extra), intent: I.record, idempotencyKey });
const booked = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const list = (t) => listOpenItems(t.ctx, { worklist: true });
/** What the page has on its screen: the figure of the list, sent back as it came. */
const seen = (t, ...ids) => ids.map((documentId) => ({ documentId, seenOpenMinor: list(t).items.find((i) => i.documentId === documentId)?.payableMinor ?? 0 }));
const credit = (t, invoiceId, key, how = { mode: 'full' }) => {
  const made = booked(createCreditNote(t.ctx, { fromInvoiceId: invoiceId, ...how, idempotencyKey: key }));
  return booked(transitionDocument(t.ctx, { documentId: made.document.id, to: 'issued', confirmed: true, idempotencyKey: `${key}-i` })).document;
};
/** The open items are the ledger's 1100, today and with what is booked ahead. */
const agrees = (t) => {
  for (const l of [list(t), listOpenItems(t.ctx, { asOf: later(30), worklist: true })]) assert.equal(l.reconciled, true, `${l.asOf}: off by ${l.reconciliationDifferenceMinor}`);
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), listOpenItems(t.ctx, { asOf: later(30) }).baseTotalOpenMinor);
};
const one = (key = 'a') => {
  const t = setup();
  return { t, inv: issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key }) };
};

test('400 ready in two tabs: the second is refused, named with both figures, and writes nothing', () => {
  const { t, inv } = one();
  const saw = seen(t, inv.id);
  assert.deepEqual(saw, [{ documentId: inv.id, seenOpenMinor: G }]);
  const first = booked(pay(t, 40000, on(inv.id, 40000), 'tab-1', { seenOpen: saw }));
  assert.deepEqual(first.after, { missingMinor: G - 40000, surplusMinor: 0, owedMinor: G - 40000 });
  const before = counts(t.store, t.workspaceId);
  const second = pay(t, 40000, on(inv.id, 40000), 'tab-2', { seenOpen: saw });
  assert.equal(second.error, 'open_amount_changed');
  assert.deepEqual(second.documents, [{ documentId: inv.id, number: inv.number, seenOpenMinor: G, openMinor: G - 40000 }]);
  assert.deepEqual(counts(t.store, t.workspaceId), before);

  // The refused key holds nothing: with the figures read again the same press is a second part payment of the person's own.
  booked(pay(t, 40000, on(inv.id, 40000), 'tab-2', { seenOpen: seen(t, inv.id) }));
  assert.equal(counts(t.store, t.workspaceId).payments, before.payments + 1);
  agrees(t);
});

test('without seenOpen the same call behaves as it did, and answers without «after»', () => {
  const { t, inv } = one();
  assert.equal('after' in booked(pay(t, 40000, on(inv.id, 40000), 'k1')), false);
  booked(pay(t, 40000, on(inv.id, 40000), 'k2'));
  const preview = previewPayment(t.ctx, input(t, 40000, on(inv.id, 20000)));
  assert.equal('after' in preview, false);
  assert.equal(preview.error, null);
});

test('a replay answers with the first result, also with the figures of before', () => {
  const { t, inv } = one();
  const saw = seen(t, inv.id);
  const first = booked(pay(t, 40000, on(inv.id, 40000), 'k', { seenOpen: saw }));
  const rows = counts(t.store, t.workspaceId);
  assert.deepEqual(pay(t, 40000, on(inv.id, 40000), 'k', { seenOpen: saw }), first);
  assert.deepEqual(pay(t, 40000, on(inv.id, 40000), 'k', { seenOpen: seen(t, inv.id) }), first);
  assert.deepEqual(counts(t.store, t.workspaceId), rows);
});

test('judged under the write lock: a second connection that books between the check and the posting is caught', () => {
  const { t, inv } = one();
  const saw = seen(t, inv.id);
  // The memo opens the write transaction: what lands just before it is what another process did after the first check.
  const remember = t.ctx.store.rememberIdempotent.bind(t.ctx.store);
  let armed = true;
  t.ctx.store.rememberIdempotent = (...args) => {
    if (armed) {
      armed = false;
      booked(pay(t, 40000, on(inv.id, 40000), 'other'));
    }
    return remember(...args);
  };
  const mine = pay(t, 40000, on(inv.id, 40000), 'mine', { seenOpen: saw });
  t.ctx.store.rememberIdempotent = remember;
  assert.equal(mine.error, 'open_amount_changed');
  assert.equal(mine.documents[0].openMinor, G - 40000);
  assert.equal(counts(t.store, t.workspaceId).payments, 1);
});

test('more open than was seen (undone elsewhere) refuses too; a paid and a cancelled one read 0', () => {
  const { t, inv } = one();
  const p = booked(pay(t, 40000, on(inv.id, 40000), 'p'));
  const saw = seen(t, inv.id);
  booked(reversePayment(t.ctx, { paymentId: p.paymentId, intent: I.reverse, idempotencyKey: 'u' }));
  const r = pay(t, 1000, on(inv.id, 1000), 'x', { seenOpen: saw });
  assert.deepEqual(r.documents?.map((d) => [d.seenOpenMinor, d.openMinor]), [[G - 40000, G]]);
  const all = seen(t, inv.id);
  booked(pay(t, G, on(inv.id, G), 'all'));
  assert.deepEqual(pay(t, G, on(inv.id, G), 'again', { seenOpen: all }).documents?.map((d) => d.openMinor), [0]);
  const gone = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'gone' });
  const was = seen(t, gone.id);
  booked(transitionDocument(t.ctx, { documentId: gone.id, to: 'cancelled', confirmed: true, reason: 'x', idempotencyKey: 'c' }));
  assert.equal(pay(t, G, on(gone.id, G), 'late', { seenOpen: was }).error, 'open_amount_changed');
});

test('several ticked: a change on the one that would get nothing refuses the whole', () => {
  const { t, inv } = one();
  const other = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-01', key: 'b' });
  const saw = seen(t, inv.id, other.id);
  booked(pay(t, 5000, on(other.id, 5000), 'else'));
  const r = pay(t, 30000, on(inv.id, 30000), 'mine', { seenOpen: saw });
  assert.deepEqual(r.documents?.map((d) => d.documentId), [other.id]);
});

test('the preview says the same: the refusal as its blocker, and what the booking then answers', () => {
  const { t, inv } = one();
  const other = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-01', key: 'b' });
  const saw = seen(t, inv.id);
  const shape = input(t, 40000, on(inv.id, 40000), { seenOpen: saw });
  const p = previewPayment(t.ctx, shape);
  assert.equal(p.error, null);
  assert.deepEqual(p.after, { missingMinor: G - 40000, surplusMinor: 0, owedMinor: 2 * G - 40000 });
  assert.deepEqual(booked(recordPayment(t.ctx, { ...shape, intent: I.record, idempotencyKey: 'k' })).after, p.after);
  const old = previewPayment(t.ctx, shape);
  assert.equal(old.error.code, 'open_amount_changed');
  assert.equal(old.error.documents[0].openMinor, G - 40000);
  // Too much is a Guthaben, and it is said before.
  const over = previewPayment(t.ctx, input(t, G + 700, on(other.id, G), { seenOpen: seen(t, other.id) }));
  assert.equal(over.after.surplusMinor, 700);
});

test('a parked credit: assigning it twice, and giving it to an invoice that moved', () => {
  const { t, inv } = one();
  const parked = booked(pay(t, 80000, null, 'park'));
  const give = (key, seenOpen) => allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: on(inv.id, 40000), seenOpen, intent: I.allocate, idempotencyKey: key });
  const saw = seen(t, inv.id);
  const first = booked(give('g1', saw));
  assert.equal(first.after.owedMinor, G - 40000);
  const second = give('g2', saw);
  assert.equal(second.error, 'open_amount_changed');
  assert.equal(second.documents[0].openMinor, G - 40000);
  assert.deepEqual(give('g1', saw), first, 'a replay is the first answer');
  assert.equal(counts(t.store, t.workspaceId).allocations, 1);
});

test('a foreign invoice is judged in its own currency, also when francs arrived', () => {
  const t = setup();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: DAY });
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'eu', currency: 'EUR' });
  const saw = seen(t, inv.id);
  booked(pay(t, 40000, on(inv.id, 40000), 'e1', { currency: 'EUR', seenOpen: saw }));
  const francs = [{ targetKind: 'document', targetId: inv.id, amountMinor: 40000, paymentAmountMinor: 38000 }];
  assert.equal(pay(t, 38000, francs, 'e2', { seenOpen: saw }).error, 'open_amount_changed');
  assert.equal(booked(pay(t, 38000, francs, 'e3', { seenOpen: seen(t, inv.id) })).after.owedMinor, G - 80000);
  agrees(t);
});

test('«after» is one currency or it is not there: francs left over on a euro invoice, and invoices in two currencies', () => {
  const t = setup();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: DAY });
  const euro = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'eu', currency: 'EUR' });
  const franc = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'chf' });
  const row = (amountMinor, paymentAmountMinor) => [{ targetKind: 'document', targetId: euro.id, amountMinor, paymentAmountMinor }];
  const exact = booked(previewPayment(t.ctx, input(t, 38000, row(40000, 38000), { seenOpen: seen(t, euro.id) })));
  assert.equal(exact.after.missingMinor, G - 40000);
  const over = { ...input(t, 45000, row(40000, 38000), { seenOpen: seen(t, euro.id) }) };
  const ahead = booked(previewPayment(t.ctx, over));
  assert.equal(ahead.onAccountMinor, 7000);
  assert.equal('after' in ahead, false);
  assert.equal('after' in booked(recordPayment(t.ctx, { ...over, intent: I.record, idempotencyKey: 'over' })), false);
  const two = booked(previewPayment(t.ctx, input(t, 40000, on(franc.id, 40000), { seenOpen: seen(t, euro.id, franc.id) })));
  assert.equal('after' in two, false);
  agrees(t);
});

test('another workspace\'s invoice does not exist here, and a malformed list is an input error', () => {
  const { t, inv } = one();
  const w = secondWorkspace(t);
  const foreign = issueInvoice(w.ctx, { contactId: w.customerId, dueDate: '2026-06-01', key: 'w' });
  assert.equal(pay(t, 100, on(inv.id, 100), 'k', { seenOpen: [{ documentId: foreign.id, seenOpenMinor: G }] }).error, 'not_found');
  for (const seenOpen of [[], 'x', [{ documentId: inv.id }], [{ documentId: inv.id, seenOpenMinor: -1 }], [{ documentId: inv.id, seenOpenMinor: 1 }, { documentId: inv.id, seenOpenMinor: 1 }]])
    assert.equal(pay(t, 100, on(inv.id, 100), 'k', { seenOpen }).error, 'invalid_input', JSON.stringify(seenOpen));
  assert.equal(counts(t.store, t.workspaceId).payments, 0);
});

// --- the checks inside the write lock ---------------------------------------------------------------------------------

/** Runs `act` as another process would: after this call's first checks, before its write transaction. */
const betweenCheckAndPosting = (t, act, mine) => {
  const remember = t.ctx.store.rememberIdempotent.bind(t.ctx.store);
  let armed = true;
  t.ctx.store.rememberIdempotent = (...args) => {
    if (armed) {
      armed = false;
      act();
    }
    return remember(...args);
  };
  try {
    return mine();
  } finally {
    t.ctx.store.rememberIdempotent = remember;
    assert.equal(armed, false, 'the other process never ran');
  }
};

test('assigning a credit is judged under the write lock too', () => {
  const { t, inv } = one();
  const parked = booked(pay(t, 80000, null, 'park'));
  const saw = seen(t, inv.id);
  const mine = betweenCheckAndPosting(
    t,
    () => booked(pay(t, 40000, on(inv.id, 40000), 'other')),
    () => allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: on(inv.id, 40000), seenOpen: saw, intent: I.allocate, idempotencyKey: 'mine' }),
  );
  assert.equal(mine.error, 'open_amount_changed', JSON.stringify(mine));
  assert.deepEqual(mine.documents.map((d) => [d.seenOpenMinor, d.openMinor]), [[G, G - 40000]]);
  assert.equal(counts(t.store, t.workspaceId).allocations, 1, 'only the other one');
});

test('the same press twice at once: the second answers with the first result, never with a refusal of its own payment', () => {
  // The twin with the same key books after this call's last look for its own key and before it reads the open amounts.
  const twinFirst = (t, lastLook, press) => {
    const { db } = t.ctx.store;
    const prepare = db.prepare.bind(db);
    let twin = null;
    db.prepare = (sql) => {
      const statement = prepare(sql);
      if (twin !== null || !sql.includes(lastLook)) return statement;
      return {
        get: (...args) => {
          const found = statement.get(...args);
          delete db.prepare;
          twin = booked(press());
          return found;
        },
      };
    };
    try {
      const mine = press();
      assert.notEqual(twin, null, 'the twin never ran');
      return { mine, twin };
    } finally {
      delete db.prepare;
    }
  };
  const { t, inv } = one();
  const saw = seen(t, inv.id);
  const r = twinFirst(t, 'FROM payment WHERE workspace_id = ? AND idempotency_key = ?', () => pay(t, 40000, on(inv.id, 40000), 'k', { seenOpen: saw }));
  assert.deepEqual(r.mine, r.twin);
  assert.equal(counts(t.store, t.workspaceId).payments, 1);

  const parked = booked(pay(t, 50000, null, 'park'));
  const now = seen(t, inv.id);
  const g = twinFirst(t, 'FROM idempotency WHERE', () => allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: on(inv.id, 30000), seenOpen: now, intent: I.allocate, idempotencyKey: 'g' }));
  assert.deepEqual(g.mine, g.twin);
  assert.equal(counts(t.store, t.workspaceId).allocations, 2);
  agrees(t);
});

// --- everything booked, also ahead --------------------------------------------------------------------------------------

/** The page's second figure: received from this customer in the currency, and not assigned. */
const parkedOf = (t, currency = 'CHF', customerId = t.customerId) => list(t).worklist.flatMap((g) => g.customers).find((c) => c.customerId === customerId)?.unassigned.find((u) => u.currency === currency)?.amountMinor ?? 0;
const seenBoth = (t, ...ids) => seen(t, ...ids).map((s) => ({ ...s, seenUnassignedMinor: parkedOf(t) }));

test('a payment dated ahead counts: in the figure of the list and in the check, for the invoice and for what is not assigned', () => {
  const { t, inv } = one();
  const saw = seenBoth(t, inv.id);
  booked(pay(t, 40000, on(inv.id, 40000), 'ahead', { date: later(9) }));
  assert.equal(list(t).items.find((i) => i.documentId === inv.id).openMinor, G, 'the ledger of today still holds it');
  assert.equal(seen(t, inv.id)[0].seenOpenMinor, G - 40000, 'but it is no longer to be paid');
  assert.deepEqual(pay(t, 40000, on(inv.id, 40000), 'again', { seenOpen: saw }).documents?.map((d) => d.openMinor), [G - 40000]);
  const next = seenBoth(t, inv.id);
  booked(pay(t, 30000, null, 'parked ahead', { date: later(9) }));
  assert.equal(parkedOf(t), 30000);
  assert.deepEqual(pay(t, 30000, on(inv.id, 30000), 'twice', { seenOpen: next }).documents?.map((d) => [d.seenUnassignedMinor, d.unassignedMinor]), [[0, 30000]]);
});

// --- the same receipt, booked meanwhile without its invoice ---------------------------------------------------------------

test('booked meanwhile without an invoice: refused, with what is not assigned; a caller that does not say it is judged as before', () => {
  const { t, inv } = one();
  const saw = seenBoth(t, inv.id);
  assert.equal(saw[0].seenUnassignedMinor, 0);
  booked(pay(t, 60000, null, 'bank'));
  assert.equal(parkedOf(t), 60000);
  const before = counts(t.store, t.workspaceId);
  const second = pay(t, 60000, on(inv.id, 60000), 'mine', { seenOpen: saw });
  assert.equal(second.error, 'open_amount_changed');
  assert.deepEqual(second.documents, [{ documentId: inv.id, number: inv.number, seenOpenMinor: G, openMinor: G, seenUnassignedMinor: 0, unassignedMinor: 60000 }]);
  assert.equal(previewPayment(t.ctx, input(t, 60000, on(inv.id, 60000), { seenOpen: saw })).error?.code, 'open_amount_changed', 'and said before the press');
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  // Seen, it is the person's own decision: a second receipt of the same size.
  booked(pay(t, 60000, on(inv.id, 60000), 'mine', { seenOpen: seenBoth(t, inv.id) }));
  booked(pay(t, 100, on(inv.id, 100), 'old', { seenOpen: seen(t, inv.id) }));
  agrees(t);
});

test('what is not assigned is judged under the lock, per customer, per currency and per workspace', () => {
  const { t, inv } = one();
  const saw = seenBoth(t, inv.id);
  const b = addCustomer(t.ctx, 'B AG', 'b');
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: DAY });
  const w = secondWorkspace(t);
  booked(pay(t, 5000, null, 'b', { counterpartyId: b }));
  booked(pay(t, 5000, null, 'eur', { currency: 'EUR' }));
  booked(recordPayment(w.ctx, { direction: 'incoming', date: DAY, amountMinor: 5000, bankAccountId: w.bankId, counterpartyId: w.customerId, intent: I.record, idempotencyKey: 'w' }));
  assert.deepEqual([parkedOf(t), parkedOf(t, 'CHF', b), parkedOf(t, 'EUR')], [0, 5000, 5000]);
  booked(pay(t, 100, on(inv.id, 100), 'fine', { seenOpen: saw }));
  const now = seenBoth(t, inv.id);
  const mine = betweenCheckAndPosting(t, () => booked(pay(t, 60000, null, 'bank')), () => pay(t, 60000, on(inv.id, 60000), 'mine', { seenOpen: now }));
  assert.deepEqual([mine.error, mine.documents?.[0].unassignedMinor], ['open_amount_changed', 60000]);
  agrees(t);
});

test('the credit itself, assigned elsewhere meanwhile: the assignment is refused', () => {
  const { t, inv } = one();
  const other = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-07-01', key: 'b' });
  const parked = booked(pay(t, 80000, null, 'park'));
  const saw = seenBoth(t, inv.id);
  const give = (id, minor, key, seenOpen) => allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: on(id, minor), seenOpen, intent: I.allocate, idempotencyKey: key });
  booked(give(other.id, 30000, 'else', seenBoth(t, other.id)));
  assert.deepEqual(give(inv.id, 40000, 'mine', saw).documents?.map((d) => [d.seenUnassignedMinor, d.unassignedMinor]), [[80000, 50000]]);
});

// The second table of `docs/planning/lane-rulings/ui-paid-back-states.md`: what happens between reading and booking.
test('money paid back never hides a receipt: the check knows receipts only, and a refund alone refuses nothing', () => {
  const read = () => {
    const { t, inv } = one();
    return { t, inv, out: (minor, key) => booked(pay(t, minor, null, key, { direction: 'outgoing' })), got: (minor, key, extra) => booked(pay(t, minor, null, key, extra)), press: (saw) => pay(t, 30000, on(inv.id, 30000), 'mine', { seenOpen: saw }), now: () => seenBoth(t, inv.id) };
  };
  const refused = (r, was, is) => assert.deepEqual([r.error, r.documents?.map((d) => [d.seenUnassignedMinor, d.unassignedMinor])], ['open_amount_changed', [[was, is]]]);
  // d: a refund goes out, nothing else.
  let b = read();
  let saw = b.now();
  b.out(30000, 'back');
  booked(b.press(saw));
  agrees(b.t);
  // e: a refund stands already, a receipt of the same amount comes in.
  b = read();
  b.out(30000, 'back');
  saw = b.now();
  assert.equal(saw[0].seenUnassignedMinor, 0, 'a refund is never taken off');
  b.got(30000, 'in');
  refused(b.press(saw), 0, 30000);
  booked(b.press(b.now()));
  agrees(b.t);
  // f: both at once.
  b = read();
  saw = b.now();
  b.got(30000, 'in');
  b.out(30000, 'back');
  refused(b.press(saw), 0, 30000);
  // g: 600 waits; 50 goes back, 300 is given to another invoice, 400 comes in.
  b = read();
  const first = b.got(60000, 'first');
  const other = issueInvoice(b.t.ctx, { contactId: b.t.customerId, dueDate: '2026-06-01', key: 'other' });
  saw = b.now();
  b.out(5000, 'back');
  booked(allocatePayment(b.t.ctx, { paymentId: first.paymentId, allocations: on(other.id, 30000), intent: I.allocate, idempotencyKey: 'elsewhere' }));
  b.got(40000, 'second');
  refused(b.press(saw), 60000, 70000);
  // 8: a refund stands and a receipt is dated ahead: the figure the page says holds it.
  b = read();
  b.out(30000, 'back');
  b.got(30000, 'ahead', { date: later(3) });
  assert.equal(b.now()[0].seenUnassignedMinor, 30000);
});

test('OPEN: a receipt that takes the place of an assigned one, and one in another currency, are booked unsaid', () => {
  // i: the sum stands as it was although the receipts are others. Known, on the page as here; it needs receipts by name.
  const { t, inv } = one();
  const first = booked(pay(t, 30000, null, 'first'));
  const other = issueInvoice(t.ctx, { contactId: t.customerId, dueDate: '2026-06-01', key: 'other' });
  let saw = seenBoth(t, inv.id);
  booked(allocatePayment(t.ctx, { paymentId: first.paymentId, allocations: on(other.id, 30000), intent: I.allocate, idempotencyKey: 'elsewhere' }));
  booked(pay(t, 30000, null, 'second'));
  booked(pay(t, 30000, on(inv.id, 30000), 'mine', { seenOpen: saw }));
  // j: the engine compares the invoice's currency only.
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: DAY });
  saw = seenBoth(t, inv.id);
  booked(pay(t, 30000, null, 'euro', { currency: 'EUR' }));
  booked(pay(t, 100, on(inv.id, 100), 'mine too', { seenOpen: saw }));
  agrees(t);
});

test('only money received takes seenOpen: a payment out with it is an input error, and one without it is what it was', () => {
  const { t, inv } = one();
  booked(pay(t, G, on(inv.id, G), 'p'));
  const note = credit(t, inv.id, 'cn');
  const out = { direction: 'outgoing' };
  const r = pay(t, G, on(note.id, G), 'o', { ...out, seenOpen: [{ documentId: note.id, seenOpenMinor: G }] });
  assert.deepEqual([r.error, r.field], ['invalid_input', 'seenOpen']);
  assert.equal(suggestPaymentMatches(t.ctx, { ...out, documentIds: [note.id] }).field, 'documentIds');
  assert.equal('after' in booked(pay(t, G, on(note.id, G), 'o', out)), false);
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), 0);
});

test('60 random books: every figure of the list holds for the next press, no stale one does, and 1100 agrees', () => {
  let seed = 20261223;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (a) => a[ri(0, a.length - 1)];
  const saw = { credits: 0, parked: 0, changed: 0, unassigned: 0 };
  for (let book = 0; book < 60; book += 1) {
    const t = setup({ timing: book % 2 === 0 ? 'soll' : 'ist' });
    for (const [asOf, rate] of [['2026-01-01', '0.9365'], [DAY, '0.9278']]) seedRate(t.ctx, { currency: 'EUR', rate, asOf });
    const customers = [t.customerId, addCustomer(t.ctx, 'B AG', 'b')];
    const invoices = Array.from({ length: 5 }, (_, i) => {
      const c = pick(customers);
      const currency = rnd() < 0.3 ? 'EUR' : 'CHF';
      return { id: issueInvoice(t.ctx, { contactId: c, netMinor: ri(500, 90000), dueDate: later(ri(-90, 40)), key: `i${i}`, ...(currency === 'EUR' ? { currency } : {}) }).id, c, currency };
    });
    const money = [];
    for (let k = 0; k < 12; k += 1) {
      const v = pick(invoices);
      const act = rnd();
      const base = { counterpartyId: v.c, currency: v.currency };
      if (act < 0.25) {
        const made = createCreditNote(t.ctx, { fromInvoiceId: v.id, ...(rnd() < 0.6 ? { mode: 'full' } : { mode: 'partial', amountMinor: ri(100, 400) }), idempotencyKey: `n${k}` });
        if (made.ok) transitionDocument(t.ctx, { documentId: made.document.id, to: 'issued', confirmed: true, idempotencyKey: `ni${k}` });
      } else if (act < 0.45) {
        const date = rnd() < 0.2 ? later(5) : DAY;
        const s = seen(t, v.id).map((x) => ({ ...x, seenUnassignedMinor: parkedOf(t, v.currency, v.c) }));
        const p = booked(pay(t, ri(100, 90000), null, `o${k}`, { ...base, date }));
        if (s[0].seenOpenMinor > 0) {
          assert.equal(pay(t, 1, on(v.id, 1), `u${k}`, { ...base, seenOpen: s }).error, 'open_amount_changed');
          saw.unassigned += 1;
        }
        // Undoing one that is dated ahead puts the reversal before it, and 1100 is off in between: older than this suite.
        if (date === DAY) money.push(p.paymentId);
        saw.parked += 1;
      } else if (act < 0.55 && money.length > 0) {
        reversePayment(t.ctx, { paymentId: pick(money), intent: I.reverse, idempotencyKey: `r${k}` });
      } else {
        const s = seen(t, v.id).map((x) => ({ ...x, seenUnassignedMinor: parkedOf(t, v.currency, v.c) }));
        if (s[0].seenOpenMinor === 0) continue;
        const amountMinor = Math.max(1, Math.min(s[0].seenOpenMinor, ri(1, 90000)));
        const allocations = booked(suggestPaymentMatches(t.ctx, { direction: 'incoming', currency: v.currency, amountMinor, documentIds: [v.id] })).settlement.allocations;
        const p = booked(pay(t, amountMinor, allocations, `p${k}`, { ...base, seenOpen: s }));
        money.push(p.paymentId);
        assert.equal(seen(t, v.id)[0].seenOpenMinor, s[0].seenOpenMinor - amountMinor);
        const stale = pay(t, 1, on(v.id, 1), `s${k}`, { ...base, seenOpen: s });
        assert.equal(stale.error, 'open_amount_changed');
        saw.changed += 1;
      }
      agrees(t);
    }
    const l = list(t);
    for (const c of l.worklist.flatMap((g) => g.customers)) {
      for (const currency of ['CHF', 'EUR']) {
        const of = l.items.filter((i) => i.customerId === c.customerId && i.currency === currency);
        const sum = (rows) => rows.reduce((n, i) => n + i.openMinor, 0);
        const due = c.dueByCurrency.find((x) => x.currency === currency)?.amountMinor ?? 0;
        const waits = c.credits.find((x) => x.currency === currency)?.amountMinor ?? 0;
        assert.equal(due - waits, sum(of), 'what is owed less what stands against it is the ledger');
        assert.ok(due >= 0);
        if (waits > 0 && due > 0) saw.credits += 1;
      }
      const late = c.claims.filter((k) => k.documentId !== null && k.dueMinor > 0).map((k) => k.daysOverdue);
      assert.equal(c.daysOverdue, Math.max(0, ...late), 'only an invoice is late');
    }
  }
  for (const [what, n] of Object.entries(saw)) assert.ok(n > 5, `${what}: ${n}`);
});
