// @ts-nocheck
// Lohn L5, paper 5 slice B: the choices a payroll year is settled with. One row for the year, written by its first release;
// every run and correction of the year reads the newest row; a person changes it for the whole year by a call of its own.
// SYNTHETIC BY CONSTRUCTION: people, birth dates and wages are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { fixtureDb } from '../support/access-fixture.mjs';
import { getAction } from '../../dist/api/registry.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { YEAR_CHOICES } from '../../dist/core/payroll/inhouse/schema.js';
import { checksumDiff, tableChecksums } from './guard-support.mjs';
import { key, runBook } from './lohn-l4-run-support.mjs';

const ADULT = '1990-04-11';
const DEFAULTS = {
  alvCeilingMethod: 'cumulative', smallWageRule: 'agreed_year', smallWageCatchup: 'month_crossed', catchupShortfall: 'claim',
  householdEmployer: 'off', cultureEmployer: 'off', refundOrder: 'newest_first', fundChangeInMonth: 'ask',
  bvgPartMonth: 'on_the_15th', bvgWageChange: 'from_change', bvgOwnCredits: 'off',
};
const live = (t, day = '2027-12-20') => {
  const w = runBook(t, { day, live: true });
  const choices = (year = 2027) => w.read('payroll_year_choices_get', { year });
  const alv = (answer, id) => answer.lines.find((l) => l.employeeId === id && l.code === 'alv' && l.origin === 'deduction')?.baseMinor;
  return { ...w, choices, alv };
};

test('every choice is a setting with the same values and default, for a person only', () => {
  for (const [column, values] of Object.entries(YEAR_CHOICES)) {
    const def = SETTINGS.find((s) => s.key === `payroll.${column}`);
    assert.deepEqual([def.schema.values, def.humanOnly], [values, true], column);
    assert.equal(def.default, values[0], column);
  }
});

test('the first release fixes the year; a setting changed after it counts from the next year on', (t) => {
  const w = live(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 2000000, birthDate: ADULT });
  w.setting('payroll.alv_ceiling_method', 'monthly');
  assert.deepEqual([w.choices().fixed, w.choices().choices, w.choices().history], [false, { ...DEFAULTS, alvCeilingMethod: 'monthly' }, []]);
  const january = w.release('2027-01');
  assert.equal(w.rows('year_choices').length, 1);
  w.setting('payroll.alv_ceiling_method', 'cumulative');
  w.setting('payroll.refund_order', 'oldest_first');
  const now = w.choices();
  assert.deepEqual([now.fixed, now.choices.alvCeilingMethod, now.history.map((h) => [h.origin, h.runId])], [true, 'monthly', [['first_release', january.runId]]]);
  assert.deepEqual(now.settingsDiffer, [{ field: 'alvCeilingMethod', year: 'monthly', setting: 'cumulative' }, { field: 'refundOrder', year: 'newest_first', setting: 'oldest_first' }]);
  assert.equal(w.choices(2028).choices.alvCeilingMethod, 'cumulative');
  const february = w.release('2027-02');
  assert.equal(w.rows('year_choices').length, 1, 'only the first release writes it');
  assert.equal(w.alv(w.read('payroll_run_get', { runId: february.runId }), p.id), 1235000, '148’200 / 360 x 30 a month');
  assert.equal(w.read('payroll_run_get', { runId: february.runId }).used.contributions.alvMethod, 'monthly');
});

