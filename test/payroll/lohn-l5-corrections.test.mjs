// @ts-nocheck
// Lohn L5, the edges of the yearly settlement: corrections and runs taken up again, people nobody can place, payments of an
// earlier work year with their fund, and what moves a year after it was released. Every figure is worked out here by hand
// (AHV/IV/EO 5.3 % and ALV 1.1 % each side). SYNTHETIC BY CONSTRUCTION: people, dates, funds and wages are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { key, must, runBook } from './lohn-l4-run-support.mjs';

const ADULT = '1990-04-11';
const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-12-20', live: true, ...opts });
  const month = (m, more = {}, create = {}) => { const draftId = w.draft(m, create); return { draftId, ...w.calculate(draftId, more) }; };
  const finish = (draftId) => { w.review(draftId); return w.call('payroll_run_release', { draftId }); };
  const release = (m, more = {}, create = {}) => { const run = month(m, more, create); return { ...run, ...finish(run.draftId) }; };
  /** What a person's lines come to: [code or wage type, side, month when not the run's own, base, amount]. */
  const lines = (answer, id) => answer.lines.filter((l) => l.employeeId === id).map((l) => [l.code ?? l.wagetypeNumber, l.origin, l.from?.slice(0, 7) ?? null, l.baseMinor ?? null, l.amountMinor]);
  const own = (answer, id, code = 'ahv') => answer.lines.filter((l) => l.employeeId === id && l.origin === 'deduction' && l.code === code).map((l) => [l.from?.slice(0, 7) ?? answer.month, l.baseMinor, l.amountMinor]);
  const fund = (answer, id) => answer.lines.filter((l) => l.employeeId === id && String(l.code).startsWith('fak')).map((l) => [l.pct, l.amountMinor]);
  const flag = (answer, code, id) => answer.flags.find((f) => f.code === code && (id === undefined || f.employeeId === id));
  const dates = (id, employee) => must(w.fx, 'hr_employee_upsert', { employee: { id, ...employee }, idempotencyKey: key() });
  const bonus = (employeeId, amountMinor, more = {}) => ({ employeeId, employment: 1, wagetypeNumber: '2000', amountMinor, ...more });
  const correct = (runId, more = {}) => { const { draftId } = w.call('payroll_run_correct', { runId, reason: 'Korrektur im Test', ...more }); return { draftId, ...w.read('payroll_run_get', { draftId }) }; };
  const paid = (m, ...people) => w.payOut(m, people.map((p) => ({ employeeId: p.id, netMinor: 100000 })), w.fx.clock.now().slice(0, 10));
  const contract = (name, rates, more = {}) => {
    const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind: 'fak', name, validFrom: '2026-01-01', ...more });
    for (const year of [2026, 2027]) w.call('payroll_insurer_set', { record: 'rates', contractId, year, rates });
    return contractId;
  };
  return { ...w, month, finish, release, lines, own, fund, flag, dates, bonus, correct, paid, contract };
};
const late = (workFrom, workTo = workFrom) => ({ workFrom, workTo, workYear: { requestedOn: '2027-01-15', beforeInsuredEvent: true, contributionsMinor: 20000, officeReference: 'Verfügung 7' } });

// --- who nobody can place ---------------------------------------------------------------------------------------------------

