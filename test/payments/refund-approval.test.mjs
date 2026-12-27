/**
 * US-A14.25, how the yes travels: what the approver accepts as too much stands beside the payment and never in it, so the
 * approved call stays the proposed call. The situations of docs/planning/lane-rulings/refund-approval-design.md, each
 * through the registry or REST. Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { holdRefundSeen, refundSeenAtRelease } from '../../dist/core/agent/approving.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { releaseOrigin } from '../../dist/core/origin.js';
import { recordPaymentAsked } from '../../dist/core/payments/index.js';
import { err, ok } from '../../dist/core/result.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { assertCut, must, known, over, against, onlyPay, proposed, seenOver, world } from './refund-world.mjs';

const FULL = 108100;
const call = (w, creditId, rest = {}) => ({ ...w.out(w.kunde, FULL, against(creditId, FULL)), ...rest });
/** The agent sends its call (again): the same key as `proposed`. */
const agentSends = (w, input) => handleRest('record_payment', { workspaceId: w.workspaceId, idempotencyKey: `agent-${w.workspaceId}`, intent: 'post_payment', ...input }, { ...w.deps, actor: 'agent' }).body;
const paymentRow = (w) => w.db.prepare('SELECT id, idempotency_key, amount_minor, refund_reason FROM payment WHERE workspace_id = ? AND idempotency_key = ?').get(w.workspaceId, `agent-${w.workspaceId}`);
const action = (w, id) => w.db.prepare('SELECT status, committed_at FROM agent_action WHERE id = ?').get(id);

/** The payment an approval's answer names. */
const paid = (res) => res.paymentId ?? res.result?.paymentId;

/** The booking commits, then the closing of the proposal fails: what a process death leaves. */
function crashAtClosing(w, approve) {
  const db = fixtureDb(w.deps.store);
  db.exec("CREATE TRIGGER test_crash BEFORE UPDATE OF status ON agent_action WHEN NEW.status = 'executed' BEGIN SELECT RAISE(ABORT, 'crash'); END");
  try {
    const res = approve();
    assert.notEqual(res.ok, true, 'the closing failed');
  } catch (e) {
    assert.match(String(e), /crash/);
  } finally {
    db.exec('DROP TRIGGER test_crash');
  }
}

for (const [what, second] of [
  ['without figures', {}],
  ['with the same figures', seenOver(48100)],
  ['with lower figures', seenOver(1)],
  ['with malformed figures', seenOver(-1)],
  ['with null', { expectedRefundOver: null }],
]) {
  test(`1: booked, the closing fails, approved again ${what}: executed, the one stored payment`, () => {
    const { w, creditId } = known(`crash ${what}`, '2026-12-20');
    const p = proposed(w, call(w, creditId));
    const before = w.payments();
    crashAtClosing(w, () => p.approve(seenOver(48100)));
    assert.deepEqual([w.payments(), p.status()], [before + 1, 'pending'], 'the money is booked and the proposal still waits');
    const done = must(p.approve(second), what);
    assert.deepEqual([paid(done), w.payments(), p.status()], [paymentRow(w).id, before + 1, 'executed']);
  });
}

test('2: the same for a covered refund and for a supplier payment', () => {
  const covered = known('crash covered', '2026-12-20');
  const p = proposed(covered.w, covered.w.out(covered.w.kunde, 60000, against(covered.creditId, 60000)));
  crashAtClosing(covered.w, () => p.approve());
  assert.equal(paid(must(p.approve(), 'covered')), paymentRow(covered.w).id);
  const s = supplierProposal('crash supplier');
  crashAtClosing(s.w, () => s.p.approve());
  assert.equal(paid(must(s.p.approve(), 'supplier')), paymentRow(s.w).id);
});

/** An agent's payment on account to a supplier, waiting. */
function supplierProposal(name) {
  const w = world(name);
  const counterpartyId = w.c('create_contact', { partyRole: 'vendor', name: 'Druckerei Tannenbach AG' }).contact.id;
  const input = w.out(w.kunde, 5000, { counterpartyKind: 'supplier', counterpartyId });
  return { w, input, p: proposed(w, input) };
}

