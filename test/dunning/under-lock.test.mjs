/**
 * D344 part 2 (US-A15.33, US-A16.22, US-A16.23): two processes on one book. What another process writes until the write
 * lock is taken is what the act decides from: no entry, fee, letter or record rests on a fact read before.
 * SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { book, must, FEE } from '../debtors/case-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, feeMinor: 3000 }, { daysOverdue: 30, feeMinor: 4000 }];

function world(names = ['Nord', 'Ost']) {
  const w = book();
  w.policy(LEVELS);
  w.set('dunning.allow_level_skip', true);
  const customers = names.map((n) => w.customer(n));
  return { w, customers, docs: customers.map((c) => w.invoice(c)) };
}

/**
 * Two stores on one file. `a.run(verb, input)` runs with `meanwhile` done by the other process at the last moment before
 * `a` asks for the write lock of that verb.
 */
function twoProcesses(t, w) {
  const dir = mkdtempSync(join(tmpdir(), 'under-lock-'));
  const location = join(dir, 'book.db');
  writeFileSync(location, w.store.db.serialize());
  const clock = { now: () => w.clock.now() };
  let id = 0;
  const seat = (tag) => {
    const deps = { store: new SqliteStore({ clock, location, busyTimeoutMs: 20 }), clock, actor: 'studio', ids: { next: (p) => `${p}_${tag}${(id += 1)}` } };
    const run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: w.workspaceId, idempotencyKey: `${tag}-${(id += 1)}`, ...input });
    return { deps, run, store: deps.store };
  };
  const [a, b] = [seat('a'), seat('b')];
  t.after(() => {
    a.store.close();
    b.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = a.store.db;
  return {
    a,
    b,
    db,
    entries: () => db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n,
    ties: () => assert.equal(must(a.run('list_open_items')).reconciled, true, 'the list ties to 1100'),
    between: (verb, input, meanwhile) => {
      const locked = a.store.rememberIdempotent.bind(a.store);
      let did = 0;
      a.store.rememberIdempotent = (ws, key, scope, act) => {
        if (scope === verb && did === 0) {
          did += 1;
          meanwhile(b.run);
        }
        return locked(ws, key, scope, act);
      };
      try {
        return a.run(verb, input);
      } finally {
        a.store.rememberIdempotent = locked;
        assert.equal(did, 1, 'the other process acted');
      }
    },
  };
}
const debit1100 = (db, entryId) =>
  db.prepare(`SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id
               WHERE l.entry_id = ? AND a.number = '1100'`).get(entryId).n;
const payment = (w, customer, allocations) => ({
  direction: 'incoming', date: w.clock.now().slice(0, 10), amountMinor: allocations.reduce((s, x) => s + x.amountMinor, 0), bankAccountId: w.accId('1020'),
  counterpartyKind: 'customer', counterpartyId: customer, allocations, intent: 'post_payment',
});

for (const [what, act, left, fee] of [
  ['the invoice is taken out', (b, { runId, docs }) => must(b('dunning_run_exclude', { runId, documentId: docs[0] })), [1], FEE],
  ['its level goes up', (b, { runId, docs }) => must(b('dunning_run_edit', { runId, documentId: docs[0], level: 2 })), [2, 1], FEE + 3000],
  ['its fee is waived', (b, { runId, docs }) => must(b('dunning_run_edit', { runId, documentId: docs[0], feeMinor: 0 })), [1, 1], FEE],
  ['the customer is given more time', (b, { docs }) => must(b('extend_invoice_due_date', { documentId: docs[0], newDueDate: '2026-07-30' })), [1], FEE],
  ['the invoice is paid', (b, { w, customers, docs }) => must(b('record_payment', payment(w, customers[0], [{ documentId: docs[0], amountMinor: 108100 }]))), [1], FEE],
  ['the fee is switched off', (b, { w }) => must(b('set_dunning_config', { levels: LEVELS.map((l, i) => ({ level: i + 1, daysOverdue: l.daysOverdue, minIntervalDays: 0, deadlineDays: 10, feeMinor: 0, bookFee: false, showInterest: false, interestBp: 500 })) })), [1, 1], 0],
]) {
  test(`the issue of a run, ${what} by another process: the letters, the fees and the entry say the same`, (t) => {
    const x = world();
    const { runId } = must(x.w.act('propose_dunning_run'));
    const p = twoProcesses(t, x.w);
    const issued = must(p.between('issue_dunning_run', { runId, confirmed: true }, (b) => act(b, { ...x, runId })));
    const levels = [...issued.items].sort((i, j) => x.docs.indexOf(i.documentId) - x.docs.indexOf(j.documentId)).map((i) => i.level);
    assert.deepEqual(levels, left);
    assert.equal(issued.items.reduce((s, i) => s + i.demandedFeeMinor, 0), fee);
    assert.equal(issued.feeEntryId === null ? 0 : debit1100(p.db, issued.feeEntryId), fee);
    p.ties();
  });
}

test('the issue of a run discarded or emptied by another process books nothing and is not remembered', (t) => {
  const x = world(['Nord']);
  const { runId } = must(x.w.act('propose_dunning_run'));
  const p = twoProcesses(t, x.w);
  const entries = p.entries();
  const ask = { runId, confirmed: true, idempotencyKey: 'same' };
  const emptied = p.between('issue_dunning_run', ask, (b) => must(b('dunning_run_exclude', { runId, documentId: x.docs[0] })));
  assert.deepEqual([emptied.error, emptied.reason], ['nothing_to_issue', 'every_proposed_item_is_taken_out']);
  must(p.b.run('dunning_run_exclude', { runId, documentId: x.docs[0], putBack: true }));
  assert.equal(p.between('issue_dunning_run', ask, (b) => must(b('discard_dunning_run', { runId }))).error, 'not_found');
  assert.equal(p.entries(), entries);
});

test('an agent asked to issue a run: nobody changes it between the approval and the entry', (t) => {
  const x = world();
  const { runId } = must(x.w.act('propose_dunning_run'));
  const p = twoProcesses(t, x.w);
  const drafted = handleRest('issue_dunning_run', { workspaceId: x.w.workspaceId, runId, confirmed: true, idempotencyKey: 'ask' }, { ...p.a.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true, JSON.stringify(drafted));
  const locked = p.a.store.rememberIdempotent.bind(p.a.store);
  let other;
  p.a.store.rememberIdempotent = (ws, key, verb, act) => {
    if (/issue_dunning_run$/.test(verb) && other === undefined) other = tried(() => p.b.run('dunning_run_edit', { runId, documentId: x.docs[0], feeMinor: 100 }));
    return locked(ws, key, verb, act);
  };
  const done = must(p.a.run('approve_drafted_action', { actionId: drafted.actionId }));
  assert.equal(done.status, 'executed');
  assert.notEqual(other, 'done', 'the other process waits');
  assert.equal(debit1100(p.db, must(p.a.run('get_dunning_run', { runId })).feeEntryId), 2 * FEE, 'what was approved is what books');
});
const tried = (act) => {
  try {
    const r = act();
    return r.ok ? 'done' : r.error;
  } catch (e) {
    return e.code ?? 'thrown';
  }
};

test('a proposal: an invoice paid, extended or reminded by another process meanwhile is judged as it stands', (t) => {
  for (const [name, act, expected] of [
    ['paid', (b, x) => must(b('record_payment', payment(x.w, x.customers[0], [{ documentId: x.docs[0], amountMinor: 108100 }]))), []],
    ['more time', (b, x) => must(b('extend_invoice_due_date', { documentId: x.docs[0], newDueDate: '2026-07-30' })), []],
    ['reminded', (b, x) => {
      const { runId } = must(b('propose_dunning_run', { asOf: '2026-06-11' }));
      must(b('dunning_run_exclude', { runId, documentId: x.docs[1] }));
      must(b('issue_dunning_run', { runId, confirmed: true }));
    }, [2]],
  ]) {
    const x = world();
    x.w.at('2026-06-12');
    const p = twoProcesses(t, x.w);
    const run = must(p.between('propose_dunning_run', {}, (b) => act(b, x)), name);
    assert.deepEqual(run.items.map((i) => [i.documentId, i.level]), [...expected.map((level) => [x.docs[0], level]), [x.docs[1], 1]], name);
  }
});

test('a proposal of a day another process just proposed answers with that run', (t) => {
  const x = world();
  const p = twoProcesses(t, x.w);
  let theirs;
  const run = must(p.between('propose_dunning_run', {}, (b) => (theirs = must(b('propose_dunning_run')))));
  assert.deepEqual([run.runId, run.existing], [theirs.runId, true]);
});

test('the skipped fee of a run, booked later: not for a letter another process takes back, and once only', (t) => {
  const x = world(['Nord', 'Ost']);
  const { w, docs } = x;
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('lock_period', { period: '2026-06', kind: 'hard' }), 'lock');
  assert.equal(must(w.act('issue_dunning_run', { runId, confirmed: true })).feeSkippedReason, 'period_locked');
  must(w.act('unlock_period', { period: '2026-06' }), 'unlock');
  must(w.act('extend_invoice_due_date', { documentId: docs[0], newDueDate: '2026-06-20' }));
  const p = twoProcesses(t, w);
  const recovered = must(p.between('issue_dunning_run', { runId, confirmed: true }, (b) => assert.equal(must(b('send_dunning_run', { runId, confirmed: true })).takenBack.length, 1)));
  assert.equal(debit1100(p.db, recovered.feeEntryId), FEE, 'only the letter that stands');
  assert.deepEqual(recovered.items.map((i) => [i.takenBackOn !== null, i.feeBooked]).sort(), [[false, true], [true, false]]);
  p.ties();

  const y = twoProcesses(t, w);
  const entries = y.entries();
  let first;
  const second = y.between('issue_dunning_run', { runId, confirmed: true }, (b) => (first = must(b('issue_dunning_run', { runId, confirmed: true }))));
  assert.equal(first.feeRecovered, true);
  assert.equal(second.error, 'illegal_transition');
  assert.equal(y.entries(), entries + 1);
  y.ties();
});

test('the fee of a run is not reversed once another process has recorded its payment, or reversed it', (t) => {
  const x = world(['Nord']);
  const { w, customers } = x;
  const { runId } = must(w.act('propose_dunning_run'));
  const [item] = must(w.act('issue_dunning_run', { runId, confirmed: true })).items;
  const p = twoProcesses(t, w);
  const paid = p.between('dunning_fee_reverse', { runId }, (b) => must(b('record_payment', payment(w, customers[0], [{ targetKind: 'dunning_fee', targetId: item.id, amountMinor: FEE }]))));
  assert.deepEqual([paid.error, paid.paymentIds.length], ['fee_settled', 1]);
  assert.equal(must(p.a.run('get_dunning_run', { runId })).feeReversalEntryId, null);
  p.ties();
  const y = twoProcesses(t, w);
  const again = y.between('dunning_fee_reverse', { runId }, (b) => must(b('dunning_fee_reverse', { runId })));
  assert.equal(again.error, 'already_reversed');
  y.ties();
});

test('more time: refused once another process recorded the payment, and taken back only once', (t) => {
  const x = world(['Nord']);
  const { w, customers, docs: [documentId] } = x;
  const p = twoProcesses(t, w);
  const rows = () => p.db.prepare('SELECT COUNT(*) AS n FROM invoice_due_extension').get().n;
  must(p.a.run('extend_invoice_due_date', { documentId, newDueDate: '2026-06-20' }));
  assert.equal(p.between('extend_invoice_due_date', { documentId, takeBack: true }, (b) => must(b('extend_invoice_due_date', { documentId, takeBack: true }))).error, 'nothing_to_take_back');
  assert.equal(p.between('extend_invoice_due_date', { documentId, newDueDate: '2026-06-25' }, (b) => must(b('extend_invoice_due_date', { documentId, newDueDate: '2026-06-25' }))).error, 'already_due_then');
  assert.equal(p.between('extend_invoice_due_date', { documentId, newDueDate: '2026-06-28' }, (b) => must(b('record_payment', payment(w, customers[0], [{ documentId, amountMinor: 108100 }])))).error, 'nothing_open');
  assert.equal(rows(), 3, 'no row for a refusal');
});

test('an amount held back: two processes never note more than is open, and nobody reopens or resizes an ended record unseen', (t) => {
  const x = world(['Nord']);
  const { w, docs: [documentId] } = x;
  const p = twoProcesses(t, w);
  const over = p.between('record_held_back', { documentId, amountMinor: 60000, reasonCode: 'quality' }, (b) => must(b('record_held_back', { documentId, amountMinor: 60000, reasonCode: 'quality' })));
  assert.deepEqual([over.error, over.otherHeldBackMinor], ['more_than_open', 60000]);
  const [{ heldBackId }] = must(p.a.run('list_held_back')).heldBack;
  const states = () => p.db.prepare('SELECT amount_minor AS minor, state FROM invoice_held_back ORDER BY seq').all().map((r) => [r.minor, r.state]);

  const settled = must(p.between('settle_held_back', { heldBackId, outcome: 'paid' }, (b) => must(b('record_held_back', { heldBackId, amountMinor: 50000 }))));
  assert.equal(settled.heldBack.amountMinor, 50000);
  assert.deepEqual(states(), [[60000, 'open'], [50000, 'open'], [50000, 'settled']]);

  must(p.a.run('record_held_back', { heldBackId, reopen: true }));
  const note = p.between('record_held_back', { heldBackId, note: 'Ruft an' }, (b) => must(b('settle_held_back', { heldBackId, outcome: 'credited' })));
  assert.equal(note.error, 'already_settled');
  const twice = p.between('settle_held_back', { heldBackId, outcome: 'paid' }, () => {});
  assert.deepEqual([twice.error, twice.outcome], ['already_settled', 'credited']);
  assert.equal(states().length, 5);
});
