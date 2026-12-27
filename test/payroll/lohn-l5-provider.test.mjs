// @ts-nocheck
// Lohn L5, US-Q05.9: a payroll that starts within the year, from the months of the program before it. Every figure is worked
// out here by hand (AHV/IV/EO 5.3 % and ALV 1.1 % each side; ALV ceiling 148'200 a year, 12'350 a month; 2'500 a year for a
// small wage; 1'400 a month after the reference age). SYNTHETIC BY CONSTRUCTION: people, dates, funds and wages are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { key, must, runBook } from './lohn-l4-run-support.mjs';

const ADULT = '1990-04-11';
const HEAD = 'employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base';
const upTo = (n, from = 1) => Array.from({ length: n - from + 1 }, (_x, i) => from + i);
const chf = (minor) => (minor / 100).toFixed(2);

const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-12-20', live: true, ...opts });
  const month = (m, more = {}) => { const draftId = w.draft(m); return { draftId, ...w.calculate(draftId, more) }; };
  const finish = (draftId) => { w.review(draftId); return w.call('payroll_run_release', { draftId }); };
  const run = (m, more = {}) => { const r = month(m, more); finish(r.draftId); return r; };
  /** [month, base, amount] of a contribution, one side. */
  const own = (answer, id, code, side = 'deduction') => answer.lines.filter((l) => l.employeeId === id && l.origin === side && (l.code === code || l.code.startsWith(`${code}:`))).map((l) => [Number((l.from ?? `${answer.month}-01`).slice(5, 7)), l.baseMinor, l.amountMinor]);
  const problem = (answer, code, id) => answer.flags.find((f) => f.code === code && f.employeeId === id);
  /** Rows of a person: {month: [ahv wage, ahv charged, alv wage, alv charged]}, in Rappen. */
  const rowsOf = (id, months) => Object.entries(months).map(([m, [a, ac, l, lc]]) => [id, `2027-${m.padStart(2, '0')}`, chf(a), '0.00', chf(a), chf(ac), chf(l), chf(lc)].join(';'));
  const file = (rows, more = {}) => ({ year: 2027, throughMonth: '2027-06', contentBase64: Buffer.from([HEAD, ...rows].join('\n')).toString('base64'), employmentsConfirmed: true, confirm: true, ...more });
  const bring = (rows, more = {}) => w.call('payroll_ytd_import', file(rows, more));
  return { ...w, month, finish, run, own, problem, rowsOf, file, bring };
};
const flat = (months, ...values) => Object.fromEntries(months.map((m) => [m, values]));

test('the runs go on from the months of the provider: under the ceiling, over it, and a large January', (t) => {
  const w = book(t);
  const [low, high, large] = [1000000, 1500000, 500000].map((amountMinor) => w.hire({ startsOn: '2026-01-01', amountMinor, birthDate: ADULT }));
  w.bring([
    ...w.rowsOf(low.id, flat(upTo(6), 1000000, 1000000, 1000000, 1000000)),
    ...w.rowsOf(high.id, flat(upTo(6), 1500000, 1500000, 1500000, 1235000)),
    // 50'000.00 in January, then 10'000.00: every month up to its share of the ceiling, more than the month paid.
    ...w.rowsOf(large.id, { 1: [5000000, 5000000, 5000000, 1235000], ...flat(upTo(6, 2), 1000000, 1000000, 1000000, 1235000) }),
  ]);
  const july = w.run('2027-07');
  assert.deepEqual([w.own(july, low.id, 'ahv'), w.own(july, low.id, 'alv')], [[[7, 1000000, -53000]], [[7, 1000000, -11000]]]);
  assert.deepEqual([w.own(july, high.id, 'ahv'), w.own(july, high.id, 'alv')], [[[7, 1500000, -79500]], [[7, 1235000, -13585]]]);
  // 105'000.00 up to July, the ceiling 86'450.00, charged 74'100.00.
  assert.deepEqual([w.own(july, large.id, 'ahv'), w.own(july, large.id, 'alv')], [[[7, 500000, -26500]], [[7, 1235000, -13585]]]);
  // The next month reads the import again and the released July: nothing of the first half year comes back.
  assert.deepEqual(w.own(w.run('2027-08'), low.id, 'ahv'), [[8, 1000000, -53000]]);
});

