/**
 * D344 part 2, eleventh independent look: the join at dc1a07ffc0 (`docs/planning/critics/erp-open-reminders-r11.md`).
 * A payment taken off an invoice, a head office that pays, and what an erasure does with the new words, against more time,
 * amounts held back, reminders and their fees. SYNTHETIC BY CONSTRUCTION: invented names, words and amounts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { readDelayHistory } from '../../dist/core/liquidity/delay.js';
import { book, must, FEE } from './case-support.mjs';

const GROSS = 108100;
const POLICY = [{ daysOverdue: 5, feeMinor: FEE, showInterest: true }, { daysOverdue: 10, showInterest: true }, { daysOverdue: 30 }];

function world({ held, policy = POLICY } = {}) {
  const w = book();
  w.policy(policy);
  if (held) w.set('dunning.held_back', held);
  const id = w.customer('Nord');
  const x = {
    w,
    id,
    doc: w.invoice(id),
    /** Money of `from` (else Nord); without documents it is a Guthaben. */
    money: (amountMinor, date, docs = [], from = id, more = {}) =>
      must(w.act('record_payment', {
        direction: 'incoming', date, amountMinor, bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: from,
        ...(docs.length > 0 ? { allocations: docs } : {}), intent: 'post_payment', ...more,
      }), 'record_payment').paymentId,
    release: (paymentId, documentId = x.doc, more = {}) => {
      const a = must(w.call('get_payment', { paymentId })).payment.allocations.find((r) => r.targetId === documentId);
      return must(w.act('release_payment_allocation', { allocationId: a.id, intent: 'release_allocation', ...more }), 'release');
    },
    propose: () => must(w.act('propose_dunning_run'), 'propose'),
    issue: (runId) => must(w.act('issue_dunning_run', { runId, confirmed: true }), 'issue'),
    days: (...days) => days.map((asOf) => {
      w.ties(asOf);
      return must(w.call('list_open_items', { asOf })).items.map((i) => [i.kind, i.openMinor, i.dueDate, i.daysOverdue]).sort();
    }),
    /** What the book asks of the invoice: list, reminders (with every figure frozen on them), 1100. */
    asks: (documentId = x.doc) => {
      const i = w.item(documentId);
      return {
        item: i && [i.openMinor, i.dunningFeeMinor, i.dueDate, i.daysOverdue, i.dunningLevel],
        letters: w.store.db
          .prepare('SELECT level, overdue_minor, principal_minor, fee_minor, interest_minor, due_date, days_overdue FROM dunning_item WHERE workspace_id = ? AND document_id = ? ORDER BY rowid')
          .all(w.workspaceId, documentId),
        entries: w.entries(),
        work: must(w.call('list_open_items', { worklist: true })).worklist.map((g) => [g.step, g.baseOpenMinor, g.customers.map((c) => [c.daysOverdue, c.dueDate, c.dueByCurrency, c.credits])]),
      };
    },
  };
  return x;
}

/** Two books, one act apart: in `a` the money settled the invoice and was taken off, in `b` it only ever was a Guthaben. */
const twins = (story, opts) => {
  const [a, b] = [world(opts), world(opts)];
  story(a, (amount, date) => a.money(amount, date, [{ documentId: a.doc, amountMinor: amount }]), (p) => a.release(p, a.doc));
  story(b, (amount, date) => b.money(amount, date), () => {});
  return [a, b];
};

for (const [name, minor] of [['all of it', GROSS], ['a part', 50000]]) {
  test(`more time, ${name} paid and taken off: reminded on the agreed day with everything open, as if never paid`, () => {
    const [a, b] = twins((x, pay, off) => {
      must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30' }));
      x.w.at('2026-06-20');
      const p = pay(minor, '2026-06-20');
      x.w.at('2026-07-02');
      off(p);
      assert.equal(x.propose().runId, null, 'two days late is not five');
      x.w.at('2026-07-08');
      x.issue(x.propose().runId);
      x.w.at('2026-07-20');
      x.issue(x.propose().runId);
    });
    assert.deepEqual(a.asks(), b.asks());
    assert.deepEqual(a.asks().item.slice(0, 4), [GROSS + FEE, FEE, '2026-06-30', 20]);
    assert.deepEqual(a.asks().letters.map((l) => [l.level, l.principal_minor, l.due_date, l.days_overdue]), [[1, GROSS, '2026-06-30', 8], [2, GROSS, '2026-06-30', 20]]);
    const days = ['2026-06-09', '2026-06-15', '2026-06-20', '2026-07-01', '2026-07-08', '2026-07-20'];
    assert.deepEqual(a.days(...days), b.days(...days), 'and so does every earlier day');
  });

  test(`${name} taken off between the proposal and the letter: the letter asks for what is open today`, () => {
    const [a, b] = twins((x, pay, off) => {
      const p = pay(minor === GROSS ? 20000 : minor, '2026-06-10');
      const { runId } = x.propose();
      off(p);
      x.issue(runId);
    });
    assert.deepEqual(a.asks(), b.asks());
    assert.equal(a.asks().letters[0].principal_minor, GROSS);
  });
}