test('3: after the approval the agent repeats its call and gets the stored payment, no second proposal', () => {
  const { w, creditId } = known('repeat', '2026-12-20');
  const p = proposed(w, call(w, creditId));
  must(p.approve(seenOver(48100)), 'approved');
  const s = supplierProposal('repeat supplier');
  must(s.p.approve(), 'approved');
  for (const [book, input] of [[w, call(w, creditId)], [w, call(w, creditId, seenOver(5))], [s.w, s.input]]) {
    const again = agentSends(book, input);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.ok(JSON.stringify(again).includes(paymentRow(book).id), 'the stored payment');
    assert.equal(book.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(book.workspaceId).n, 1);
  }
});

test('4: a person booked first under that key, the agent proposes the same: one payment', () => {
  const { w, creditId } = known('person first', '2026-12-20');
  const key = { idempotencyKey: `agent-${w.workspaceId}` };
  const booked = must(w.refund(w.kunde, FULL, { ...against(creditId, FULL), ...key }), 'the person');
  const before = w.payments();
  const sent = agentSends(w, call(w, creditId, seenOver(7)));
  assert.equal(sent.ok, true, JSON.stringify(sent));
  if (sent.drafted === true) must(getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId: sent.actionId }), 'approved');
  assert.deepEqual([w.payments(), paymentRow(w).id], [before, booked.paymentId]);
});

test('5 and 6: figures the agent stored count for nothing, and it may repeat its call with others afterwards', () => {
  const { w, creditId } = known('own figures', '2026-12-20');
  const p = proposed(w, call(w, creditId, seenOver(9_999_999)));
  assert.equal(p.approve().error, 'refund_credit_moved');
  assert.equal(agentSends(w, call(w, creditId, seenOver(3))).actionId, p.actionId, 'other figures are the same call');
  assert.equal(p.approve().error, 'refund_credit_moved');
  must(p.approve(seenOver(48100)), 'the approver says so');
  for (const rest of [{}, seenOver(9_999_999)]) assert.equal(agentSends(w, call(w, creditId, rest)).ok, true);
  assert.equal(w.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(p.actionId).p.includes('48100'), false, 'nothing of the approver is written into the call');
});

test('7 and 8: each approval has its own figures, and an origin nobody approves under has none', () => {
  const outer = releaseOrigin('a1', 'person');
  const inner = releaseOrigin('a1', 'person');
  holdRefundSeen(outer, [{ currency: 'CHF', overMinor: 1 }]);
  assert.equal(refundSeenAtRelease(inner), undefined);
  holdRefundSeen(inner, [{ currency: 'CHF', overMinor: 2 }]);
  assert.equal(refundSeenAtRelease(outer)[0].overMinor, 1);
});

test('8: figures given to an approval that was refused do not help the next one', () => {
  const { w, creditId } = known('no rest', '2026-12-20');
  const p = proposed(w, call(w, creditId));
  assert.equal(p.approve(seenOver(48099)).error, 'refund_credit_moved');
  assert.equal(p.approve().error, 'refund_credit_moved');
});

test('a release without a running approval sees nothing, whatever the call says', () => {
  const { w, creditId } = known('loose origin', '2026-12-20');
  const res = getAction('record_payment').run({ ...w.deps, origin: releaseOrigin('nobody', 'person') }, { workspaceId: w.workspaceId, idempotencyKey: 'loose', intent: 'post_payment', ...call(w, creditId, seenOver(9_999_999)) });
  assert.equal(res.error, 'refund_credit_moved');
});

test('9: the answer is lost, the figures are read again and differ: the same press returns the stored payment', () => {
  const { w, creditId } = known('lost answer', '2026-12-20');
  const key = { idempotencyKey: 'press' };
  const first = must(w.refund(w.kunde, FULL, { ...against(creditId, FULL), ...key, ...seenOver(48100) }), 'booked');
  const before = w.payments();
  for (const rest of [{}, seenOver(FULL), { expectedRefundOver: [] }, seenOver(-1), { expectedRefundOver: null }]) {
    assert.equal(must(w.refund(w.kunde, FULL, { ...against(creditId, FULL), ...key, ...rest }), JSON.stringify(rest)).paymentId, first.paymentId);
  }
  assert.equal(w.payments(), before);
});

