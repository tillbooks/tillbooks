// @ts-nocheck
// Lohn L4 (US-Q04.36 to .38, US-Q02.20) in the realm every book has today: a trial payroll beside the provider's. The
// draft, its versions, the calculation, the review, and that none of it reaches the book or can be released.
// SYNTHETIC BY CONSTRUCTION: people, numbers and amounts are invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { checksumDiff, tableChecksums } from './guard-support.mjs';
import { key, MONTH, must, runBook } from './lohn-l4-run-support.mjs';

test('US-Q04.36, .38: an entry on the 16th pays 3000.00 of 6000.00, net equals gross, and the book does not change by a row', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire({ startsOn: '2026-06-16' });
  const before = tableChecksums(w.fx.db);
  const draftId = w.draft();
  const run = w.calculate(draftId);
  assert.deepEqual(w.of(run, p.id), [300000]);
  assert.equal(run.lines[0].days, '15/30');
  assert.deepEqual(run.sums, { grossMinor: 300000, deductionsMinor: 0, netToPayMinor: 300000, employerCostMinor: 0, toInsurersAndTaxMinor: 0 });
  assert.equal(run.realm, 'shadow');
  assert.equal(w.review(draftId).state, 'reviewed');
  for (const verb of ['payroll_run_release', 'payroll_run_correct']) assert.equal(w.refusal(verb, { draftId, runId: draftId, reason: 'Test' }).error, 'payroll_mode_not_inhouse');
  w.call('payroll_run_discard', { draftId, reason: 'Nur ein Versuch' });
  assert.deepEqual(checksumDiff(before, tableChecksums(w.fx.db)), [], 'a trial run writes nothing into the book');
  const db = new Database(shadowPathOf(w.path, w.fx.workspaceId), { readonly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  assert.ok(!tables.some((x) => /_runs$|_run_lines$/.test(x)), 'the shadow file has no table a release could write');
  db.close();
  assert.deepEqual(w.rows('run_drafts').map((r) => [r.version, r.step]), [[1, 'created'], [2, 'calculated'], [3, 'reviewed'], [4, 'discarded']]);
});

test('a draft is a list of versions: an edit keeps the old and the new input with who and when, and asks for a new review', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire();
  const draftId = w.draft();
  w.calculate(draftId);
  w.review(draftId);
  const entry = { employeeId: p.id, wagetypeNumber: '2000', amountMinor: 50000, label: 'Prämie' };
  const edited = w.calculate(draftId, { entries: [entry] });
  assert.equal(edited.state, 'calculated');
  assert.deepEqual(w.of(edited, p.id), [600000, 50000]);
  const { history, state } = w.read('payroll_run_get', { draftId });
  assert.equal(state, 'calculated');
  assert.deepEqual(history.map((h) => [h.step, h.inputs?.entries.length]), [['created', 0], ['calculated', 0], ['reviewed', undefined], ['calculated', 1]]);
  assert.ok(history.every((h) => h.by === 'studio' && h.at));
  // Nothing changed since: the same answer, no new version, and a review stands.
  w.review(draftId);
  const again = w.calculate(draftId);
  assert.deepEqual([again.unchanged, again.state, again.version], [true, 'reviewed', 5]);
  assert.equal(w.rows('run_drafts').length, 5);
  // A raise entered since asks for a new calculation, and that one for a new review.
  w.raise(p.id, 620000);
  assert.ok(w.codes(w.review(draftId).flags).includes('run_inputs_changed'));
  assert.equal(w.calculate(draftId).state, 'calculated');
  assert.ok(!w.codes(w.review(draftId).flags).includes('run_inputs_changed'));
});