test('more time given while the invoice was partly paid, taken back after the release: the printed day again', () => {
  const [a, b] = twins((x, pay, off) => {
    const p = pay(50000, '2026-06-10');
    must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30' }));
    off(p);
    must(x.w.act('extend_invoice_due_date', { documentId: x.doc, takeBack: true }));
    x.issue(x.propose().runId);
  });
  assert.deepEqual(a.asks(), b.asks());
  assert.equal(a.asks().item[2], '2026-06-01');
});

test('a reminder and its fee were paid, the invoice is taken off again: the fee stays paid, the next level asks for the invoice', () => {
  const x = world();
  x.issue(x.propose().runId);
  const item = x.w.store.db.prepare('SELECT id FROM dunning_item WHERE document_id = ?').get(x.doc).id;
  const p = x.money(GROSS + FEE, '2026-06-12', [{ dunningItemId: item, amountMinor: FEE }, { documentId: x.doc, amountMinor: GROSS }]);
  x.release(p);
  x.w.at('2026-06-20');
  assert.deepEqual(x.asks().item, [GROSS, 0, '2026-06-01', 19, 1]);
  x.issue(x.propose().runId);
  const [, second] = x.asks().letters;
  assert.deepEqual([second.level, second.principal_minor, second.overdue_minor], [2, GROSS, GROSS]);
  x.w.ties('2026-06-20');
});

test('held back: only that part was open, the payment is taken off: the invoice is reminded for all of it, then left out again when it is paid anew', () => {
  const x = world({ held: 'leave_out' });
  must(x.w.act('record_held_back', { documentId: x.doc, amountMinor: 20000, reasonCode: 'quality' }));
  const p = x.money(GROSS - 20000, '2026-06-10', [{ documentId: x.doc, amountMinor: GROSS - 20000 }]);
  assert.equal(x.propose().runId, null);
  x.release(p);
  const { runId } = x.propose();
  assert.equal(x.asks().letters[0].principal_minor, GROSS);
  must(x.w.act('allocate_payment', { intent: 'allocate_payment', paymentId: p, allocations: [{ documentId: x.doc, amountMinor: GROSS - 20000 }] }));
  assert.equal(x.w.act('issue_dunning_run', { runId, confirmed: true }).error, 'nothing_to_issue');
});

test('accepted and not booked: once the payment is off, the invoice is reminded for all of it', () => {
  const x = world({ held: 'leave_out' });
  const h = must(x.w.act('record_held_back', { documentId: x.doc, amountMinor: 20000, reasonCode: 'quality' }));
  const id = h.heldBackId ?? h.heldBack?.heldBackId ?? h.heldBack?.id;
  must(x.w.act('settle_held_back', { heldBackId: id, outcome: 'accepted' }));
  const p = x.money(GROSS - 20000, '2026-06-10', [{ documentId: x.doc, amountMinor: GROSS - 20000 }]);
  assert.equal(x.propose().runId, null);
  x.release(p);
  assert.ok(x.propose().runId);
  assert.equal(x.asks().letters[0].principal_minor, GROSS);
});

test('the payment habit: a released payment is no sample; the next one counts from the agreed day', () => {
  const x = world();
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30' }));
  const p = x.money(GROSS, '2026-06-10', [{ documentId: x.doc, amountMinor: GROSS }]);
  const ctxOf = () => readDelayHistory({ store: x.w.store, workspaceId: x.w.workspaceId }, '2026-12-31').pooled;
  assert.deepEqual(ctxOf(), [-20]);
  x.release(p);
  assert.deepEqual(ctxOf(), []);
  x.w.at('2026-07-03');
  x.money(GROSS, '2026-07-03', [{ documentId: x.doc, amountMinor: GROSS }]);
  assert.deepEqual(ctxOf(), [3]);
});

