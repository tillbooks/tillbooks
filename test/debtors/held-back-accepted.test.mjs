/**
 * D344 part 2 (US-A16.23): an amount the company accepted and has not booked is an open point until something takes it off.
 *
 * What must hold: Pendenzen shows it under either value of dunning.held_back, with the amount that also keeps the invoice
 * out of a run; a credit note, a write-off, the payment, a cancellation and opening the record again each remove it; a book
 * without such a record sees nothing; one credit note never answers for two amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { book, must } from './case-support.mjs';

const GROSS = 108100;
const HELD = 10810; // CHF 100.00 net at 8.1%

const points = (w) => must(w.call('attention_list')).items.filter((i) => i.queueId === 'held_back_accepted');
const amounts = (w) => points(w).map((i) => i.amountMinor);
function world({ paid = GROSS - HELD, held = HELD } = {}) {
  const w = book();
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 20 }, { daysOverdue: 30 }]);
  const customer = w.customer('Nord');
  const doc = w.invoice(customer);
  if (paid > 0) w.pay(customer, doc, paid, '2026-06-10');
  const { heldBackId } = must(w.act('record_held_back', { documentId: doc, amountMinor: held, reasonCode: 'quality', note: 'Kratzer am Tisch' })).heldBack;
  const end = (outcome = 'accepted', id = heldBackId) => must(w.act('settle_held_back', { heldBackId: id, outcome })).heldBack;
  return { w, customer, doc, heldBackId, end };
}
const credit = (w, doc, grossMinor) => {
  const { document } = must(w.act('create_credit_note', { fromInvoiceId: doc, mode: 'partial', amountMinor: grossMinor / 1.081 }), 'create_credit_note');
  assert.equal(must(w.act('issue_credit_note', { creditNoteId: document.id }), 'issue_credit_note').document.totalMinor, grossMinor);
};

test('it appears when the amount is accepted, names customer, invoice and amount, and leads to the credit note', () => {
  const { w, doc, end } = world();
  assert.deepEqual(points(w), [], 'nothing before it is accepted');
  assert.equal(end().openMinor, HELD, 'ending it says what is still open');
  const [p, ...more] = points(w);
  assert.equal(more.length, 0);
  assert.equal(p.amountMinor, HELD);
  assert.match(p.subtitleParams.customer, /Nord/);
  assert.equal(p.titleParams.invoice, must(w.call('get_document', { documentId: doc })).document.number);
  assert.deepEqual(p.deepLink, { route: `/documents/${doc}`, params: { act: 'credit_note' } });
  assert.ok(!JSON.stringify(p).includes('Kratzer'), 'no typed word');
  // Under the other value it is the same point, and the run leaves the invoice out for the same reason.
  assert.equal(must(w.act('propose_dunning_run')).items.length, 1);
  w.set('dunning.held_back', 'leave_out');
  assert.deepEqual(amounts(w), [HELD]);
});

test('each way that settles it removes it: a credit note, a write-off, the payment, a cancellation, opening it again', () => {
  const ways = {
    credit_note: ({ w, doc }) => credit(w, doc, HELD),
    write_off: ({ w, customer, doc }) =>
      must(
        w.act('record_payment', {
          direction: 'incoming', date: '2026-06-10', amountMinor: 100, bankAccountId: w.accId('1020'), counterpartyKind: 'customer',
          counterpartyId: customer, allocations: [{ documentId: doc, amountMinor: 100, writeOffMinor: HELD - 100, writeOffReason: 'Kulanz' }], intent: 'post_payment',
        }),
        'write-off',
      ),
    payment: ({ w, customer, doc }) => w.pay(customer, doc, HELD, '2026-06-10'),
    reopened: ({ w, heldBackId }) => must(w.act('record_held_back', { heldBackId, reopen: true })),
  };
  for (const [name, go] of Object.entries(ways)) {
    const it = world();
    it.end();
    assert.deepEqual(amounts(it.w), [HELD], name);
    go(it);
    assert.deepEqual(amounts(it.w), [], name);
    it.w.ties('2026-06-10');
  }
  const c = world({ paid: 0 });
  c.end();
  assert.deepEqual(amounts(c.w), [HELD]);
  must(c.w.act('transition_document', { documentId: c.doc, to: 'cancelled' }), 'cancel');
  assert.deepEqual(amounts(c.w), []);
});

test('a part taken off leaves the rest, a part paid caps it, and a reversed payment brings it back', () => {
  const { w, customer, doc, end } = world();
  end();
  credit(w, doc, 2162);
  assert.deepEqual(amounts(w), [HELD - 2162]);
  const paid = w.pay(customer, doc, HELD - 2162, '2026-06-10');
  assert.deepEqual(amounts(w), []);
  must(w.act('reverse_payment', { paymentId: paid.paymentId ?? paid.payment.id, reason: 'Falsche Rechnung', intent: 'reverse_payment' }), 'reverse');
  assert.deepEqual(amounts(w), [HELD - 2162]);
});

test('one credit note never answers for two amounts', () => {
  const { w, doc, end } = world({ paid: 0 });
  const other = must(w.act('record_held_back', { documentId: doc, amountMinor: 5000, reasonCode: 'other' })).heldBack.heldBackId;
  end('credited');
  end('accepted', other);
  credit(w, doc, HELD);
  assert.deepEqual(amounts(w), [5000]);
});

test('opening again: the refusals, the amount is checked, and the invoice counts as held back again', () => {
  const { w, customer, doc, heldBackId, end } = world();
  assert.equal(w.act('record_held_back', { heldBackId, reopen: true }).error, 'not_settled');
  assert.equal(w.act('record_held_back', { documentId: doc, amountMinor: 100, reasonCode: 'other', reopen: true }).error, 'invalid_input');
  end();
  assert.equal(w.act('record_held_back', { heldBackId, note: 'x' }).error, 'already_settled');
  w.pay(customer, doc, 100, '2026-06-10');
  assert.equal(w.act('record_held_back', { heldBackId, reopen: true }).error, 'more_than_open');
  const back = must(w.act('record_held_back', { heldBackId, reopen: true, amountMinor: HELD - 100 })).heldBack;
  assert.equal(w.count('audit_log', "action = 'held_back_reopened' AND entity_kind = 'document' AND entity_id = ?", doc), 1, 'who opened it again is in the audit log');
  assert.deepEqual([back.state, back.outcome, back.standingMinor, back.note], ['open', null, HELD - 100, 'Kratzer am Tisch']);
  assert.equal(w.count('invoice_held_back'), 3, 'a row each, none rewritten');
});

test('another workspace does not see it, and a customer it is open for cannot be erased', () => {
  const { w, customer, doc, end } = world();
  end();
  const other = book({ shared: { store: w.store, clock: w.clock, deps: w.deps }, name: 'Zweitbetrieb GmbH' });
  assert.deepEqual(points(other), []);
  const erase = () => w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' });
  assert.equal(erase().error, 'open_documents');
  w.pay(customer, doc, HELD, '2026-06-10');
  must(erase());
  assert.deepEqual(points(w), []);
});

test('noted after the issue: under leave_out the letter that has not left is held, and goes when the note ends; under demand it goes', () => {
  for (const mode of ['demand', 'leave_out']) {
    const w = book();
    w.policy([{ daysOverdue: 5 }, { daysOverdue: 20 }, { daysOverdue: 30 }]);
    const nord = w.customer('Nord');
    const doc = w.invoice(nord);
    w.set('dunning.held_back', mode);
    const { runId } = must(w.act('propose_dunning_run'));
    must(w.act('issue_dunning_run', { runId, confirmed: true }));
    const { heldBackId } = must(w.act('record_held_back', { documentId: doc, amountMinor: GROSS, reasonCode: 'quality' })).heldBack;
    must(w.act('settle_held_back', { heldBackId, outcome: 'accepted' }));
    const mailed = [];
    w.deps.emailRelay = { send: (m) => (mailed.push(m.to), { ok: true, messageId: 'm' }) };
    const why = () => must(w.call('get_dunning_run', { runId })).debtors[0].changeReason;
    assert.equal(why(), mode === 'demand' ? null : 'held_back');
    must(w.act('send_dunning_run', { runId, confirmed: true }));
    assert.equal(mailed.length, mode === 'demand' ? 1 : 0, mode);
    if (mode === 'demand') continue;
    must(w.act('record_held_back', { heldBackId, reopen: true }));
    must(w.act('settle_held_back', { heldBackId, outcome: 'paid' }));
    assert.equal(why(), null);
    must(w.act('send_dunning_run', { runId, confirmed: true }));
    assert.equal(mailed.length, 1);
  }
});

test('the reason typed for a whole run is withheld and leaves the stored answers when one of its customers is erased', () => {
  const w = book();
  w.policy([{ daysOverdue: 5 }, { daysOverdue: 20 }, { daysOverdue: 30 }]);
  const nord = w.customer('Nord');
  const doc = w.invoice(nord);
  const words = 'Nord liegt im "Spital"\nund zahlt später';
  const agent = { ...w.deps, actor: 'agent' };
  const { runId } = must(w.act('propose_dunning_run', { netCredits: 'ignore', overrideReason: words }));
  assert.match(must(w.call('get_dunning_run', { runId })).netCreditsOverride.reason, /Spital/);
  w.pay(nord, doc, GROSS, '2026-06-10');
  must(w.act('contacts_anonymise', { contactId: nord, confirmed: true, reason: 'Gesuch' }));
  const seen = must(getAction('get_dunning_run').run(agent, { workspaceId: w.workspaceId, runId }));
  assert.equal(seen.netCreditsOverride.reason, null);
  const stored = w.store.db.prepare('SELECT result_json AS r FROM idempotency WHERE workspace_id = ?').all(w.workspaceId);
  assert.ok(stored.length > 0);
  assert.equal(stored.some(({ r }) => r.includes('Spital')), false);
});
