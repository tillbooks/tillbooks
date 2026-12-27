// @ts-nocheck
/**
 * Critic round 1 of N37 (US-A13.10), by a non-author: a credit note after a payment with Skonto. A test named PINNED was red
 * on purpose. Report: docs/critics/credit-skonto-r1.md. Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, velowerk, must, Q2 } from './velowerk-world.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';
import { accountId } from '../sales/line-fill-support.mjs';
import { book as orderBook, stockItem, confirmedOrder, deliver, invoiceLines, lineRows } from '../sales/so-w0-support.mjs';

const TWO = [['3400', 100_000], ['3200', 100_000]];
const sum = (w, n) => w.store.db.prepare('SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ?').pluck().get(w.workspaceId, w.acc(n));
const draft = (w, id, more = { mode: 'full' }) => w.try('create_credit_note', { fromInvoiceId: id, reason: 'Retour', ...more });
const credit = (w, id, more) => {
  const made = draft(w, id, more);
  if (!made.ok) return made;
  const issued = w.try('issue_credit_note', { creditNoteId: made.document.id });
  return issued.ok ? { ok: true, id: made.document.id, net: made.document.subtotalMinor } : issued;
};
const left = (w, id) => draft(w, id, { mode: 'partial', amountMinor: 99_999_999 }).remainingNetMinor;
/** Revenue account 1100 (+ owes, - gets), output VAT, and what the return asks for. */
const stands = (w) => [sum(w, '1100'), sum(w, '2200'), w.payable(Q2)];

// --- findings ------------------------------------------------------------------------------------------------

/** Three hours at 160.00 billed, 200.00 paid with a Skonto of `skontoMinor` net, credited whole. */
function creditedHours(skontoMinor, setting = 'ask') {
  const w = w0World({ tag: `n37-${skontoMinor}-${setting}` });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  let n = 0;
  const call = (verb, input) => must(w.call(verb, { ...input, idempotencyKey: `${verb}-${(n += 1)}` }), verb);
  call('settings_set', { key: 'billing.credit_note_time', value: setting });
  const entryId = approvedEntry(w, 180);
  const { invoiceId } = call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [entryId] });
  call('issue_invoice', { invoiceId });
  call('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 20_000, bankAccountId: accountId(w.ctx, '1020'), counterpartyKind: 'customer', counterpartyId: w.contactId, intent: 'post_payment', allocations: [{ documentId: invoiceId, amountMinor: 20_000, ...(skontoMinor ? { skontoMinor } : {}) }] });
  const creditNoteId = call('create_credit_note', { fromInvoiceId: invoiceId }).document.id;
  call('issue_credit_note', { creditNoteId });
  return { call, creditNoteId, status: () => w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').pluck().get(entryId) };
}

test('CONFIRMED: without a Skonto the whole credit note gives the billed hours back', () => {
  const b = creditedHours(0);
  assert.equal(b.call('billing_release_credited_time', { creditNoteId: b.creditNoteId }).releasedCount, 1);
  assert.equal(b.status(), 'approved');
});

test('PINNED 1 (repaired since): after a Skonto the whole credit note gives no hours back (parent commit: it did), so 480.00 of work stays billed', () => {
  const b = creditedHours(960);
  const r = b.call('billing_release_credited_time', { creditNoteId: b.creditNoteId });
  assert.deepEqual([r.releasedCount, r.partialLines, b.status()], [1, [], 'approved']);
});

test('PINNED 1 (repaired since), under billing.credit_note_time = always: the issue gives no hours back and says nothing', () => {
  assert.equal(creditedHours(960, 'always').status(), 'approved');
});

test('PINNED 2 (repaired since): a charge credited whole after a Skonto (bill_again) is billed again less the Skonto (parent commit: in full)', () => {
  const w = orderBook({ at: '2026-07-16T10:00:00.000Z' });
  const s = stockItem(w, 50);
  const orderId = confirmedOrder(w, [{ itemId: s.itemId, quantityMilli: 10_000, unitPriceMinor: 5_000, taxCode: 'UST81' }, { description: 'Versand', quantityMilli: 1_000, unitPriceMinor: 20_000, ancillary: true }]);
  deliver(w, orderId, s.locationId, [{ soLineId: lineRows(w, orderId)[0].id, quantityMilli: 10_000 }]);
  const bill = () => w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('b') }).invoiceId;
  const nets = (id) => invoiceLines(w, id).map((l) => l.line_total_minor);
  const first = bill();
  w.must('issue_invoice', { invoiceId: first, idempotencyKey: w.key('i') });
  const bankAccountId = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").pluck().get(w.workspaceId);
  w.must('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 20_000, bankAccountId, intent: 'post_payment', contactId: w.contactId, allocations: [{ documentId: first, amountMinor: 20_000, skontoMinor: 1_400 }], idempotencyKey: w.key('p') });
  const note = w.must('create_credit_note', { fromInvoiceId: first, orderEffect: 'bill_again', idempotencyKey: w.key('c') });
  w.must('issue_credit_note', { creditNoteId: note.document.id, idempotencyKey: w.key('ci') });
  assert.deepEqual(nets(first), [50_000, 20_000]);
  assert.deepEqual(nets(bill()), [50_000, 20_000]);
});

