/**
 * D344 part 2 (US-A16.23): an amount the customer held back, with its reason, its person and its day.
 *
 * What must hold: it books nothing, closes nothing and leaves the tie to 1100 alone; what counts of it is judged
 * against what is open, also after a payment is taken back; the reminder run asks for everything or leaves the invoice
 * out, never for a reduced sum; every state is a row nobody can rewrite.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { book, letterText, must, FEE } from './case-support.mjs';

const GROSS = 108100;
const HELD = 8100;

function world() {
  const w = book();
  const customer = w.customer('Nord');
  const doc = w.invoice(customer);
  return { w, customer, doc };
}
const note = (w, doc, input = {}) => w.act('record_held_back', { documentId: doc, amountMinor: HELD, reasonCode: 'quality', ...input });
const list = (w, input = {}) => must(w.call('list_held_back', input)).heldBack;
const queue = (w) => must(w.call('attention_list')).items.filter((i) => i.queueId === 'held_back_due');

test('noted, changed and ended: a row each, nothing posted, the invoice and the tie to 1100 untouched', () => {
  const { w, doc } = world();
  const entries = w.entries();
  const row = () => JSON.stringify(w.store.db.prepare('SELECT * FROM document WHERE id = ?').get(doc));
  const before = row();
  const { heldBack } = must(note(w, doc, { note: 'Zwei Teile verkratzt', followUpOn: '2026-06-20' }));
  assert.deepEqual([heldBack.state, heldBack.amountMinor, heldBack.standingMinor, heldBack.currency], ['open', HELD, HELD, 'CHF']);
  assert.deepEqual([w.item(doc).heldBackMinor, w.item(doc).openMinor], [HELD, GROSS], 'part of what is open, not taken off it');
  const changed = must(w.act('record_held_back', { heldBackId: heldBack.heldBackId, amountMinor: 5000, note: '' })).heldBack;
  assert.deepEqual([changed.heldBackId, changed.amountMinor, changed.note, changed.followUpOn, changed.reasonCode], [heldBack.heldBackId, 5000, null, '2026-06-20', 'quality']);
  const ended = must(w.act('settle_held_back', { heldBackId: heldBack.heldBackId, outcome: 'accepted', note: 'Kulanz' })).heldBack;
  assert.deepEqual([ended.state, ended.outcome, ended.settleNote, ended.standingMinor], ['settled', 'accepted', 'Kulanz', 0]);
  assert.deepEqual([w.item(doc).heldBackMinor, w.item(doc).openMinor], [0, GROSS], 'ending it writes nothing off');
  assert.equal(w.count('invoice_held_back'), 3);
  assert.equal(w.entries(), entries);
  assert.equal(row(), before);
  w.ties('2026-06-10');
  assert.equal(w.act('record_held_back', { heldBackId: heldBack.heldBackId, amountMinor: 1 }).error, 'already_settled');
  assert.equal(w.act('settle_held_back', { heldBackId: heldBack.heldBackId, outcome: 'paid' }).error, 'already_settled');
  assert.deepEqual([list(w).length, list(w, { state: 'settled' }).length, list(w, { state: 'all', documentId: doc }).length], [0, 1, 1]);
});

test('at most what is open on the invoice itself, all records together, without the reminder fee', () => {
  const { w, customer, doc } = world();
  w.policy([{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 20 }, { daysOverdue: 30 }]);
  const run = must(w.act('propose_dunning_run'));
  must(w.act('issue_dunning_run', { runId: run.runId, confirmed: true }));
  assert.equal(w.item(doc).openMinor, GROSS + FEE);
  w.pay(customer, doc, 100000, '2026-06-10');
  const refused = note(w, doc, { amountMinor: HELD + 1 });
  assert.deepEqual([refused.error, refused.openMinor], ['more_than_open', HELD]);
  const first = must(note(w, doc, { amountMinor: 8000 })).heldBack;
  const second = note(w, doc, { amountMinor: 101 });
  assert.deepEqual([second.error, second.otherHeldBackMinor], ['more_than_open', 8000]);
  must(note(w, doc, { amountMinor: 100, reasonCode: 'other' }));
  assert.equal(w.item(doc).heldBackMinor, HELD);
  assert.equal(w.act('record_held_back', { heldBackId: first.heldBackId, amountMinor: 8001 }).error, 'more_than_open');
  w.ties('2026-06-10');
});

test('when less is open the smaller amount counts; nothing open closes it by itself; a payment taken back brings it back', () => {
  const { w, customer, doc } = world();
  const { heldBackId } = must(note(w, doc, { followUpOn: '2026-06-10' })).heldBack;
  w.pay(customer, doc, GROSS - 3000, '2026-06-10');
  assert.deepEqual([list(w)[0].amountMinor, list(w)[0].standingMinor, w.item(doc).heldBackMinor], [HELD, 3000, 3000]);
  // A note still changes while the stated amount is above what is left.
  must(w.act('record_held_back', { heldBackId, note: 'Restbetrag strittig' }));
  const last = w.pay(customer, doc, 3000, '2026-06-10');
  assert.equal(list(w).length, 0);
  const [closed] = list(w, { state: 'closed' });
  assert.deepEqual([closed.state, closed.closedReason, closed.standingMinor, closed.outcome], ['closed', 'nothing_open', 0, null]);
  assert.equal(queue(w).length, 0);
  assert.equal(w.count('invoice_held_back'), 2, 'the payment wrote nothing on the record');
  must(w.act('reverse_payment', { paymentId: last.paymentId ?? last.payment.id, reason: 'Falsche Rechnung', intent: 'reverse_payment' }));
  assert.deepEqual([list(w)[0].standingMinor, queue(w).length], [3000, 1]);
  must(w.act('settle_held_back', { heldBackId, outcome: 'paid' }));
});

test('what it refuses', () => {
  const { w, customer, doc } = world();
  assert.deepEqual([note(w, doc, { reasonCode: 'erfunden' }).error, note(w, doc, { reasonCode: 'erfunden' }).allowed.length], ['unknown_reason', 6]);
  assert.equal(note(w, doc, { reasonCode: undefined }).error, 'unknown_reason');
  for (const bad of [{ amountMinor: 0 }, { amountMinor: 1.5 }, { amountMinor: undefined }, { followUpOn: '2026-02-30' }, { note: 'x'.repeat(501) }, { heldBackId: 'hb_1' }]) {
    assert.equal(note(w, doc, bad).error, 'invalid_input', JSON.stringify(bad));
  }
  assert.equal(note(w, doc, { assigneeUserId: 'usr_missing' }).error, 'unknown_person');
  assert.equal(note(w, 'doc_missing').error, 'not_found');
  const draft = must(w.act('create_document', { type: 'invoice', contactId: customer, currency: 'CHF', dueDate: '2026-07-01', lines: [{ description: 'Beratung', unitPriceMinor: 1000, taxCode: 'UST81' }] })).document.id;
  assert.equal(note(w, draft).error, 'not_issued');
  const quote = must(w.act('create_document', { type: 'quote', contactId: customer, currency: 'CHF', lines: [{ description: 'Beratung', unitPriceMinor: 1000, taxCode: 'UST81' }] })).document.id;
  assert.equal(note(w, quote).error, 'not_an_invoice');
  w.pay(customer, doc, GROSS, '2026-06-10');
  assert.equal(note(w, doc).error, 'nothing_open');
  assert.equal(w.act('settle_held_back', { heldBackId: 'hb_missing', outcome: 'paid' }).error, 'not_found');
  assert.equal(w.count('invoice_held_back'), 0);
});

test('the reasons are the company\'s own list; a record keeps the one it has', () => {
  const { w, doc } = world();
  const { heldBackId } = must(note(w, doc)).heldBack;
  w.set('open_items.held_back_reasons', 'transportschaden, transportschaden, muster');
  assert.deepEqual(must(w.call('list_held_back')).reasons, ['transportschaden', 'muster']);
  must(w.act('record_held_back', { heldBackId, amountMinor: 100 }));
  assert.equal(w.act('record_held_back', { heldBackId, reasonCode: 'other' }).error, 'unknown_reason');
  must(w.act('record_held_back', { heldBackId, reasonCode: 'muster' }));
});

test('Pendenzen: on its day, not before, with the amount that still counts and the person named', () => {
  const { w, doc } = world();
  must(note(w, doc, { followUpOn: '2026-06-12' }));
  must(note(w, doc, { amountMinor: 100 }));
  assert.equal(queue(w).length, 0);
  w.at('2026-06-12');
  const [item] = queue(w);
  assert.equal(queue(w).length, 1, 'the one without a day never comes up');
  assert.deepEqual([item.urgency, item.amountMinor, item.dueAt, item.deepLink.route], ['due', HELD, '2026-06-12', `/documents/${doc}`]);
  w.at('2026-06-13');
  assert.equal(queue(w)[0].urgency, 'overdue');
  assert.equal(queue(w)[0].subtitleKey, 'attention.item.heldBackDue.subtitle');
  // Named: a member seated here. An open invitation is nobody yet.
  const invited = must(w.act('invite_member', { email: 'eva@muster.example', displayName: 'Eva Beispiel', role: 'owner' }));
  const eva = w.store.db.prepare("SELECT id FROM user WHERE email = 'eva@muster.example'").get().id;
  const { heldBackId } = list(w)[0];
  assert.equal(w.act('record_held_back', { heldBackId, assigneeUserId: eva }).error, 'unknown_person');
  must(getAction('accept_invite').run({ ...w.deps, actor: 'eva' }, { token: invited.token, idempotencyKey: 'accept' }));
  must(w.act('record_held_back', { heldBackId, assigneeUserId: eva }));
  assert.deepEqual([queue(w)[0].subtitleKey, queue(w)[0].subtitleParams.customer], ['attention.item.heldBackDue.subtitleFor', 'Beispielkunde Nord']);
  assert.equal(queue(w)[0].subtitleParams.person, list(w)[0].assigneeName);
});

test('the reminder run asks for everything as before; leave_out drops an invoice only while nothing else is open', () => {
  const { w, customer, doc } = world();
  w.policy([{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 20 }, { daysOverdue: 30 }]);
  must(note(w, doc));
  const run = must(w.act('propose_dunning_run'));
  assert.deepEqual(run.items.map((i) => i.overdueMinor), [GROSS]);
  w.set('dunning.held_back', 'leave_out');
  must(w.act('discard_dunning_run', { runId: run.runId }));
  // More than the held back part is open: reminded for all of it, never for a reduced sum.
  const full = must(w.act('propose_dunning_run'));
  assert.deepEqual(full.items.map((i) => i.overdueMinor), [GROSS]);
  // The rest is paid while the run waits: the invoice leaves it at issue, named as held back.
  w.pay(customer, doc, GROSS - HELD, '2026-06-10');
  const refused = w.act('issue_dunning_run', { runId: full.runId, confirmed: true });
  assert.deepEqual([refused.error, refused.droppedHeldBack], ['nothing_to_issue', [doc]]);
  must(w.act('dunning_run_exclude', { runId: full.runId, documentId: doc }));
  assert.equal(w.act('dunning_run_exclude', { runId: full.runId, documentId: doc, putBack: true }).error, 'not_to_be_reminded_any_more');
  w.at('2026-06-11');
  assert.equal(must(w.act('propose_dunning_run')).runId, null);
  const { heldBackId } = list(w)[0];
  // Accepted and not booked yet: still out, and the answer says why.
  must(w.act('settle_held_back', { heldBackId, outcome: 'accepted' }));
  const none = must(w.act('propose_dunning_run'));
  assert.deepEqual([none.runId, none.reason, none.notReminded.map((n) => [n.documentId, n.why])], [null, 'all_left_out', [[doc, 'accepted_not_booked']]]);
  // The customer pays after all, says the note, and has not paid: an ordinary open amount again.
  must(w.act('record_held_back', { heldBackId, reopen: true }));
  must(w.act('settle_held_back', { heldBackId, outcome: 'paid' }));
  const again = must(w.act('propose_dunning_run'));
  const issued = must(w.act('issue_dunning_run', { runId: again.runId, confirmed: true }));
  assert.equal(issued.items[0].overdueMinor, HELD);
  const { pdf } = must(w.call('get_dunning_pdf', { runId: again.runId, debtorId: customer }));
  assert.equal(pdf.qrParts[0].amountMinor, HELD + FEE);
  assert.match(letterText(w, again.runId, customer), /101\.00/);
  w.ties('2026-06-11');
});

test('a list as of an earlier day shows what was noted then', () => {
  const { w, doc } = world();
  w.at('2026-06-12');
  const { heldBackId } = must(note(w, doc)).heldBack;
  w.at('2026-06-15');
  must(w.act('settle_held_back', { heldBackId, outcome: 'accepted' }));
  assert.deepEqual([w.item(doc, '2026-06-11').heldBackMinor, w.item(doc, '2026-06-12').heldBackMinor, w.item(doc, '2026-06-15').heldBackMinor], [0, HELD, 0]);
});

test('idempotent on rows, append-only, and another workspace sees nothing', () => {
  const { w, doc } = world();
  const input = { documentId: doc, amountMinor: HELD, reasonCode: 'quality', idempotencyKey: 'once' };
  const first = must(w.call('record_held_back', input));
  assert.deepEqual(w.call('record_held_back', input), first);
  const { heldBackId } = first.heldBack;
  must(w.call('settle_held_back', { heldBackId, outcome: 'paid', idempotencyKey: 'end' }));
  must(w.call('settle_held_back', { heldBackId, outcome: 'paid', idempotencyKey: 'end' }));
  assert.equal(w.count('invoice_held_back'), 2);
  assert.throws(() => w.store.db.prepare('UPDATE invoice_held_back SET amount_minor = 1').run(), /append-only/);
  assert.throws(() => w.store.db.prepare('DELETE FROM invoice_held_back').run(), /append-only/);
  const other = book({ shared: w, name: 'Fremdbuch AG' });
  assert.equal(note(other, doc).error, 'not_found');
  assert.equal(other.act('settle_held_back', { heldBackId, outcome: 'paid' }).error, 'not_found');
  assert.equal(other.act('record_held_back', { heldBackId, amountMinor: 1 }).error, 'not_found');
  assert.deepEqual(list(other, { state: 'all' }), []);
});

test('an agent\'s draft asks again when a person noted or agreed something on the invoice meanwhile', () => {
  const { w, doc } = world();
  const agent = { ...w.deps, actor: 'agent' };
  const ask = (verb, input) => {
    const { body } = handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `ask-${verb}`, ...input }, agent);
    assert.equal(body.drafted, true, JSON.stringify(body));
    return body.actionId;
  };
  const decide = (actionId) => getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId });
  const extend = ask('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-30' });
  const record = ask('record_held_back', { documentId: doc, amountMinor: 100, reasonCode: 'other' });
  const { heldBackId } = must(note(w, doc)).heldBack;
  assert.equal(decide(extend).error, 'vorschlag_stale');
  assert.equal(decide(record).error, 'vorschlag_stale');
  const settle = ask('settle_held_back', { heldBackId, outcome: 'accepted' });
  must(w.act('record_held_back', { heldBackId, amountMinor: 5000 }));
  assert.equal(decide(settle).error, 'vorschlag_stale');
  const fresh = ask('settle_held_back', { heldBackId, outcome: 'paid', idempotencyKey: 'ask-2' });
  must(decide(fresh));
  assert.equal(list(w, { state: 'settled' }).length, 1);
});

test('after the customer is erased the words are withheld from an agent and named in the erasure report', () => {
  const { w, customer, doc } = world();
  must(w.act('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-06-05', reason: 'Rief an' }));
  const { heldBackId } = must(note(w, doc, { note: 'Sagt, es fehle ein Teil' })).heldBack;
  w.policy([{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 20 }, { daysOverdue: 30 }]);
  const run = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId: run.runId, documentId: doc, feeMinor: 0, reason: 'Kulanz' }));
  must(w.act('issue_dunning_run', { runId: run.runId, confirmed: true }));
  w.pay(customer, doc, GROSS, '2026-06-10');
  const report = must(w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' }));
  const kept = JSON.stringify(report);
  for (const table of ['invoice_due_extension', 'invoice_held_back', 'dunning_run_edit']) assert.ok(kept.includes(table), table);
  const words = (deps) => {
    const read = (verb, input) => must(getAction(verb).run(deps, { workspaceId: w.workspaceId, ...input }));
    return [
      read('list_held_back', { state: 'all' }).heldBack.find((h) => h.heldBackId === heldBackId).note,
      read('list_invoice_due_extensions', { documentId: doc }).extensions[0].reason,
      read('get_dunning_run', { runId: run.runId }).edits[0].reason,
    ];
  };
  assert.deepEqual(words({ ...w.deps, actor: 'agent' }), [null, null, null]);
  assert.deepEqual(words(w.deps), ['Sagt, es fehle ein Teil', 'Rief an', 'Kulanz']);
});