test('somebody archived without a last day keeps the month they were paid for, in a correction and in a run taken up again', (t) => {
  const w = book(t);
  const [gone, other] = [1, 2].map(() => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT }));
  const { runId } = w.release('2027-01');
  must(w.fx, 'hr_employee_archive', { employeeId: gone.id, idempotencyKey: key() });
  const again = w.month('2027-01', {}, { reopenRunId: runId });
  assert.equal(w.flag(again, 'archived_without_exit', gone.id)?.blocksRelease, true);
  w.call('payroll_run_discard', { draftId: again.draftId, reason: 'Nur geschaut' });
  w.paid('2027-01', other);
  w.raise(other.id, 520000);
  const fix = w.correct(runId);
  assert.equal(w.flag(fix, 'archived_without_exit', gone.id)?.blocksRelease, true);
  // Left out, nothing of them moves, and they are named.
  const out = w.calculate(fix.draftId, { leaveOut: [gone.id] });
  assert.deepEqual([w.lines(out, gone.id), w.flag(out, 'year_not_settled', gone.id) === undefined, w.own(out, other.id)], [[], false, [['2027-01', 20000, -1060]]]);
  w.finish(fix.draftId);
  // With the exit entered, the correction has nothing to say about them.
  w.dates(gone.id, { endsOn: '2027-01-31' });
  assert.equal(w.call('payroll_run_correct', { runId, reason: 'Noch einmal geschaut' }).unchanged, true);
});

test('left out of a correction, a person keeps the month as it stands, with a question or without; the next one holds them again', (t) => {
  const w = book(t);
  const [open, clear, other] = [1, 2, 3].map(() => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT }));
  const { runId } = w.release('2027-01');
  w.paid('2027-01', other);
  w.dates(open.id, { startsOn: '2027-01-15' });
  for (const p of [clear, other]) w.raise(p.id, 520000);
  const fix = w.correct(runId);
  assert.equal(w.flag(fix, 'earlier_employment', open.id)?.blocksRelease, true);
  const out = w.calculate(fix.draftId, { leaveOut: [open.id, clear.id] });
  assert.deepEqual([w.lines(out, open.id), w.lines(out, clear.id), out.flags.filter((f) => f.code === 'year_not_settled').map((f) => f.employeeId)], [[], [], [open.id]]);
  assert.deepEqual([w.own(out, other.id), out.sums.grossMinor], [[['2027-01', 20000, -1060]], 20000]);
  assert.equal(w.finish(fix.draftId).ok, true);
  assert.deepEqual(w.own(w.correct(runId), clear.id), [['2027-01', 20000, -1060]]);
});

test('whoever a correction left out has their wage in the months after it: next month, after the exit, next January', (t) => {
  const kept = (month, day, endsOn) => {
    const w = book(t, { day });
    const [p, other] = [1, 2].map(() => w.hire({ startsOn: `${month}-01`, amountMinor: 500000, birthDate: ADULT }));
    const { runId } = w.release(month);
    must(w.fx, 'hr_employee_archive', { employeeId: p.id, idempotencyKey: key() });
    w.paid(month, other);
    w.raise(other.id, 520000);
    const fix = w.correct(runId, { leaveOut: [p.id] });
    w.finish(fix.draftId);
    // A second correction leaves them out as well: they stand two versions back.
    w.raise(other.id, 530000);
    w.finish(w.correct(runId, { leaveOut: [p.id] }).draftId);
    w.dates(p.id, { endsOn });
    return [w, p, runId];
  };
  const [w, p, runId] = kept('2027-01', '2027-12-20', '2027-03-31');
  assert.equal(w.call('payroll_run_correct', { runId, reason: 'Geschaut' }).unchanged, true);
  const february = w.release('2027-02');
  assert.deepEqual([w.own(february, p.id), w.own(february, p.id, 'alv')], [[['2027-02', 500000, -26500]], [['2027-02', 500000, -5500]]]);
  const [left, gone] = kept('2027-01', '2027-12-20', '2027-01-31');
  assert.deepEqual(left.lines(left.month('2027-02'), gone.id), []);
  const [year, last] = kept('2027-12', '2028-01-20', '2027-12-31');
  const january = year.month('2028-01');
  assert.deepEqual([year.flag(january, 'last_year_not_settled'), year.lines(january, last.id)], [undefined, []]);
});

