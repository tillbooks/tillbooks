/**
 * US-A14.25: paying a customer back more than they have with us (`payments.refund_over_credit`).
 *
 * The figures: an invoice over 1'081.00, 600.00 received, credited in full, 1'081.00 paid back: 481.00 too much.
 * Synthetic by construction; everything through the registry, on the test's own clock.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { recordPayment } from '../../dist/core/payments/index.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { camt, MAIN_IBAN } from '../banking/bank-inbox-support.mjs';
import { must, world, over, known, against, proposed, seenOver } from './refund-world.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

for (const due of ['2026-12-20', '2027-01-20']) {
  test(`the known case is 481.00 too much whether its invoice is due ${due} or not, the same before and after booking`, () => {
    const { w, creditId } = known(`known-${due}`, due);
    const seen = over(w.read('preview_payment', w.out(w.kunde, 108100, against(creditId, 108100))));
    assert.equal(seen.length, 1);
    assert.deepEqual(
      [seen[0].currency, seen[0].refundMinor, seen[0].creditMinor, seen[0].overMinor],
      ['CHF', 108100, 60000, 48100],
    );
    const booked = must(w.refund(w.kunde, 108100, against(creditId, 108100)), 'the default only warns');
    assert.deepEqual(over(booked), seen);
    assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'refund_over_credit' AND entity_id = ?").get(booked.paymentId).n, 1);
  });
}

test('exactly what the customer has with us is no warning, one Rappen more is', () => {
  const { w, creditId } = known('exact', '2026-12-20');
  assert.deepEqual(over(w.read('preview_payment', w.out(w.kunde, 60000, against(creditId, 60000)))), []);
  assert.equal(over(w.read('preview_payment', w.out(w.kunde, 60001, against(creditId, 60001))))[0].overMinor, 1);
});

/** A credit note of 600.00 on an invoice that was paid in full. */
function paidAndCredited(name) {
  const w = world(name);
  const invoiceId = w.invoice(w.kunde, 60000);
  w.receive(w.kunde, 60000, { allocations: [{ documentId: invoiceId, amountMinor: 60000 }] });
  return { w, creditId: w.creditNote(invoiceId) };
}

test('money already handed back without an allocation counts, so the second refund is all too much', () => {
  const { w, creditId } = paidAndCredited('door-2-1');
  assert.deepEqual(over(must(w.refund(w.kunde, 60000), 'first')), []);
  assert.equal(over(must(w.refund(w.kunde, 60000, against(creditId, 60000)), 'second'))[0].overMinor, 60000);
});

test('a second refund dated before the first is still all too much', () => {
  const { w } = paidAndCredited('earlier');
  assert.deepEqual(over(must(w.refund(w.kunde, 60000, { date: '2026-12-23' }), 'first')), []);
  assert.equal(over(must(w.refund(w.kunde, 60000, { date: '2026-12-22' }), 'second'))[0].overMinor, 60000);
});

test('another invoice counts when it is due by the refund date, and is only named before that', () => {
  const { w, creditId } = paidAndCredited('other');
  const due = w.invoice(w.kunde, 10000, { dueDate: '2026-12-23' });
  const later = w.invoice(w.kunde, 20000, { dueDate: '2026-12-24' });
  const [o] = over(w.read('preview_payment', w.out(w.kunde, 60000, against(creditId, 60000))));
  assert.deepEqual([o.heldMinor, o.creditMinor, o.overMinor], [60000, 50000, 10000]);
  assert.deepEqual(o.dueInvoices.map((i) => [i.documentId, i.openMinor]), [[due, 10000]]);
  assert.deepEqual(o.laterInvoices.map((i) => [i.documentId, i.openMinor]), [[later, 20000]]);
  // One day earlier the first invoice is not due either: nothing is too much.
  assert.deepEqual(over(w.read('preview_payment', w.out(w.kunde, 60000, { date: '2026-12-22', ...against(creditId, 60000) }))), []);
});

test('two currencies are never added: a credit in francs does not cover a refund in euros', () => {
  const { w } = paidAndCredited('eur');
  w.c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-12-01', source: 'manual', method: 'daily', provenance: 'Prüfung' });
  const seen = over(w.read('preview_payment', w.out(w.kunde, 10000, { currency: 'EUR', fxRate: '0.95' })));
  assert.deepEqual(seen.map((o) => [o.currency, o.creditMinor, o.overMinor]), [['EUR', 0, 10000]]);
});

