// @ts-nocheck
/**
 * US-A14.29 (D344, error 11): the customer payment typed twice. Two sides are held: what `record_payment` and
 * `preview_payment` say, and that no caller inside the engine (bank line, QR queue, run, expense) is ever asked. Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, recordPaymentAsked, previewPayment, reversePayment, allocatePayment, getPayment, duplicatePaymentCheck, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { mergeContacts } from '../../dist/core/sales/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { onlyPay, world } from './refund-world.mjs';
import { setup, secondWorkspace, addCustomer, issueInvoice, seedRate, counts, GROSS_MINOR } from './support.mjs';

const must = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
const set = (t, key, value) => must(settingsSet(t.ctx, { key, value, idempotencyKey: `${key}-${value}` }), key);
const input = (t, over = {}) => ({ direction: 'incoming', date: '2026-07-19', amountMinor: 33300, bankAccountId: t.bankId, counterpartyId: t.customerId, ...over });
/** The typed path, as the action calls it. */
const typed = (t, over = {}, key = 'p') => recordPaymentAsked(t.ctx, { ...input(t, over), intent: PAYMENT_INTENTS.record, idempotencyKey: key }, duplicatePaymentCheck);
const preview = (t, over = {}) => must(previewPayment(t.ctx, input(t, over), duplicatePaymentCheck), 'preview');
const named = (r) => (r.warnings.find((w) => w.code === 'payment_maybe_duplicate')?.payments ?? []).map((p) => p.id);

test('off by default: the second payment books and nothing is said, as before', () => {
  const t = setup();
  must(typed(t, {}, 'a'));
  assert.deepEqual(preview(t).warnings, []);
  assert.equal(preview(t).error, null);
  assert.deepEqual(must(typed(t, {}, 'b')).warnings, []);
});

test('warn names the earlier payment, before and after the click, and books', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'warn');
  const first = must(typed(t, { date: '2026-07-16', reference: 'Barzahlung am Schalter' }, 'a'));
  assert.deepEqual(first.warnings, []);
  const expected = [
    {
      code: 'payment_maybe_duplicate',
      days: 7,
      reasonRequired: false,
      count: 1,
      paymentIds: [first.paymentId],
      payments: [{ id: first.paymentId, date: '2026-07-16', amountMinor: 33300, currency: 'CHF', reference: 'Barzahlung am Schalter' }],
    },
  ];
  const before = preview(t);
  assert.deepEqual(before.warnings, expected);
  assert.equal(before.error, null);
  const second = must(typed(t, {}, 'b'));
  assert.deepEqual(second.warnings, expected);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM payment').get().n, 2);
});

test('what makes two payments alike: customer, amount, currency, direction and the days', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'warn');
  const other = addCustomer(t.ctx, 'Beispiel GmbH', 'c2');
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  const first = must(typed(t, { date: '2026-07-10' }, 'a')).paymentId;
  for (const [what, over, found] of [
    ['seven days later', { date: '2026-07-17' }, true],
    ['eight days later', { date: '2026-07-18' }, false],
    ['seven days earlier', { date: '2026-07-03' }, true],
    ['eight days earlier', { date: '2026-07-02' }, false],
    ['a Rappen more', { date: '2026-07-10', amountMinor: 33301 }, false],
    ['another customer', { date: '2026-07-10', counterpartyId: other }, false],
    ['another currency', { date: '2026-07-10', currency: 'EUR', fxRate: '0.95' }, false],
    ['paid out', { date: '2026-07-10', direction: 'outgoing' }, false],
  ]) {
    assert.deepEqual(named(preview(t, over)), found ? [first] : [], what);
  }
  set(t, 'payments.duplicate_days', 0);
  assert.deepEqual(named(preview(t, { date: '2026-07-10' })), [first]);
  assert.deepEqual(named(preview(t, { date: '2026-07-11' })), []);
});

test('across the end of a month and a year the days are calendar days', () => {
  const t = setup({ at: '2027-01-05T00:00:00.000Z' });
  set(t, 'payments.duplicate_check', 'warn');
  const first = must(typed(t, { date: '2026-12-29' }, 'a')).paymentId;
  assert.deepEqual(named(preview(t, { date: '2027-01-05' })), [first]);
});