test('ALV the provider took by the year before the ceiling was reached is evened out by the first run', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 1000000, birthDate: ADULT });
  // The provider took ALV on January's whole 30'000.00; the ceiling up to June is 74'100.00.
  w.bring(w.rowsOf(p.id, { 1: [3000000, 3000000, 3000000, 3000000], ...flat(upTo(6, 2), 1000000, 1000000, 1000000, 1000000) }));
  // Up to July 90'000.00 wage, 86'450.00 ceiling, 80'000.00 charged: 6'450.00 is owed for July.
  const july = w.run('2027-07');
  assert.equal(w.own(july, p.id, 'alv').reduce((n, l) => n + l[1], 0), 645000);
  assert.equal(w.own(july, p.id, 'alv').reduce((n, l) => n + l[2], 0), -7095);
});

test('a small wage: who had asked goes on paying, who had not gets it back, and the question is not skipped', (t) => {
  const w = book(t);
  const [yes, no] = [1, 2].map(() => w.hire({ startsOn: '2026-01-01', amountMinor: 20000, birthDate: ADULT }));
  w.contract = w.call('payroll_insurer_set', { record: 'contract', kind: 'fak', name: 'FAK Muster', validFrom: '2026-01-01' }).contractId;
  w.call('payroll_insurer_set', { record: 'rates', contractId: w.contract, year: 2027, rates: [{ part: 'fak', employerPct: '1.5' }] });
  const rows = [yes, no].flatMap((p) => w.rowsOf(p.id, flat(upTo(6), 20000, 20000, 20000, 20000)));
  const seen = w.call('payroll_ytd_import', { ...w.file(rows), confirm: false });
  assert.deepEqual(seen.askedMissing.map((p) => p.employeeId), [yes.id, no.id]);
  const refused = w.refusal('payroll_ytd_import', w.file(rows, { asked: { [yes.id]: true } }));
  assert.deepEqual([refused.error, refused.people.map((p) => p.employeeId)], ['ytd_asked_missing', [no.id]]);
  assert.equal(w.refusal('payroll_ytd_import', w.file(rows, { asked: { [yes.id]: 'ja' } })).field, `asked.${yes.id}`);
  w.bring(rows, { asked: { [yes.id]: true, [no.id]: false } });
  const july = w.run('2027-07');
  // 200.00 a month, 2'400.00 a year: under the limit.
  assert.deepEqual([w.own(july, yes.id, 'ahv'), w.own(july, yes.id, 'fak', 'employer')], [[[7, 20000, -1060]], [[7, 20000, 300]]]);
  assert.deepEqual([w.own(july, no.id, 'ahv'), w.own(july, no.id, 'alv')].map((l) => [l.length, l.reduce((n, x) => n + x[1], 0), l.reduce((n, x) => n + x[2], 0)]), [[6, -120000, 6360], [6, -120000, 1320]]);
  assert.equal(w.own(july, no.id, 'fak', 'employer').reduce((n, x) => n + x[2], 0), -1800);
  // A statement in the book ends what the import said.
  w.pay({ employeeId: yes.id, kind: 'small_wage', value: true, declaredOn: '2027-08-02' });
  assert.deepEqual(w.own(w.run('2027-08'), yes.id, 'ahv'), [[8, 20000, -1060]]);
});

test('after the reference age: the allowance of the months at the provider counts, and an ALV wage has to say why', (t) => {
  const w = book(t);
  // Born in May 1962, a man: 65 in May 2027.
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 200000, birthDate: '1962-05-14', sex: 'm' });
  const months = { ...flat(upTo(5), 200000, 200000, 200000, 200000), 6: [200000, 60000, 200000, 0] };
  const bad = w.refusal('payroll_ytd_import', w.file(w.rowsOf(p.id, months)));
  assert.deepEqual([bad.error, bad.problems.map((x) => [x.line, x.column])], ['ytd_rows_invalid', [[7, 'alv_gross']]]);
  w.bring(w.rowsOf(p.id, { ...months, 6: [200000, 60000, 0, 0] }));
  const july = w.run('2027-07');
  assert.deepEqual([w.own(july, p.id, 'ahv'), w.own(july, p.id, 'alv')], [[[7, 60000, -3180]], []]);
});