test('a merged customer is one customer, and another workspace is none of ours', () => {
  const { w } = paidAndCredited('merge');
  const twin = w.customer('Atelier Lindental');
  assert.equal(over(w.read('preview_payment', w.out(twin, 60000)))[0].overMinor, 60000);
  w.c('contacts_merge', { sourceId: twin, targetId: w.kunde });
  assert.deepEqual(over(w.read('preview_payment', w.out(w.kunde, 60000))), []);

  const other = world('merge-other', w);
  assert.equal(over(other.read('preview_payment', other.out(other.kunde, 60000)))[0].creditMinor, 0);
});

test('reason: refused without one, nothing kept, and the same key then books with it', () => {
  const { w, creditId } = known('reason', '2026-12-20');
  w.mode('reason');
  const before = w.payments();
  const input = { idempotencyKey: 'refund-1', ...against(creditId, 108100) };
  const asked = w.refund(w.kunde, 108100, input);
  assert.deepEqual([asked.ok, asked.error, asked.field, asked.refundOverCredit[0].overMinor], [false, 'needs_reason', 'refundReason', 48100]);
  assert.equal(w.payments(), before);
  const booked = must(w.refund(w.kunde, 108100, { ...input, refundReason: ' Kulanz nach Telefon ' }), 'with a reason');
  assert.equal(w.read('get_payment', { paymentId: booked.paymentId }).payment.refundReason, 'Kulanz nach Telefon');
  // A replay gives the stored answer, one payment.
  assert.equal(must(w.refund(w.kunde, 108100, { ...input, refundReason: ' Kulanz nach Telefon ' }), 'replay').paymentId, booked.paymentId);
  assert.equal(w.payments(), before + 1);
  assert.throws(() => w.db.prepare('UPDATE payment SET refund_reason = ? WHERE id = ?').run('anders', booked.paymentId), /payment_immutable/);
});

test('reason: nothing is asked when the credit covers it, nor of the engine function the bank line calls', () => {
  const { w, creditId } = known('engine', '2026-12-20');
  w.mode('reason');
  must(w.refund(w.kunde, 60000, against(creditId, 60000)), 'covered');
  const { store, ids, clock } = w.deps;
  const ctx = makeContext(store, { workspaceId: w.workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId: w.workspaceId, ids }) });
  const line = must(recordPayment(ctx, w.out(w.kunde, 48100, { intent: 'post_payment', idempotencyKey: 'line-1', ...against(creditId, 48100) })), 'a bank line');
  assert.equal(over(line)[0].overMinor, 48100);
});

test('an agent is asked before its call becomes a proposal', () => {
  const { w, creditId } = known('agent', '2026-12-20');
  w.mode('reason');
  const check = getAction('record_payment').prevalidate;
  const input = { workspaceId: w.workspaceId, idempotencyKey: 'agent-1', intent: 'post_payment', ...w.out(w.kunde, 108100, against(creditId, 108100)) };
  assert.equal(check(w.deps, input).error, 'needs_reason');
  assert.notEqual(check(w.deps, { ...input, refundReason: 'Kulanz' })?.ok, false);
});

test('less credit than the person saw at the last press books nothing; the same or more books', () => {
  const { w, creditId } = known('moved', '2026-12-20');
  const before = w.payments();
  const seen = (overMinor) => ({ expectedRefundOver: [{ currency: 'CHF', overMinor }], ...against(creditId, 108100) });
  const moved = w.refund(w.kunde, 108100, seen(48099));
  assert.deepEqual([moved.ok, moved.error, moved.currency, moved.overMinor, moved.creditMinor], [false, 'refund_credit_moved', 'CHF', 48100, 60000]);
  assert.equal(w.payments(), before);
  must(w.refund(w.kunde, 108100, seen(48100)), 'as seen');
});