test('left out as the refusal says, nobody loses a wage: the first day moved into the year, a second fund entered since', (t) => {
  const w = book(t);
  const [p, other] = [1, 2].map(() => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT }));
  const [january, february] = ['2027-01', '2027-02'].map((m) => w.release(m));
  w.dates(p.id, { startsOn: '2027-02-01', employmentChange: 'corrected' });
  for (const m of ['2027-01', '2027-02']) w.paid(m, other);
  w.raise(other.id, 520000);
  const fix = w.correct(february.runId);
  assert.deepEqual([w.flag(fix, 'earlier_employment', p.id)?.blocksRelease, w.own(fix, p.id)], [true, []], 'their February is still paid');
  const out = w.calculate(fix.draftId, { leaveOut: [p.id] });
  assert.deepEqual([w.lines(out, p.id), w.flag(out, 'year_not_settled', p.id) === undefined], [[], false]);
  w.finish(fix.draftId);
  // January goes back by its own correction, and then February adds up.
  const back = w.correct(january.runId);
  assert.deepEqual(w.own(back, p.id), [['2027-01', -500000, 26500]]);
  w.finish(back.draftId);
  assert.equal(w.call('payroll_run_correct', { runId: february.runId, reason: 'Geschaut' }).unchanged, true);

  const v = book(t);
  const [q, second] = [1, 2].map(() => v.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT }));
  v.contract('FAK Eins', [{ part: 'fak', employerPct: '1.5' }]);
  const run = v.release('2027-01');
  v.contract('FAK Zwei', [{ part: 'fak', employerPct: '2.5' }]);
  v.paid('2027-01', second);
  const unclear = v.correct(run.runId);
  assert.equal(v.flag(unclear, 'insurer_unclear', q.id)?.blocksRelease, true);
  const without = v.calculate(unclear.draftId, { leaveOut: [q.id] });
  assert.deepEqual([v.lines(without, q.id), v.flag(without, 'year_not_settled', q.id) === undefined], [[], false]);
});

test('the one-off lines of whoever was left out come back with them in the next correction', (t) => {
  for (const amountMinor of [500000, null]) {
    const w = book(t);
    const p = w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: ADULT });
    const other = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    const { runId } = w.release('2027-01', { entries: [w.bonus(p.id, 800000), w.bonus(other.id, 10000)] });
    must(w.fx, 'hr_employee_archive', { employeeId: p.id, idempotencyKey: key() });
    w.paid('2027-01', other);
    w.finish(w.correct(runId, { entries: [w.bonus(other.id, 30000)], leaveOut: [p.id] }).draftId);
    w.dates(p.id, { endsOn: '2027-01-31' });
    assert.equal(w.call('payroll_run_correct', { runId, reason: 'Geschaut' }).unchanged, true);
    w.raise(other.id, 520000);
    const next = w.correct(runId);
    assert.deepEqual([w.lines(next, p.id), w.own(next, other.id)], [[], [['2027-01', 20000, -1060]]]);
  }
});

test('a whole year paid before the first day is named in the next January, until its months are corrected', (t) => {
  const w = book(t, { day: '2028-01-20' });
  const [p, other] = [1, 2].map(() => w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT }));
  const { runId } = w.release('2027-11');
  const december = w.release('2027-12', { leaveOut: [p.id] });
  assert.equal(december.ok, true);
  w.dates(p.id, { startsOn: '2028-01-01', employmentChange: 'corrected' });
  w.paid('2027-11', other);
  const january = w.month('2028-01');
  assert.deepEqual(w.flag(january, 'last_year_not_settled')?.people.map((x) => x.employeeId), [p.id]);
  const fix = w.correct(runId);
  assert.deepEqual(w.own(fix, p.id), [['2027-11', -500000, 26500]]);
  w.finish(fix.draftId);
  assert.equal(w.flag(w.calculate(january.draftId), 'last_year_not_settled'), undefined);
});