test('10: under reason other words return the payment with its first reason; under include they are another call', () => {
  const { w, creditId } = known('other words', '2026-12-20');
  w.mode('reason');
  const press = (refundReason) => w.refund(w.kunde, FULL, { ...against(creditId, FULL), idempotencyKey: 'press', ...(refundReason === undefined ? {} : { refundReason }) });
  const first = must(press('Kulanz'), 'booked');
  for (const words of ['Kulanz nach Telefon', undefined]) assert.equal(must(press(words), String(words)).paymentId, first.paymentId);
  assert.equal(w.read('get_payment', { paymentId: first.paymentId }).payment.refundReason, 'Kulanz');
  w.c('settings_set', { key: 'idempotency.hash_free_text', value: 'include', reason: 'Prüfung' });
  const other = press('Kulanz nach Telefon');
  assert.deepEqual([other.error, other.fields], ['idempotency_key_conflict', ['refundReason']]);
});

test('a covered refund booked without a reason returns when the retry carries one', () => {
  const { w, creditId } = known('late reason', '2026-12-20');
  const send = (rest) => w.refund(w.kunde, 60000, { ...against(creditId, 60000), idempotencyKey: 'press', ...rest });
  const first = must(send({}), 'covered');
  assert.equal(must(send({ refundReason: 'Kulanz' }), 'retry').paymentId, first.paymentId);
});

test('a reason added to a waiting or rejected proposal is never swallowed, other words are the same proposal', () => {
  const { w, creditId } = known('added', '2026-12-20');
  const p = proposed(w, call(w, creditId));
  const added = agentSends(w, call(w, creditId, { refundReason: 'Kulanz' }));
  assert.deepEqual([added.error, added.fields, added.actionId], ['idempotency_key_conflict', ['refundReason'], p.actionId]);
  w.c('reject_drafted_action', { actionId: p.actionId, reason: 'Ohne Grund' });
  assert.equal(agentSends(w, call(w, creditId, { refundReason: 'Kulanz' })).error, 'idempotency_key_conflict');

  const b = known('reworded', '2026-12-20');
  b.w.mode('reason');
  const q = proposed(b.w, call(b.w, b.creditId, { refundReason: 'Kulanz' }));
  assert.equal(agentSends(b.w, call(b.w, b.creditId, { refundReason: 'Kulanz nach Telefon' })).actionId, q.actionId);
  assert.equal(agentSends(b.w, call(b.w, b.creditId)).ok, false, 'dropping it is not the same');
  must(q.approve(seenOver(48100)), 'approved');
  assert.equal(paymentRow(b.w).refund_reason, 'Kulanz');
  assert.equal(agentSends(b.w, call(b.w, b.creditId, { refundReason: 'Noch anders' })).ok, true, 'once booked, the reason is not compared');
});

test('under reason an agent is asked before the proposal, whatever figures it sends', () => {
  const { w, creditId } = known('asked first', '2026-12-20');
  w.mode('reason');
  for (const rest of [{}, { expectedRefundOver: [] }, seenOver(1), seenOver(9_999_999), { expectedRefundOver: null }]) {
    assert.equal(agentSends(w, call(w, creditId, rest)).error, 'needs_reason', JSON.stringify(rest));
  }
  assert.equal(agentSends(w, call(w, creditId, seenOver(-1))).error, 'invalid_input');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(w.workspaceId).n, 0);
});

test('malformed figures book nothing and leave the proposal waiting; null is none', () => {
  const { w, creditId } = known('malformed', '2026-12-20');
  const p = proposed(w, call(w, creditId));
  const bad = p.approve(seenOver(-1));
  assert.deepEqual([bad.error, bad.field], ['invalid_input', 'expectedRefundOver']);
  assert.equal(p.approve({ expectedRefundOver: null }).error, 'refund_credit_moved');
  assert.deepEqual([action(w, p.actionId).status, action(w, p.actionId).committed_at], ['pending', null]);
  const other = known('null in', '2026-12-20').w;
  must(proposed(other, { ...other.out(other.kunde, 5000), direction: 'incoming' }).approve({ expectedRefundOver: null }), 'null on money coming in is nothing said');
});