test('a reversed payment does not count, and a retry answers its first result', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'ask_reason');
  const first = must(typed(t, {}, 'a'));
  assert.deepEqual(typed(t, {}, 'a'), first, 'the retry is the payment itself, never its own duplicate');
  must(reversePayment(t.ctx, { paymentId: first.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rev' }));
  assert.deepEqual(preview(t).warnings, []);
  must(typed(t, {}, 'b'));
});

test('ask_reason: refused with nothing written until a reason says why both are right; the reason stays on the payment', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'ask_reason');
  const first = must(typed(t, {}, 'a')).paymentId;
  const before = counts(t.store, t.workspaceId);
  for (const duplicateReason of [undefined, '', '   ']) {
    const no = typed(t, { duplicateReason }, 'b');
    assert.equal(no.error, 'duplicate_reason_required');
    assert.deepEqual(no.payments.map((p) => p.id), [first]);
  }
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  const shown = preview(t);
  assert.equal(shown.error.code, 'duplicate_reason_required');
  assert.equal(shown.warnings[0].reasonRequired, true);
  assert.equal(shown.legs.length, 2, 'the booking stands beside its cause');
  assert.equal(preview(t, { duplicateReason: 'Zwei Raten am selben Tag', duplicateReasonFor: [first] }).error, null);
  // The refused key is free: the same call with the reason books.
  const second = must(typed(t, { duplicateReason: ' Zwei Raten am selben Tag ', duplicateReasonFor: [first] }, 'b'));
  assert.equal(must(getPayment(t.ctx, { paymentId: second.paymentId })).payment.duplicateReason, 'Zwei Raten am selben Tag');
  assert.equal(must(getPayment(t.ctx, { paymentId: first })).payment.duplicateReason, null);
  // A cause of the plan itself comes first.
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i' });
  assert.equal(preview(t, { allocations: [{ documentId: inv.id, amountMinor: 40000 }] }).error.code, 'allocation_mismatch');
});

test('after a merge both contacts are one customer, whichever row the earlier payment names', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'warn');
  const dup = addCustomer(t.ctx, 'Muster AG Zürich', 'c2');
  const first = must(typed(t, { counterpartyId: dup }, 'a')).paymentId;
  assert.deepEqual(named(preview(t)), []);
  must(mergeContacts(t.ctx, { sourceId: dup, targetId: t.customerId, idempotencyKey: 'm' }));
  assert.deepEqual(named(preview(t)), [first]);
});

