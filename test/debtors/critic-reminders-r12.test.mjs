/**
 * D344 part 2, twelfth independent look at 1bb9d951b8 (docs/planning/critics/erp-open-reminders-r12.md): the agreed day in
 * the proposal for money received and in the preview, and whose a waiting release is. SYNTHETIC BY CONSTRUCTION.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book, must, FEE } from './case-support.mjs';

const GROSS = 108100;
const POLICY = [{ daysOverdue: 1, feeMinor: FEE }, { daysOverdue: 40 }, { daysOverdue: 80 }];
const W = 'Liegt seit drei Wochen im Spital';

function world(opts) {
  const w = book(opts);
  const nord = w.customer('Nord');
  const a = w.invoice(nord, { dueDate: '2026-06-01' });
  const b = w.invoice(nord, { dueDate: '2026-06-05' });
  const x = {
    w, nord, a, b,
    more: (documentId, newDueDate, rest = {}) => must(w.act('extend_invoice_due_date', { documentId, newDueDate, ...rest })),
    back: (documentId) => must(w.act('extend_invoice_due_date', { documentId, takeBack: true })),
    ask: (more = {}) => must(w.call('suggest_payment_matches', { counterpartyId: nord, amountMinor: GROSS, ...more })),
    pay: (allocations, amountMinor, more = {}) => ({ direction: 'incoming', date: '2026-06-10', amountMinor, bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: nord, allocations, ...more }),
    agent: (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `a-${verb}`, ...input }, { ...w.deps, actor: 'agent' }).body,
  };
  return x;
}
const order = (r) => r.distribution.map((d) => d.targetId);
const cand = (r, id) => r.candidates.find((c) => c.targetId === id);

test('order: more time moves the invoice back, taken back moves it to the front, a second agreement counts, and everything but the day stays', () => {
  const x = world();
  const plain = x.ask();
  assert.deepEqual(order(plain), [x.a]);
  x.more(x.a, '2026-07-30');
  const given = x.ask();
  assert.deepEqual([order(given), given.candidates.map((c) => c.targetId)], [[x.b], [x.b, x.a]]);
  assert.deepEqual([cand(given, x.a).dueDate, cand(given, x.a).daysOverdue], ['2026-07-30', 0]);
  const strip = (r) => r.candidates.map(({ dueDate, daysOverdue, ...c }) => c).sort((p, q) => (p.targetId < q.targetId ? -1 : 1));
  assert.deepEqual(strip(given), strip(plain));
  assert.deepEqual([given.openItemCount, given.distributionRestMinor], [plain.openItemCount, plain.distributionRestMinor]);
  x.more(x.a, '2026-06-03');
  assert.deepEqual([order(x.ask()), cand(x.ask(), x.a).daysOverdue], [[x.a], 7]);
  x.back(x.a);
  assert.deepEqual(x.ask(), plain);
});

test('the day agrees with the open items on every row, also when the agreed day has passed', () => {
  const x = world();
  x.more(x.a, '2026-06-20');
  for (const day of ['2026-06-10', '2026-06-20', '2026-06-21', '2026-07-15']) {
    x.w.at(day);
    for (const id of [x.a, x.b]) {
      const i = x.w.item(id);
      const c = cand(x.ask(), id);
      assert.deepEqual([c.dueDate, c.daysOverdue], [i.dueDate, i.daysOverdue], `${day}`);
    }
  }
});

test('settlement by documentIds: paid in the agreed order, a fee rides with its invoice, and what it proposes books', () => {
  for (const feesFirst of ['off', 'on']) {
    const x = world();
    x.w.set('payments.fees_first', feesFirst);
    x.w.policy(POLICY);
    must(x.w.act('issue_dunning_run', { runId: must(x.w.act('propose_dunning_run')).runId, confirmed: true }));
    const fees = Object.fromEntries(x.w.store.db.prepare('SELECT id, document_id AS d FROM dunning_item').all().map((r) => [r.d, r.id]));
    x.more(x.a, '2026-07-30');
    const both = (id) => (feesFirst === 'on' ? [fees[id], id] : [id, fees[id]]);
    const total = 2 * (GROSS + FEE);
    const r = x.ask({ amountMinor: total, documentIds: [x.a, x.b] });
    assert.deepEqual(order(r), [...both(x.b), ...both(x.a)]);
    const allocs = r.settlement.allocations;
    assert.deepEqual(allocs.map((s) => s.documentId ?? s.dunningItemId ?? s.targetId), [...both(x.b), ...both(x.a)], JSON.stringify(r.settlement));
    const part = x.ask({ amountMinor: GROSS + FEE, documentIds: [x.a, x.b] });
    assert.deepEqual(part.settlement.allocations.map((s) => s.documentId ?? s.dunningItemId ?? s.targetId), both(x.b));
    must(x.w.act('record_payment', { ...x.pay(allocs, total), intent: 'post_payment' }));
    assert.equal(x.w.item(x.a), undefined);
    x.w.ties('2026-06-10');
  }
});

test('foreign currency: the agreed order among the invoices of that currency, the other stays shown and disabled', () => {
  const x = world();
  must(x.w.act('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-10' }), 'fx');
  const e1 = x.w.invoice(x.nord, { dueDate: '2026-06-02', currency: 'EUR' });
  const e2 = x.w.invoice(x.nord, { dueDate: '2026-06-06', currency: 'EUR' });
  x.more(e1, '2026-07-01');
  const r = x.ask({ currency: 'EUR', amountMinor: 2 * GROSS });
  assert.deepEqual(order(r), [e2, e1]);
  assert.equal(cand(r, x.a).disabledReason, 'currency_mismatch');
});

test('a head office: the branch\'s invoice stands on the agreed day; the reference still wins over the day', () => {
  const x = world();
  const head = x.w.customer('Haupt');
  for (const id of [head, x.nord]) must(x.w.act('update_contact', { contactId: id, patch: { kind: 'company' } }));
  must(x.w.act('contacts_set_head_office', { contactId: x.nord, headOfficeId: head, headOfficePays: true }));
  x.more(x.a, '2026-07-30');
  const r = x.ask({ counterpartyId: head });
  assert.deepEqual([r.candidates.map((c) => [c.targetId, c.paidByHeadOffice]), r.distribution], [[[x.b, true], [x.a, true]], []]);
  const s = x.ask({ counterpartyId: head, amountMinor: GROSS + 100, documentIds: [x.a, x.b] }).settlement;
  assert.deepEqual(s.allocations.map((q) => [q.documentId ?? q.targetId, q.amountMinor]), [[x.b, GROSS], [x.a, 100]]);
  const ref = cand(r, x.a).reference.value;
  const named = x.ask({ reference: ref });
  assert.deepEqual([named.candidates[0].targetId, named.candidates[0].kind, named.candidates[0].prefillMinor], [x.a, 'exact_reference', GROSS]);
});

test('another company\'s agreement moves nothing here', () => {
  const x = world();
  const before = x.ask();
  const y = book({ shared: x.w, name: 'Nachbar GmbH' });
  y.at = x.w.at;
  const d = y.invoice(y.customer('Fern'), { dueDate: '2026-06-01' });
  must(y.act('extend_invoice_due_date', { documentId: d, newDueDate: '2026-08-01' }));
  assert.deepEqual(x.ask(), before);
});

test('preview: the agreed day and otherwise the same answer; record books the same money', () => {
  const x = world();
  const input = x.pay([{ documentId: x.a, amountMinor: GROSS }], GROSS);
  const was = must(x.w.call('preview_payment', input));
  x.more(x.a, '2026-07-30');
  const now = must(x.w.call('preview_payment', input));
  assert.equal(now.rows[0].dueDate, '2026-07-30');
  const strip = ({ previewSha256, rows, ...r }) => ({ ...r, rows: rows.map(({ dueDate, ...q }) => q) });
  assert.deepEqual(strip(now), strip(was));
});

test('a waiting payment without a digest, and a retry under its key, do not care that the day moved', () => {
  const x = world();
  const input = { ...x.pay([{ documentId: x.a, amountMinor: GROSS }], GROSS), intent: 'post_payment' };
  const { actionId } = x.agent('record_payment', input);
  assert.ok(actionId);
  x.more(x.a, '2026-07-30');
  assert.equal(x.agent('record_payment', input).actionId, actionId);
  must(must(x.w.act('approve_drafted_action', { actionId })).result);
  const paid = { ...x.pay([{ documentId: x.b, amountMinor: GROSS }], GROSS), intent: 'post_payment', idempotencyKey: 'once' };
  const digest = must(x.w.call('preview_payment', { ...x.pay([{ documentId: x.b, amountMinor: GROSS }], GROSS), intent: 'post_payment' })).previewSha256;
  const first = must(x.w.call('record_payment', { ...paid, expectPreviewSha256: digest }));
  assert.equal(must(x.w.call('record_payment', { ...paid, expectPreviewSha256: digest })).paymentId, first.paymentId);
});

for (const [name, between] of [['nothing', () => {}], ['a new name of the customer', (x) => must(x.w.act('update_contact', { contactId: x.nord, patch: { name: 'Beispielkunde Nordwest' } }))]]) {
  test(`control, a waiting payment with a digest, between: ${name}`, () => {
    const x = world();
    const input = { ...x.pay([{ documentId: x.a, amountMinor: GROSS }], GROSS), intent: 'post_payment' };
    const { actionId } = x.agent('record_payment', { ...input, expectPreviewSha256: must(x.w.call('preview_payment', input)).previewSha256 });
    between(x);
    assert.equal(x.w.act('approve_drafted_action', { actionId }).error, name === 'nothing' ? undefined : 'preview_stale');
  });
}

test('a waiting payment WITH a digest is still carried out after more time was given: nothing it books changed', () => {
  const x = world();
  const plain = x.pay([{ documentId: x.a, amountMinor: GROSS }], GROSS);
  const sha = must(x.w.call('preview_payment', { ...plain, intent: 'post_payment' })).previewSha256;
  const { actionId } = x.agent('record_payment', { ...plain, intent: 'post_payment', expectPreviewSha256: sha });
  assert.ok(actionId);
  x.more(x.a, '2026-07-30');
  const r = x.w.act('approve_drafted_action', { actionId });
  const { status } = x.w.store.db.prepare('SELECT status FROM agent_action WHERE id = ?').get(actionId);
  assert.deepEqual([r.ok, r.error, r.result?.error, status], [true, undefined, undefined, 'executed'], JSON.stringify(r).slice(0, 400));
});

// Whose a waiting release is, when Nord is erased and the same sentence was typed beside more time for Nord.
const waiting = (x, contactId, allocation) => {
  const p = must(x.w.act('record_payment', { ...x.pay([allocation], allocation.amountMinor, { counterpartyId: contactId }), intent: 'post_payment' })).paymentId;
  const id = must(x.w.call('get_payment', { paymentId: p })).payment.allocations[0].id;
  return x.agent('release_payment_allocation', { allocationId: id, intent: 'release_allocation', reason: W }).actionId;
};
const erase = (x) => {
  for (const d of [x.a, x.b]) { const i = x.w.item(d); if (i) x.w.pay(x.nord, d, i.openMinor, '2026-06-10'); }
  must(x.w.act('contacts_anonymise', { contactId: x.nord }));
};
const left = (x, id) => {
  const r = x.w.store.db.prepare('SELECT status, payload_json FROM agent_action WHERE id = ?').get(id);
  return [r.status, JSON.parse(r.payload_json).reason === W];
};

test('erasure: the erased customer\'s own waiting release loses the words, another customer\'s keeps them', () => {
  const x = world();
  x.more(x.a, '2026-07-30', { reason: W });
  const ost = x.w.customer('Ost');
  const theirs = waiting(x, ost, { documentId: x.w.invoice(ost), amountMinor: 50000 });
  const x2 = world();
  x2.more(x2.a, '2026-07-30', { reason: W });
  const own = waiting(x2, x2.nord, { documentId: x2.b, amountMinor: 50000 });
  erase(x);
  erase(x2);
  assert.deepEqual([left(x, theirs), left(x2, own)[1]], [['pending', true], false]);
});

test('erasure: another customer\'s waiting release of a reminder fee keeps the words too', () => {
  const x = world();
  x.more(x.a, '2026-07-30', { reason: W });
  const ost = x.w.customer('Ost');
  const doc = x.w.invoice(ost);
  x.w.policy(POLICY);
  must(x.w.act('issue_dunning_run', { runId: must(x.w.act('propose_dunning_run')).runId, confirmed: true }));
  const item = x.w.store.db.prepare('SELECT id FROM dunning_item WHERE document_id = ?').get(doc).id;
  const id = waiting(x, ost, { dunningItemId: item, amountMinor: FEE });
  const fee = x.w.store.db.prepare('SELECT id FROM dunning_item WHERE document_id = ?').get(x.b);
  if (fee) must(x.w.act('record_payment', { ...x.pay([{ dunningItemId: fee.id, amountMinor: FEE }], FEE), intent: 'post_payment' }));
  erase(x);
  assert.deepEqual(left(x, id), ['pending', true]);
});