// --- confirmed -----------------------------------------------------------------------------------------------

for (const [method, world] of [['effektiv', () => book().sales()], ['Saldo', () => velowerk()]]) {
  test(`CONFIRMED ${method}: the payment is reversed after the credit note, then the rest is credited, then the first note is cancelled`, () => {
    const w = world();
    const id = w.invoice(TWO);
    const paid = must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
    const first = credit(w, id);
    w.do('reverse_payment', { paymentId: paid.payment?.id ?? paid.paymentId, intent: 'reverse_payment' });
    assert.deepEqual(stands(w).slice(0, 2), [2_337, -175]);
    assert.equal(left(w, id), 2_162);
    assert.equal(credit(w, id, { mode: 'partial', amountMinor: 2_162 }).ok, true);
    assert.deepEqual(stands(w), [0, 0, 0]);
    w.do('transition_document', { documentId: first.id, to: 'cancelled' });
    assert.deepEqual(stands(w).slice(0, 2), [213_863, -16_025]);
  });

  test(`CONFIRMED ${method}: a write-off beside the Skonto: the whole credit is refused, the amount named goes through and closes`, () => {
    const w = world();
    const id = w.invoice([['3400', 100_000], ['3200', 50_000]]);
    must(w.payIn(id, 50_000, { skontoMinor: 2_000 }));
    must(w.payIn(id, 10_000, { writeOffMinor: 5_000 }));
    assert.equal(credit(w, id).error, 'over_credit');
    assert.equal(credit(w, id, { mode: 'partial', amountMinor: left(w, id) }).ok, true);
    assert.deepEqual(stands(w), [-60_000, 0, 0]);
  });

  test(`CONFIRMED ${method}: a line with 10 % off credited in three pieces, the last takes the Skonto`, () => {
    const w = world();
    const id = w.invoice([['3400', 0, 'UST81', { quantityMilli: 3_000, unitPriceMinor: 33_333, discount: { percentBp: 1_000 } }]]);
    must(w.payIn(id, 20_000, { skontoMinor: 1_801 }));
    const piece = () => credit(w, id, { mode: 'partial', lines: [{ position: 1, quantityMilli: 1_000 }] }).net;
    assert.deepEqual([piece(), piece(), piece()], [30_000, 29_999, 28_199]);
    assert.deepEqual(stands(w), [-20_000, 0, 0]);
  });

  for (const code of ['EXPORT0', 'AUSGENOMMEN']) {
    test(`CONFIRMED ${method}: ${code} lines close at 0 on their Ziffern`, () => {
      const w = world();
      const id = w.invoice([['3400', 100_000, code], ['3200', 50_000, code]]);
      must(w.payIn(id, 50_000, { skontoMinor: 2_001 }));
      assert.equal(credit(w, id).net, 147_999);
      assert.deepEqual([stands(w), w.ziffern(Q2)], [[-50_000, 0, 0], {}]);
    });
  }
}

test('CONFIRMED: lines of 2023 (7.7 %) and 2026 (8.1 %) on one invoice, two Skonto payments: every Ziffer ends at 0', () => {
  const w = book().sales();
  const id = w.invoice([['3400', 60_389, 'UST81', { supplyDate: '2023-12-20' }], ['3200', 34_210], ['3400', 7_777]]);
  must(w.payIn(id, 8_625, { skontoMinor: 3_887 }));
  must(w.payIn(id, 1_100, { skontoMinor: 411 }));
  assert.equal(credit(w, id).ok, true);
  assert.deepEqual([stands(w), w.ziffern(Q2)], [[-9_725, 0, 0], {}]);
});

test('CONFIRMED: ist timing, the accounts close and the refund of what was paid clears the customer', () => {
  const w = book({ timing: 'ist' }).sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
  const note = credit(w, id);
  assert.deepEqual([sum(w, '1100'), sum(w, '2200')], [-108_100, 0]);
  w.do('record_payment', { direction: 'outgoing', date: '2026-06-20', amountMinor: 108_100, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.customer, intent: 'post_payment', allocations: [{ documentId: note.id, amountMinor: 108_100 }] });
  assert.equal(sum(w, '1100'), 0);
});

test('CONFIRMED: drafts side by side: the second whole credit is refused at its issue and writes nothing', () => {
  const w = book().sales();
  const id = w.invoice(TWO);
  must(w.payIn(id, 108_100, { skontoMinor: 2_162 }));
  const [a, b] = [draft(w, id), draft(w, id)].map((r) => must(r).document.id);
  w.do('issue_credit_note', { creditNoteId: a });
  const before = stands(w);
  assert.equal(w.try('issue_credit_note', { creditNoteId: b }).error, 'over_credit');
  assert.deepEqual(stands(w), before);
});