test('a reason belongs to a payment out to a customer, and is never blank', () => {
  const { w } = paidAndCredited('shape');
  assert.equal(w.refund(w.kunde, 100, { refundReason: '  ' }).field, 'refundReason');
  assert.equal(w.refund(w.kunde, 100, { refundReason: '\u200b' }).field, 'refundReason');
  assert.equal(w.refund(w.kunde, 100, { refundReason: 'x'.repeat(501) }).maxLength, 500);
  for (const bad of [[{ currency: 'CHF', overMinor: -1 }], [{ overMinor: 1 }], 'CHF', [{ currency: 'CHF', overMinor: 1 }, { currency: 'CHF', overMinor: 2 }]]) {
    assert.equal(w.refund(w.kunde, 100, { expectedRefundOver: bad }).ok, false);
  }
  assert.equal(w.refund(w.kunde, 100, { direction: 'incoming', refundReason: 'x' }).reason, 'outgoing_payment_only');
});

/** The figures shown must add up to what the customer has with us, to the Rappen. */
const adds = (o) => {
  const f = o.figures;
  assert.equal(f.creditedMinor - f.billedMinor + f.receivedMinor + f.deductedMinor - f.refundedMinor + f.stillOpenMinor, o.heldMinor);
  return f;
};

test('the figures behind the credit add up: the known case, a refund already out, a partial credit note', () => {
  const { w, creditId } = known('figures', '2026-12-20');
  let [o] = over(w.read('preview_payment', w.out(w.kunde, 108100, against(creditId, 108100))));
  assert.deepEqual(adds(o), { billedMinor: 108100, creditedMinor: 108100, receivedMinor: 60000, deductedMinor: 0, refundedMinor: 0, stillOpenMinor: 0 });
  assert.equal(o.missingMinor, 48100);

  must(w.refund(w.kunde, 20000, against(creditId, 20000)), 'a part');
  must(w.refund(w.kunde, 10000), 'a part without an allocation');
  [o] = over(w.read('preview_payment', w.out(w.kunde, 88100, against(creditId, 88100))));
  assert.equal(adds(o).refundedMinor, 30000);
  assert.deepEqual([o.creditMinor, o.overMinor], [30000, 58100]);

  // A part credited on an invoice nobody paid: nothing is with us, the rest of the invoice is still open.
  const p = world('partial');
  const invoiceId = p.invoice(p.kunde, 100000);
  const made = p.c('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', amountMinor: 30000 });
  const id = made.creditNoteId ?? made.document.id;
  p.c('issue_credit_note', { creditNoteId: id });
  [o] = over(p.read('preview_payment', p.out(p.kunde, 30000, against(id, 30000))));
  assert.deepEqual([adds(o).stillOpenMinor, o.creditMinor, o.overMinor], [70000, 0, 30000]);
});

test('the missing amount is looked for in receipts of other customers: exactly that amount, not older, not ours', () => {
  const { w, creditId } = known('likely', '2026-12-20');
  const look = () => over(w.read('preview_payment', w.out(w.kunde, 108100, against(creditId, 108100))))[0].likely;
  assert.deepEqual(look(), []);
  const other = w.customer('Lindenhof Werkstatt AG');
  w.receive(other, 48000);
  w.receive(other, 48100, { date: '2026-11-15' });
  assert.deepEqual(look(), []);
  const { paymentId } = w.receive(other, 48100, { date: '2026-12-18' });
  assert.deepEqual(look(), [{ kind: 'other_customer', paymentId, date: '2026-12-18', name: 'Lindenhof Werkstatt AG', amountMinor: 48100 }]);
});

test('an open bank line over the missing amount comes first; a debit, another amount and a booked line are none', () => {
  const { w, creditId } = known('line', '2026-12-20');
  const bankAccountId = w.c('create_bank_account', { name: 'Geschäftskonto', iban: MAIN_IBAN, currency: 'CHF', ledgerAccountId: w.acc('1020') }).bankAccountId;
  w.c('import_camt', {
    bankAccountId,
    xml: camt({
      statementId: 'S-1', from: '2026-12-01', to: '2026-12-22',
      entries: [
        { ref: 'E1', amountMinor: 48100, cd: 'CRDT', date: '2026-12-18', name: 'Atelier Lindental AG' },
        { ref: 'E2', amountMinor: 48100, cd: 'DBIT', date: '2026-12-18', name: 'Druckerei Tannenbach AG' },
        { ref: 'E3', amountMinor: 48101, cd: 'CRDT', date: '2026-12-18', name: 'Atelier Lindental AG' },
      ],
    }),
  });
  const look = () => over(w.read('preview_payment', w.out(w.kunde, 108100, against(creditId, 108100))))[0].likely;
  const found = look();
  assert.deepEqual(found.map((l) => [l.kind, l.date, l.name, l.amountMinor]), [['open_bank_line', '2026-12-18', 'Atelier Lindental AG', 48100]]);
  w.c('ignore_bank_line', { bankTxnId: found[0].bankTxnId, reason: 'duplicate' });
  assert.deepEqual(look(), []);
});

