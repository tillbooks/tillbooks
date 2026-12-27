/**
 * A07 US-A07.14 («a word speaks for its months»), the independent critic of 29408e559 at commit 6e740630c (24.12.2026). Invented data
 * only. What held is green; what is broken is a `todo` (docs/specs/critic/A05-vat-method-change-critic.md).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { must, world } from './paid-world.mjs';

let n = 0;
const key = () => `cpm-${(n += 1)}`;
const rhythm = (w, to, validFrom) => must(w.call('vat_filing_rhythm_set', { rhythm: to, validFrom, idempotencyKey: key() }));
const correct = (w, method) => must(w.call('vat_configure', { method, timing: 'soll', registered: true, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}), methodCorrection: { reason: 'Falsch erfasst' }, idempotencyKey: key() }));
const H1 = ['2026-01-01', '2026-06-30'];

test('half-year and year: a part paid asks for the rest, the year fills both halves, and taken back both ask again', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z', method: 'saldo' });
  w.sale('2025-02-10', 500000);
  w.sale('2025-08-10', 500000);
  must(w.mark('2025-H1'));
  rhythm(w, 'annual', '2025-01-01');
  assert.deepEqual([w.of('2025-Y').marked, w.of('2025-Y').restMinor, w.face()[1]], [false, 33511, 33511]);
  must(w.mark('2025-Y'));
  rhythm(w, 'statutory', '2025-01-01');
  assert.deepEqual(w.marked('2025-H1', '2025-H2'), ['2025-H1', '2025-H2']);
  assert.deepEqual(must(w.mark('2025-H1', { paid: false })).older, ['2025-Y']);
  assert.deepEqual(w.waiting().slice(0, 2), ['2025-H1', '2025-H2']);
});

test('a refund marked as received is counted back into the rest, and a later booking is part of it', () => {
  const w = world();
  w.buy('2026-02-11', 1000000);
  must(w.mark('2026-Q1'));
  w.sale('2026-05-10', 500000);
  correct(w, 'saldo');
  const half = w.returned(...H1);
  assert.deepEqual([w.of('2026-H1').restMinor, w.face()[1]], [half + 81000, half + 81000]);
  w.sale('2026-03-10', 100000);
  assert.equal(w.of('2026-H1').restMinor, w.returned(...H1) + 81000);
});

test('a takeBack ends the whole statement after another rhythm, one key is one statement, and no other company sees it', () => {
  const w = world();
  const other = world({ store: w.store, ids: w.ids, name: 'Zweites Beispiel GmbH' });
  const { statementId } = must(w.mark('2026-Q2', { older: ['2026-Q1'], idempotencyKey: 'cpm-one' }));
  must(w.mark('2026-Q2', { older: ['2026-Q1'], idempotencyKey: 'cpm-one' }));
  assert.equal(w.mark('2026-Q3', { idempotencyKey: 'cpm-one' }).error, 'idempotency_key_conflict');
  assert.deepEqual([w.rows().length, other.rows().length, other.waiting()[0]], [2, 0, '2026-Q1']);
  assert.equal(other.mark('2026-Q2', { takeBack: statementId }).error, 'statement_not_found');
  rhythm(w, 'monthly', '2026-01-01');
  assert.equal(w.waiting()[0], '2026-M07');
  must(w.mark('2026-Q2', { takeBack: statementId }));
  assert.equal(w.waiting()[0], '2026-M01');
  assert.throws(() => w.store.db.exec("UPDATE vat_paid_mark SET net_minor = 0"), /append_only/);
  assert.throws(() => w.store.db.exec('DELETE FROM vat_paid_mark'), /append_only/);
});

// --- P1 was broken at 6e740630c, repaired in 0f8c53559; P2 is older and open ---

test('P1: two refunds marked, then the method was Saldo: what the half-year owes is still asked for', () => {
  const w = world();
  for (const month of ['02', '05']) {
    w.sale(`2026-${month}-10`, 500000);
    w.buy(`2026-${month}-11`, 1500000);
  }
  must(w.mark('2026-Q1'));
  must(w.mark('2026-Q2'));
  assert.deepEqual([w.of('2026-Q1').statement.netMinor, w.of('2026-Q2').statement.netMinor], [-81000, -81000]);
  correct(w, 'saldo');
  assert.equal(w.returned(...H1), 67022);
  assert.equal(w.waiting()[0], '2026-H1');
  assert.equal(w.face()[1], 67022 + 162000);
});

test('P1: a half-year paid under Saldo, then the method was effektiv: the 139.78 more are said', () => {
  const w = world({ method: 'saldo' });
  w.sale('2026-02-10', 500000);
  w.sale('2026-05-10', 500000);
  must(w.mark('2026-H1'));
  correct(w, 'effektiv');
  assert.equal(w.returned('2026-01-01', '2026-03-31') + w.returned('2026-04-01', '2026-06-30') - 67022, 13978);
  const said = ['2026-Q1', '2026-Q2'].map(w.of);
  assert.ok(said.some((p) => !p.marked || p.restMinor !== undefined), JSON.stringify(said).slice(0, 400));
});

test('P2: a Saldo half-year paid early and marked is not debited a second time in the forecast', { todo: 'P2, LOW, older than this change: the forecast reads no mark' }, () => {
  const w = world({ method: 'saldo', at: '2026-07-20T09:00:00.000Z' });
  must(w.call('create_bank_account', { name: 'Kontokorrent', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: w.acc('1020'), idempotencyKey: key() }));
  w.sale('2026-02-10', 1000000);
  must(w.mark('2026-H1', { entryId: w.pay('2026-07-15', 67022) }));
  const flows = must(w.call('liquidity_forecast', { horizonDays: 90 })).flows.filter((f) => f.kind === 'vat' && f.ref === '2026-H1');
  assert.deepEqual(flows.map((f) => f.amountMinor), []);
});

// --- second look at ce087ab9d ---

test('P4: a year marked again after another method can be said not to be paid', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  rhythm(w, 'annual', '2025-01-01');
  w.sale('2025-02-10', 1000000);
  must(w.mark('2025-Y'));
  correct(w, 'saldo');
  must(w.mark('2025-Y'));
  must(w.mark('2025-Y', { paid: false }));
  assert.equal(w.of('2025-Y').marked, false);
});

test('P5: paid: false after two corrections withdraws the words that speak, not only the hidden one', () => {
  const w = world({ method: 'saldo' });
  w.sale('2026-02-10', 1000000);
  must(w.mark('2026-H1'));
  correct(w, 'effektiv');
  must(w.mark('2026-Q2'));
  correct(w, 'saldo');
  const before = w.of('2026-H1').saidFor.map((s) => s.period);
  must(w.mark('2026-H1', { paid: false }));
  assert.notDeepEqual((w.of('2026-H1').saidFor ?? []).map((s) => s.period), before);
});

test('an agent only drafts the rest; approved, it settles every period the old word held', () => {
  const w = world({ method: 'saldo' });
  w.sale('2026-02-10', 500000);
  must(w.mark('2026-H1'));
  correct(w, 'effektiv');
  const rest = (verb, input, actor) => must(handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.deps(actor)).body);
  const { actionId, drafted } = rest('vat_mark_paid', { period: '2026-Q2' }, 'agent');
  assert.deepEqual([drafted, w.rows().length], [true, 1]);
  rest('approve_drafted_action', { actionId }, 'studio');
  assert.deepEqual([w.rows().length, w.marked('2026-Q1', '2026-Q2')], [3, ['2026-Q1', '2026-Q2']]);
});

test('P4, P5: one call takes back every word of the period, also through four corrections, and its retry writes nothing', () => {
  const w = world({ method: 'saldo' });
  const other = world({ store: w.store, ids: w.ids, name: 'Zweites Beispiel GmbH', method: 'saldo' });
  w.sale('2026-02-10', 1000000);
  other.sale('2026-02-10', 1000000);
  must(other.mark('2026-H1'));
  must(w.mark('2026-H1'));
  correct(w, 'effektiv');
  must(w.mark('2026-Q2'));
  correct(w, 'saldo');
  must(w.mark('2026-H1'));
  correct(w, 'effektiv');
  must(w.mark('2026-Q2'));
  correct(w, 'saldo');
  const paid = w.rows().filter((r) => r.action === 'paid').length;
  assert.equal(paid, 6);
  const back = { paid: false, idempotencyKey: 'cpm-back' };
  const first = must(w.mark('2026-H1', back));
  assert.deepEqual([w.rows().length, w.of('2026-H1').marked, w.of('2026-H1').saidFor, first.older], [2 * paid, false, undefined, ['2026-Q1', '2026-Q2']]);
  assert.deepEqual(must(w.mark('2026-H1', back)), first);
  assert.equal(w.rows().length, 2 * paid);
  assert.equal(w.mark('2026-H1', { paid: false }).error, 'not_marked');
  assert.equal(other.of('2026-H1').marked, true);
});