test('a month without a row is asked for, 0.00 answers it, and nobody is asked for months outside their employment', (t) => {
  const w = book(t);
  const [p, late] = [w.hire({ startsOn: '2026-01-01', amountMinor: 500000, birthDate: ADULT }), w.hire({ startsOn: '2027-04-01', amountMinor: 500000, birthDate: ADULT })];
  const five = [500000, 500000, 500000, 500000];
  const without = { ...flat(upTo(6), ...five) };
  delete without[4];
  const done = w.bring([...w.rowsOf(p.id, without), ...w.rowsOf(late.id, flat(upTo(6, 4), ...five))]);
  // Whoever is in no row of the file at all is named too: here the two people every test book begins with.
  const named = done.warnings.find((x) => x.code === 'ytd_missing').people;
  assert.deepEqual([named.filter((x) => [p.id, late.id].includes(x.employeeId)).map((x) => [x.employeeId, x.months]), named.length > 1], [[[p.id, ['2027-04']]], true]);
  const july = w.month('2027-07');
  assert.deepEqual([w.problem(july, 'ytd_missing', p.id)?.months, w.problem(july, 'ytd_missing', late.id), w.own(july, late.id, 'ahv')], [['2027-04'], undefined, [[7, 500000, -26500]]]);
  w.bring([...w.rowsOf(p.id, { ...without, 4: [0, 0, 0, 0] }), ...w.rowsOf(late.id, { ...flat(upTo(3), 0, 0, 0, 0), ...flat(upTo(6, 4), ...five) })], { replaces: done.importId });
  const again = w.calculate(july.draftId);
  assert.deepEqual([w.own(again, p.id, 'ahv'), w.own(again, late.id, 'ahv')], [[[7, 500000, -26500]], [[7, 500000, -26500]]]);
});

test('a month paid by both counts twice for nobody: the run stops, and somebody paid by the provider can be left out of it', (t) => {
  const w = book(t);
  const [p, q] = [1, 2].map(() => w.hire({ startsOn: '2026-01-01', amountMinor: 500000, birthDate: ADULT }));
  const five = [500000, 500000, 500000, 500000];
  w.bring([...w.rowsOf(p.id, flat(upTo(6), ...five)), ...w.rowsOf(q.id, flat(upTo(5), ...five))]);
  const june = w.month('2027-06');
  assert.deepEqual([w.problem(june, 'ytd_overlaps_run', p.id)?.months, w.problem(june, 'ytd_overlaps_run', p.id)?.blocksRelease, w.own(june, q.id, 'ahv')], [['2027-06'], true, [[6, 500000, -26500]]]);
  const out = w.calculate(june.draftId, { leaveOut: [p.id] });
  assert.equal(w.problem(out, 'year_not_settled', p.id), undefined, 'their June is the one of the provider');
  w.finish(june.draftId);
  assert.deepEqual(w.own(w.month('2027-07'), p.id, 'ahv'), [[7, 500000, -26500]]);
});

test('an import that is corrected moves the months after it, and an exit at the provider is settled by the first run', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 500000, birthDate: ADULT });
  const gone = w.hire({ startsOn: '2026-01-01', endsOn: '2027-03-31', amountMinor: 500000, birthDate: ADULT });
  const five = [500000, 500000, 500000, 500000];
  // The provider forgot the contributions of March for the one who left: 5'000.00.
  const theirs = w.rowsOf(gone.id, { ...flat(upTo(2), ...five), 3: [500000, 0, 500000, 0] });
  const first = w.bring([...w.rowsOf(p.id, flat(upTo(6), ...five)), ...theirs]);
  const july = w.run('2027-07');
  assert.deepEqual([w.own(july, gone.id, 'ahv'), july.flags.find((f) => f.code === 'earlier_months_settled') === undefined], [[[3, 500000, -26500]], false]);
  // The file was wrong: 600.00 more was paid and charged in May.
  w.bring([...w.rowsOf(p.id, { ...flat(upTo(6), ...five), 5: [560000, 500000, 560000, 500000] }), ...theirs], { replaces: first.importId });
  assert.deepEqual(w.own(w.month('2027-08'), p.id, 'ahv').sort((a, b) => a[0] - b[0]), [[5, 60000, -3180], [8, 500000, -26500]]);
});

