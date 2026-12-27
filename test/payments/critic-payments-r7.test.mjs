// @ts-nocheck
/**
 * Critic probes, round 7: a head office link that was ended, through merges, erasure, replay, a waiting proposal and a
 * payment (US-C00.H1, D344 point 4). Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { recordPayment, getPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { setHeadOffice, mergeContacts, anonymiseContact, createContact } from '../../dist/core/sales/index.js';
import { headOfficePaysFor } from '../../dist/core/sales/headOffice.js';
import { makeAuditPort } from '../../dist/core/ledger/auditLog.js';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { c, DAY, eurBook } from '../support/fx-year-end.mjs';
import { setup, issueInvoice, accountBalance, counts } from './support.mjs';

const must = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
  return r;
};
let n = 0;
function world() {
  const t = setup();
  // The payments harness records no audit rows; `wasEnded` reads them, so here it is the real port, as in the app.
  t.ctx.audit = makeAuditPort({ store: t.store, workspaceId: t.workspaceId, ids: t.deps.ids });
  const co = (name) => must(createContact(t.ctx, { partyRole: 'customer', kind: 'company', name, idempotencyKey: `c-${name}` }), name).contact.id;
  const w = {
    t, co, head: co('Dach AG'), north: co('Nord AG'), south: co('Süd AG'),
    set: (c, h, key = `k${(n += 1)}`) => must(setHeadOffice(t.ctx, { contactId: c, headOfficeId: h, ...(h === null ? {} : { headOfficePays: true }), idempotencyKey: key }), 'set'),
    merge: (s, d, key = `m${(n += 1)}`) => must(mergeContacts(t.ctx, { sourceId: s, targetId: d, idempotencyKey: key }), 'merge').merged,
    links: () => t.store.db.prepare('SELECT contact_id AS c, head_office_id AS h FROM contact_head_office WHERE workspace_id = ? ORDER BY contact_id').all(t.workspaceId),
    pay: (payer, doc, key) => recordPayment(t.ctx, { direction: 'incoming', date: '2026-07-19', amountMinor: doc.totalMinor, bankAccountId: t.bankId, counterpartyId: payer, allocations: [{ documentId: doc.id, amountMinor: doc.totalMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: key }),
  };
  return w;
}

test('the ended link stays ended: the head office can pay neither the old nor the moved invoice; a payment booked before stands', () => {
  const w = world();
  const { t, head, north, south } = w;
  const before = issueInvoice(t.ctx, { contactId: north, key: 'b', netMinor: 50000 });
  const later = issueInvoice(t.ctx, { contactId: north, key: 'l', netMinor: 20000 });
  w.set(south, head);
  w.set(south, null);
  w.set(north, head);
  const paid = must(w.pay(head, before, 'p1'), 'paid while it stood');
  const money = accountBalance(t.store, t.workspaceId, '1100');
  assert.deepEqual(w.merge(north, south).headOfficeRelationsEnded, [{ contactId: north, headOfficeId: head, why: 'ended_before' }]);
  assert.equal(accountBalance(t.store, t.workspaceId, '1100'), money);
  const rows = counts(t.store, t.workspaceId);
  assert.equal(w.pay(head, later, 'p2').ok, false, 'not for its branch any more');
  assert.deepEqual(counts(t.store, t.workspaceId), rows, 'nothing written');
  // The replay of the first payment is still the same payment, and it can be read and reversed.
  assert.equal(must(w.pay(head, before, 'p1'), 'replay').paymentId, paid.paymentId);
  assert.equal(must(getPayment(t.ctx, { paymentId: paid.paymentId }), 'get').payment.counterparty.id, head);
  must(reversePayment(t.ctx, { paymentId: paid.paymentId, intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'r' }), 'reverse');
  w.set(south, head);
  must(w.pay(head, later, 'p2'), 'said again: it pays');
});

test('a merge played again changes nothing that was said since', () => {
  const w = world();
  w.set(w.south, w.head);
  w.set(w.south, null);
  w.set(w.north, w.head);
  const first = w.merge(w.north, w.south, 'same');
  w.set(w.south, w.head);
  assert.deepEqual(w.merge(w.north, w.south, 'same'), first);
  assert.deepEqual(w.links(), [{ c: w.south, h: w.head }]);
});

test('an ended link on the duplicate never ends the live one of the survivor', () => {
  const w = world();
  w.set(w.south, w.head);
  w.set(w.north, w.head);
  w.set(w.north, null);
  assert.equal(w.merge(w.north, w.south).headOfficeRelationsEnded, undefined);
  assert.deepEqual(w.links(), [{ c: w.south, h: w.head }]);
});

test('a link that ended by itself (its head office erased, or merged into the branch) counts as ended too, and is named', () => {
  for (const how of ['erased', 'merged']) {
    const w = world();
    const other = w.co('Zweites Dach AG');
    w.set(w.south, other);
    if (how === 'erased') must(anonymiseContact(w.t.ctx, { contactId: other, idempotencyKey: 'a' }), 'erase');
    else w.merge(other, w.south);
    w.set(w.north, w.head);
    assert.deepEqual(w.merge(w.north, w.south).headOfficeRelationsEnded, [{ contactId: w.north, headOfficeId: w.head, why: 'ended_before' }], how);
    assert.deepEqual(w.links(), [], how);
  }
});

test('the survivor keeps the branches of the duplicate although its own link was ended', () => {
  const w = world();
  const old = w.co('Zweites Dach AG');
  w.set(w.south, old);
  w.set(w.south, null);
  w.set(w.north, w.head);
  assert.equal(w.merge(w.head, w.south).headOfficeRelationsEnded, undefined);
  assert.deepEqual(w.links(), [{ c: w.north, h: w.south }]);
  assert.equal(headOfficePaysFor(w.t.ctx, w.south, w.north), true);
});

test('a waiting payment of the head office is judged again after the merge ended the link', () => {
  const w = world();
  const { t, head, north, south } = w;
  const inv = issueInvoice(t.ctx, { contactId: north, key: 'i', netMinor: 50000 });
  w.set(south, head);
  w.set(south, null);
  w.set(north, head);
  const draft = must(handleRest('record_payment', { workspaceId: t.workspaceId, direction: 'incoming', date: '2026-07-19', amountMinor: inv.totalMinor, bankAccountId: t.bankId, counterpartyId: head, allocations: [{ documentId: inv.id, amountMinor: inv.totalMinor }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'ag' }, { ...t.deps, actor: 'agent' }).body, 'draft');
  assert.ok(draft.actionId, JSON.stringify(draft));
  w.merge(north, south);
  const rows = counts(t.store, t.workspaceId);
  const res = getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: draft.actionId });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.deepEqual(counts(t.store, t.workspaceId), rows);
});

test('a waiting merge answers with what was said until its approval', () => {
  const w = world();
  const { t, head, north, south } = w;
  w.set(north, head);
  const draft = must(handleRest('contacts_merge', { workspaceId: t.workspaceId, sourceId: north, targetId: south, idempotencyKey: 'ag' }, { ...t.deps, actor: 'agent' }).body, 'draft');
  assert.ok(draft.actionId, JSON.stringify(draft));
  w.set(south, head);
  w.set(south, null);
  const res = getAction('approve_drafted_action').run(t.deps, { workspaceId: t.workspaceId, actionId: draft.actionId });
  if (res.ok) assert.ok(JSON.stringify(res).includes('ended_before'), JSON.stringify(res));
  assert.equal(headOfficePaysFor(t.ctx, head, south), false);
});

// SHOWS A GAP, not blocking: only the survivor's own chain is asked, never that of a company merged into it before.
for (const [what, build] of [
  ['the ended one was merged into the survivor before', (w) => { w.set(w.south, w.head); w.set(w.south, null); const third = w.co('Dritte AG'); w.merge(w.south, third); return third; }],
  ['the ended one is the duplicate of an earlier merge with nothing set', (w) => { const third = w.co('Dritte AG'); w.set(third, w.head); w.set(third, null); w.merge(third, w.south); return w.south; }],
]) {
  test(`merge chain: ${what}, so its ended link does not come back`, () => {
    const w = world();
    const survivor = build(w);
    w.set(w.north, w.head);
    const said = w.merge(w.north, survivor);
    assert.equal(headOfficePaysFor(w.t.ctx, w.head, survivor), false, JSON.stringify(said));
  });
}

/** What 1100 leaves over on a day: the explained difference, and what nothing explains. */
const over = (b, day) => {
  const r = b.must('list_open_items', { asOf: day });
  return [r.settlementDifferenceMinor + 0, r.reconciliationDifferenceMinor + 0];
};

