/**
 * US-A14.25 on a bank line: a refund booked from the bank page says how much is too much, in the preview and in the
 * answer, and still books, because the money has already left. Synthetic by construction.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { world, importLines, must, rowCounts, issueInvoice, assertClaimInvariantHolds } from './bank-inbox-support.mjs';
import { bookBankLine, confirmCamtMatch } from '../../dist/core/banking/index.js';
import { composeBankLine } from '../../dist/core/banking/bankBooking.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { assertCut, onlyPay } from '../payments/refund-world.mjs';

afterEach(assertClaimInvariantHolds);

/** 500.00 received without an invoice, one invoice issued since, and 500.00 going back out. */
function book({ netMinor = 30000 } = {}) {
  const t = world();
  const { lines } = importLines(t, {
    statementId: 'rw', from: '2026-07-01', to: '2026-07-31',
    entries: [
      { ref: 'IN', amountMinor: 50000, cd: 'CRDT', date: '2026-07-02', name: 'Muster AG' },
      { ref: 'OUT', amountMinor: 50000, cd: 'DBIT', date: '2026-07-20', name: 'Muster AG' },
    ],
  });
  const target = { kind: 'contact', contactId: t.customerId };
  must(bookBankLine(t.ctx, { bankTxnId: lines.IN, target, idempotencyKey: 'in' }), 'receipt');
  const inv = netMinor === 0 ? null : issueInvoice(t.ctx, { contactId: t.customerId, netMinor, key: 'inv', dueDate: '2026-07-10' });
  return { t, lines, target, inv };
}
const compose = ({ t, lines, target }) => must(composeBankLine(t.ctx, { bankTxnId: lines.OUT, target }), 'preview').booking;

test('the preview and the booking name the same too much, and the line books', () => {
  const b = book();
  const before = rowCounts(b.t.store, b.t.workspaceId);
  const seen = compose(b);
  assert.deepEqual(rowCounts(b.t.store, b.t.workspaceId), before, 'a preview writes nothing');
  assert.equal(seen.bookable, true);
  assert.ok(seen.warnings.includes('refund_over_credit'));
  assert.deepEqual(seen.refundOverCredit.map((o) => [o.currency, o.refundMinor, o.overMinor]), [['CHF', 50000, b.inv.totalMinor]]);
  const booked = must(bookBankLine(b.t.ctx, { bankTxnId: b.lines.OUT, target: b.target, idempotencyKey: 'out' }), 'booked');
  assert.deepEqual(booked.refundOverCredit, seen.refundOverCredit);
  assert.deepEqual(booked.warnings.filter((w) => w === 'refund_over_credit'), ['refund_over_credit']);
  const replay = must(bookBankLine(b.t.ctx, { bankTxnId: b.lines.OUT, target: b.target, idempotencyKey: 'out' }), 'replay');
  assert.deepEqual(replay, booked, 'the retry answers the same words');
});

test('a reason is never asked on a bank line: the money has left', () => {
  const b = book();
  must(settingsSet(b.t.ctx, { key: 'payments.refund_over_credit', value: 'reason', reason: 'Prüfung', idempotencyKey: 'mode' }), 'setting');
  assert.equal(compose(b).bookable, true);
  assert.equal(must(bookBankLine(b.t.ctx, { bankTxnId: b.lines.OUT, target: b.target, idempotencyKey: 'out' }), 'booked').refundOverCredit.length, 1);
});

test('what the credit covers, money coming in and a supplier carry neither the warning nor the figures', () => {
  const b = book({ netMinor: 0 });
  for (const answer of [compose(b), must(bookBankLine(b.t.ctx, { bankTxnId: b.lines.OUT, target: b.target, idempotencyKey: 'out' }), 'covered')]) {
    assert.equal(answer.warnings.includes('refund_over_credit'), false);
    assert.equal('refundOverCredit' in answer, false);
  }
});

