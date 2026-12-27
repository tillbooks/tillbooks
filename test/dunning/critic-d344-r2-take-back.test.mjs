/**
 * Independent critic of D344 part 2, round 2: a letter taken back, and what the next run then does. A test whose name
 * starts with FINDING asserts what I think the rule must be; it is red on the head it was written against.
 * SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { book, letterText, must, FEE } from '../debtors/case-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, feeMinor: 3000, showInterest: true }, { daysOverdue: 30, feeMinor: 4000 }];
const FREE = [{ daysOverdue: 5 }, { daysOverdue: 10, showInterest: true }, { daysOverdue: 30 }];

function world(levels = LEVELS, names = ['Nord']) {
  const w = book();
  w.policy(levels);
  const customers = names.map((n) => w.customer(n));
  const docs = customers.map((c) => w.invoice(c));
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('issue_dunning_run', { runId, confirmed: true }));
  const mailed = [];
  w.deps.emailRelay = { send: (m) => (mailed.push(m.to), { ok: true, messageId: `m-${mailed.length}` }) };
  return { w, customers, docs, runId, mailed };
}
const send = (w, runId) => must(w.act('send_dunning_run', { runId, confirmed: true }));
const extend = (w, documentId, newDueDate = '2026-06-20') => must(w.act('extend_invoice_due_date', { documentId, newDueDate }));

test('FINDING: a proposal made while the first letter waited does not go out at level 2 once that letter is taken back', () => {
  const { w, docs: [doc], runId } = world();
  // The proposal comes first: once the letter is held, no next level is proposed at all.
  w.at('2026-07-05');
  const next = must(w.act('propose_dunning_run'));
  assert.equal(next.items[0].level, 2);
  extend(w, doc);
  assert.equal(must(w.call('get_dunning_run', { runId: next.runId })).waitingLetters[0].runId, runId, 'the run points at the older one');
  must({ ok: send(w, runId).takenBack.length === 1 });
  assert.equal(w.item(doc).dunningLevel, 0, 'no reminder ever left');
  // The control: nobody may choose that level by hand, the setting is off.
  assert.equal(w.act('dunning_run_edit', { runId: next.runId, documentId: doc, level: 3 }).error, 'level_skip_not_allowed');
  const issued = w.act('issue_dunning_run', { runId: next.runId, confirmed: true });
  assert.ok(!issued.ok || issued.items[0].level === 1, `the customer's first letter is level ${issued.items?.[0]?.level} with a fee of ${issued.items?.[0]?.demandedFeeMinor}`);
});

test('FINDING: words of an erased customer in a drafted, refused or carried out proposal are withheld from an agent', () => {
  const w = book();
  w.policy(FREE);
  const customer = w.customer('Nord');
  const doc = w.invoice(customer);
  const { runId } = must(w.act('propose_dunning_run'));
  const ask = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `${verb}-${JSON.stringify(input)}`, ...input }, { ...w.deps, actor: 'agent' }).body;
  const done = ask('dunning_run_edit', { runId, debtorId: customer, letterText: 'Gute Besserung\tim Spital.' });
  must(w.act('approve_drafted_action', { actionId: done.actionId }));
  const refused = ask('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-07-07', reason: 'liegt im Spital' });
  must(w.act('reject_drafted_action', { actionId: refused.actionId, reason: 'nein' }));
  ask('extend_invoice_due_date', { documentId: doc, newDueDate: '2026-07-08', reason: 'noch im Spital' });
  w.pay(customer, doc, 108100, '2026-06-10');
  must(w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' }));
  const seen = ['pending', 'rejected', 'executed'].filter((status) => JSON.stringify(ask('list_drafted_actions', { status })).includes('Spital'));
  assert.deepEqual(seen, []);
});

test('FINDING: an agreement made while the run is being mailed holds the letter that has not gone yet', () => {
  const { w, docs, runId } = world(FREE, ['Nord', 'Ost']);
  const mailed = [];
  w.deps.emailRelay = {
    send: (m) => {
      mailed.push(m.to);
      if (mailed.length === 1) extend(w, docs[1]);
      return { ok: true, messageId: `m-${mailed.length}` };
    },
  };
  send(w, runId);
  assert.deepEqual(mailed, ['nord@kunde.example']);
});

test('FINDING: a letter whose fee is shared stays; the next letter does not charge its fee as already demanded', () => {
  const { w, customers: [nord], docs: [doc], runId, mailed } = world(LEVELS, ['Nord', 'Ost']);
  w.at('2026-06-11');
  extend(w, doc);
  assert.equal(send(w, runId).heldForMoreTime[0].reason, 'fee_shared');
  w.at('2026-07-05');
  const next = must(w.act('propose_dunning_run'));
  assert.deepEqual(next.notReminded.map((l) => [l.documentId, l.why, l.feeShared]), [[doc, 'earlier_letter_waits', true]]);
  must(w.act('issue_dunning_run', { runId: next.runId, confirmed: true }));
  assert.ok(!mailed.includes('nord@kunde.example'), 'the first letter never left');
  assert.equal(w.call('get_dunning_pdf', { runId: next.runId, debtorId: nord }).error, 'not_found', 'and there is no second one');
  // Free again: the letter that then goes out is a first one, and charges its own fee only.
  must(w.act('dunning_fee_reverse', { runId }));
  assert.equal(send(w, runId).takenBack.length, 1);
  w.at('2026-07-06');
  const first = must(w.act('propose_dunning_run'));
  assert.equal(first.items.find((i) => i.documentId === doc).level, 1);
  must(w.act('issue_dunning_run', { runId: first.runId, confirmed: true }));
  assert.ok(!letterText(w, first.runId, nord).includes('bereits verrechnete Mahngeb'), 'no fee of a letter nobody sent');
  w.ties('2026-07-06');
});

test('the shared fee: held, named, and free once the fee of the run is reversed; 1100 ties at every step', () => {
  const { w, customers: [nord], docs: [doc], runId, mailed } = world(LEVELS, ['Nord', 'Ost']);
  w.at('2026-06-11');
  extend(w, doc);
  for (let i = 0; i < 2; i += 1) {
    assert.deepEqual(send(w, runId).heldForMoreTime, [{ debtorId: nord, documentIds: [doc], reason: 'fee_shared' }]);
    w.ties('2026-06-11');
  }
  assert.deepEqual(mailed, ['ost@kunde.example']);
  // Posted on the day of the agreement it left rightly, with a reason; the day after it may not.
  assert.equal(w.act('mark_dunning_letter_posted', { runId, debtorId: nord }).needs, 'reason');
  w.at('2026-06-12');
  assert.equal(w.act('mark_dunning_letter_posted', { runId, debtorId: nord, reason: 'trotzdem' }).error, 'letter_held_for_more_time');
  must(w.act('dunning_fee_reverse', { runId }));
  assert.deepEqual(send(w, runId).takenBack, [{ debtorId: nord, documentIds: [doc], feeReversalEntryId: null }]);
  assert.deepEqual(mailed, ['ost@kunde.example']);
  w.ties('2026-06-12');
});

test('a closed month, a paid fee, two levels: nothing half done, and the tie holds', () => {
  const closed = world();
  closed.w.at('2026-06-11');
  extend(closed.w, closed.docs[0]);
  must(closed.w.act('lock_period', { period: '2026-06', kind: 'hard' }));
  assert.equal(send(closed.w, closed.runId).heldForMoreTime[0].reason, 'period_locked');
  closed.w.at('2026-07-01');
  assert.equal(send(closed.w, closed.runId).takenBack.length, 1);
  closed.w.ties('2026-06-30');
  closed.w.ties('2026-07-01');

  const paid = world();
  paid.w.at('2026-06-11');
  const { id } = must(paid.w.call('get_dunning_run', { runId: paid.runId })).items[0];
  must(paid.w.act('record_payment', {
    direction: 'incoming', date: '2026-06-11', amountMinor: 500, bankAccountId: paid.w.accId('1020'), counterpartyKind: 'customer',
    counterpartyId: paid.customers[0], allocations: [{ targetKind: 'dunning_fee', targetId: id, amountMinor: 500 }], intent: 'post_payment',
  }));
  extend(paid.w, paid.docs[0]);
  const entries = paid.w.entries();
  assert.equal(send(paid.w, paid.runId).heldForMoreTime[0].reason, 'fee_settled');
  assert.equal(paid.w.entries(), entries);
  paid.w.ties('2026-06-11');

  const two = world();
  two.w.at('2026-06-25');
  const second = must(two.w.act('propose_dunning_run'));
  must(two.w.act('issue_dunning_run', { runId: second.runId, confirmed: true }));
  two.w.at('2026-06-26');
  extend(two.w, two.docs[0], '2026-06-30');
  for (const run of [two.runId, second.runId]) {
    assert.equal(send(two.w, run).takenBack.length, 1);
    two.w.ties('2026-06-26');
  }
  assert.equal(two.w.item(two.docs[0]).openMinor, 108100);
  assert.deepEqual(two.mailed, []);
});

test('two processes send the same run: one reversal, no letter twice, none both sent and taken back', () => {
  for (const levels of [LEVELS, FREE]) {
    for (let n = 1; n < 60; n += 1) {
      const { w, docs, runId } = world(levels, ['Nord', 'Ost']);
      w.at('2026-06-11');
      for (const d of levels === LEVELS ? docs : docs.slice(0, 1)) extend(w, d);
      const dir = mkdtempSync(join(tmpdir(), 'critic-two-'));
      const location = join(dir, 'book.db');
      writeFileSync(location, w.store.db.serialize());
      const mailed = [];
      let id = 0;
      const seat = (tag, tick) => {
        const clock = { now: () => (tick(), '2026-06-11T12:00:00.000Z') };
        return { store: new SqliteStore({ clock, location, busyTimeoutMs: 20 }), clock, actor: 'studio', ids: { next: (p) => `${p}_${tag}${(id += 1)}` }, emailRelay: { send: (m) => (mailed.push(m.to), { ok: true, messageId: `${tag}${mailed.length}` }) } };
      };
      const go = (deps, key) => getAction('send_dunning_run').run(deps, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: key });
      let reads = 0;
      let met = false;
      const b = seat('b', () => {});
      const a = seat('a', () => {
        reads += 1;
        if (!met && reads === n) {
          met = true;
          go(b, 'b');
        }
      });
      reads = 0;
      met = false;
      go(a, 'a');
      const rows = a.store.db.prepare('SELECT sent_at AS s, taken_back_on AS t FROM dunning_item WHERE run_id = ?').all(runId);
      const reversals = a.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE reverses_entry_id IS NOT NULL').get().n;
      a.store.close();
      b.store.close();
      rmSync(dir, { recursive: true, force: true });
      if (!met) break;
      assert.equal(new Set(mailed).size, mailed.length, `read ${n}: a letter left twice`);
      assert.ok(rows.every((r) => (r.s === null) !== (r.t === null)), `read ${n}: ${JSON.stringify(rows)}`);
      assert.equal(reversals, levels === LEVELS ? 1 : 0, `read ${n}`);
    }
  }
});

test('FINDING: the way out of a held letter works, or another one is named, when another customer has paid its fee', () => {
  const { w, customers: [nord, ost], docs: [doc, other], runId, mailed } = world(LEVELS, ['Nord', 'Ost']);
  w.at('2026-06-11');
  extend(w, doc);
  send(w, runId);
  assert.deepEqual(mailed, ['ost@kunde.example']);
  // Ost pays its invoice and the fee of its reminder, as asked.
  const item = must(w.call('get_dunning_run', { runId })).items.find((i) => i.documentId === other);
  must(w.act('record_payment', {
    direction: 'incoming', date: '2026-06-11', amountMinor: 108100 + FEE, bankAccountId: w.accId('1020'), counterpartyKind: 'customer', counterpartyId: ost,
    allocations: [{ documentId: other, amountMinor: 108100 }, { targetKind: 'dunning_fee', targetId: item.id, amountMinor: FEE }], intent: 'post_payment',
  }));
  w.at('2026-08-30');
  const { runId: next, notReminded: [left] } = must(w.act('propose_dunning_run'));
  assert.deepEqual([next, left.documentId, left.why], [null, doc, 'earlier_letter_waits']);
  assert.equal(w.act('dunning_fee_reverse', { runId }).error, 'fee_settled');
  assert.equal(send(w, runId).takenBack, undefined);
  // What does work: it went by post before the agreement (record it), or the agreement is withdrawn.
  assert.ok(!/dunning_fee_reverse/.test(left.wayOut), `named for a paid fee: ${left.wayOut}`);
  must(w.act('mark_dunning_letter_posted', { runId, debtorId: nord, postedOn: '2026-06-10', reason: 'Von Hand verschickt' }));
  assert.deepEqual(must(w.act('propose_dunning_run')).items.map((i) => [i.documentId, i.level]), [[doc, 2]]);
});

test('FINDING: the way out names the letter that went by post and was never recorded', () => {
  for (const names of [['Nord'], ['Nord', 'Ost']]) {
    const { w, docs: [doc], runId } = world(LEVELS, names);
    w.at('2026-06-15');
    extend(w, doc);
    const run = must(w.call('get_dunning_run', { runId }));
    assert.match(run.waitingLetters[0].wayOut, /mark_dunning_letter_posted/, 'else a letter the customer holds is taken back, and its fee with it');
  }
});

test('an agreement by another process at any moment of a send: a letter not yet claimed does not go', () => {
  let held = 0;
  for (let n = 1; n < 90; n += 1) {
    const { w, docs, runId } = world(FREE, ['Nord', 'Ost']);
    w.at('2026-06-11');
    const dir = mkdtempSync(join(tmpdir(), 'critic-agree-'));
    const location = join(dir, 'book.db');
    writeFileSync(location, w.store.db.serialize());
    const mailed = [];
    let id = 0;
    const seat = (tag, tick) => {
      const clock = { now: () => (tick(), '2026-06-11T12:00:00.000Z') };
      return { store: new SqliteStore({ clock, location, busyTimeoutMs: 20 }), clock, actor: 'studio', ids: { next: (p) => `${p}_${tag}${(id += 1)}` }, emailRelay: { send: (m) => (mailed.push(m.to), { ok: true, messageId: `${tag}${mailed.length}` }) } };
    };
    let reads = 0;
    let state = null;
    const b = seat('b', () => {});
    const a = seat('a', () => {
      reads += 1;
      if (state !== null || reads !== n) return;
      state = 'busy';
      try {
        const done = getAction('extend_invoice_due_date').run(b, { workspaceId: w.workspaceId, documentId: docs[1], newDueDate: '2026-06-20', idempotencyKey: 'b' });
        const row = b.store.db.prepare('SELECT sent_at AS s, send_error AS e FROM dunning_item WHERE run_id = ? AND document_id = ?').get(runId, docs[1]);
        if (done.ok) state = row.s !== null || row.e === 'dispatching' ? 'gone' : 'waiting';
      } catch {
        // The write lock is held: the agreement comes after this write.
      }
    });
    reads = 0;
    state = null;
    const answer = getAction('send_dunning_run').run(a, { workspaceId: w.workspaceId, runId, confirmed: true, idempotencyKey: 'a' });
    a.store.close();
    b.store.close();
    rmSync(dir, { recursive: true, force: true });
    if (state === null) break;
    assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
    assert.equal(mailed.filter((m) => m === 'nord@kunde.example').length, 1, `read ${n}`);
    if (state === 'waiting') {
      held += 1;
      assert.ok(!mailed.includes('ost@kunde.example'), `read ${n}: mailed after the agreement`);
    }
  }
  assert.ok(held > 0, 'no moment met the letter waiting');
});

test('FINDING: after an erasure, words found by neither the run as it is now nor the invoice as it is now', () => {
  const left = [];
  const erase = (w, customer) => must(w.act('contacts_anonymise', { contactId: customer, confirmed: true, reason: 'Gesuch' }));
  const reason = 'Nord liegt im Spital';
  // A reason for the whole run; the customer is then taken out of it, or the run is discarded.
  for (const after of [(w, runId, doc) => w.act('dunning_run_exclude', { runId, documentId: doc }), (w, runId) => w.act('discard_dunning_run', { runId })]) {
    const w = book();
    w.policy(FREE);
    const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
    const doc = w.invoice(nord);
    w.invoice(ost);
    const ask = { workspaceId: w.workspaceId, netCredits: 'warn', overrideReason: reason, idempotencyKey: 'p' };
    const { runId } = must(getAction('propose_dunning_run').run(w.deps, ask));
    must(after(w, runId, doc));
    w.pay(nord, doc, 108100, '2026-06-10');
    erase(w, nord);
    const agent = { ...w.deps, actor: 'agent' };
    for (const answer of [getAction('propose_dunning_run').run(agent, ask), getAction('get_dunning_run').run(agent, { workspaceId: w.workspaceId, runId })]) {
      if (JSON.stringify(answer).includes('Spital')) left.push('run');
    }
  }
  // A draft invoice can go to another customer: since round 6 the call is refused before it is a proposal.
  const w = book();
  const [nord, ost] = [w.customer('Nord'), w.customer('Ost')];
  const draft = must(w.act('create_document', { type: 'invoice', contactId: nord, currency: 'CHF', dueDate: '2026-06-01', lines: [{ description: 'Beratung', unitPriceMinor: 1000, taxCode: 'UST81' }] })).document.id;
  const ask = (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: verb, ...input }, { ...w.deps, actor: 'agent' }).body;
  const asked = ask('extend_invoice_due_date', { documentId: draft, newDueDate: '2026-07-01', reason });
  assert.equal(asked.error, 'not_issued');
  must(w.act('update_document', { documentId: draft, patch: { contactId: ost } }));
  erase(w, nord);
  if (JSON.stringify(w.store.db.prepare('SELECT args_json FROM agent_call').all()).includes('Spital')) left.push('proposal');
  assert.deepEqual(left, []);
});