test('the file: how a month is written, two rows for one, more charged than paid, a month outside, and the employments', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 500000, birthDate: ADULT });
  const line = (m, more = '5000.00;5000.00;5000.00;5000.00') => `${p.id};${m};5000.00;400.00;${more}`;
  const seen = w.call('payroll_ytd_import', { ...w.file([line('2027-01'), line('02.2027'), line('3'), line('30.04.2027'), line('2027-05-31'), line('06')]), confirm: false });
  assert.deepEqual([seen.people[0].months.map((m) => m.month), seen.people[0].grossMinor, seen.people[0].deductionsMinor], [upTo(6).map((m) => `2027-0${m}`), 3000000, 240000]);
  assert.deepEqual(seen.employments.map((e) => e.employments), [[{ startsOn: '2026-01-01', endsOn: null }]]);
  assert.equal(seen.warnings.flatMap((x) => x.people).some((x) => x.employeeId === p.id), false);
  const bad = w.refusal('payroll_ytd_import', w.file([line('1'), line('01.2027'), line('2', '5000.00;5000.01;5000.00;5000.00'), line('7'), line('2026-03'), line('März'), line('4', '5000.00;5000.00;;5000.00')]));
  assert.deepEqual([bad.error, bad.problems.map((x) => [x.line, x.column ?? null])], ['ytd_rows_invalid', [[3, null], [5, 'month'], [6, 'month'], [7, 'month'], [8, 'alv_gross']]]);
  const over = w.refusal('payroll_ytd_import', w.file([line('1'), line('2', '5000.00;5000.01;5000.00;5000.00'), line('3')]));
  assert.deepEqual(over.problems.map((x) => [x.line, x.column, x.month]), [[3, 'ahv_base', '2027-02']]);
  assert.equal(w.refusal('payroll_ytd_import', { ...w.file([]), contentBase64: Buffer.from(`employee_id;month;gross;deductions;ahv_gross;ahv_base\n${p.id};1;1;0;1;1\n`).toString('base64') }).error, 'unmapped_column');
  const asked = w.refusal('payroll_ytd_import', w.file([line('1')], { employmentsConfirmed: undefined }));
  assert.deepEqual([asked.error, asked.employments[0].employeeId], ['employments_unconfirmed', p.id]);
  const { importId } = w.bring([line('1')]);
  assert.deepEqual(w.read('list_payroll_ytd', { importId }).imports[0].people[0].months, [{ month: '2027-01', grossMinor: 500000, deductionsMinor: 40000, ahvBaseMinor: 500000, alvBaseMinor: 500000, ahvGrossMinor: 500000, alvGrossMinor: 500000 }]);
});

// --- the third look of the critic: who owes nothing, and the edges of each question ---------------------------------------------

const FIVE = [500000, 500000, 500000, 500000];
const fund = (w) => {
  const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind: 'fak', name: 'FAK Muster', validFrom: '2026-01-01' });
  w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates: [{ part: 'fak', employerPct: '1.5' }] });
};
const named = (answer, code, id) => (answer.warnings ?? []).some((x) => x.code === code && x.people.some((p) => p.employeeId === id));