test('a refusal after the first write leaves no trace, and the proposal can be rejected', () => {
  const { w, creditId } = known('no trace', '2026-12-20');
  const p = proposed(w, call(w, creditId));
  const db = fixtureDb(w.deps.store);
  db.exec("CREATE TRIGGER test_moved AFTER INSERT ON payment BEGIN UPDATE document SET status = 'cancelled' WHERE type = 'credit_note'; END");
  const before = w.payments();
  const res = p.approve(seenOver(48100));
  db.exec('DROP TRIGGER test_moved');
  assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
  assert.deepEqual([w.payments(), action(w, p.actionId).committed_at], [before, null]);
  w.c('reject_drafted_action', { actionId: p.actionId, reason: 'Doch nicht' });
  assert.equal(p.status(), 'rejected');
});

test('the batch never books a refund beyond the credit: not for a person, not on the owner\'s word', () => {
  const { w, creditId } = known('batch', '2026-12-20');
  const p = proposed(w, call(w, creditId));
  const before = w.payments();
  assert.match(JSON.stringify(w.raw('approve_drafted_actions', { ids: [p.actionId] })), /not_batchable/);
  w.c('settings_set', { key: 'agent.approve_on_owner_word', value: 'on', reason: 'Prüfung' });
  const onWord = (verb, input) =>
    handleRest(verb, { workspaceId: w.workspaceId, ownerWord: { quote: 'ja, alles freigeben', saidAt: w.deps.clock.now() }, ...input }, { ...w.deps, actor: 'agent' }).body;
  const res = JSON.stringify(onWord('approve_drafted_actions', { ids: [p.actionId] }));
  assert.match(res, /refund_credit_moved/);
  assert.deepEqual([w.payments(), p.status()], [before, 'pending']);
  assert.equal(onWord('approve_drafted_action', { actionId: p.actionId }).error, 'refund_credit_moved');
  assert.equal(onWord('approve_drafted_action', { actionId: p.actionId, ...seenOver(48100) }).ok, true);
  assert.deepEqual([w.payments(), p.status()], [before + 1, 'executed']);
});

test('figures belong to a payment only: on any other proposal they are refused and it stays waiting', () => {
  const w = world('other verb');
  const paymentId = w.receive(w.kunde, 700).paymentId;
  const { actionId } = handleRest('reverse_payment', { workspaceId: w.workspaceId, idempotencyKey: 'rev', paymentId, intent: 'reverse_payment' }, { ...w.deps, actor: 'agent' }).body;
  const approve = (rest = {}) => w.raw('approve_drafted_action', { actionId, ...rest });
  const res = approve(seenOver(1));
  assert.deepEqual([res.error, res.field, action(w, actionId).status], ['invalid_input', 'expectedRefundOver', 'pending']);
  must(approve(), 'without them');
});

test('a key spent in another book does not answer the question here', () => {
  const a = known('book a', '2026-12-20');
  const b = known('book b', '2026-12-20');
  const shared = world('book c', { deps: a.w.deps });
  const key = { idempotencyKey: 'same-key' };
  must(a.w.refund(a.w.kunde, 100, key), 'booked in the first book');
  shared.mode('reason');
  assert.equal(shared.refund(shared.kunde, 100, key).error, 'needs_reason');
  assert.ok(b.w.payments() > 0);
});

/** The same book, and the same as somebody whose role lacks `read_sales`. */
const contextOf = (w, assertion) =>
  makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: 'user_1', clock: w.deps.clock, ids: w.deps.ids, ...ledgerPorts({ store: w.deps.store, workspaceId: w.workspaceId, ids: w.deps.ids }), capabilities: { assert: assertion } });
const withoutSales = (w) => contextOf(w, (c) => (c === 'read_sales' ? err('permission_denied', { capability: c }) : ok({})));

