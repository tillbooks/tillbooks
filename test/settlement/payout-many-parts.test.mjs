// A payout has as many parts as it has: 21, 200 and 1,000, booked, repeated, reopened, in the three ways and through an
// agent's Vorschlag. A split somebody types keeps its limit of 20. SYNTHETIC BY CONSTRUCTION: every event is invented.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { bookBankLine, listBankInbox, reopenBankLine } from '../../dist/core/banking/index.js';
import { importSettlement } from '../../dist/core/settlement/index.js';
import { assertClaimInvariantHolds, importLines } from '../banking/bank-inbox-support.mjs';
import { settlementWorld, setTemplate, must, refused, balanceOf, rows, SYSTEM, PROCESSOR } from './support.mjs';

afterEach(assertClaimInvariantHolds);

const GROSS = 10810;
const major = (minor) => (minor / 100).toFixed(2);

/** A book whose bank holds one payout of `n` sales of 108.10. */
function payoutOf(n, mode = 'breakdown') {
  const t = settlementWorld({ payoutBooking: mode });
  setTemplate(t);
  const refs = { payoutId: 'po1' };
  const events = Array.from({ length: n }, (_, i) => ({ id: `s${i}`, kind: 'sale', day: '2026-08-03', currency: 'CHF', amount: '108.10', net: '100.00', vat: { code: 'P', rate: 8.1, amount: '8.10' }, refs }));
  events.push({ id: 'po1', kind: 'bank_payout', day: '2026-08-10', currency: 'CHF', amount: major(-n * GROSS), net: major(-n * GROSS), vat: null, refs });
  for (let i = 0; i < events.length; i += 500) {
    must(importSettlement(t.ctx, { settlement: { schema: 'till-settlement/v1', source: { system: SYSTEM, processor: PROCESSOR }, currency: 'CHF', events: events.slice(i, i + 500) }, idempotencyKey: `i-${i}` }));
  }
  const { lines } = importLines(t, { statementId: 'S', from: '2026-08-01', to: '2026-08-31', entries: [{ ref: 'po1', amountMinor: n * GROSS, cd: 'CRDT', name: 'Zahlfix', ustrd: 'po1', date: '2026-08-11' }] });
  const line = () => must(listBankInbox(t.ctx, { status: 'all' })).lines.find((l) => l.bankTxnId === lines.po1);
  const target = mode === 'transfer_only' ? { kind: 'accounts', legs: [{ accountId: t.acc('1095'), amountMinor: n * GROSS }] } : line().proposal.target;
  return { t, bankTxnId: lines.po1, target, line };
}
const books = (t) => ['1020', '1095', '3400', '2200'].map((a) => balanceOf(t.store, t.workspaceId, a));

for (const mode of ['breakdown', 'members_via_clearing', 'transfer_only']) {
  for (const n of [21, 200, 1000]) {
    test(`${mode}: a payout of ${n} parts books, books nothing again under the same key, and reopens`, () => {
      const { t, bankTxnId, target, line } = payoutOf(n, mode);
      if (mode === 'breakdown') assert.equal(target.legs.length, n);
      const empty = books(t);
      const done = must(bookBankLine(t.ctx, { bankTxnId, target, idempotencyKey: 'b' }));
      assert.deepEqual(books(t), [n * GROSS, 0, -n * 10000, -n * 810]);
      const held = rows(t.store, t.workspaceId);
      assert.equal(must(bookBankLine(t.ctx, { bankTxnId, target, idempotencyKey: 'b' })).entryId, done.entryId);
      assert.deepEqual(rows(t.store, t.workspaceId), held);
      must(reopenBankLine(t.ctx, { bankTxnId, idempotencyKey: 'o' }));
      assert.deepEqual(books(t), empty);
      assert.equal(line().state, 'open');
      must(bookBankLine(t.ctx, { bankTxnId, target: mode === 'transfer_only' ? target : line().proposal.target, idempotencyKey: 'b2' }));
      assert.deepEqual(books(t), [n * GROSS, 0, -n * 10000, -n * 810]);
    });
  }
}

test('an agent drafts a payout of 1,000 parts and a person approves it; the preview shows every part', () => {
  const { t, bankTxnId, target } = payoutOf(1000);
  const call = (verb, input) => getAction(verb).run({ store: t.store, clock: t.clock, ids: t.ids, actor: 'user_1' }, { workspaceId: t.workspaceId, ...input });
  const preview = must(call('compose_entry', { mode: 'expand', bankTxnId, target }));
  assert.equal(preview.verdict.ok, true, JSON.stringify(preview.verdict));
  assert.ok(preview.lines.length > 1000);
  assert.equal(rows(t.store, t.workspaceId).entries, 0, 'a preview books nothing');
  const agent = { store: t.store, clock: t.clock, ids: t.ids, actor: 'agent' };
  const drafted = must(runGoverned(agent, getAction('book_bank_line'), { workspaceId: t.workspaceId, bankTxnId, target, idempotencyKey: 'ag' }));
  assert.equal(drafted.drafted, true);
  assert.equal(rows(t.store, t.workspaceId).entries, 0);
  must(call('approve_drafted_action', { actionId: drafted.actionId }));
  assert.deepEqual(books(t), [1000 * GROSS, 0, -10000000, -810000]);
});

test('naming a settlement carries no leg of the caller, and a typed split keeps its limit of 20', () => {
  const { t, bankTxnId, target } = payoutOf(21);
  const account = t.acc('6940');
  const split = (n) => Array.from({ length: n }, (_, i) => ({ accountId: account, amountMinor: i === 0 ? 21 * GROSS - (n - 1) : 1 }));
  const attempts = {
    'free legs under the settlement': [{ ...target, legs: split(21) }, 'payout_breakdown_changed'],
    'one leg more': [{ ...target, legs: [...target.legs, { accountId: account, amountMinor: 1 }] }, 'payout_breakdown_changed'],
    'one leg cut in two': [{ ...target, legs: [...target.legs.slice(1), { ...target.legs[0], amountMinor: 1 }, { ...target.legs[0], amountMinor: GROSS - 1 }] }, 'payout_breakdown_changed'],
    'one leg on another account': [{ ...target, legs: target.legs.map((l, i) => (i === 3 ? { ...l, accountId: account } : l)) }, 'payout_breakdown_changed'],
    'another plan': [{ ...target, legs: split(21), settlement: { ...target.settlement, planSha256: '0'.repeat(64) } }, 'payout_breakdown_changed'],
    'a payout nobody knows': [{ ...target, legs: split(21), settlement: { ...target.settlement, payoutEventId: 'po9' } }, 'payout_not_found'],
    'an empty settlement': [{ kind: 'accounts', legs: split(21), settlement: {} }, 'invalid_input'],
    'no settlement': [{ kind: 'accounts', legs: split(21) }, 'invalid_input'],
    'settlement null': [{ kind: 'accounts', legs: split(21), settlement: null }, 'invalid_input'],
  };
  for (const [name, [given, code]] of Object.entries(attempts)) {
    refused(bookBankLine(t.ctx, { bankTxnId, target: given, idempotencyKey: name }), code);
    assert.equal(rows(t.store, t.workspaceId).entries, 0, name);
  }
  assert.equal(must(bookBankLine(t.ctx, { bankTxnId, target: { kind: 'accounts', legs: split(20) }, idempotencyKey: 'twenty' })).state, 'booked');
});