test('one draft a month, two months and two years open at once; a discarded draft frees its month', (t) => {
  const w = runBook(t, { file: true, day: '2027-01-10' });
  w.hire();
  const december = w.draft('2026-12');
  const january = w.draft('2027-01');
  assert.notEqual(december, january);
  const twice = w.refusal('payroll_run_create', { month: '2026-12' });
  assert.deepEqual([twice.error, twice.draftId], ['run_draft_exists', december]);
  assert.equal(w.calculate(december).sums.grossMinor, 600000);
  assert.equal(w.calculate(january).sums.grossMinor, 600000);
  assert.equal(w.call('payroll_run_discard', { draftId: december, reason: ' ' }).state, 'discarded', 'no reason is ever mandatory (D204)');
  for (const verb of ['payroll_run_calculate', 'payroll_run_review', 'payroll_run_discard']) assert.equal(w.refusal(verb, { draftId: december, reason: 'x' }).error, 'run_not_draft', verb);
  assert.notEqual(w.draft('2026-12'), december);
  assert.deepEqual(w.read('list_payroll_runs', {}).runs.map((r) => [r.month, r.state]), [['2027-01', 'calculated'], ['2026-12', 'created']]);
  assert.equal(w.read('list_payroll_runs', { month: '2026-12', all: true }).runs.length, 2);
  assert.equal(w.read('list_payroll_runs', { year: 2027 }).runs.length, 1);
});

test('refusals write nothing: a bad month or kind, an unknown person or wage type, a run nobody has pay for', (t) => {
  const w = runBook(t, { file: true });
  assert.equal(w.refusal('payroll_run_create', { month: '2026-13' }).error, 'invalid_input');
  assert.equal(w.refusal('payroll_run_create', { month: MONTH, kind: 'bonus' }).error, 'invalid_kind');
  assert.match(w.refusal('payroll_run_create', { month: MONTH, kind: 'correction' }).hint, /payroll_run_correct/);
  const draftId = w.draft();
  const none = w.refusal('payroll_run_calculate', { draftId });
  assert.equal(none.error, 'no_rows');
  assert.equal(none.personPayMissing.length, 5, 'the five people of the fixture, named');
  const p1 = w.fx.people.p1;
  const line = { employeeId: p1, wagetypeNumber: '2000', amountMinor: 100 };
  for (const [entry, field] of [
    [{ ...line, employeeId: 'nobody' }, 'entries[0].employeeId'], [{ ...line, amountMinor: 0 }, 'entries[0].amountMinor'], [{ ...line, amountMinor: 1.5 }, 'entries[0].amountMinor'],
    [{ ...line, employment: 0 }, 'entries[0].employment'], [{ ...line, netMinor: 1 }, 'entries[0].netMinor'],
  ]) assert.equal(w.refusal('payroll_run_calculate', { draftId, entries: [entry] }).field, field);
  assert.equal(w.refusal('payroll_run_calculate', { draftId, entries: [{ ...line, wagetypeNumber: '9999' }] }).error, 'wagetype_unknown');
  assert.equal(w.refusal('payroll_run_calculate', { draftId, entries: [line], leaveOut: [p1] }).error, 'invalid_input');
  assert.equal(w.refusal('payroll_run_review', { draftId }).error, 'run_not_calculated');
  assert.equal(w.refusal('payroll_run_calculate', { draftId: 'none' }).error, 'not_found');
  assert.equal(w.rows('run_drafts').length, 1);
  assert.equal(w.rows('run_draft_lines').length, 0);
});

test('leaveOut keeps a person out of the run, an exit pays its days, and somebody outside the month is not in it', (t) => {
  const w = runBook(t, { file: true });
  const stays = w.hire();
  const out = w.hire();
  const leaves = w.hire({ endsOn: '2026-06-10' });
  const gone = w.hire({ endsOn: '2026-05-31' });
  const later = w.hire({ startsOn: '2026-07-01' });
  const run = w.calculate(w.draft(), { leaveOut: [out.id] });
  assert.deepEqual([stays, out, leaves, gone, later].map((p) => w.of(run, p.id)), [[600000], [], [200000], [], []]);
  assert.ok(w.codes(run.flags, leaves.id).includes('exit_without_final_run'));
  assert.ok(!w.codes(run.flags, stays.id).includes('exit_without_final_run'));
});