test('customer_balance names the credit note that cannot be paid back in full, and only that one', () => {
  const { w, creditId } = known('row', '2026-12-20');
  const rows = w.read('customer_balance', { customerId: w.kunde }).creditRefunds;
  assert.deepEqual(rows.map((r) => [r.documentId, r.refundMinor, r.overMinor]), [[creditId, 108100, 48100]]);
  const paid = paidAndCredited('row-covered');
  assert.deepEqual(paid.w.read('customer_balance', { customerId: paid.w.kunde }).creditRefunds, []);
  assert.deepEqual(w.read('customer_balance', { customerId: 'unknown' }).creditRefunds, []);
});

test('the person saw a refund that is covered: once the credit is gone the same press books nothing', () => {
  const { w, creditId } = paidAndCredited('covered-moved');
  must(w.refund(w.kunde, 60000), 'somebody else pays it back first');
  const before = w.payments();
  const moved = w.refund(w.kunde, 60000, { expectedRefundOver: [], ...against(creditId, 60000) });
  assert.deepEqual([moved.error, moved.overMinor, w.payments()], ['refund_credit_moved', 60000, before]);
  // Under `reason` the moved credit is told first: the reason is asked once the new figure was read.
  w.mode('reason');
  assert.equal(w.refund(w.kunde, 60000, { expectedRefundOver: [], ...against(creditId, 60000) }).error, 'refund_credit_moved');
  assert.equal(w.refund(w.kunde, 60000, { expectedRefundOver: [{ currency: 'CHF', overMinor: 60000 }], ...against(creditId, 60000) }).error, 'needs_reason');
  assert.equal(w.refund(w.kunde, 60000, { expectedRefundOver: 'x', ...against(creditId, 60000) }).ok, false);
});

test('a credit note in euros paid in francs is judged, and compared, in euros', () => {
  const w = world('eur-note');
  w.c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-12-01', source: 'manual', method: 'daily', provenance: 'Prüfung' });
  const invoiceId = w.invoice(w.kunde, 100000, { currency: 'EUR' });
  const creditId = w.creditNote(invoiceId);
  const input = { allocations: [{ documentId: creditId, amountMinor: 100000, paymentAmountMinor: 95000 }] };
  const shown = w.read('preview_payment', w.out(w.kunde, 95000, input));
  assert.deepEqual(over(shown).map((o) => [o.currency, o.refundMinor, o.creditMinor, o.overMinor]), [['EUR', 100000, 0, 100000]]);
  const before = w.payments();
  assert.equal(w.refund(w.kunde, 95000, { ...input, expectedRefundOver: [{ currency: 'CHF', overMinor: 950000 }] }).currency, 'EUR');
  assert.equal(w.payments(), before);
  must(w.refund(w.kunde, 95000, { ...input, expectedRefundOver: [{ currency: 'EUR', overMinor: 100000 }] }), 'as seen');
});

test('an invoice without a due date is due at once, and the credited invoice itself is marked as such', () => {
  const { w, creditId } = paidAndCredited('no-due');
  const open = w.invoice(w.kunde, 10000);
  w.db.prepare('DROP TRIGGER IF EXISTS document_immutable').run();
  const rows = w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'document'").all();
  for (const { name } of rows) w.db.prepare(`DROP TRIGGER "${name}"`).run();
  w.db.prepare('UPDATE document SET due_date = NULL WHERE id = ?').run(open);
  const [o] = over(w.read('preview_payment', w.out(w.kunde, 60000, against(creditId, 60000))));
  assert.deepEqual([o.overMinor, o.dueInvoices.map((i) => [i.documentId, i.dueDate, i.credited])], [10000, [[open, null, false]]]);

  const p = world('own');
  const invoiceId = p.invoice(p.kunde, 100000);
  const made = p.c('create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', amountMinor: 30000 });
  const id = made.creditNoteId ?? made.document.id;
  p.c('issue_credit_note', { creditNoteId: id });
  const [own] = over(p.read('preview_payment', p.out(p.kunde, 30000, against(id, 30000))));
  assert.deepEqual([own.figures.stillOpenMinor, own.dueInvoices.map((i) => [i.openMinor, i.credited])], [70000, [[70000, true]]]);
});