test('a first day entered too early: each paid month is taken back by its own correction, in any order', (t) => {
  for (const order of [[0, 1], [1, 0]]) {
    const w = book(t);
    const [p, other] = [1, 2].map(() => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT }));
    const runs = ['2027-01', '2027-02'].map((m) => w.release(m));
    for (const m of ['2027-01', '2027-02']) w.paid(m, other);
    w.dates(p.id, { startsOn: '2027-03-01', employmentChange: 'corrected' });
    order.forEach((i, k) => {
      const fix = w.correct(runs[i].runId);
      const m = ['2027-01', '2027-02'][i];
      assert.deepEqual([w.own(fix, p.id), w.own(fix, p.id, 'alv')], [[[m, -500000, 26500]], [[m, -500000, 5500]]], `${order} ${m}`);
      assert.deepEqual(w.flag(fix, 'wage_before_employment', p.id)?.months, k === 0 ? [['2027-01', '2027-02'][order[1]]] : undefined);
      w.finish(fix.draftId);
    });
    assert.deepEqual(w.own(w.month('2027-03'), p.id), [['2027-03', 500000, -26500]]);
  }
});

// --- a payment of an earlier work year (Sonderregelung) ----------------------------------------------------------------------------

test('a payment by the rules of 2026 is taken back whole by a list without it, and stays when the person is left out', (t) => {
  for (const change of ['entries', 'leaveOut']) {
    const w = book(t);
    const p = w.hire({ startsOn: '2026-01-01', amountMinor: null, birthDate: ADULT });
    const other = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    w.contract('FAK Eins', [{ part: 'fak', employerPct: '1.5' }]);
    const run = w.release('2027-01', { entries: [w.bonus(p.id, 200000, late('2026-10', '2026-12'))] });
    // 2'000.00 x 5.3 % = 106.00, x 1.1 % = 22.00, x 1.5 % = 30.00.
    assert.deepEqual(w.lines(run, p.id).map((l) => l[4]), [200000, -10600, -2200, 10600, 2200, 3000]);
    w.paid('2027-01', other);
    if (change === 'leaveOut') {
      assert.equal(w.call('payroll_run_correct', { runId: run.runId, entries: [], leaveOut: [p.id], reason: 'Ohne diese Person' }).unchanged, true);
      continue;
    }
    const { draftId, ...back } = w.correct(run.runId, { entries: [] });
    assert.deepEqual(w.lines(back, p.id).map((l) => l[4]), [-200000, 10600, 2200, -10600, -2200, -3000]);
    assert.equal(w.finish(draftId).ok, true);
  }
});

test('the fund of such a payment is the one of its work months: another one since, none in them, another canton', (t) => {
  const paid = (set, workFrom, workTo) => {
    const w = book(t);
    const p = w.hire({ startsOn: '2026-01-01', amountMinor: null, birthDate: ADULT });
    set(w, p);
    const january = w.month('2027-01', { entries: [w.bonus(p.id, 200000, late(workFrom, workTo))] });
    const stop = january.flags.find((f) => f.employeeId === p.id && f.blocksRelease);
    return [w.fund(january, p.id), stop?.code, stop?.months];
  };
  const two = (w) => { w.contract('FAK Eins', [{ part: 'fak', employerPct: '1.5' }], { validTo: '2026-06-30' }); w.contract('FAK Zwei', [{ part: 'fak', employerPct: '2.5' }], { validFrom: '2026-07-01' }); };
  const gap = (w) => { w.contract('FAK Eins', [{ part: 'fak', employerPct: '1.5' }], { validTo: '2026-11-30' }); w.contract('FAK Zwei', [{ part: 'fak', employerPct: '2.5' }], { validFrom: '2027-01-01' }); };
  assert.deepEqual([paid(two, '2026-03'), paid(two, '2026-08')], [[[['1.5', 3000]], undefined, undefined], [[['2.5', 5000]], undefined, undefined]]);
  // Work under both: which part is whose nobody can say but the person who enters it, in two lines.
  assert.deepEqual(paid(two, '2026-05', '2026-08'), [[], 'late_pay_fund_changed', ['2026-05', '2026-07']]);
  assert.deepEqual([paid(gap, '2026-10'), paid(gap, '2026-12')], [[[['1.5', 3000]], undefined, undefined], [[], 'insurer_unclear', undefined]]);
  const moved = (w, p) => {
    w.setting('hr.dated_changes', 'on');
    w.contract('FAK Muster', [{ part: 'fak', canton: 'BE', employerPct: '1.5' }, { part: 'fak', canton: 'VS', employerPct: '2.5' }]);
    const profile = { residenceCanton: 'BE', personnelNumber: p.personnelNumber, birthDate: ADULT };
    must(w.fx, 'payroll_profile_set', { employeeId: p.id, validFrom: '2026-01-01', profile: { ...profile, workCanton: 'BE' }, idempotencyKey: key() });
    must(w.fx, 'payroll_profile_set', { employeeId: p.id, validFrom: '2027-01-01', profile: { ...profile, workCanton: 'VS' }, idempotencyKey: key() });
  };
  assert.deepEqual(paid(moved, '2026-10'), [[['1.5', 3000]], undefined, undefined]);
});