test('a person changes the running year: only what is named changes, the row before stays, the next run computes with it', (t) => {
  const w = live(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  w.release('2027-01');
  const before = tableChecksums(w.fx.db);
  const change = { year: 2027, alvCeilingMethod: 'monthly', reason: 'Wie bei der alten Lohnbuchhaltung' };
  assert.deepEqual([w.call('payroll_year_choices_set', { ...change, preview: true }).preview, checksumDiff(before, tableChecksums(w.fx.db))], [true, []]);
  const idempotencyKey = key();
  const done = w.call('payroll_year_choices_set', { ...change, idempotencyKey });
  assert.deepEqual([done.changed, done.choices], [[{ field: 'alvCeilingMethod', from: 'cumulative', to: 'monthly' }], { ...DEFAULTS, alvCeilingMethod: 'monthly' }]);
  assert.deepEqual(w.call('payroll_year_choices_set', { ...change, idempotencyKey }), done);
  assert.equal(w.call('payroll_year_choices_set', change).unchanged, true);
  assert.equal(w.rows('year_choices').length, 2);
  const moved = checksumDiff(before, tableChecksums(w.fx.db));
  for (const table of ['payroll_runs', 'payroll_run_lines', 'journal_entry', 'workspace_setting']) assert.ok(!moved.includes(table), `${table} did not move`);
  const [first, second] = w.choices().history;
  assert.deepEqual([first.origin, second.origin, second.reason, second.changed], ['first_release', 'person', change.reason, done.changed]);
  // 20'000.00 in February: 12'350.00 a month, where the year so far would have room for 19'700.00.
  const draftId = w.draft('2027-02');
  assert.equal(w.alv(w.calculate(draftId, { entries: [{ employeeId: p.id, wagetypeNumber: '2000', amountMinor: 1500000 }] }), p.id), 1235000);
  for (const verb of ['UPDATE payroll_year_choices SET year = 1', 'DELETE FROM payroll_year_choices']) assert.throws(() => fixtureDb(w.fx.store).prepare(verb).run(), /append-only/);
});

test('a run calculated with another answer than the year has now is not released', (t) => {
  const w = live(t);
  w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  // Before the year is fixed the settings decide, so a setting changed after the review counts too.
  const draftId = w.draft('2027-01');
  w.calculate(draftId);
  w.review(draftId);
  w.setting('payroll.small_wage_rule', 'when_crossed');
  assert.deepEqual([w.refusal('payroll_run_release', { draftId }).error, w.rows('year_choices').length], ['year_choices_changed', 0]);
  w.calculate(draftId);
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  assert.equal(w.choices().choices.smallWageRule, 'when_crossed');
  const next = w.draft('2027-02');
  w.calculate(next);
  w.review(next);
  w.call('payroll_year_choices_set', { year: 2027, smallWageRule: 'agreed_year' });
  assert.equal(w.refusal('payroll_run_release', { draftId: next }).error, 'year_choices_changed');
});

test('a correction computes with the answer of the year, whatever the run it corrects used', (t) => {
  const w = live(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const { runId } = w.release('2027-01');
  w.setting('payroll.pay_net', 'on');
  w.payOut('2027-01', [{ employeeId: p.id, netMinor: 468000 }], '2027-12-21');
  w.call('payroll_year_choices_set', { year: 2027, alvCeilingMethod: 'monthly' });
  w.raise(p.id, 510000);
  const { draftId } = w.call('payroll_run_correct', { runId });
  assert.equal(w.read('payroll_run_get', { draftId }).used.contributions.alvMethod, 'monthly');
});

test('refusals: a year nobody released yet, a trial payroll, a value or a field that is none, an agent, another company', (t) => {
  const w = live(t);
  w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const open = w.refusal('payroll_year_choices_set', { year: 2027, refundOrder: 'oldest_first' });
  assert.deepEqual([open.error, open.settings], ['year_choices_open', ['payroll.refund_order']]);
  w.release('2027-01');
  for (const [input, field] of [[{ year: 2027, refundOrder: 'random' }, 'refundOrder'], [{ year: 2027 }, 'year'], [{ year: 1, refundOrder: 'oldest_first' }, 'year']]) {
    const refused = w.refusal('payroll_year_choices_set', input);
    assert.deepEqual([refused.error, refused.field], ['invalid_input', field]);
  }
  assert.equal(getAction('payroll_year_choices_set').run({ ...w.fx.deps, actor: 'agent' }, { workspaceId: w.fx.workspaceId, year: 2027, refundOrder: 'oldest_first', idempotencyKey: key() }).error, 'person_only');
  const trial = runBook(t, { day: '2027-12-20' });
  assert.equal(trial.refusal('payroll_year_choices_set', { year: 2027, refundOrder: 'oldest_first' }).error, 'payroll_mode_not_inhouse');
  trial.setting('payroll.refund_order', 'oldest_first');
  assert.deepEqual([trial.read('payroll_year_choices_get', { year: 2027 }).fixed, trial.read('payroll_year_choices_get', { year: 2027 }).choices.refundOrder], [false, 'oldest_first']);
  // Another company's newer row is not this one's answer.
  const db = fixtureDb(w.fx.store);
  const columns = db.prepare('PRAGMA table_info(workspace)').all().map((c) => c.name);
  db.prepare(`INSERT INTO workspace (${columns.join(', ')}) SELECT ${columns.map((c) => (c === 'id' ? "'ws_other'" : c)).join(', ')} FROM workspace WHERE id = ?`).run(w.fx.workspaceId);
  const row = db.prepare('SELECT * FROM payroll_year_choices').get();
  const other = { ...row, id: 'pay_choice_other', workspace_id: 'ws_other', refund_order: 'oldest_first', origin: 'person', run_id: null };
  db.prepare(`INSERT INTO payroll_year_choices (${Object.keys(other).join(', ')}) VALUES (${Object.keys(other).map(() => '?').join(', ')})`).run(...Object.values(other));
  assert.deepEqual([w.choices().choices.refundOrder, w.choices().history.length], ['newest_first', 1]);
});