test('the payment habit: paid again with a payment of an earlier day than the released one, that earlier day counts', () => {
  const x = world();
  x.w.at('2026-06-25');
  x.release(x.money(GROSS, '2026-06-25', [{ documentId: x.doc, amountMinor: GROSS }]));
  x.money(GROSS, '2026-06-12', [{ documentId: x.doc, amountMinor: GROSS }]);
  assert.deepEqual(readDelayHistory({ store: x.w.store, workspaceId: x.w.workspaceId }, '2026-12-31').pooled, [11]);
});

test('an agent\'s waiting issue is not carried out when a payment came off the invoice since: more is asked than it saw', () => {
  const x = world();
  const p = x.money(50000, '2026-06-10', [{ documentId: x.doc, amountMinor: 50000 }]);
  const { runId } = x.propose();
  const { actionId } = agentOf(x)('issue_dunning_run', { runId, confirmed: true });
  assert.ok(actionId);
  x.release(p);
  const r = x.w.act('approve_drafted_action', { actionId });
  assert.equal(x.w.store.db.prepare('SELECT status FROM dunning_run WHERE id = ?').get(runId).status, 'proposed', JSON.stringify(r).slice(0, 300));
});

/** Nord is a branch, Haupt pays for it. */
function family(opts) {
  const x = world(opts);
  const head = x.w.customer('Haupt');
  for (const id of [head, x.id]) must(x.w.act('update_contact', { contactId: id, patch: { kind: 'company' } }));
  must(x.w.act('contacts_set_head_office', { contactId: x.id, headOfficeId: head, headOfficePays: true }));
  return { ...x, head };
}

test('the head office pays all but the held back part, with the fee: the branch is left out; taken off, the branch is reminded and the money is the head office\'s', () => {
  const x = family({ held: 'leave_out' });
  x.issue(x.propose().runId);
  const item = x.w.store.db.prepare('SELECT id FROM dunning_item WHERE document_id = ?').get(x.doc).id;
  must(x.w.act('record_held_back', { documentId: x.doc, amountMinor: 20000, reasonCode: 'quality' }));
  const p = x.money(GROSS - 20000 + FEE, '2026-06-12', [{ dunningItemId: item, amountMinor: FEE }, { documentId: x.doc, amountMinor: GROSS - 20000 }], x.head);
  x.w.at('2026-06-20');
  assert.equal(x.propose().runId, null);
  x.release(p);
  x.issue(x.propose().runId);
  assert.deepEqual(x.w.store.db.prepare('SELECT level, debtor_id, principal_minor, overdue_minor FROM dunning_item WHERE document_id = ? ORDER BY rowid').all(x.doc).at(-1), { level: 2, debtor_id: x.id, principal_minor: GROSS, overdue_minor: GROSS });
  assert.equal(must(x.w.call('customer_balance', { customerId: x.head })).totalOpenMinor, -(GROSS - 20000));
  x.w.ties('2026-06-20');
});

/** Every place of the book that holds the words. */
const where = (w, words) =>
  w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().flatMap(({ name }) =>
    w.store.db.prepare(`SELECT * FROM "${name}"`).all().flatMap((row) =>
      Object.entries(row).filter(([, v]) => typeof v === 'string' && v.includes(words)).map(([c]) => `${name}.${c}`))).sort();
const W = 'Liegt seit drei Wochen im Spital';

const erasure = (x, who) => {
  const a = must(x.w.act('contacts_anonymise', { contactId: who }));
  return new Set([...a.typedWordsLeft, ...a.retained.filter((r) => r.rows > 0)].flatMap((r) => r.columns.map((c) => `${r.table}.${c}`)));
};
const settle = (x, id, doc) => x.w.pay(id, doc, x.w.item(doc).openMinor, '2026-06-10');

/** What the erasure leaves without a word about it. */
const unsaid = (x) => {
  settle(x, x.id, x.doc);
  const said = erasure(x, x.id);
  return [...new Set(where(x.w, W))].filter((place) => !said.has(place));
};
const agentOf = (x) => (verb, input) => handleRest(verb, { workspaceId: x.w.workspaceId, idempotencyKey: `a-${verb}`, ...input }, { ...x.w.deps, actor: 'agent' }).body;
const allocationOf = (x, paymentId) => must(x.w.call('get_payment', { paymentId })).payment.allocations[0].id;