// --- last year ------------------------------------------------------------------------------------------------------------------

const lastYear = (w) => { const draftId = w.read('list_payroll_runs', { month: '2028-01' }).runs[0]?.draftId ?? w.draft('2028-01'); return w.flag(w.calculate(draftId), 'last_year_not_settled'); };

test('last year names whoever was left out of its December, and whoever left before one that nobody released', (t) => {
  for (const december of [true, false]) {
    const w = book(t, { day: '2028-01-20' });
    w.setting('payroll.alv_ceiling_method', 'monthly');
    const p = w.hire({ startsOn: '2027-11-01', amountMinor: null, birthDate: ADULT });
    w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT });
    w.release('2027-11', { entries: [w.bonus(p.id, 2000000)] });
    if (december) w.release('2027-12', { leaveOut: [p.id] });
    // Settled over 60 days nothing would be left to say but the 7'650.00 above November's own 12'350.00: they were left out.
    assert.deepEqual(lastYear(w)?.people.map((x) => x.employeeId), [p.id], String(december));
    // The last day was the 15 November: 6'175.00 for 15 days, 12'350.00 were charged.
    w.dates(p.id, { endsOn: '2027-11-15' });
    assert.deepEqual(lastYear(w)?.people.map((x) => x.employeeId), [p.id], String(december));
  }
});

test('last year: a rate replaced since names people, a wage entered since does not', (t) => {
  const w = book(t, { day: '2028-01-20' });
  const p = w.hire({ startsOn: '2027-12-01', amountMinor: 500000, birthDate: ADULT });
  w.release('2027-12');
  assert.equal(lastYear(w), undefined);
  w.raise(p.id, 520000);
  assert.equal(lastYear(w), undefined);
  w.call('payroll_statutory_set', { key: 'eo.rate_total_pct', year: 2027, value: '0.7', note: 'Beispielwert' });
  assert.deepEqual(lastYear(w)?.people.map((x) => x.employeeId), [p.id]);
});

// --- what a run counts with ------------------------------------------------------------------------------------------------------

test('a value replaced after the calculation keeps the run from being released', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-12-01', amountMinor: 500000, birthDate: ADULT });
  const { draftId } = w.month('2027-12');
  w.review(draftId);
  w.call('payroll_statutory_set', { key: 'eo.rate_total_pct', year: 2027, value: '0.7', note: 'Beispielwert' });
  const refused = w.refusal('payroll_run_release', { draftId });
  assert.deepEqual([refused.error, refused.people.map((x) => x.employeeId)], ['contributions_outdated', [p.id]]);
});