test('a booked reminder fee counts with its due invoice', () => {
  const { w, creditId } = paidAndCredited('fee');
  w.invoice(w.kunde, 10000, { dueDate: '2026-12-02' });
  const base = { bookFee: true, feeMinor: 1500, feeIncomeAccountId: w.acc('3600'), interestBp: 500, deadlineDays: 10, showInterest: false };
  w.c('set_dunning_config', { levels: [1, 2, 3].map((level) => ({ level, daysOverdue: level * 10, ...base })) });
  w.setNow('2026-12-20');
  const run = w.c('propose_dunning_run', {});
  w.c('issue_dunning_run', { runId: run.runId, confirmed: true });
  const [o] = over(w.read('preview_payment', w.out(w.kunde, 60000, against(creditId, 60000))));
  assert.deepEqual([o.dueInvoices[0].openMinor, o.overMinor], [11500, 11500]);
});

test('customer_balance judges a refund as of today, whatever day the list is asked for', () => {
  const { w } = paidAndCredited('today');
  w.invoice(w.kunde, 10000, { dueDate: '2026-12-10' });
  const rows = (asOf) => w.read('customer_balance', { customerId: w.kunde, asOf }).creditRefunds.map((r) => r.overMinor);
  assert.deepEqual(rows('2026-12-31'), []);
  w.setNow('2026-12-10');
  assert.deepEqual(rows('2026-12-10'), [10000]);
});

test('the likely places are this book only, this currency, standing receipts and never the customer\'s own', () => {
  const { w, creditId } = known('likely-not', '2026-12-20');
  const look = (x = w) => over(x.read('preview_payment', x.out(x.kunde, 108100, against(creditId, 108100))))[0].likely;
  const other = w.customer('Lindenhof Werkstatt AG');
  const date = '2026-12-18';
  w.c('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-12-01', source: 'manual', method: 'daily', provenance: 'Prüfung' });
  w.receive(other, 48100, { date, currency: 'EUR', fxRate: '0.95' });
  const { paymentId } = w.receive(other, 48100, { date });
  w.c('reverse_payment', { paymentId, intent: 'reverse_payment' });
  const next = world('likely-next', w);
  next.receive(next.kunde, 48100, { date });
  const statement = (x, entries, iban = MAIN_IBAN) => {
    const bankAccountId = x.c('create_bank_account', { name: 'Geschäftskonto', iban, currency: 'CHF', ledgerAccountId: x.acc('1020') }).bankAccountId;
    x.c('import_camt', { bankAccountId, xml: camt({ statementId: 'S-1', from: '2026-12-01', to: '2026-12-22', entries }) });
  };
  const euro = w.c('create_bank_account', { name: 'Eurokonto', iban: 'CH5604835012345678009', currency: 'EUR', ledgerAccountId: w.acc('1020') }).bankAccountId;
  w.c('import_camt', { bankAccountId: euro, xml: camt({ statementId: 'S-E', iban: 'CH5604835012345678009', currency: 'EUR', from: '2026-12-01', to: '2026-12-22', entries: [{ ref: 'EU1', amountMinor: 48100, cd: 'CRDT', date, name: 'Atelier Lindental AG' }] }) });
  statement(next, [{ ref: 'N1', amountMinor: 48100, cd: 'CRDT', date, name: 'Atelier Lindental AG' }]);
  statement(w, [{ ref: 'R1', amountMinor: 48100, cd: 'CRDT', date, name: 'Atelier Lindental AG', reversal: true }]);
  assert.deepEqual(look(), []);
  // The customer's own unallocated receipt is already in the credit, so it is no place to look: 481.00 is covered by it.
  w.receive(w.kunde, 48100, { date });
  assert.deepEqual(over(w.read('preview_payment', w.out(w.kunde, 108100, against(creditId, 108100)))), []);
  assert.deepEqual(over(w.read('preview_payment', w.out(w.kunde, 108101, against(creditId, 108100)))).flatMap((o) => o.likely), []);
});