test('a recurring addition is paid in full, a recurring deduction is named and not taken, an hourly wage waits for its hours', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire({ startsOn: '2026-06-16' });
  const h = w.hire({ basis: 'hourly', amountMinor: 3500 });
  w.pay({ employeeId: p.id, kind: 'recurring', direction: 'addition', label: 'Zulage', wagetypeNumber: '2000', accountNumber: '5000', amountMinor: 10000, validFrom: '2026-06-16' });
  w.pay({ employeeId: p.id, kind: 'recurring', direction: 'deduction', label: 'Parkplatz', accountNumber: '5000', amountMinor: 5000, validFrom: '2026-06-16' });
  const run = w.calculate(w.draft());
  assert.deepEqual(w.of(run, p.id), [300000, 10000]);
  assert.deepEqual(w.of(run, h.id), [0]);
  assert.deepEqual(run.flags.find((f) => f.code === 'deductions_incomplete').items.map((i) => i.employeeId), [p.id]);
  assert.ok(w.codes(run.flags, h.id).includes('hours_missing'));
});

test('US-Q02.20: later changes of settings, wage types and pay never alter a stored calculation; recalculate gives the same lines', (t) => {
  const w = runBook(t, { file: true });
  const p = w.hire({ startsOn: '2026-06-16', amountMinor: 612345 });
  const draftId = w.draft();
  const first = w.calculate(draftId);
  assert.deepEqual(w.of(first, p.id), [306175]);
  w.setting('payroll.prorata_basis', 'calendar_days');
  w.setting('payroll.rounding', 'one_rappen');
  w.call('payroll_wagetype_set', { number: '1000', name: 'Umbenannt', kind: 'cash' });
  w.raise(p.id, 700000);
  const got = w.read('payroll_run_get', { draftId, recalculate: true });
  assert.equal(got.recalculated.identical, true);
  assert.deepEqual(w.of(got, p.id), [306175]);
  assert.deepEqual([got.used.prorataBasis, got.used.rounding, got.used.wagetypes], ['thirty_days', 'five_rappen', first.lines.map((l) => got.used.wagetypes.find((x) => x.number === l.wagetypeNumber)).slice(0, 1)]);
  assert.equal(got.used.wagetypes[0].version, 1);
  assert.equal(got.keptUntil, '2036-12-31');
  // A figure changed behind the verb's back is found.
  const db = new Database(shadowPathOf(w.path, w.fx.workspaceId));
  db.exec('DROP TRIGGER payroll_shadow_run_draft_lines_no_update');
  db.prepare('UPDATE payroll_shadow_run_draft_lines SET amount_minor = amount_minor + 5').run();
  db.close();
  const bent = w.read('payroll_run_get', { draftId, recalculate: true }).recalculated;
  assert.deepEqual([bent.identical, bent.differences.length, bent.differences[0].recalculated.amountMinor], [false, 1, 306175]);
});

test('US-Q04.37: the flags of a review', (t) => {
  const w = runBook(t, { file: true });
  const steady = w.hire();
  const raised = w.hire();
  const noIban = w.hire({ iban: null });
  const noPay = w.hire({ amountMinor: null });
  w.calculate(w.draft('2026-05'));
  w.raise(raised.id, 720000);
  w.raise(steady.id, 600500);
  const draftId = w.draft();
  w.calculate(draftId);
  const flags = () => w.review(draftId).flags;
  assert.deepEqual(w.codes(flags(), raised.id), [], '20 percent is not more than 20 percent');
  w.setting('payroll.review_threshold_pct', 19);
  const high = flags().filter((f) => f.code === 'net_variance_high');
  assert.deepEqual(high.map((f) => [f.employeeId, f.previousNetMinor, f.netMinor]), [[raised.id, 600000, 720000]]);
  w.setting('payroll.review_threshold_pct', 0);
  assert.equal(flags().filter((f) => f.code === 'net_variance_high').length, 2);
  assert.deepEqual(w.codes(flags(), noIban.id), ['missing_iban']);
  assert.deepEqual(w.codes(flags(), noPay.id), ['person_pay_missing']);
  assert.ok(w.codes(flags()).includes('deductions_incomplete'));
});