test('confirm_match over a credit note passes the figures on too', () => {
  const b = book({ netMinor: 0 });
  const { t } = b;
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 46254, key: 'cn-inv', dueDate: '2026-07-10' });
  const run = (verb, input) => must(getAction(verb).run({ store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: t.ctx.actor }, { workspaceId: t.workspaceId, ...input }), verb);
  const made = run('create_credit_note', { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'cn' });
  const creditNoteId = made.creditNoteId ?? made.document.id;
  run('issue_credit_note', { creditNoteId, idempotencyKey: 'cn-i' });
  // The credit note only takes back an unpaid invoice; the 500.00 received are there, so nothing is too much yet.
  must(bookBankLine(t.ctx, { bankTxnId: b.lines.OUT, target: b.target, idempotencyKey: 'out' }), 'the credit goes back');
  const again = importLines(t, { statementId: 'rw2', from: '2026-08-01', to: '2026-08-31', entries: [{ ref: 'OUT2', amountMinor: 50000, cd: 'DBIT', date: '2026-08-03', name: 'Muster AG' }] }).lines.OUT2;
  const done = must(confirmCamtMatch(t.ctx, { bankTxnId: again, allocations: [{ targetId: creditNoteId, amountMinor: 50000 }], idempotencyKey: 'cm' }), 'confirm');
  assert.deepEqual(done.refundOverCredit.map((o) => [o.refundMinor, o.overMinor]), [[50000, 50000]]);
});

/** Two refunds too much on two lines: the calls that book them, as a person or as the agent. */
function twoRefunds() {
  const t = world();
  const { lines } = importLines(t, {
    statementId: 'rs', from: '2026-07-01', to: '2026-07-31',
    entries: [
      { ref: 'IN', amountMinor: 50000, cd: 'CRDT', date: '2026-07-02', name: 'Muster AG' },
      { ref: 'O1', amountMinor: 50000, cd: 'DBIT', date: '2026-07-20', name: 'Muster AG' },
      { ref: 'O2', amountMinor: 9000, cd: 'DBIT', date: '2026-07-22', name: 'Muster AG' },
    ],
  });
  const deps = { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: t.ctx.actor };
  const run = (verb, input) => getAction(verb).run(deps, { workspaceId: t.workspaceId, ...input });
  const agent = (verb, input) => handleRest(verb, { workspaceId: t.workspaceId, ...input }, { ...deps, actor: 'agent' }).body;
  must(run('book_bank_line', { bankTxnId: lines.IN, target: { kind: 'contact', contactId: t.customerId }, idempotencyKey: 'in' }), 'receipt');
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 46254, key: 'cn-inv', dueDate: '2026-07-10' });
  const made = must(run('create_credit_note', { fromInvoiceId: inv.id, mode: 'full', idempotencyKey: 'cn' }), 'credit note');
  const creditNoteId = made.creditNoteId ?? made.document.id;
  must(run('issue_credit_note', { creditNoteId, idempotencyKey: 'cn-i' }), 'issued');
  issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 30000, key: 'open', dueDate: '2026-07-10' });
  const calls = [
    ['book_bank_line', { bankTxnId: lines.O1, target: { kind: 'contact', contactId: t.customerId, beyondGuthaben: true }, idempotencyKey: 'a1' }],
    ['confirm_match', { bankTxnId: lines.O2, allocations: [{ targetId: creditNoteId, amountMinor: 9000 }], idempotencyKey: 'a2' }],
  ];
  return { t, deps, run, agent, calls };
}

test('without the right to read sales a repeated bank booking says only how much is too much, a person\'s and an agent\'s', () => {
  const { t, deps, run, agent, calls } = twoRefunds();
  const drafted = calls.map(([verb, input]) => {
    const answer = agent(verb, input);
    assert.equal(answer.drafted, true, `${verb}: ${JSON.stringify(answer).slice(0, 300)}`);
    return answer.actionId;
  });
  for (const actionId of drafted) {
    assert.match(JSON.stringify(must(run('approve_drafted_action', { actionId }), 'approved')), /dueInvoices/, 'who may read sales sees the invoices');
  }
  onlyPay(deps, t.workspaceId);
  calls.forEach(([verb, input], i) => {
    assertCut(run(verb, input), `a person repeats ${verb}`);
    assertCut(agent(verb, input), `the agent repeats ${verb}`);
    assertCut(run('approve_drafted_action', { actionId: drafted[i] }), `${verb} approved a second time`);
  });
});

test('the same key booked elsewhere for somebody who reads more, while this call was on its way, is cut as well', () => {
  const { t, deps, run, calls } = twoRefunds();
  const role = onlyPay(deps, t.workspaceId);
  const { store } = t;
  const remember = store.rememberIdempotent;
  for (const [verb, input] of calls) {
    let other;
    store.rememberIdempotent = function first(...args) {
      store.rememberIdempotent = remember;
      role('owner');
      other = must(run(verb, input), `${verb} by the owner`);
      role();
      return remember.apply(store, args);
    };
    try {
      assertCut(run(verb, input), `${verb} that came second`);
    } finally {
      store.rememberIdempotent = remember;
    }
    assert.match(JSON.stringify(other), /dueInvoices/, 'the owner saw the invoices');
  }
});
