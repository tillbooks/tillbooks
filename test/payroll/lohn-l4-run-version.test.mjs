// @ts-nocheck
// Lohn L4, after the critic of the run page (23.12.2026): nobody releases figures they never saw, nobody's line is
// dropped because somebody else wrote from an older reading, and a closed run says what it was released without.
// SYNTHETIC BY CONSTRUCTION: people, numbers and amounts are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { key, MONTH, must, runBook } from './lohn-l4-run-support.mjs';

const live = (t, more = {}) => runBook(t, { live: true, ...more });
const line = (employeeId, amountMinor, more = {}) => ({ employeeId, wagetypeNumber: '2000', amountMinor, ...more });
const audited = (w, entityId) => w.fx.db.prepare("SELECT entity_kind, action, actor FROM audit_log WHERE entity_id = ? AND entity_kind LIKE 'payroll_run%' ORDER BY rowid").all(entityId).map((r) => ({ ...r }));

test('a release names the version it decided on: after somebody else changed the draft it is refused and writes nothing', (t) => {
  const w = live(t);
  const p = w.hire();
  const draftId = w.draft();
  const seen = w.calculate(draftId);
  const theirs = w.calculate(draftId, { entries: [line(p.id, 900000)] });
  const before = w.rows('run_drafts').length;
  for (const verb of ['payroll_run_review', 'payroll_run_calculate', 'payroll_run_discard', 'payroll_run_release']) {
    const refused = w.refusal(verb, { draftId, expectedVersion: seen.version });
    assert.deepEqual([refused.error, refused.version, refused.state], ['run_changed', theirs.version, 'calculated'], verb);
  }
  assert.equal(w.rows('run_drafts').length, before, 'nothing was written');
  // Reviewed by one, calculated and reviewed again by another: the first review's version releases nothing.
  const mine = w.call('payroll_run_review', { draftId, expectedVersion: theirs.version });
  w.calculate(draftId, { entries: [] });
  w.review(draftId);
  assert.equal(w.refusal('payroll_run_release', { draftId, expectedVersion: mine.version }).error, 'run_changed');
  assert.equal(w.refusal('payroll_run_release', { draftId, expectedVersion: mine.version, preview: true }).error, 'run_changed');
  assert.equal(w.rows('runs').length, 0);
  const now = w.read('payroll_run_get', { draftId });
  assert.equal(w.call('payroll_run_release', { draftId, expectedVersion: now.version }).sums.grossMinor, 600000);
});

test('a line written from an older reading does not drop the line somebody else added since', (t) => {
  const w = live(t);
  const [p, q] = [w.hire(), w.hire()];
  const draftId = w.draft();
  const { version } = w.calculate(draftId);
  w.calculate(draftId, { entries: [line(q.id, 50000)] });
  assert.equal(w.refusal('payroll_run_calculate', { draftId, expectedVersion: version, entries: [line(p.id, 10000)] }).error, 'run_changed');
  assert.equal(w.refusal('payroll_run_calculate', { draftId, expectedVersion: version, leaveOut: [p.id] }).error, 'run_changed');
  assert.deepEqual(w.of(w.read('payroll_run_get', { draftId }), q.id), [600000, 50000]);
});

test('the version is optional for a caller that acts on the newest, and a whole number where it is given', (t) => {
  const w = live(t);
  w.hire();
  const draftId = w.draft();
  w.calculate(draftId);
  w.review(draftId);
  assert.equal(w.refusal('payroll_run_release', { draftId, expectedVersion: 1.5 }).field, 'expectedVersion');
  const idempotencyKey = 'same-key';
  const { version } = w.read('payroll_run_get', { draftId });
  const { runId } = w.call('payroll_run_release', { draftId, expectedVersion: version, idempotencyKey });
  assert.equal(w.call('payroll_run_release', { draftId, expectedVersion: version, idempotencyKey }).runId, runId, 'the same call again answers the same');
});