test('reason: a replay and a payment that cannot book are not asked, and the preview says a reason is wanted', () => {
  const { w, creditId } = known('reason-not', '2026-12-20');
  const input = { idempotencyKey: 'before-the-setting', ...against(creditId, 108100) };
  const first = must(w.refund(w.kunde, 108100, input), 'booked under warn');
  w.mode('reason');
  assert.equal(must(w.refund(w.kunde, 108100, input), 'replay').paymentId, first.paymentId);
  assert.equal(w.read('preview_payment', w.out(w.kunde, 5000)).refundReasonNeeded, true);
  // On account nothing else stands in the way of the replay, so only the known key keeps it from being asked.
  w.mode('warn');
  const second = must(w.refund(w.kunde, 5000, { idempotencyKey: 'on-account' }), 'on account under warn');
  w.mode('reason');
  assert.equal(must(w.refund(w.kunde, 5000, { idempotencyKey: 'on-account' }), 'replay on account').paymentId, second.paymentId);
  // Nothing is open on the credit note any more: the answer is that, not a question for a reason.
  assert.notEqual(w.refund(w.kunde, 108100, against(creditId, 108100)).error, 'needs_reason');
  const covered = paidAndCredited('reason-covered');
  covered.w.mode('reason');
  assert.equal('refundReasonNeeded' in covered.w.read('preview_payment', covered.w.out(covered.w.kunde, 100)), false);
  assert.equal(w.refund(w.kunde, 100, { counterpartyKind: 'supplier', counterpartyId: w.c('create_contact', { partyRole: 'vendor', name: 'Druckerei Tannenbach AG' }).contact.id, refundReason: 'x' }).reason, 'refund_to_a_customer_only');
});

test('the question and the booking share one transaction, so nothing is written between them', () => {
  const { w, creditId } = known('one-tx', '2026-12-20');
  w.mode('reason');
  const { store } = w.deps;
  let depth = 0;
  let asked = null; // the last read of the question: whose credit it is
  const tx = store.tx.bind(store);
  store.tx = (fn) => { depth += 1; try { return tx(fn); } finally { depth -= 1; } };
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => { if (sql.includes('FROM contact')) asked = depth; return prepare(sql); };
  assert.equal(w.refund(w.kunde, 108100, against(creditId, 108100)).error, 'needs_reason');
  assert.ok(asked > 0, `asked at depth ${asked}`);
});

test('another customer\'s receipt does not make a previewed refund stale, a moved credit does', () => {
  const { w, creditId } = known('digest', '2026-12-20');
  const out = w.out(w.kunde, 108100, against(creditId, 108100));
  const { previewSha256 } = w.read('preview_payment', out);
  w.receive(w.customer('Lindenhof Werkstatt AG'), 48100, { date: '2026-12-18' });
  assert.equal(w.read('preview_payment', out).previewSha256, previewSha256);
  must(w.refund(w.kunde, 10000), 'credit moves');
  assert.equal(w.refund(w.kunde, 108100, { ...against(creditId, 108100), expectPreviewSha256: previewSha256 }).error, 'preview_stale');
});

test('approving a refund beyond the credit is refused with its figures until the approver says what they saw', () => {
  const { w, creditId } = known('approve', '2026-12-20');
  const p = proposed(w, w.out(w.kunde, 108100, against(creditId, 108100)));
  const before = w.payments();
  for (const asked of [p.approve(), p.approve({ expectedRefundOver: [] }), p.approve(seenOver(48099))]) {
    assert.deepEqual([asked.ok, asked.error, asked.refundOverCredit[0].overMinor, asked.refundOverCredit[0].code], [false, 'refund_credit_moved', 48100, 'refund_over_credit']);
  }
  assert.deepEqual([w.payments(), p.status()], [before, 'pending']);
  must(p.approve(seenOver(48100)), 'as shown');
  must(p.approve(), 'again: the stored answer');
  assert.deepEqual([w.payments(), p.status()], [before + 1, 'executed']);
});

