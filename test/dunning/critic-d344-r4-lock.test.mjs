/**
 * Independent critic of D344 part 2, round 4: the write lock. Same key from two processes, refusals, a death in the middle
 * of an approval, and every way out of a held letter followed to its end. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { handleRest } from '../../dist/api/rest.js';
import { book, must, FEE } from '../debtors/case-support.mjs';
import { tried, twoSeats } from './critic-d344-r4-support.mjs';

const LEVELS = [{ daysOverdue: 5, feeMinor: FEE }, { daysOverdue: 10, feeMinor: 3000 }, { daysOverdue: 30, feeMinor: 4000 }];
function world(names = ['Nord', 'Ost']) {
  const w = book();
  w.policy(LEVELS);
  const customers = names.map((n) => w.customer(n));
  return { w, customers, docs: customers.map((c) => w.invoice(c)) };
}
const mail = (sent = []) => ({ send: (m) => (sent.push(m.to), { ok: true, messageId: 'm' }) });
const tables = ['journal_entry', 'dunning_run', 'dunning_item', 'invoice_due_extension', 'invoice_held_back'];
const counts = (db) => Object.fromEntries(tables.map((x) => [x, db.prepare(`SELECT COUNT(*) AS n FROM ${x}`).get().n]));
const same = (x) => {
  const { hash: _h, ...rest } = x;
  return JSON.parse(JSON.stringify(rest));
};

for (const [verb, set] of [
  ['propose_dunning_run', () => ({})],
  ['issue_dunning_run', ({ w }) => ({ runId: must(w.act('propose_dunning_run')).runId, confirmed: true })],
  ['dunning_fee_reverse', ({ w }) => {
    const { runId } = must(w.act('propose_dunning_run'));
    must(w.act('issue_dunning_run', { runId, confirmed: true }));
    return { runId };
  }],
  ['issue_dunning_run', ({ w }) => { // the recovery of a skipped fee
    const { runId } = must(w.act('propose_dunning_run'));
    must(w.act('lock_period', { period: '2026-06', kind: 'hard' }));
    must(w.act('issue_dunning_run', { runId, confirmed: true }));
    must(w.act('unlock_period', { period: '2026-06' }));
    return { runId, confirmed: true };
  }],
  ['extend_invoice_due_date', ({ docs }) => ({ documentId: docs[0], newDueDate: '2026-06-20' })],
  ['record_held_back', ({ docs }) => ({ documentId: docs[0], amountMinor: 100, reasonCode: 'quality' })],
  ['settle_held_back', ({ w, docs }) => ({ heldBackId: must(w.act('record_held_back', { documentId: docs[0], amountMinor: 100, reasonCode: 'quality' })).heldBack.heldBackId, outcome: 'paid' })],
]) {
  test(`one key, two processes, at once: ${verb} acts once and the key keeps its first answer`, (t) => {
    const x = world();
    const input = { ...set(x), idempotencyKey: 'one-key' };
    const p = twoSeats(t, x.w);
    let first;
    let after;
    const { answer, did } = p.beforeLock(
      (run) => tried(() => run(verb, input)),
      (run) => {
        first = must(run(verb, input), 'the first');
        after = counts(p.db);
      },
    );
    assert.equal(did, true);
    t.diagnostic(`the second answers ${answer.ok ? 'ok' : answer.error}`);
    assert.deepEqual(counts(p.db), after, 'the second wrote nothing');
    assert.deepEqual(same(must(p.a.run(verb, input), 'a retry')), same(first), 'the retry answers the first result');
    assert.equal(must(p.a.run('list_open_items')).reconciled, true);
  });
}

test('a refusal is not kept under the key: the same key acts once the reason is gone', (t) => {
  const { w, docs } = world(['Nord']);
  const key = { idempotencyKey: 'k' };
  const lock = () => must(w.act('lock_period', { period: '2026-06', kind: 'hard' }));
  const unlock = () => must(w.act('unlock_period', { period: '2026-06' }));
  const { runId } = must(w.act('propose_dunning_run'));
  assert.equal(w.call('issue_dunning_run', { runId, ...key }).error, 'needs_confirmation');
  must(w.act('dunning_run_exclude', { runId, documentId: docs[0] }));
  assert.equal(w.call('issue_dunning_run', { runId, confirmed: true, ...key }).error, 'nothing_to_issue');
  must(w.act('dunning_run_exclude', { runId, documentId: docs[0], putBack: true }));
  must(w.call('issue_dunning_run', { runId, confirmed: true, ...key }));
  lock();
  assert.equal(w.call('dunning_fee_reverse', { runId, ...key }).error, 'period_locked');
  unlock();
  must(w.call('dunning_fee_reverse', { runId, ...key }));
  w.set('invoices.extension_max_days', 5);
  const more = { documentId: docs[0], newDueDate: '2026-06-20', ...key };
  assert.equal(w.call('extend_invoice_due_date', more).error, 'extension_too_long');
  w.set('invoices.extension_max_days', 0);
  must(w.call('extend_invoice_due_date', more));
  const other = must(w.act('record_held_back', { documentId: docs[0], amountMinor: 108000, reasonCode: 'quality' })).heldBack.heldBackId;
  const note = { documentId: docs[0], amountMinor: 500, reasonCode: 'quality', ...key };
  assert.equal(w.call('record_held_back', note).error, 'more_than_open');
  must(w.act('settle_held_back', { heldBackId: other, outcome: 'paid' }));
  must(w.call('record_held_back', note));
  w.ties('2026-06-10');
});

test('an approved issue whose process dies after the act and before the card is settled: no money, no letter, the card still waits', (t) => {
  const x = world();
  const { runId } = must(x.w.act('propose_dunning_run'));
  const p = twoSeats(t, x.w);
  const drafted = handleRest('issue_dunning_run', { workspaceId: x.w.workspaceId, runId, confirmed: true, idempotencyKey: 'ask' }, { ...p.a.deps, actor: 'agent' }).body;
  assert.equal(drafted.drafted, true);
  const before = counts(p.db);
  const child = `
    import { getAction } from ${JSON.stringify(fileURLToPath(new URL('../../dist/api/registry.js', import.meta.url)))};
    import { SqliteStore } from ${JSON.stringify(fileURLToPath(new URL('../../dist/core/store/sqlite-store.js', import.meta.url)))};
    const clock = { now: () => ${JSON.stringify(x.w.clock.now())} };
    const store = new SqliteStore({ clock, location: ${JSON.stringify(p.location)} });
    let n = 0;
    const real = store.rememberIdempotent.bind(store);
    store.rememberIdempotent = (ws, key, verb, act) => {
      const r = real(ws, key, verb, act);
      if (/issue_dunning_run$/.test(verb)) { console.log(r.ok, store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n); process.kill(process.pid, 'SIGKILL'); }
      return r;
    };
    getAction('approve_drafted_action').run({ store, clock, actor: 'studio', ids: { next: (p) => p + '_c' + (n += 1) } }, { workspaceId: ${JSON.stringify(x.w.workspaceId)}, actionId: ${JSON.stringify(drafted.actionId)} });
    console.log('survived');`;
  const died = spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8' });
  assert.equal(died.signal, 'SIGKILL', died.stderr);
  assert.match(died.stdout, new RegExp(`^true ${before.journal_entry + 1}\n$`), 'the act had run inside the open transaction');
  assert.deepEqual(counts(p.db), before);
  assert.equal(must(p.a.run('get_dunning_run', { runId })).status, 'proposed');
  assert.equal(p.db.prepare('SELECT status FROM agent_action WHERE id = ?').get(drafted.actionId).status, 'pending');
  assert.equal(must(p.b.run('approve_drafted_action', { actionId: drafted.actionId })).status, 'executed');
  assert.equal(counts(p.db).journal_entry, before.journal_entry + 1);
  must(p.a.run('approve_drafted_action', { actionId: drafted.actionId }), 'approved again');
  assert.equal(counts(p.db).journal_entry, before.journal_entry + 1, 'once');
  assert.equal(must(p.a.run('list_open_items')).reconciled, true);
});

test('an approved issue: what another process changes before the lock asks again, for every kind of change', (t) => {
  for (const [name, change] of [
    ['fee', (b, x, runId) => b('dunning_run_edit', { runId, documentId: x.docs[0], feeMinor: 100 })],
    ['text', (b, x, runId) => b('dunning_run_edit', { runId, debtorId: x.customers[0], letterText: 'Guten Tag.' })],
    ['out', (b, x, runId) => b('dunning_run_exclude', { runId, documentId: x.docs[0] })],
    ['more time', (b, x) => b('extend_invoice_due_date', { documentId: x.docs[0], newDueDate: '2026-06-20' })],
    ['held back', (b, x) => b('record_held_back', { documentId: x.docs[0], amountMinor: 100, reasonCode: 'quality' })],
  ]) {
    const x = world();
    const { runId } = must(x.w.act('propose_dunning_run'));
    const p = twoSeats(t, x.w);
    const drafted = handleRest('issue_dunning_run', { workspaceId: x.w.workspaceId, runId, confirmed: true, idempotencyKey: 'ask' }, { ...p.a.deps, actor: 'agent' }).body;
    const n = counts(p.db).journal_entry;
    const { answer, did } = p.beforeLock((run) => tried(() => run('approve_drafted_action', { actionId: drafted.actionId })), (b) => must(change(b, x, runId), name));
    assert.equal(did, true);
    assert.equal(answer.ok, false, `${name}: ${JSON.stringify(answer).slice(0, 200)}`);
    assert.equal(counts(p.db).journal_entry, n, name);
    assert.equal(p.db.prepare('SELECT status FROM agent_action WHERE id = ?').get(drafted.actionId).status, 'stale', name);
  }
});

test('every way out of a held letter, followed word for word, sets the invoice free', () => {
  const agreed = '2026-06-20';
  const start = (names) => {
    const x = world(names);
    const run = must(x.w.act('issue_dunning_run', { runId: must(x.w.act('propose_dunning_run')).runId, confirmed: true }));
    x.w.at('2026-06-12');
    x.runId = run.runId;
    x.items = run.items;
    x.sent = [];
    x.w.deps.emailRelay = mail(x.sent);
    x.letter = () => (must(x.w.call('get_dunning_run', { runId: x.runId })).waitingLetters ?? []).find((l) => l.documentId === x.docs[0]);
    x.send = () => must(x.w.act('send_dunning_run', { runId: x.runId, confirmed: true }));
    x.payFee = (i) => {
      const item = x.items.find((it) => it.documentId === x.docs[i]);
      return must(x.w.act('record_payment', { direction: 'incoming', date: '2026-06-12', amountMinor: FEE, bankAccountId: x.w.accId('1020'), counterpartyKind: 'customer', counterpartyId: x.customers[i], allocations: [{ targetKind: 'dunning_fee', targetId: item.id, amountMinor: FEE }], intent: 'post_payment' }));
    };
    x.extend = () => must(x.w.act('extend_invoice_due_date', { documentId: x.docs[0], newDueDate: agreed }));
    x.next = (level) => {
      x.w.at('2026-07-20');
      const item = must(x.w.act('propose_dunning_run')).items.find((i) => i.documentId === x.docs[0]);
      assert.equal(item?.level, level);
      x.w.ties('2026-07-20');
    };
    return x;
  };
  // Its own fee only.
  let x = start(['Nord']);
  x.extend();
  assert.match(x.letter().wayOut, /^Send that run/);
  assert.equal(x.send().takenBack.length, 1);
  assert.equal(x.letter(), undefined);
  x.next(1);
  // Shared.
  x = start();
  x.extend();
  assert.match(x.letter().wayOut, /Reverse them with dunning_fee_reverse/);
  must(x.w.act('dunning_fee_reverse', { runId: x.runId }));
  assert.equal(x.send().takenBack.length, 1);
  assert.deepEqual(x.sent, ['ost@kunde.example']);
  x.next(1);
  // Shared, and today is locked: open it first.
  x = start();
  x.extend();
  must(x.w.act('lock_period', { period: '2026-06', kind: 'hard' }));
  assert.match(x.letter().wayOut, /unlock_period.*dunning_fee_reverse/);
  assert.equal(x.w.act('dunning_fee_reverse', { runId: x.runId }).error, 'period_locked');
  must(x.w.act('unlock_period', { period: '2026-06' }));
  must(x.w.act('dunning_fee_reverse', { runId: x.runId }));
  assert.equal(x.send().takenBack.length, 1);
  x.next(1);
  // A fee is paid, its own or the other one's: posted before the agreement, or the agreement withdrawn.
  for (const payer of [0, 1]) for (const way of ['posted', 'withdrawn']) {
    x = start();
    x.payFee(payer);
    x.extend();
    assert.equal(x.letter().feePaid, true);
    assert.match(x.letter().wayOut, /cannot be taken back.*mark_dunning_letter_posted.*takeBack/);
    assert.equal(x.letter().wayOut.includes('dunning_fee_reverse'), false);
    const kept = x.send();
    assert.deepEqual(kept.heldForMoreTime.map((h) => h.reason), ['fee_settled']);
    assert.equal(kept.wayOut, x.letter().wayOut);
    if (way === 'posted') must(x.w.act('mark_dunning_letter_posted', { runId: x.runId, debtorId: x.customers[0], postedOn: '2026-06-11', reason: 'Ging per Post' }));
    else {
      must(x.w.act('extend_invoice_due_date', { documentId: x.docs[0], takeBack: true }));
      assert.equal(x.send().transmitted, 1);
    }
    assert.equal(x.letter(), undefined);
    x.next(2);
  }
  // Only an amount held back is open.
  for (const way of ['settled', 'posted']) {
    x = start(['Nord']);
    x.w.set('dunning.held_back', 'leave_out');
    const { heldBackId } = must(x.w.act('record_held_back', { documentId: x.docs[0], amountMinor: 108100, reasonCode: 'quality' })).heldBack;
    assert.equal(x.letter().waitsFor, 'held_back');
    if (way === 'settled') {
      must(x.w.act('settle_held_back', { heldBackId, outcome: 'paid' }));
      assert.equal(x.send().transmitted, 1);
    } else {
      const res = x.w.act('mark_dunning_letter_posted', { runId: x.runId, debtorId: x.customers[0], postedOn: '2026-06-11', reason: 'Ging per Post' });
      must(res, 'posted');
    }
    assert.equal(x.letter(), undefined);
  }
});