test('a held line opens no door for a new one: neither for somebody not here yet nor on a retired wage type', (t) => {
  const w = live(t);
  const [p, gone] = [w.hire(), w.hire()];
  const draftId = w.draft();
  w.calculate(draftId, { entries: [line(gone.id, 10000), line(p.id, 20000, { wagetypeNumber: '2300' })] });
  must(w.fx, 'hr_employee_upsert', { employee: { id: gone.id, startsOn: '2026-07-01', employmentChange: 'corrected' }, idempotencyKey: key() });
  w.call('payroll_wagetype_retire', { number: '2300', reason: 'Nicht mehr gebraucht' });
  const held = [line(gone.id, 10000), line(p.id, 20000, { wagetypeNumber: '2300' })];
  // Both stand as they are while something else is added.
  assert.equal(w.calculate(draftId, { entries: [...held, line(p.id, 30000)] }).sums.grossMinor, 650000);
  for (const extra of [line(gone.id, 777700), line(gone.id, 10000)]) {
    assert.match(w.refusal('payroll_run_calculate', { draftId, entries: [...held, extra] }).reason, /not employed up to the month/);
  }
  assert.equal(w.refusal('payroll_run_calculate', { draftId, entries: [...held, line(p.id, 20000, { wagetypeNumber: '2300' })] }).error, 'wagetype_retired');
  assert.equal(w.calculate(draftId, { entries: [line(p.id, 30000)] }).sums.grossMinor, 630000, 'each can be taken out');
});

test('a closed run says what it was released without, from its own record and not from today', (t) => {
  const w = live(t);
  w.hire();
  const without = w.hire({ amountMinor: null });
  const { runId } = w.release();
  const flags = () => w.read('payroll_run_get', { runId }).flags;
  const then = flags();
  assert.deepEqual([then[0].code, w.codes(then, without.id)], ['deductions_incomplete', ['person_pay_missing']]);
  w.pay({ employeeId: without.id, kind: 'basis', basis: 'monthly', amountMinor: 500000, validFrom: '2026-01-01' });
  assert.deepEqual(flags(), then, 'a wage entered later changes nothing about that release');
});

test('a corrected month answers the lines that hold now beside its own', (t) => {
  const w = live(t);
  const p = w.hire();
  const { runId } = w.release();
  assert.equal(w.read('payroll_run_get', { runId }).standing, undefined);
  w.payOut(MONTH, [{ employeeId: p.id, netMinor: 600000 }], '2026-07-20');
  w.raise(p.id, 650000);
  const { draftId } = w.call('payroll_run_correct', { runId });
  assert.equal(w.read('payroll_run_get', { runId }).standing, undefined, 'an open correction holds nothing yet');
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  const got = w.read('payroll_run_get', { runId });
  assert.deepEqual(got.lines.map((l) => l.amountMinor), [600000], 'the released run itself never changes');
  assert.deepEqual([got.standing.lines.map((l) => l.amountMinor), got.standing.sums.grossMinor], [[650000], 650000]);
});

test('every step of a run is in the audit log with who did it, with no reason typed', (t) => {
  const w = live(t);
  w.hire();
  const { draftId, runId } = w.release();
  assert.deepEqual(audited(w, draftId).map((r) => r.action), ['created', 'calculated', 'reviewed']);
  assert.deepEqual(audited(w, runId).map((r) => [r.entity_kind, r.action]), [['payroll_run', 'released']]);
  const again = w.draft(MONTH, { reopenRunId: runId });
  w.call('payroll_run_discard', { draftId: again });
  assert.deepEqual(audited(w, again).map((r) => r.action), ['reopened', 'discarded']);
  for (const r of [...audited(w, draftId), ...audited(w, runId), ...audited(w, again)]) assert.ok(typeof r.actor === 'string' && r.actor !== '');
});

test('a line the draft holds is kept as it stands only when nothing of it was changed', (t) => {
  const w = live(t);
  const p = w.hire();
  const draftId = w.draft();
  const held = { ...line(p.id, 10000), employment: 1, label: 'Einsatz' };
  w.calculate(draftId, { entries: [held] });
  for (const change of [{ amountMinor: 20000 }, { label: 'Pikett' }, { employment: 2 }]) {
    w.calculate(draftId, { entries: [{ ...held, ...change }] });
    const { inputs } = w.read('payroll_run_get', { draftId }).history.at(-1);
    assert.deepEqual(inputs.entries.map(({ amountMinor, label, employment }) => ({ amountMinor, label, employment })), [{ amountMinor: 10000, label: 'Einsatz', employment: 1, ...change }]);
    w.calculate(draftId, { entries: [held] });
  }
});