test('too young for the AHV: the wage at the provider owes nothing, and what was taken by mistake goes back with its fund', (t) => {
  const w = book(t);
  fund(w);
  // Liable from 1 January after the 17th birthday: 2028 for the first, 2027 for the last.
  const [right, wrong, first] = ['2010-01-01', '2010-12-31', '2009-12-31'].map((birthDate) => w.hire({ startsOn: '2026-01-01', amountMinor: 80000, birthDate }));
  const seen = w.bring([...w.rowsOf(right.id, flat(upTo(6), 80000, 0, 80000, 0)), ...w.rowsOf(wrong.id, flat(upTo(6), 80000, 80000, 80000, 80000)), ...w.rowsOf(first.id, flat(upTo(6), 80000, 80000, 80000, 80000))]);
  assert.deepEqual(seen.askedMissing, []);
  const july = w.run('2027-07');
  const total = (id, code, side) => w.own(july, id, code, side).reduce(([b, a], l) => [b + l[1], a + l[2]], [0, 0]);
  assert.deepEqual([total(right.id, 'ahv'), total(right.id, 'alv'), total(right.id, 'fak', 'employer')], [[0, 0], [0, 0], [0, 0]]);
  // 800.00 x 5.3 % = 42.40, x 1.1 % = 8.80, x 1.5 % = 12.00, six times.
  assert.deepEqual([total(wrong.id, 'ahv'), total(wrong.id, 'alv'), total(wrong.id, 'fak', 'employer')], [[-480000, 25440], [-480000, 5280], [-480000, -7200]]);
  assert.deepEqual([w.own(july, first.id, 'ahv'), w.own(july, first.id, 'alv')], [[[7, 80000, -4240]], [[7, 80000, -880]]]);
});

test('too young for the AHV: a month at both and sums of the year stop the run too, before and after a release', (t) => {
  const young = (w) => w.hire({ startsOn: '2026-01-01', amountMinor: 80000, birthDate: '2012-03-14' });
  const charged = (months) => flat(months, 80000, 80000, 80000, 80000);
  const w = book(t);
  const p = young(w);
  const both = w.bring(w.rowsOf(p.id, charged(upTo(6))));
  const june = w.month('2027-06');
  assert.deepEqual([w.problem(june, 'ytd_overlaps_run', p.id)?.months, w.problem(june, 'ytd_overlaps_run', p.id)?.blocksRelease, w.own(june, p.id, 'ahv')], [['2027-06'], true, []]);
  // Without the row of June the five months come back once, and the next run takes none of it again: 5 x 42.40.
  w.bring(w.rowsOf(p.id, charged(upTo(5))), { replaces: both.importId, throughMonth: '2027-05' });
  const again = w.calculate(june.draftId);
  w.finish(june.draftId);
  assert.equal(w.own({ month: '2027-06', ...again }, p.id, 'ahv').reduce((n, l) => n + l[2], 0), 21200);
  assert.deepEqual(w.own(w.run('2027-07'), p.id, 'ahv'), []);

  const v = book(t);
  const [after, sums, free] = [young(v), young(v), young(v)];
  v.run('2027-06', { leaveOut: [sums.id] });
  // The wage of the third counts twice too, though nobody charged it.
  v.bring([...v.rowsOf(after.id, charged(upTo(6))), ...v.rowsOf(free.id, flat(upTo(6), 80000, 0, 80000, 0))]);
  v.call('payroll_ytd_import', { year: 2027, throughMonth: '2027-06', contentBase64: Buffer.from(`employee_id;gross;ahv_base;deductions\n${sums.id};4800.00;4800.00;0.00`).toString('base64'), confirm: true });
  const july = v.month('2027-07');
  assert.deepEqual([v.problem(july, 'ytd_overlaps_run', free.id)?.months, v.problem(july, 'ytd_missing', sums.id)], [['2027-06'], undefined]);
  assert.deepEqual([v.problem(july, 'ytd_overlaps_run', after.id)?.months, v.problem(july, 'ytd_overlaps_run', after.id)?.blocksRelease, v.problem(july, 'ytd_needs_months', sums.id)?.blocksRelease], [['2027-06'], true, true]);
});