test('a correction keeps the rounding of the wages it corrects', (t) => {
  const w = book(t);
  // 21 of 30 days of 1'000.03: 700.02, so 700.00 to five Rappen.
  const [part, other] = [w.hire({ startsOn: '2027-11-10', amountMinor: 100003, birthDate: ADULT }), w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT })];
  const run = w.release('2027-11');
  assert.deepEqual(w.of(run, part.id)[0], 70000);
  w.setting('payroll.rounding', 'one_rappen');
  w.paid('2027-11', other);
  w.raise(other.id, 520000);
  assert.deepEqual(w.of(w.correct(run.runId), part.id), []);
});

test('the pay agreed to come: as the month saw it, over the days still employed', (t) => {
  const w = book(t);
  const hire = (amountMinor, more = {}) => w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: ADULT, ...more });
  // To 15 November: 10.5 months of 235.00 are 2'467.50, of 240.00 2'520.00.
  const [under, over, shorter] = [hire(23500, { endsOn: '2027-11-15' }), hire(24000, { endsOn: '2027-11-15' }), hire(30000)];
  const january = w.release('2027-01');
  assert.deepEqual([under, over, shorter].map((p) => w.own(january, p.id).length), [0, 1, 1]);
  // 300.00 a month were agreed for the year; now they leave in May. What was charged stays until the year of theirs ends.
  w.dates(shorter.id, { endsOn: '2027-05-31' });
  assert.deepEqual(w.own(w.release('2027-02'), shorter.id), [['2027-02', 30000, -1590]]);
  const rest = ['2027-03', '2027-04', '2027-05'].map((m) => w.own(w.release(m), shorter.id));
  assert.equal(rest[2].reduce((n, [, wage]) => n + wage, 0), -30000 * 4);
});

test('an allowance is paid once for a month with two employments in it', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-03-01', amountMinor: 300000, birthDate: ADULT });
  w.pay({ employeeId: p.id, kind: 'recurring', direction: 'addition', label: 'Zulage', wagetypeNumber: '2000', accountNumber: '5000', amountMinor: 10000, validFrom: '2027-03-01' });
  w.dates(p.id, { endsOn: '2027-03-05' });
  w.dates(p.id, { startsOn: '2027-03-20', endsOn: null, employmentChange: 'new' });
  // 5/30 and 11/30 of 3'000.00, and the 100.00 once.
  assert.equal(w.month('2027-03').sums.grossMinor, 50000 + 110000 + 10000);
});

test('the draft of a later month counts in no earlier one', (t) => {
  const w = book(t);
  const [y, z] = [w.hire({ startsOn: '2027-01-01', endsOn: '2027-02-28', amountMinor: 2000000, birthDate: ADULT }), w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT })];
  w.dates(z.id, { endsOn: '2027-01-31' });
  w.dates(z.id, { startsOn: '2027-03-01', endsOn: null, employmentChange: 'new' });
  const { runId } = w.release('2027-01');
  w.month('2027-02');
  w.release('2027-03');
  w.paid('2027-01', z);
  w.raise(y.id, 2100000);
  // February is in no released run: the year of whoever worked in it is not known up to March.
  assert.deepEqual(w.flag(w.correct(runId), 'ytd_missing', y.id)?.months, ['2027-02']);
});

test('a waiver holds for the year, also in a correction of a month before it began', (t) => {
  const w = book(t, { day: '2027-04-20' });
  const p = w.hire({ startsOn: '2027-04-01', amountMinor: 500000, birthDate: '1962-05-15', sex: 'm' });
  const other = w.hire({ startsOn: '2027-04-01', amountMinor: 500000, birthDate: ADULT });
  const waiver = w.pay({ employeeId: p.id, kind: 'ahv_waiver' });
  w.at('2027-07-20');
  const runs = ['2027-04', '2027-05', '2027-06'].map((m) => w.release(m));
  assert.deepEqual(w.own(runs[2], p.id), [['2027-06', 500000, -26500]], JSON.stringify(waiver));
  w.paid('2027-04', other);
  w.raise(other.id, 520000);
  assert.deepEqual(w.own(w.correct(runs[0].runId), p.id), []);
});
