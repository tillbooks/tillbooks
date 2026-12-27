// @ts-nocheck
// Lohn L4, R-L88: a month that is taken back takes its corrections with it. Whatever order pay, correct, reverse, reopen
// and release come in, the runs that stand for a month add up to the wage of that month. SYNTHETIC BY CONSTRUCTION.

import test from 'node:test';
import assert from 'node:assert/strict';

import { key, MONTH, must, runBook } from './lohn-l4-run-support.mjs';

const live = (t) => runBook(t, { live: true });
const reverse = (w, payment) => must(w.fx, 'reverse_entry', { entryId: payment.entryId, idempotencyKey: key() });
const listed = (w, all = false) => w.read('list_payroll_runs', { month: MONTH, ...(all ? { all: true } : {}) }).runs.filter((r) => r.runId !== undefined).map((r) => [r.kind, r.state, r.sums.grossMinor]);
/** What the month holds: the sum of the runs the list shows as standing. */
const total = (w) => listed(w).reduce((n, [, , gross]) => n + gross, 0);
const correct = (w, runId, more = {}) => {
  const c = w.call('payroll_run_correct', { runId, reason: 'Lohn falsch erfasst', ...more });
  w.review(c.draftId);
  return { draftId: c.draftId, ...w.call('payroll_run_release', { draftId: c.draftId }) };
};

test('paid, corrected, the payment reversed, the month taken back: the new run replaces the run and its corrections', (t) => {
  const w = live(t);
  const p = w.hire({ amountMinor: 500000 });
  const first = w.release();
  const payment = w.payOut(MONTH, [{ employeeId: p.id, netMinor: 500000 }], '2026-07-15');
  w.raise(p.id, 550000);
  // The correction also brings a one-off line: it must not get lost when the month is taken back.
  const c = correct(w, first.runId, { entries: [{ employeeId: p.id, wagetypeNumber: '2000', amountMinor: 7000 }] });
  assert.equal(total(w), 557000);
  assert.equal(w.refusal('payroll_run_create', { month: MONTH, reopenRunId: first.runId, reason: 'x' }).error, 'run_already_paid');
  reverse(w, payment);
  const back = w.call('payroll_run_create', { month: MONTH, reopenRunId: first.runId, reason: 'Zahlung zurück' });
  assert.deepEqual([back.reopens, back.reopensCorrections], [first.runId, [c.runId]]);
  assert.deepEqual(w.of(w.calculate(back.draftId), p.id), [550000, 7000]);
  assert.equal(total(w), 557000, 'until the release the run and its correction stand');
  w.review(back.draftId);
  const second = w.call('payroll_run_release', { draftId: back.draftId });
  assert.deepEqual(listed(w), [['regular', 'released', 557000]]);
  assert.deepEqual(listed(w, true).map((r) => r[1]).sort(), ['released', 'replaced', 'replaced']);
  assert.equal(w.read('payroll_run_get', { runId: c.runId }).state, 'replaced');
  assert.equal(w.rows('runs').length, 3, 'nothing is deleted');

  // The old run and its correction are past: neither is corrected or taken back again.
  assert.deepEqual([w.refusal('payroll_run_correct', { runId: first.runId, reason: 'x' })].map((r) => [r.error, r.by]), [['run_replaced', second.runId]]);
  assert.equal(w.refusal('payroll_run_create', { month: MONTH, reopenRunId: first.runId, reason: 'x' }).error, 'invalid_input');

  // The new run is paid and corrected like any other: minus old is its own line, not the corrected one of before.
  w.payOut(MONTH, [{ employeeId: p.id, netMinor: 557000 }], '2026-07-15');
  w.raise(p.id, 560000);
  assert.deepEqual(w.call('payroll_run_correct', { runId: second.runId, reason: 'Doch 5600' }).lines.map((l) => l.amountMinor), [-550000, 560000]);
});