test('US-Q04.37 li-min-wage: off by default, warns under the value the book entered, and says when the canton has none', (t) => {
  const w = runBook(t, { file: true });
  const low = w.hire({ basis: 'hourly', amountMinor: 2000, workCanton: 'GE' });
  const fine = w.hire({ basis: 'hourly', amountMinor: 2500, workCanton: 'GE' });
  const elsewhere = w.hire({ basis: 'hourly', amountMinor: 100, workCanton: 'BE' });
  const draftId = w.draft();
  w.calculate(draftId);
  const flags = () => w.review(draftId).flags.filter((f) => f.code === 'min_wage_below' || f.code === 'statutory_value_missing');
  assert.deepEqual(flags(), []);
  w.setting('payroll.min_wage_check', 'warn');
  assert.deepEqual(flags().map((f) => [f.code, f.canton, f.year]), [['statutory_value_missing', 'GE', 2026]]);
  // TILL ships no value and takes one only for a canton of the list; the value here is invented.
  assert.equal(w.refusal('payroll_statutory_set', { key: 'min_wage.hour', year: 2026, value: '22.00', note: 'Testwert' }).field, 'canton');
  assert.equal(w.refusal('payroll_statutory_set', { key: 'min_wage.hour', canton: 'ZH', year: 2026, value: '22.00', note: 'Testwert' }).field, 'canton');
  w.call('payroll_statutory_set', { key: 'min_wage.hour', canton: 'GE', year: 2026, value: '22.00', note: 'Testwert' });
  assert.deepEqual(flags().map((f) => [f.code, f.employeeId, f.hourlyMinor, f.minimumMinor]), [['min_wage_below', low.id, 2000, 2200]]);
  assert.ok(fine.id && elsewhere.id);
  assert.ok(!JSON.stringify(w.read('payroll_year_open', { year: 2026 }) ?? {}).includes('min_wage'), 'no payroll year waits for it');
});

test('a cost centre gone since: the line is listed, counts nothing and is flagged', (t) => {
  const w = runBook(t, { file: true });
  const costCenterId = w.call('create_cost_center', { code: 'KST-777', name: 'Probe' }).costCenterId;
  const p = w.hire({ amountMinor: null });
  w.basis(p.id, 600000, '2026-01-01', { costCenterId });
  w.call('delete_cost_center', { costCenterId });
  const run = w.calculate(w.draft());
  assert.deepEqual(w.of(run, p.id), [0]);
  assert.equal(run.lines[0].referenceMissing, true);
  assert.ok(w.codes(run.flags).includes('reference_missing'));
});

test('rows: the same key writes once, another body with it is refused, and no row is ever changed or deleted', (t) => {
  const w = runBook(t, { file: true });
  w.hire();
  const idempotencyKey = key();
  const a = w.call('payroll_run_create', { month: MONTH, idempotencyKey });
  assert.deepEqual(w.call('payroll_run_create', { month: MONTH, idempotencyKey }), a);
  assert.equal(w.raw('payroll_run_create', { month: '2026-05', idempotencyKey }).body.ok, false);
  const calc = { draftId: a.draftId, idempotencyKey: key() };
  assert.deepEqual(w.call('payroll_run_calculate', calc), w.call('payroll_run_calculate', calc));
  assert.equal(w.rows('run_drafts').length, 2);
  assert.equal(w.rows('run_draft_lines').length, 1);
  // Append-only by trigger, as every table of the shadow file.
  const db = new Database(shadowPathOf(w.path, w.fx.workspaceId));
  for (const table of ['run_drafts', 'run_draft_lines']) {
    assert.throws(() => db.prepare(`UPDATE payroll_shadow_${table} SET id = 'x'`).run(), /append-only|immutable/i, table);
    assert.throws(() => db.prepare(`DELETE FROM payroll_shadow_${table}`).run(), /append-only|immutable/i, table);
  }
  db.close();
});