test('without the right to read sales every answer says only how much is too much, a repeated one too', () => {
  const { w, creditId } = known('no right', '2026-12-20');
  w.invoice(w.kunde, 5000, { dueDate: '2026-12-10' });
  const other = w.customer('Bäckerei Tannenhof GmbH');
  w.receive(other, 48100);
  const input = { ...call(w, creditId), intent: 'post_payment', idempotencyKey: 'press' };
  const full = over(w.read('preview_payment', call(w, creditId)))[0];
  assert.deepEqual([full.dueInvoices.length, full.likely.map((l) => l.name)], [1, ['Bäckerei Tannenhof GmbH']], 'whoever may read sales sees both');
  const ctx = withoutSales(w);
  const only = { code: 'refund_over_credit', customerId: w.kunde, currency: 'CHF', refundMinor: FULL, creditMinor: full.creditMinor, overMinor: full.overMinor, withheld: 'read_sales' };
  const refused = recordPaymentAsked(ctx, { ...input, expectedRefundOver: [] });
  assert.deepEqual([refused.error, refused.refundOverCredit], ['refund_credit_moved', [only]]);
  must(w.refund(w.kunde, FULL, { ...against(creditId, FULL), idempotencyKey: 'press' }), 'booked by somebody who may read them');
  assert.deepEqual(over(recordPaymentAsked(ctx, input)), [only], 'the stored answer is cut for this reader');
});

test('the kept result of a proposal is cut too: the agent that sends it again and a second approval read no sales', () => {
  const { w, creditId } = known('kept result', '2026-12-20');
  w.receive(w.customer('Bäckerei Tannenhof GmbH'), 48100);
  const p = proposed(w, call(w, creditId));
  const first = must(p.approve(seenOver(48100)), 'approved by somebody who may read sales');
  assert.match(JSON.stringify(first), /Tannenhof/, 'who may read sales sees the name');
  assert.match(JSON.stringify(agentSends(w, call(w, creditId))), /Tannenhof/, 'and so does a repeat in that book');
  onlyPay(w.deps, w.workspaceId);
  assertCut(agentSends(w, call(w, creditId)), 'the agent sends it again');
  assertCut(p.approve(), 'approved a second time');
  assert.equal(w.payments(), 3, 'nothing was booked again');
});

test('the same key booked elsewhere while this call waited for the lock is answered from the store, not asked again', () => {
  const { w } = known('waited', '2026-12-20');
  const input = { ...w.out(w.kunde, FULL), intent: 'post_payment', idempotencyKey: 'twice' };
  const ctx = contextOf(w, () => ok({}));
  const { store } = w.deps;
  const tx = store.tx;
  let other;
  store.tx = (fn) => {
    store.tx = tx;
    other = must(w.refund(w.kunde, FULL, { idempotencyKey: 'twice' }), 'the other process books first');
    w.mode('reason');
    return tx.call(store, fn);
  };
  try {
    const mine = must(recordPaymentAsked(ctx, input), 'the waiting call');
    assert.equal(mine.paymentId, other.paymentId);
  } finally {
    store.tx = tx;
  }
  assert.equal(w.payments(), 2, 'one receipt, one refund');
});

test('a refund that names nobody is asked like one that names its customer', () => {
  const { w, creditId } = known('unnamed', '2026-12-20');
  const { counterpartyKind: _kind, counterpartyId: _id, ...unnamed } = call(w, creditId);
  const before = w.payments();
  const moved = w.raw('record_payment', { ...unnamed, intent: 'post_payment', expectedRefundOver: [] });
  assert.deepEqual([moved.error, moved.refundOverCredit.map((o) => o.overMinor)], ['refund_credit_moved', [48100]]);
  assert.equal(w.payments(), before, 'nothing booked');
  const p = proposed(w, unnamed);
  assert.equal(p.approve().ok, false, 'the approval asks as well');
  assert.equal(w.payments(), before);
});

test('only money out to a customer waits for the lock: a repeated receipt and a supplier payment do not open a transaction first', () => {
  const w = world('no lock');
  const input = { ...w.out(w.kunde, 700), direction: 'incoming', intent: 'post_payment', idempotencyKey: 'in' };
  const ctx = withoutSales(w);
  must(recordPaymentAsked(ctx, input), 'booked');
  const { store } = w.deps;
  const tx = store.tx;
  store.tx = () => assert.fail('a transaction was opened');
  try {
    must(recordPaymentAsked(ctx, input), 'repeated');
    assert.equal(recordPaymentAsked(ctx, { ...input, idempotencyKey: 'in-2', date: 'gestern' }).error, 'invalid_input');
  } finally {
    store.tx = tx;
  }
});
