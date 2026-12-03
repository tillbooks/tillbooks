// @ts-nocheck
/**
 * D234 W2, A12 US-A12.18 (rows cyc-resume-choice, life-pause-until) and US-A12.19 (row run-skip): a resume chooses
 * whether the missed periods bill, a Serie paused until a day resumes by itself, and one period is skipped with a
 * reason. Every skipped period settles once, as `skipped`, in the tick; nothing is drafted for it. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, setSetting, serie, tick, runs, settled, invoiceCount, scheduleRow } from './w2-support.mjs';

function pausedFourMonths(seed) {
  const w = world(seed);
  const s = serie(w, { anchorDate: '2026-07-01' });
  tick(w, '2026-07-16'); // July billed
  assert.equal(call(on(w, '2026-07-20'), 'pause_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id }).ok, true);
  return { w, s };
}

test('four missed months with skip settle four skipped rows and draft nothing', () => {
  const { w, s } = pausedFourMonths('rm1');
  const res = call(on(w, '2026-11-10'), 'resume_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, missed: 'skip', reason: 'Kunde war in der Sommerpause' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.missed.count, 4);
  assert.deepEqual(res.missed.periods, ['2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01']);
  tick(w, '2026-11-10');
  assert.equal(invoiceCount(w), 1, 'only July');
  const skipped = runs(w, s.id).filter((r) => r.outcome === 'skipped');
  assert.equal(skipped.length, 4);
  assert.equal(JSON.parse(skipped[0].note).reason, 'Kunde war in der Sommerpause');
  // December bills as usual; the skipped months never come back.
  tick(w, '2026-12-01');
  tick(w, '2026-12-01');
  assert.equal(invoiceCount(w), 2);
  assert.equal(scheduleRow(w, s.id).occurrences_done, 6, 'skipped periods count as settled');
  // The resume differed from the setting (bill), so it is audited.
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'recurring_resume_missed_override'").get(w.workspaceId).n, 1);
});

test('with bill (the default) the four missed months become four drafts', () => {
  const { w, s } = pausedFourMonths('rm2');
  const res = call(on(w, '2026-11-10'), 'resume_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(res.missed.choice, 'bill');
  tick(w, '2026-11-10');
  assert.equal(invoiceCount(w), 5);
  assert.equal(settled(w, s.id).length, 5);
});

test('a choice differing from the setting needs a reason; the setting skip needs none', () => {
  const { w, s } = pausedFourMonths('rm3');
  const refused = call(on(w, '2026-11-10'), 'resume_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, missed: 'skip' });
  assert.equal(refused.error, 'invalid_input');
  assert.equal(refused.field, 'reason');
  assert.equal(scheduleRow(w, s.id).status, 'paused', 'nothing written');
  setSetting(w, 'recurring.resume_missed', 'skip');
  const res = call(on(w, '2026-11-10'), 'resume_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(res.missed.choice, 'skip');
  tick(w, '2026-11-10');
  assert.equal(invoiceCount(w), 1);
});

test('resumeOn resumes on its day by itself, with the workspace choice; a past day refuses', () => {
  const w = world('rm4');
  const s = serie(w, { anchorDate: '2026-07-01' });
  tick(w, '2026-07-16');
  const past = call(on(w, '2026-07-20'), 'pause_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, resumeOn: '2026-07-19' });
  assert.equal(past.error, 'invalid_input');
  assert.equal(past.field, 'resumeOn');
  const paused = call(on(w, '2026-07-20'), 'pause_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, resumeOn: '2026-10-01' });
  assert.equal(paused.schedule.resumeOn, '2026-10-01');
  setSetting(w, 'recurring.resume_missed', 'skip');
  tick(w, '2026-09-15');
  assert.equal(scheduleRow(w, s.id).status, 'paused', 'not yet');
  tick(w, '2026-10-01');
  assert.equal(scheduleRow(w, s.id).status, 'active');
  assert.equal(scheduleRow(w, s.id).resume_on, null);
  // August, September and October fell due while paused: skipped by the workspace choice.
  assert.deepEqual(runs(w, s.id).filter((r) => r.outcome === 'skipped').map((r) => r.period_key), ['2026-08-01', '2026-09-01', '2026-10-01']);
  assert.equal(invoiceCount(w), 1);
});

test('skip one period: a skipped August drafts nothing, the counter and the end treat it as settled', () => {
  const w = world('sk1');
  const s = serie(w, { anchorDate: '2026-07-01', maxOccurrences: 3 });
  tick(w, '2026-07-16');
  const input = { workspaceId: w.workspaceId, scheduleId: s.id, period: '2026-08-01', reason: 'Betriebsferien', idempotencyKey: 'sk1-a' };
  const res = call(w.deps, 'skip_recurring_period', input);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(call(w.deps, 'skip_recurring_period', input), res, 'a replay answers the same');
  tick(w, '2026-09-16');
  tick(w, '2026-09-16');
  assert.deepEqual(settled(w, s.id).map((r) => [r.period_key, r.outcome]), [
    ['2026-07-01', 'drafted'],
    ['2026-08-01', 'skipped'],
    ['2026-09-01', 'drafted'],
  ]);
  assert.equal(invoiceCount(w), 2);
  assert.equal(scheduleRow(w, s.id).status, 'ended', 'three occurrences, the skip among them');
  assert.equal(scheduleRow(w, s.id).skip_requests, null, 'the request is consumed as it settles');
  assert.equal(w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'recurring_period_skipped'").get(w.workspaceId).n, 1);
});

test('skip refusals: no reason, a settled period, a period off the series, an ended Serie', () => {
  const w = world('sk2');
  const s = serie(w, { anchorDate: '2026-07-01', endDate: '2026-12-31' });
  tick(w, '2026-07-16');
  const skip = (period, reason, key) => call(w.deps, 'skip_recurring_period', { workspaceId: w.workspaceId, scheduleId: s.id, period, reason, idempotencyKey: key });
  assert.equal(skip('2026-08-01', '', 'k1').field, 'reason');
  const settledOne = skip('2026-07-01', 'zu spät', 'k2');
  assert.equal(settledOne.error, 'invalid_state');
  assert.equal(settledOne.reason, 'period_settled');
  assert.equal(skip('2026-08-15', 'falsch', 'k3').field, 'period');
  assert.equal(skip('2027-01-01', 'nach dem Ende', 'k4').field, 'period');
  assert.equal(skip('2026-06-01', 'vor dem Anker', 'k5').field, 'period');
  assert.equal(skip('2026-09-01', 'Ferien', 'k6').ok, true);
  assert.equal(skip('2026-09-01', 'nochmals', 'k7').reason, 'skip_requested');
  call(w.deps, 'end_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id });
  assert.equal(skip('2026-10-01', 'Ende', 'k8').error, 'schedule_ended');
});