test('money taken off an invoice that is cancelled afterwards: a hand booking in between keeps the difference it was made for', () => {
  for (const own of [false, true]) {
    const b = eurBook({ at: '2026-01-02' });
    b.rate('0.9500', '2026-01-05');
    const first = b.invoice('2026-01-05', 2000);
    const settle = [{ documentId: first, amountMinor: c(1000) }];
    const p = b.payIn('2026-01-10', 1000, own ? settle : undefined, { fxRate: '0.9500' });
    if (!own) b.allocate(p, settle);
    const { id } = b.db.prepare('SELECT id FROM payment_allocation WHERE payment_id = ?').get(p);
    b.goTo('2026-01-20');
    b.must('release_payment_allocation', { allocationId: id, intent: PAYMENT_INTENTS.release });
    b.rate('0.9000', '2026-02-01');
    const second = b.invoice('2026-02-01', 2000);
    b.allocate(p, [{ documentId: second, amountMinor: c(1000) }]);
    assert.deepEqual(over(b, '2026-02-01').map(Math.abs), [5000, 0], 'CHF 50.00 are left, and explained');
    b.goTo('2026-02-10');
    b.must('post_entry', { date: '2026-02-10', source: 'manual', description: 'Kursdifferenz', lines: [{ account: b.acc('1100'), debit: 5000 }, { account: b.acc('3806'), credit: 5000 }] });
    assert.deepEqual(over(b, '2026-02-10'), [0, 0], 'booked away');
    b.goTo('2026-03-01');
    b.must('transition_document', { documentId: first, to: 'cancelled' });
    b.goTo('2027-02-15');
    for (const day of ['2026-02-10', '2026-02-28', '2026-03-01', DAY]) assert.deepEqual(over(b, day), [0, 0], `${own} ${day}`);
    assert.deepEqual(over(b, '2026-02-01').map(Math.abs), [5000, 0], 'and the day before the booking still has it');
  }
});