test('without hr.sensitive a clerk begins, lists and discards a draft and sees no amount; an agent changes nothing', (t) => {
  const w = runBook(t, { file: true });
  w.hire();
  const draftId = w.draft();
  w.calculate(draftId);
  const agent = { ...w.fx.deps, actor: 'agent' };
  for (const [verb, input] of [
    ['payroll_run_create', { month: '2026-05' }], ['payroll_run_calculate', { draftId }], ['payroll_run_review', { draftId }], ['payroll_run_discard', { draftId, reason: 'x' }],
    ['payroll_run_release', { draftId }], ['payroll_run_correct', { runId: draftId, reason: 'x' }], ['payroll_ytd_import', { year: 2026 }],
  ]) assert.equal(getAction(verb).run(agent, { workspaceId: w.fx.workspaceId, idempotencyKey: key(), ...input }).error, 'person_only', verb);
  assert.equal(w.rows('run_drafts').length, 2);
  w.withoutSensitive();
  const listed = w.read('list_payroll_runs', {});
  assert.deepEqual([listed.sensitiveRestricted, listed.runs[0].sums], [true, null]);
  assert.ok(!JSON.stringify(listed).includes('600000'));
  for (const [verb, input] of [['payroll_run_calculate', { draftId }], ['payroll_run_review', { draftId }], ['payroll_run_get', { draftId }], ['list_payroll_ytd', {}]]) {
    const res = w.refusal(verb, input);
    assert.deepEqual([res.error, res.capability], ['permission_denied', 'hr.sensitive'], verb);
    assert.ok(!JSON.stringify(res).includes('600000'));
  }
  w.call('payroll_run_discard', { draftId, reason: 'Doppelt' });
  w.draft();
});

test('a line is taken for whoever was employed up to the month; one of a person who was not after all is said', (t) => {
  const w = runBook(t, { file: true });
  const [p, gone, later] = [w.hire(), w.hire({ endsOn: '2026-05-31' }), w.hire({ startsOn: '2026-07-01' })];
  const draftId = w.draft();
  const line = (employeeId) => ({ employeeId, wagetypeNumber: '2000', amountMinor: 50000, label: 'Prämie' });
  const r = w.refusal('payroll_run_calculate', { draftId, entries: [line(p.id), line(later.id)] });
  assert.deepEqual([r.error, r.field], ['invalid_input', 'entries[1].employeeId']);
  assert.match(r.reason, /not employed up to the month/);
  // Whoever left is paid what is still owed, also in a later month.
  const stays = w.hire();
  assert.deepEqual(w.of(w.calculate(draftId, { entries: [line(p.id), line(stays.id), line(gone.id)] }), gone.id), [50000]);
  // The first day was entered wrong: they begin in July. The line is in no wage, and the answer says so instead of dropping it.
  must(w.fx, 'hr_employee_upsert', { employee: { id: stays.id, startsOn: '2026-07-01', employmentChange: 'corrected' }, idempotencyKey: key() });
  const after = w.calculate(draftId);
  assert.deepEqual(w.of(after, stays.id), []);
  assert.deepEqual(after.flags.find((f) => f.code === 'entry_not_employed'), { code: 'entry_not_employed', employeeId: stays.id, name: after.flags.find((f) => f.code === 'entry_not_employed').name, number: '2000', amountMinor: 50000 });
  // The whole list, the old line in it, can still be sent; and without it the flag goes.
  assert.ok(w.codes(w.calculate(draftId, { entries: [line(stays.id), line(p.id), line(p.id)] }).flags).includes('entry_not_employed'));
  assert.ok(!w.codes(w.calculate(draftId, { entries: [line(p.id)] }).flags).includes('entry_not_employed'));
});