test('a waiver in the book answers the question the import would ask', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 300000, birthDate: '1960-05-14', sex: 'm' });
  const rows = w.rowsOf(p.id, flat(upTo(6), 300000, 300000, 0, 0));
  assert.equal(named(w.call('payroll_ytd_import', { ...w.file(rows), confirm: false }), 'ytd_waiver_missing', p.id), true);
  w.pay({ employeeId: p.id, kind: 'ahv_waiver' });
  assert.equal(named(w.bring(rows), 'ytd_waiver_missing', p.id), false);
  assert.deepEqual(w.own(w.run('2027-07'), p.id, 'ahv'), [[7, 300000, -15900]]);
});

test('after the reference age: the part earned after it, an unknown sex, a birth date put right, and a waiver nobody entered', (t) => {
  const w = book(t);
  const man = (amountMinor, birthDate = '1960-05-14') => w.hire({ startsOn: '2026-01-01', amountMinor, birthDate, sex: 'm' });
  const line = (p, m, [a, ac, l, lc, after]) => `${p.id};${m};${chf(a)};0.00;${chf(a)};${chf(ac)};${chf(l)};${chf(lc)};${after === undefined ? '' : chf(after)}`;
  const file = (rows, more = {}) => w.file([], { contentBase64: Buffer.from([`${HEAD};ahv_gross_after`, ...rows].join('\n')).toString('base64'), ...more });
  const [part, waived, plain, moved] = [man(100000, '1962-05-14'), man(300000), man(300000), man(200000, '1970-05-14')];
  // June: 3'000.00, of it 1'000.00 for June and 2'000.00 for work before the reference age: 2'000.00 owed, the 1'000.00 is under the allowance.
  const zero = (p) => upTo(5).map((m) => line(p, m, [0, 0, 0, 0]));
  assert.deepEqual(w.refusal('payroll_ytd_import', file([line(part, 6, [300000, 200000, 200001, 200000, 100000])])).problems.map((x) => x.column), ['alv_gross']);
  assert.deepEqual(w.refusal('payroll_ytd_import', file([line(part, 6, [300000, 200000, 0, 0, 300001])])).problems.map((x) => x.column), ['ahv_gross_after']);
  const done = w.call('payroll_ytd_import', file([
    ...zero(part), line(part, 6, [300000, 200000, 200000, 200000, 100000]),
    ...upTo(6).map((m) => line(waived, m, [300000, 300000, 0, 0])),
    ...upTo(6).map((m) => line(plain, m, [300000, 160000, 0, 0])),
    ...zero(moved), line(moved, 6, [200000, 200000, 200000, 200000]),
  ], { asked: { [part.id]: true, [moved.id]: true } }));
  assert.deepEqual([waived, plain, part].map((p) => named(done, 'ytd_waiver_missing', p.id)), [true, false, false]);
  // The birth date was wrong: past the reference age already, so June owes 600.00 and no ALV.
  must(w.fx, 'payroll_profile_set', { employeeId: moved.id, profile: { residenceCanton: 'BE', workCanton: 'BE', personnelNumber: moved.personnelNumber, birthDate: '1960-05-14', sex: 'm' }, idempotencyKey: key() });
  const july = w.month('2027-07');
  assert.equal(july.flags.some((f) => f.blocksRelease && [part.id, moved.id, plain.id].includes(f.employeeId)), false);
  // 65 in May: 1'000.00 + 1'000.00 after it, 2 x 1'400.00 of allowance: nothing for July.
  assert.deepEqual([w.own(july, part.id, 'ahv'), w.own(july, part.id, 'alv')], [[], []]);
  // 2'000.00 + 2'000.00 less 9'800.00: nothing is owed at all.
  assert.deepEqual([w.own(july, moved.id, 'ahv'), w.own(july, moved.id, 'alv')], [[[6, -200000, 10600]], [[6, -200000, 2200]]]);
  assert.deepEqual(w.own(july, plain.id, 'ahv'), [[7, 160000, -8480]]);
  const v = book(t);
  // Without the sex the reference age is one of two months: only a month after both is certain.
  const someone = v.hire({ startsOn: '2026-01-01', amountMinor: 200000, birthDate: '1962-05-14' });
  assert.equal(v.call('payroll_ytd_import', v.file(v.rowsOf(someone.id, flat([4], 200000, 200000, 200000, 200000)), { asked: { [someone.id]: true } })).ok, true);
});