test('what the proposing agent saw never counts, neither for nor against the approval', () => {
  const claimed = known('claimed', '2026-12-20');
  const quiet = proposed(claimed.w, { ...claimed.w.out(claimed.w.kunde, 108100, against(claimed.creditId, 108100)), ...seenOver(999999) });
  assert.equal(quiet.approve().error, 'refund_credit_moved');
  const moved = known('moved-later', '2026-12-20');
  const p = proposed(moved.w, { ...moved.w.out(moved.w.kunde, 60000, against(moved.creditId, 60000)), expectedRefundOver: [] });
  must(moved.w.refund(moved.w.kunde, 60000), 'the credit goes');
  assert.equal(p.approve().refundOverCredit[0].overMinor, 60000);
  must(p.approve(seenOver(60000)), 'it can still be approved');
});

test('the credit goes between the question and the yes: the yes books nothing and asks again', () => {
  const { w, creditId } = known('between', '2026-12-20');
  const p = proposed(w, w.out(w.kunde, 108100, against(creditId, 108100)));
  const shown = p.approve().refundOverCredit[0].overMinor;
  must(w.refund(w.kunde, 60000), 'somebody else pays out');
  const again = p.approve(seenOver(shown));
  assert.deepEqual([again.error, again.refundOverCredit[0].overMinor], ['refund_credit_moved', 108100]);
  assert.equal(p.status(), 'pending');
});

test('a covered refund, a payment to a supplier and money coming in are approved without a question', () => {
  const { w, creditId } = known('unasked', '2026-12-20');
  must(proposed(w, w.out(w.kunde, 60000, against(creditId, 60000))).approve(), 'covered');
  const other = known('in', '2026-12-20').w;
  const incoming = proposed(other, { ...other.out(other.kunde, 5000), direction: 'incoming' });
  assert.equal(incoming.approve(seenOver(1)).field, 'expectedRefundOver');
  must(incoming.approve(), 'incoming');
  const third = known('supplier', '2026-12-20').w;
  const supplier = third.c('create_contact', { partyRole: 'vendor', name: 'Druckerei Tannenbach AG' }).contact.id;
  const paid = third.refund(third.kunde, 5000, { counterpartyKind: 'supplier', counterpartyId: supplier });
  assert.deepEqual([paid.ok, over(paid)], [true, []]);
});

test('reason: a proposal with a reason is approved like any other, one without is refused for good', () => {
  const { w, creditId } = known('approve-reason', '2026-12-20');
  w.mode('reason');
  const p = proposed(w, { ...w.out(w.kunde, 108100, against(creditId, 108100)), refundReason: 'Kulanz' });
  assert.equal(p.approve().error, 'refund_credit_moved');
  must(p.approve(seenOver(48100)), 'with its reason');
  const bare = known('bare', '2026-12-20');
  const q = proposed(bare.w, bare.w.out(bare.w.kunde, 108100, against(bare.creditId, 108100)));
  bare.w.mode('reason');
  assert.equal(q.approve(seenOver(48100)).error, 'needs_reason');
});

test('an approver who may not read the sales book is asked all the same', () => {
  const { w, creditId } = known('blind', '2026-12-20');
  const p = proposed(w, w.out(w.kunde, 108100, against(creditId, 108100)));
  const roleId = w.c('define_role', { name: 'Freigabe', capabilities: ['read_books', 'read_master_data', 'manage_agent_dial', 'pay', 'post'] }).roleId;
  w.c('invite_member', { email: 'freigabe@muster.example', role: roleId });
  fixtureDb(w.deps.store).prepare("UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = (SELECT id FROM user WHERE actor_id = 'studio')").run(roleId, w.workspaceId);
  assert.equal(w.raw('sales_order_get', { salesOrderId: 'x' }).error, 'permission_denied');
  assert.equal(p.approve().error, 'refund_credit_moved');
  assert.equal(p.status(), 'pending');
});

test('money dated after the refund has left the credit too', () => {
  const { w } = known('later-date', '2026-12-20');
  must(w.refund(w.kunde, 60000, { date: '2026-12-30' }), 'dated a week later');
  assert.equal(over(w.read('preview_payment', w.out(w.kunde, 100)))[0].creditMinor, 0);
});