/** The words of a release beside the words of more time: `also` says whether the same sentence was typed there too. */
function released(by, also) {
  const x = world();
  if (also) must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30', reason: W }));
  const p = x.money(50000, '2026-06-10', [{ documentId: x.doc, amountMinor: 50000 }]);
  const input = { allocationId: allocationOf(x, p), intent: 'release_allocation', reason: W };
  if (by === 'a person') must(x.w.act('release_payment_allocation', input));
  else must(must(x.w.act('approve_drafted_action', { actionId: agentOf(x)('release_payment_allocation', input).actionId })).result);
  must(x.w.act('allocate_payment', { intent: 'allocate_payment', paymentId: p, allocations: [{ documentId: x.doc, amountMinor: 50000 }] }));
  return x;
}
for (const by of ['a person', 'an agent']) {
  test(`a sentence typed beside more time and, by ${by}, as the reason of a release: every copy goes, the two rows are said`, () => {
    const x = released(by, true);
    assert.deepEqual(unsaid(x), []);
    assert.deepEqual([...new Set(where(x.w, W))], ['invoice_due_extension.reason', 'payment_allocation.release_reason']);
  });
  test(`the reason of a release by ${by}, typed nowhere else: said, or gone from the copies`, { todo: 'S2: not collected, in the row and the agent copies, unsaid' }, () => {
    assert.deepEqual(unsaid(released(by, false)), []);
  });
}

for (const also of [true, false]) {
  test(`why a payment that looks typed twice is right${also ? ', typed beside more time too' : ''}: said`, also ? {} : { todo: 'S2' }, () => {
    const x = world();
    x.w.set('payments.duplicate_check', 'ask_reason');
    if (also) must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30', reason: W }));
    const part = [{ documentId: x.doc, amountMinor: 50000 }];
    const first = x.money(50000, '2026-06-10', part);
    x.money(50000, '2026-06-10', part, x.id, { duplicateReason: W, duplicateReasonFor: [first] });
    assert.deepEqual(unsaid(x), []);
  });
}

test('another customer: a waiting release of their payment keeps its reason and can still be approved', () => {
  const x = world();
  const ost = x.w.customer('Ost');
  const doc = x.w.invoice(ost);
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30', reason: W }));
  const p = x.money(50000, '2026-06-10', [{ documentId: doc, amountMinor: 50000 }], ost);
  const { actionId } = agentOf(x)('release_payment_allocation', { allocationId: allocationOf(x, p), intent: 'release_allocation', reason: W });
  settle(x, x.id, x.doc);
  erasure(x, x.id);
  const a = x.w.store.db.prepare('SELECT status, payload_json FROM agent_action WHERE id = ?').get(actionId);
  assert.deepEqual([a.status, JSON.parse(a.payload_json).reason], ['pending', W]);
});

test('another customer: the reason their payment was taken off, and the one for a payment typed twice, stay in the rows', () => {
  const x = world();
  x.w.set('payments.duplicate_check', 'ask_reason');
  const ost = x.w.customer('Ost');
  const doc = x.w.invoice(ost);
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30', reason: W }));
  const part = [{ documentId: doc, amountMinor: 40000 }];
  const first = x.money(40000, '2026-06-10', part, ost);
  const { actionId } = agentOf(x)('record_payment', { direction: 'incoming', date: '2026-06-10', amountMinor: 40000, bankAccountId: x.w.accId('1020'), counterpartyKind: 'customer', counterpartyId: ost, allocations: part, intent: 'post_payment', duplicateReason: W, duplicateReasonFor: [first] });
  assert.ok(actionId);
  x.release(first, doc, { reason: W });
  settle(x, x.id, x.doc);
  erasure(x, x.id);
  const a = x.w.store.db.prepare('SELECT status, payload_json FROM agent_action WHERE id = ?').get(actionId);
  assert.deepEqual([a.status, JSON.parse(a.payload_json).duplicateReason, where(x.w, W).includes('payment_allocation.release_reason')], ['pending', W, true]);
});

test('the proposal for money without a named invoice serves the invoice that is due before the one with more time', () => {
  const x = world();
  const due = x.w.invoice(x.id, { dueDate: '2026-06-05' });
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-07-30' }));
  const s = must(x.w.call('suggest_payment_matches', { direction: 'incoming', amountMinor: GROSS, counterpartyId: x.id }));
  assert.deepEqual(s.distribution.map((d) => d.targetId), [due]);
  assert.equal(s.candidates.find((c) => c.targetId === x.doc).daysOverdue, 0);
});