test('the small-wage question: exactly at the limit, one contribution alone, months that took nothing, and the choice changed since', (t) => {
  const w = book(t);
  const [at, over, alvOnly, sinceApril] = [1, 2, 3, 4].map(() => w.hire({ startsOn: '2026-01-01', amountMinor: 20000, birthDate: ADULT }));
  const half = { ...flat(upTo(3), 20000, 0, 20000, 0), ...flat(upTo(6, 4), 20000, 20000, 20000, 20000) };
  const rows = [
    ...w.rowsOf(at.id, flat([1], 250000, 250000, 250000, 250000)), ...w.rowsOf(over.id, flat([1], 250005, 250005, 250005, 250005)),
    ...w.rowsOf(alvOnly.id, flat([1], 20000, 0, 20000, 20000)), ...w.rowsOf(sinceApril.id, half),
  ];
  assert.deepEqual(w.refusal('payroll_ytd_import', w.file(rows)).people.map((p) => p.employeeId).sort(), [at.id, alvOnly.id, sinceApril.id].sort());
  assert.equal(w.refusal('payroll_ytd_import', w.file(w.rowsOf(over.id, half), { asked: { [at.id]: true } })).field, `asked.${at.id}`, 'nobody of this file');
  const sums = { year: 2027, throughMonth: '2027-06', contentBase64: Buffer.from(`employee_id;gross;ahv_base;deductions\n${at.id};1;1;0\n`).toString('base64') };
  assert.equal(w.refusal('payroll_ytd_import', { ...sums, asked: { [at.id]: true } }).field, `asked.${at.id}`, 'nothing to ask of sums');
  // Culture has no limit, so nobody is asked; back to the limit of everybody, the run asks.
  w.setting('payroll.culture_employer', 'on');
  w.bring(w.rowsOf(at.id, { ...flat([1], 250000, 250000, 250000, 250000), ...flat(upTo(6, 2), 0, 0, 0, 0) }));
  w.setting('payroll.culture_employer', 'off');
  assert.equal(w.problem(w.month('2027-07'), 'ytd_asked_missing', at.id)?.blocksRelease, true);

  const v = book(t);
  const p = v.hire({ startsOn: '2026-01-01', amountMinor: 20000, birthDate: ADULT });
  // They had asked in April: January to March stay free, July pays; a row of 0.00 for July itself changes nothing.
  v.bring(v.rowsOf(p.id, { ...half, 7: [0, 0, 0, 0] }), { throughMonth: '2027-07', asked: { [p.id]: true } });
  assert.deepEqual(v.own(v.run('2027-07'), p.id, 'ahv'), [[7, 20000, -1060]]);
  // From August on they no longer ask.
  v.pay({ employeeId: p.id, kind: 'small_wage', value: false, declaredOn: '2027-08-02', lastPaidMonth: '2027-07' });
  assert.deepEqual(v.own(v.month('2027-08'), p.id, 'ahv'), []);
});