test('an open correction and a taken-back month exclude each other, both ways round', (t) => {
  const w = live(t);
  const p = w.hire({ amountMinor: 500000 });
  const { runId } = w.release();
  let payment = w.payOut(MONTH, [{ employeeId: p.id, netMinor: 500000 }], '2026-07-15');
  w.raise(p.id, 550000);
  const c = w.call('payroll_run_correct', { runId, reason: 'Falsch' });
  reverse(w, payment);
  const stuck = w.refusal('payroll_run_create', { month: MONTH, reopenRunId: runId, reason: 'x' });
  assert.deepEqual([stuck.error, stuck.draftId], ['run_draft_exists', c.draftId]);
  w.call('payroll_run_discard', { draftId: c.draftId, reason: 'Monat wird neu gerechnet' });
  const draftId = w.draft(MONTH, { reopenRunId: runId, reason: 'Neu' });
  w.calculate(draftId);
  w.review(draftId);
  // Paid again meanwhile: the month is not corrected while a draft waits to take it back, and that draft is not released.
  payment = w.payOut(MONTH, [{ employeeId: p.id, netMinor: 500000 }], '2026-07-15');
  const other = w.refusal('payroll_run_correct', { runId, reason: 'x' });
  assert.deepEqual([other.error, other.draftId], ['run_draft_exists', draftId]);
  assert.equal(w.refusal('payroll_run_release', { draftId }).error, 'run_already_paid');
  assert.equal(total(w), 500000);
  reverse(w, payment);
  w.call('payroll_run_release', { draftId });
  assert.deepEqual(listed(w), [['regular', 'released', 550000]]);
});

test('a correction whose run was replaced is never released, however it got there', (t) => {
  const w = live(t);
  const p = w.hire({ amountMinor: 500000 });
  const { runId } = w.release();
  const payment = w.payOut(MONTH, [{ employeeId: p.id, netMinor: 500000 }], '2026-07-15');
  w.raise(p.id, 550000);
  const c = w.call('payroll_run_correct', { runId, reason: 'Falsch' });
  w.review(c.draftId);
  reverse(w, payment);
  // A row no verb writes any more (an older build let it through): the run is replaced while its correction is open.
  const row = w.rows('runs')[0];
  const names = Object.keys(row);
  w.fx.db.prepare(`INSERT INTO payroll_runs (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => ({ ...row, id: 'payroll_run_probe', draft_id: 'psh_draft_probe', replaces_run_id: runId })[n]));
  const refused = w.refusal('payroll_run_release', { draftId: c.draftId });
  assert.deepEqual([refused.error, refused.runId, refused.by], ['run_replaced', runId, 'payroll_run_probe']);
});

test('somebody only a correction brought into the month and who was paid keeps the month from being taken back', (t) => {
  const w = live(t);
  const p = w.hire({ amountMinor: 500000 });
  const q = w.hire({ amountMinor: 300000 });
  const { runId } = w.release(MONTH, { leaveOut: [q.id] });
  const payment = w.payOut(MONTH, [{ employeeId: p.id, netMinor: 500000 }], '2026-07-15');
  correct(w, runId, { leaveOut: [] });
  assert.equal(total(w), 800000);
  must(w.fx, 'payroll_net_pay', { runMonth: MONTH, bankAccountId: w.fx.bankAccountId, lines: [{ employeeId: q.id, netMinor: 300000 }], executionDate: '2026-07-16', overrideReason: 'Nachzahlung', supplementary: true, confirm: true, idempotencyKey: key() });
  reverse(w, payment);
  assert.equal(w.refusal('payroll_run_create', { month: MONTH, reopenRunId: runId, reason: 'x' }).error, 'run_already_paid');
});

test('the runs that stand add up to the month in any order of raise, correct, pay, reverse and take back', (t) => {
  const w = live(t);
  const p = w.hire({ amountMinor: 500000 });
  let wage = 500000;
  let base = w.release().runId;
  let payment;
  let seed = 7;
  const pick = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const seen = new Set();
  for (let i = 0; i < 40; i += 1) {
    const op = ['pay', 'reverse', 'correct', 'back', 'discarded correction'][pick(5)];
    if (op === 'pay' && payment === undefined) payment = w.payOut(MONTH, [{ employeeId: p.id, netMinor: wage }], '2026-07-15');
    else if (op === 'reverse' && payment !== undefined) { reverse(w, payment); payment = undefined; }
    else if (op === 'correct' && payment !== undefined) { w.raise(p.id, (wage += 1000)); correct(w, base); }
    else if (op === 'discarded correction' && payment !== undefined) { w.raise(p.id, wage + 500); const c = w.call('payroll_run_correct', { runId: base, reason: 'x' }); w.call('payroll_run_discard', { draftId: c.draftId, reason: 'x' }); w.raise(p.id, wage); }
    else if (op === 'back' && payment === undefined) {
      w.raise(p.id, (wage += 1000));
      const draftId = w.draft(MONTH, { reopenRunId: base, reason: 'x' });
      w.calculate(draftId);
      w.review(draftId);
      base = w.call('payroll_run_release', { draftId }).runId;
    } else continue;
    seen.add(op);
    assert.equal(total(w), wage, `step ${i}: ${op} ${JSON.stringify(listed(w))}`);
  }
  assert.equal(seen.size, 5, 'every step happened');
});