test('the three writes: the same key twice is one row, another company finds nothing, no row changes', () => {
  const x = world();
  const y = book({ shared: { store: x.w.store, clock: x.w.clock, deps: x.w.deps }, name: 'Zweitbetrieb GmbH' });
  const p = x.money(50000, '2026-06-10', [{ documentId: x.doc, amountMinor: 50000 }]);
  const { runId } = x.propose();
  const calls = [
    ['extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-02' }, 'invoice_due_extension'],
    ['record_held_back', { documentId: x.doc, amountMinor: 100, reasonCode: 'quality' }, 'invoice_held_back'],
    ['dunning_run_edit', { runId, documentId: x.doc, feeMinor: 0 }, 'dunning_run_edit'],
    ['release_payment_allocation', { allocationId: allocationOf(x, p), intent: 'release_allocation' }, 'payment_allocation'],
  ];
  for (const [verb, input, table] of calls) {
    const all = () => x.w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    const before = all();
    assert.equal(y.act(verb, input).error, 'not_found', verb + JSON.stringify(y.act(verb, input)));
    assert.equal(all(), before);
    const first = must(x.w.call(verb, { ...input, idempotencyKey: 'zweimal' }), verb);
    assert.deepEqual(must(x.w.call(verb, { ...input, idempotencyKey: 'zweimal' }), verb), first);
    assert.equal(all(), before + 1, verb);
    assert.throws(() => x.w.store.db.prepare(`UPDATE ${table} SET workspace_id = workspace_id || 'x'`).run(), undefined, verb);
    assert.throws(() => x.w.store.db.prepare(`DELETE FROM ${table}`).run(), undefined, verb);
  }
});

/** An archived customer under `warn`, an agreement over 1 piece: the reason for more passes nothing nobody was shown. */
for (const [state, set] of [
  ['blocked', (w, contactId) => w.act('contacts_set_standing', { contactId, blockScope: 'all', blockReason: 'Offene Fragen' })],
  ['over the limit', (w, contactId) => (w.set('contacts.limit_notice', 'reason'), w.act('contacts_set_credit_limit', { contactId, limitMinor: 100 }))],
  ['late', (w) => w.set('contacts.late_notice', 'reason')],
]) {
  test(`archived under warn and ${state}: refused, and no reason is written; with the customer named both stand`, () => {
    const { w, id } = world();
    w.set('sales_orders.call_off', 'on');
    const itemId = must(w.act('create_item', { name: 'Gartentisch', defaultUnitPriceMinor: 4000, defaultTaxCode: 'UST81' })).item.id;
    const a = must(w.act('sales_agreement_save', { contactId: id, lines: [{ itemId, quantityMilli: 1000, unitPriceMinor: 4000 }] }));
    set(w, id);
    must(w.act('archive_contact', { contactId: id }));
    const off = (more) => w.act('sales_agreement_call_off', { agreementId: a.agreement.id, lines: [{ agreementLineId: a.lines[0].id, quantityMilli: 2000 }], allowMoreThanAgreed: true, overrideReason: W, ...more });
    const no = off({});
    assert.deepEqual([no.ok, no.overrideWith], [false, 'overrideCustomer, overrideReason'], JSON.stringify(no));
    assert.deepEqual([w.count('sales_order'), where(w, W)], [0, []]);
    const yes = must(off({ overrideCustomer: true }));
    assert.ok(yes.warnings.some((c) => c.code === 'contact_archived'));
    assert.equal(w.count('sales_order'), 1);
  });
}

test('r10 B1: a sentence about Nord goes from a note logged on Ost, whoever logged it', () => {
  const x = world();
  const ost = x.w.customer('Ost');
  must(x.w.act('extend_invoice_due_date', { documentId: x.doc, newDueDate: '2026-06-30', reason: W }));
  must(x.w.act('contacts_log_activity', { contactId: ost, kind: 'note', body: `Der Bruder sagt: ${W}.` }));
  assert.equal(agentOf(x)('contacts_log_activity', { contactId: ost, kind: 'note', body: `Der Bruder sagt: ${W}` }).ok, true);
  assert.deepEqual(unsaid(x), []);
  assert.deepEqual(where(x.w, W), ['invoice_due_extension.reason']);
});

test('C00 §2d, the limit it names: the timeline is blanked, the stored copies of the call that logged a note keep it', () => {
  const x = world();
  must(x.w.act('contacts_log_activity', { contactId: x.id, kind: 'note', body: W }));
  assert.equal(agentOf(x)('contacts_log_activity', { contactId: x.id, kind: 'note', body: W }).ok, true);
  unsaid(x);
  assert.deepEqual([...new Set(where(x.w, W))], ['agent_call.args_json', 'idempotency.result_json']);
});