test('a month at both: named at the import by its row, stopped in every later run, and nobody left out is called unsettled', (t) => {
  const w = book(t);
  const [p, gone, young] = [w.hire({ startsOn: '2026-01-01', amountMinor: 500000, birthDate: ADULT }), w.hire({ startsOn: '2026-01-01', endsOn: '2027-06-30', amountMinor: 500000, birthDate: ADULT }), w.hire({ startsOn: '2026-01-01', amountMinor: 80000 })];
  // The young one was paid 800.00 that is no AHV wage: a gross alone is a month at the provider too.
  const young5 = [`${young.id};5;800.00;0.00;0.00;0.00;0.00;0.00`];
  const rows = (fifth) => [...w.rowsOf(p.id, { ...flat(upTo(4), ...FIVE), 5: fifth }), ...w.rowsOf(gone.id, flat(upTo(6), ...FIVE)), ...young5];
  const first = w.bring(rows([0, 0, 0, 0]));
  assert.equal(first.warnings.some((x) => x.code === 'ytd_overlaps_run'), false);
  const may = w.month('2027-05', { leaveOut: [gone.id] });
  assert.deepEqual([w.problem(may, 'ytd_overlaps_run', p.id), w.problem(may, 'ytd_overlaps_run', young.id) === undefined], [undefined, false], 'a row of 0.00 is no month at the provider');
  w.finish(may.draftId);
  const zeros = w.call('payroll_ytd_import', { ...w.file(rows([0, 0, 0, 0]), { replaces: first.importId }), confirm: false });
  assert.deepEqual(zeros.warnings.find((x) => x.code === 'ytd_overlaps_run').runs.map((r) => r.employeeIds), [[young.id]]);
  const second = w.bring(rows(FIVE), { replaces: first.importId });
  assert.deepEqual(second.warnings.find((x) => x.code === 'ytd_overlaps_run').runs.map((r) => [r.month, [...r.employeeIds].sort()]), [['2027-05', [p.id, young.id].sort()]]);
  assert.equal(second.warnings.find((x) => x.code === 'ytd_missing').people.some((x) => x.months.includes('2027-05')), false, 'May has a run');
  const june = w.month('2027-06', { leaveOut: [gone.id] });
  assert.deepEqual([w.problem(june, 'ytd_overlaps_run', p.id)?.months, w.problem(june, 'ytd_overlaps_run', p.id)?.blocksRelease], [['2027-05'], true]);
  assert.equal(w.problem(june, 'year_not_settled', gone.id), undefined, 'their last month is the one of the provider');
});

test('who is named without a row, what an open question shows, days that do not exist, and the warning on sums', (t) => {
  const w = book(t);
  const [p, minor, archived, waiting] = [ADULT, undefined, ADULT, ADULT].map((birthDate) => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, ...(birthDate === undefined ? {} : { birthDate }) }));
  must(w.fx, 'hr_employee_archive', { employeeId: archived.id, idempotencyKey: key() });
  must(w.fx, 'hr_employee_upsert', { employee: { id: waiting.id, startsOn: '2027-01-15' }, idempotencyKey: key() });
  const seen = w.call('payroll_ytd_import', { ...w.file([...w.rowsOf(waiting.id, flat(upTo(6), ...FIVE))]), confirm: false });
  assert.deepEqual([p, minor, archived, waiting].map((x) => named(seen, 'ytd_missing', x.id)), [true, false, false, false]);
  assert.deepEqual(seen.employments, [{ employeeId: waiting.id, name: seen.people[0].name, question: 'earlier_employment', known: [{ startsOn: '2027-01-01', endsOn: null }], waiting: [{ startsOn: '2027-01-15', endsOn: null }] }]);
  const day = (m) => w.refusal('payroll_ytd_import', w.file([`${p.id};${m};1;0;1;1;1;1`])).problems[0];
  for (const m of ['32.01.2027', '2027-02-31', '01.27', '2027/01', '13']) assert.match(day(m).reason, /written like 2027-03, 03\.2027 or 3/, m);
  const sums = (throughMonth, line = '100;100;0;100') => ({ year: 2027, throughMonth, contentBase64: Buffer.from(`employee_id;gross;ahv_base;deductions;ahv_gross\n${p.id};${line}\n`).toString('base64') });
  const warned = (m) => (w.call('payroll_ytd_import', sums(m)).warnings ?? []).map((x) => x.code);
  assert.deepEqual([warned('2027-11'), warned('2027-12')], [['ytd_needs_months'], []]);
  assert.deepEqual(w.refusal('payroll_ytd_import', sums('2027-06', '100;100;0;99')).problems.map((x) => x.column), ['ahv_gross']);
});

test('the rounding of the book changed in the middle of the year: what the provider took stays the same amount', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 13333, birthDate: ADULT });
  w.bring(w.rowsOf(p.id, flat(upTo(6), 13333, 13333, 13333, 13333)), { asked: { [p.id]: false } });
  w.run('2027-07');
  w.setting('payroll.rounding', 'one_rappen');
  assert.deepEqual(w.month('2027-08').lines.filter((l) => l.employeeId === p.id && ['deduction', 'employer'].includes(l.origin)), []);
});