test('a payment nobody is named on is compared through what it settles, and only when that is one customer', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'warn');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i' });
  const settle = { amountMinor: GROSS_MINOR, allocations: [{ documentId: inv.id, amountMinor: GROSS_MINOR }] };
  const first = must(typed(t, { ...settle, counterpartyId: undefined }, 'a')).paymentId;
  // An older book holds payments without a customer: the same row again, unnamed (the column is frozen once written).
  const row = t.store.db.prepare('SELECT * FROM payment WHERE id = ?').get(first);
  const allocation = t.store.db.prepare('SELECT * FROM payment_allocation WHERE payment_id = ?').get(first);
  const insert = (table, r) => t.store.db.prepare(`INSERT INTO ${table} (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
  insert('payment', { ...row, id: 'pay_unnamed', counterparty_id: null, counterparty_kind: null, idempotency_key: 'old-1' });
  insert('payment_allocation', { ...allocation, id: 'palloc_unnamed', payment_id: 'pay_unnamed' });
  insert('payment', { ...row, id: 'pay_nobody', counterparty_id: null, counterparty_kind: null, idempotency_key: 'old-2' });
  assert.deepEqual(named(preview(t, { amountMinor: GROSS_MINOR })).sort(), [first, 'pay_unnamed'].sort());
  const other = addCustomer(t.ctx, 'Beispiel GmbH', 'c2');
  const foreign = issueInvoice(t.ctx, { contactId: other, key: 'f' });
  insert('payment_allocation', { ...allocation, id: 'palloc_foreign', payment_id: 'pay_unnamed', target_id: foreign.id });
  assert.deepEqual(named(preview(t, { amountMinor: GROSS_MINOR })), [first], 'two customers: not certain, not compared');
});

test('the engine\'s own callers are never asked, and a caller of the verb cannot pass as one of them', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'ask_reason');
  must(typed(t, {}, 'a'));
  // Bank lines, the QR queue, runs and expense payouts call the function itself.
  const bank = must(recordPayment(t.ctx, { ...input(t), source: 'camt', intent: PAYMENT_INTENTS.record, idempotencyKey: 'bank' }));
  assert.deepEqual(bank.warnings, []);
  const action = ACTIONS.find((a) => a.name === 'record_payment');
  const over = action.run(t.deps, { workspaceId: t.workspaceId, ...input(t), source: 'camt', intent: PAYMENT_INTENTS.record, idempotencyKey: 'verb' });
  assert.equal(over.error, 'duplicate_reason_required', JSON.stringify(over));
  const read = ACTIONS.find((a) => a.name === 'preview_payment').run(t.deps, { workspaceId: t.workspaceId, ...input(t) });
  assert.equal(read.error?.code, 'duplicate_reason_required');
});

test('assigning a Guthaben asks nothing: no money moves twice', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'ask_reason');
  const parked = must(typed(t, {}, 'a')).paymentId;
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i' });
  must(allocatePayment(t.ctx, { paymentId: parked, allocations: [{ documentId: inv.id, amountMinor: 33300 }], intent: PAYMENT_INTENTS.allocate, idempotencyKey: 'al' }));
});

test('§H-TENANT: an equal payment in a neighbour\'s book is never named', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'warn');
  const n = secondWorkspace(t);
  must(settingsSet(n.ctx, { key: 'payments.duplicate_check', value: 'warn', idempotencyKey: 's' }));
  must(typed(n, {}, 'a'));
  assert.deepEqual(preview(t).warnings, []);
  assert.deepEqual(must(typed(t, {}, 'a2')).warnings, []);
});

test('five are listed, and the count says how many there are', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'warn');
  for (let i = 0; i < 7; i++) must(typed(t, {}, `k${i}`));
  const [w] = preview(t).warnings;
  assert.equal(w.count, 7);
  assert.equal(w.payments.length, 5);
  assert.equal(new Set(w.paymentIds).size, 7, 'an id for each, also those not spelled out');
});

test('ask_reason: an agent hears it before its call becomes a proposal nobody could approve; with a reason a person decides', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'ask_reason');
  const first = must(typed(t, {}, 'a')).paymentId;
  const send = (over = {}) => handleRest('record_payment', { workspaceId: t.workspaceId, ...input(t), intent: PAYMENT_INTENTS.record, idempotencyKey: 'ag', ...over }, { ...t.deps, actor: 'agent' }).body;
  const no = send();
  assert.deepEqual([no.error, no.payments.map((p) => p.id)], ['duplicate_reason_required', [first]]);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 0);
  const drafted = send({ duplicateReason: 'Zwei Raten am selben Tag' });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  assert.equal(send({ duplicateReason: 'Zwei Raten, beide vom 19.' }).actionId, drafted.actionId, 'other words, the same proposal');
  assert.equal(send().error, 'duplicate_reason_required', 'never dropped unseen');
  must(getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: drafted.actionId }), 'approve');
  assert.equal(t.store.db.prepare('SELECT duplicate_reason AS r FROM payment WHERE idempotency_key = ?').get('ag').r, 'Zwei Raten am selben Tag');
});

test('the reason stands as given, needs a character one can see, and other words are the same payment', () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'ask_reason');
  const a = must(typed(t, {}, 'a')).paymentId;
  assert.equal(typed(t, { duplicateReason: ' \u200b\u2060 ' }, 'b').error, 'duplicate_reason_required');
  assert.equal(typed(t, { duplicateReason: 'x'.repeat(501) }, 'b').maxLength, 500);
  const run = (duplicateReason) => getAction('record_payment').run(t.deps, { workspaceId: t.workspaceId, ...input(t), duplicateReason, duplicateReasonFor: [a], intent: PAYMENT_INTENTS.record, idempotencyKey: 'b' });
  const booked = must(run('Zwei Raten'));
  assert.equal(must(run('Zwei Raten am selben Tag')).paymentId, booked.paymentId);
  assert.throws(() => t.store.db.prepare('UPDATE payment SET duplicate_reason = ? WHERE id = ?').run('anders', booked.paymentId), /payment_immutable/);
});

test('who may pay and not read sales learns that there are such payments, never which', () => {
  const w = world('only-pay');
  w.c('settings_set', { key: 'payments.duplicate_check', value: 'ask_reason' });
  const first = w.receive(w.kunde, 33300, { reference: 'Barzahlung am Schalter' }).paymentId;
  const call = { direction: 'incoming', date: '2026-12-02', amountMinor: 33300, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.kunde, intent: 'post_payment' };
  const full = w.c('record_payment', { ...call, idempotencyKey: 'b', duplicateReason: 'Zwei Raten', duplicateReasonFor: [first] });
  assert.equal(full.warnings[0].payments[0].id, first);
  onlyPay(w.deps, w.workspaceId);
  const replay = w.c('record_payment', { ...call, idempotencyKey: 'b', duplicateReason: 'Zwei Raten' });
  const refused = w.raw('record_payment', { ...call, idempotencyKey: 'c' });
  const booked = w.c('record_payment', { ...call, idempotencyKey: 'c', duplicateReason: 'Dritte Rate', duplicateReasonFor: refused.paymentIds });
  assert.equal(refused.error, 'duplicate_reason_required');
  for (const [seen, count] of [[replay.warnings[0], 1], [refused, 2], [booked.warnings[0], 2]]) {
    assert.deepEqual([seen.count, seen.payments, seen.withheld], [count, [], 'read_sales']);
  }
  assert.doesNotMatch(JSON.stringify([replay, refused, booked]), /Schalter/);
});

/** The verb, as a person or an agent sends it, with the setting on and what was seen beside the reason. */
const asked = () => {
  const t = setup();
  set(t, 'payments.duplicate_check', 'ask_reason');
  const run = (over = {}, key = 'x', actor = 'studio') =>
    (actor === 'agent' ? (i) => handleRest('record_payment', i, { ...t.deps, actor }).body : (i) => getAction('record_payment').run(t.deps, i))({ workspaceId: t.workspaceId, ...input(t), intent: PAYMENT_INTENTS.record, idempotencyKey: key, ...over });
  const rows = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM payment').get().n;
  const stored = (id) => JSON.parse(t.store.db.prepare('SELECT payload_json AS p FROM agent_action WHERE id = ?').get(id).p);
  const approve = (actionId) => getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId });
  const waiting = () => must(getAction('list_drafted_actions').run(t.deps, { workspaceId: t.workspaceId }), 'list').actions;
  return { t, run, rows, stored, approve, waiting };
};

test('a reason counts only for the payments it was given for: another one is refused by name and nothing is written', () => {
  const { t, run, rows } = asked();
  const a = must(typed(t, {}, 'a')).paymentId;
  const seenNone = run({ duplicateReason: 'geprüft', duplicateReasonFor: [] });
  assert.deepEqual([seenNone.error, seenNone.newPaymentIds], ['duplicate_payments_changed', [a]]);
  const b = must(typed(t, { duplicateReason: 'Zwei Raten', duplicateReasonFor: [a], reference: 'Schalter' }, 'b')).paymentId;
  const before = counts(t.store, t.workspaceId);
  const other = run({ duplicateReason: 'Zwei Raten', duplicateReasonFor: [a] });
  assert.deepEqual([other.error, other.newPaymentIds, other.count], ['duplicate_payments_changed', [b], 2]);
  assert.deepEqual(other.payments[0], { id: b, date: '2026-07-19', amountMinor: 33300, currency: 'CHF', reference: 'Schalter' }, 'the new one is named first');
  assert.deepEqual(other.paymentIds, [b, a]);
  assert.deepEqual(counts(t.store, t.workspaceId), before);
  for (const bad of ['a', [1], [''], {}]) assert.equal(run({ duplicateReason: 'x', duplicateReasonFor: bad }).field, 'duplicateReasonFor');
  assert.equal(run({ duplicateReasonFor: [a, b] }).error, 'duplicate_reason_required', 'the ids alone are no reason');
  assert.equal(rows(), 2);
  // What was refused left the key free, and what it was given for books it; the ids are no part of the payment.
  const booked = must(run({ duplicateReason: 'Drei Raten', duplicateReasonFor: other.paymentIds }));
  assert.equal(must(run({ duplicateReason: 'Drei Raten', duplicateReasonFor: [] })).paymentId, booked.paymentId, 'the same payment sent again');
  assert.equal(rows(), 3);
});

test('a reason that names no payment was given for none: a call that books is refused, and the preview says so first', () => {
  const { t, run, rows } = asked();
  // Nothing stands: the reason alone is no question.
  const a = must(run({ duplicateReason: 'geprüft' }, 'a')).paymentId;
  for (const none of [{}, { duplicateReasonFor: null }, { duplicateReasonFor: [] }]) {
    const res = run({ duplicateReason: 'Zwei Raten', ...none });
    assert.deepEqual([res.error, res.newPaymentIds], ['duplicate_payments_changed', [a]], JSON.stringify(none));
    const look = must(getAction('preview_payment').run(t.deps, { workspaceId: t.workspaceId, ...input(t), duplicateReason: 'Zwei Raten', ...none }));
    assert.deepEqual([look.error.code, look.error.newPaymentIds], [res.error, [a]]);
  }
  assert.equal(getAction('preview_payment').run(t.deps, { workspaceId: t.workspaceId, ...input(t), duplicateReasonFor: 'a' }).field, 'duplicateReasonFor');
  assert.equal(rows(), 1);
  // One digest with and without the list: the list books nothing. Another payment since makes it stale.
  const reason = { duplicateReason: 'Zwei Raten' };
  const see = (rest) => must(getAction('preview_payment').run(t.deps, { workspaceId: t.workspaceId, ...input(t), intent: PAYMENT_INTENTS.record, ...reason, ...rest }));
  const seen = see({ duplicateReasonFor: [a] });
  assert.equal(seen.error, null);
  assert.equal(see({}).previewSha256, seen.previewSha256);
  const b = must(run({ ...reason, duplicateReasonFor: [a] }, 'b')).paymentId;
  assert.equal(run({ ...reason, duplicateReasonFor: [a, b], expectPreviewSha256: seen.previewSha256 }).error, 'preview_stale');
  must(run({ ...reason, duplicateReasonFor: [a, b], expectPreviewSha256: see({ duplicateReasonFor: [a, b] }).previewSha256 }));
  assert.equal(rows(), 3);
});

test('one of those it was given for may be gone, and beyond the five spelled out every id counts', () => {
  const { t, run } = asked();
  const ids = [];
  for (let i = 0; i < 7; i += 1) ids.push(must(typed(t, { duplicateReason: `Rate ${i}`, duplicateReasonFor: [...ids] }, `k${i}`)).paymentId);
  const short = run({ duplicateReason: 'noch eine', duplicateReasonFor: ids.slice(1) });
  assert.deepEqual([short.error, short.newPaymentIds, short.payments[0].id], ['duplicate_payments_changed', [ids[0]], ids[0]]);
  must(reversePayment(t.ctx, { paymentId: ids[0], intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'rev' }));
  must(run({ duplicateReason: 'noch eine', duplicateReasonFor: ids }));
});

test('a proposal keeps the payments its reason was given for; one booked since is refused at the approval by name, and it stays waiting', () => {
  const { t, run, rows, stored, approve, waiting } = asked();
  const none = run({ duplicateReason: 'geprüft' }, 'ag1', 'agent');
  assert.deepEqual(stored(none.actionId).duplicateReasonFor, []);
  const a = must(typed(t, {}, 'a')).paymentId;
  const one = run({ duplicateReason: 'Zwei Raten' }, 'ag2', 'agent');
  assert.deepEqual(stored(one.actionId).duplicateReasonFor, [a]);
  const refused = approve(none.actionId);
  assert.deepEqual([refused.error, refused.newPaymentIds], ['duplicate_payments_changed', [a]]);
  assert.equal(rows(), 1);
  assert.deepEqual(waiting().map((x) => x.actionId).sort(), [none.actionId, one.actionId].sort(), 'both still wait');
  must(approve(one.actionId), 'nothing new for this one');
  assert.equal(must(approve(one.actionId)).status ?? 'executed', 'executed');
  assert.equal(rows(), 2);
  // The way on: rejected, and proposed again under another key with the reason for what stands now.
  must(getAction('reject_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: none.actionId }));
  const again = run({ duplicateReason: 'Drei Raten' }, 'ag3', 'agent');
  must(approve(again.actionId));
  assert.equal(rows(), 3);
});

test('an agent that says what it saw is told at once when there are others, and an older proposal without the list counts for none', () => {
  const { t, run, rows, approve } = asked();
  const a = must(typed(t, {}, 'a')).paymentId;
  assert.deepEqual(run({ duplicateReason: 'geprüft', duplicateReasonFor: [] }, 'ag', 'agent').newPaymentIds, [a]);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n, 0);
  const d = run({ duplicateReason: 'geprüft', duplicateReasonFor: [a] }, 'ag', 'agent');
  t.store.db.prepare("UPDATE agent_action SET payload_json = json_remove(payload_json, '$.duplicateReasonFor') WHERE id = ?").run(d.actionId);
  assert.equal(approve(d.actionId).error, 'duplicate_payments_changed');
  assert.equal(rows(), 1);
});

test('warn: whoever approves reads it on the proposal before, as it stands now, and only the count without the right', () => {
  const w = world('warned');
  w.c('settings_set', { key: 'payments.duplicate_check', value: 'warn' });
  const call = { direction: 'incoming', date: '2026-12-02', amountMinor: 33300, bankAccountId: w.acc('1020'), counterpartyKind: 'customer', counterpartyId: w.kunde, intent: 'post_payment' };
  const drafted = handleRest('record_payment', { workspaceId: w.workspaceId, ...call, idempotencyKey: 'ag' }, { ...w.deps, actor: 'agent' }).body;
  const row = () => w.read('list_drafted_actions').actions.find((x) => x.actionId === drafted.actionId);
  assert.equal(row().warnings, undefined);
  const first = w.receive(w.kunde, 33300, { reference: 'Barzahlung am Schalter' }).paymentId;
  assert.deepEqual(row().warnings.map((x) => [x.code, x.reasonRequired, x.payments[0].id]), [['payment_maybe_duplicate', false, first]]);
  const { roleId } = w.c('define_role', { name: 'Prüft', capabilities: ['read_books', 'pay', 'post', 'manage_agent_dial'] });
  onlyPay(w.deps, w.workspaceId)(roleId);
  const [cut] = row().warnings;
  assert.deepEqual([cut.count, cut.payments, cut.withheld], [1, [], 'read_sales']);
  assert.doesNotMatch(JSON.stringify(cut), /Schalter|33300/);
  assert.equal(must(getAction('approve_drafted_action').run(w.deps, { workspaceId: w.workspaceId, actionId: drafted.actionId })).ok, true, 'a warning holds nothing');
});

test('previewing an assignment never names the parked payment; one it cannot find is not taken on trust', () => {
  const t = setup();
  const n = secondWorkspace(t);
  set(t, 'payments.duplicate_check', 'ask_reason');
  const parked = must(typed(t, {}, 'a')).paymentId;
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key: 'i' });
  const look = (rest) => getAction('preview_payment').run(t.deps, { workspaceId: t.workspaceId, ...input(t), allocations: [{ documentId: inv.id, amountMinor: 33300 }], ...rest });
  assert.equal(must(look({})).error.code, 'duplicate_reason_required', 'a new payment of the same amount is still asked about');
  const plan = must(look({ paymentId: parked }));
  assert.deepEqual([plan.error, plan.warnings], [null, []]);
  const foreign = must(typed(n, {}, 'n')).paymentId;
  for (const paymentId of ['nope', foreign]) assert.equal(look({ paymentId }).error, 'not_found');
});
