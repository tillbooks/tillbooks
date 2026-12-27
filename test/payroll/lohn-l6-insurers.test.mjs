// @ts-nocheck
// Lohn L6, US-Q04.31, .49 and .50: the premiums for accidents (BUV, NBUV), their supplement (UVGZ) and the daily sick pay
// (KTG), through the REST door. The expected francs are worked out here by hand from the rates each test enters and the
// highest insured wage of 2027 (148'200 a year, 12'350 a month), never by the code under test.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, insurer, code and rate is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { key, must, runBook } from './lohn-l4-run-support.mjs';
import { insuredCharges } from '../../dist/core/payroll/inhouse/insurance.js';
import { pctShare } from '../../dist/core/payroll/inhouse/social.js';

const ADULT = '1990-04-11';
/** 0.5 % for accidents at work, 1.2 % for those outside it. */
const UVG = [{ part: 'bu', employerPct: '0.5' }, { part: 'nbu', employeePct: '1.2' }];

const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-12-20', ...opts });
  const contract = (kind, rates, name = `${kind} Muster`) => {
    const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind, name, validFrom: '2027-01-01' });
    w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates });
    return contractId;
  };
  const link = (contractId, employeeId, code, validFrom = '2027-01-01', more = {}) => w.call('payroll_insurer_set', { record: 'link', contractId, employeeId, code, validFrom, ...more });
  const month = (m, more = {}) => {
    const draftId = w.draft(m);
    return { draftId, ...w.calculate(draftId, more) };
  };
  /** The person's insurance lines: [part and code, side, month it is for or '', wage, amount]. */
  const insured = (answer, id) => answer.lines
    .filter((l) => l.employeeId === id && ['deduction', 'employer'].includes(l.origin) && /^(bu|nbu|nbu_late|uvgz|ktg):/.test(l.code))
    .map((l) => [l.code.replace(/:[^:]*/, ''), l.origin, (l.from ?? '').slice(0, 7), l.baseMinor, l.amountMinor]);
  const problem = (answer, code, id) => answer.flags.find((f) => f.code === code && (id === undefined || f.employeeId === id));
  const bonus = (employeeId, amountMinor, more = {}) => ({ employeeId, employment: 1, wagetypeNumber: '2000', amountMinor, ...more });
  const pays = (m, ...people) => w.payOut(m, people.map((p) => ({ employeeId: p.id, netMinor: 100000 })), '2027-12-20');
  const correct = (runId, more = {}) => { const { draftId } = w.call('payroll_run_correct', { runId, reason: 'Korrektur im Test', ...more }); return draftId === undefined ? undefined : { draftId, ...w.read('payroll_run_get', { draftId }) }; };
  /** The person's NBU lines of an answer: [who pays, month it is for or '', amount]. */
  const nbu = (answer, id) => insured(answer, id).filter(([c]) => c.startsWith('nbu')).map(([, side, m, , n]) => [side, m, n]).sort();
  const imported = (id, wages, through) => w.call('payroll_ytd_import', { year: 2027, throughMonth: through, employmentsConfirmed: true, confirm: true, contentBase64: Buffer.from(['employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base', ...wages.map((chf, i) => `${id};2027-${String(i + 1).padStart(2, '0')};${chf}.00;0.00;${chf}.00;${chf}.00;${Math.min(chf, 12350)}.00;${Math.min(chf, 12350)}.00`)].join('\n')).toString('base64') });
  return { ...w, contract, link, month, insured, problem, bonus, pays, correct, nbu, imported };
};

test('US-Q04.49: accidents at work are paid by the company, those outside work by the person, up to the highest insured wage', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-03-01', amountMinor: 650000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, 'A1');
  // 16'500.00 paid, 12'350.00 insured in 30 days: 0.5 % = 61.75, 1.2 % = 148.20.
  const march = w.month('2027-03', { entries: [w.bonus(p.id, 1000000)] });
  assert.deepEqual(w.insured(march, p.id), [['nbu:A1', 'deduction', '', 1235000, -14820], ['bu:A1', 'employer', '', 1235000, 6175]]);
  // April: 60 days insure 24'700.00 of the 23'000.00 paid, so 10'650.00 are new: 53.25 and 127.80.
  assert.deepEqual(w.insured(w.month('2027-04'), p.id).map(([c, , m, wage, amount]) => [c, m, wage, amount]).sort(), [['bu:A1', '', 1065000, 5325], ['nbu:A1', '', 1065000, -12780]]);
});

test('US-Q04.49: month by month, each month has its own limit and the last one evens out the year', (t) => {
  const w = book(t);
  w.setting('payroll.alv_ceiling_method', 'monthly');
  const p = w.hire({ startsOn: '2027-01-01', endsOn: '2027-03-31', amountMinor: 650000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, '1');
  const wages = (m, more) => w.insured(w.month(m, more), p.id).filter(([c]) => c === 'nbu:1').map(([, , , wage, amount]) => [wage, amount]);
  assert.deepEqual(wages('2027-01', { entries: [w.bonus(p.id, 1000000)] }), [[1235000, -14820]]);
  assert.deepEqual(wages('2027-02'), [[650000, -7800]]);
  // 29'500.00 paid in 90 days, all of it below 37'050.00: the 4'150.00 of January are insured after all, 6'500 + 4'150 = 10'650.
  assert.deepEqual(wages('2027-03'), [[1065000, -12780]]);
});

test('US-Q04.31: the last figure of the code says who is covered and who pays', (t) => {
  const w = book(t);
  const id = w.contract('uvg', UVG);
  const people = ['0', '1', '2', '3'].map((code) => {
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    w.link(id, p.id, code);
    return p.id;
  });
  const jan = w.month('2027-01');
  // 5'000.00: 0.5 % = 25.00, 1.2 % = 60.00.
  assert.deepEqual(people.map((p) => w.insured(jan, p).map(([c, side, , , amount]) => [c, side, amount]).sort()), [
    [], [['bu:1', 'employer', 2500], ['nbu:1', 'deduction', -6000]], [['bu:2', 'employer', 2500], ['nbu:2', 'employer', 6000]], [['bu:3', 'employer', 2500]],
  ]);
  // A full-time job without the cover outside work, and nobody else, is asked about.
  assert.deepEqual(jan.flags.filter((f) => f.code === 'uvg_code_check').map((f) => [f.employeeId, f.given, f.blocksRelease]), [[people[3], '3', undefined]]);
});

test('US-Q04.31: without a code nothing is guessed: the hours are named, and the release waits', (t) => {
  const w = book(t);
  w.setting('hr.dated_changes', 'on');
  w.contract('uvg', UVG);
  const [full, few] = [undefined, 6].map((weeklyHours) => {
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 100000, birthDate: ADULT });
    if (weeklyHours !== undefined) must(w.fx, 'payroll_profile_set', { employeeId: p.id, profile: { weeklyHours }, validFrom: '2027-01-01', idempotencyKey: key() });
    return p.id;
  });
  const jan = w.month('2027-01');
  assert.deepEqual([full, few].map((p) => ((f) => [f.suggested, f.weeklyHours < 8, f.blocksRelease])(w.problem(jan, 'uvg_code_missing', p))), [['1', false, true], ['3', true, true]]);
  assert.deepEqual(w.insured(jan, full), []);
});

test('the parts of a firm have their own rates, by the letter of the code', (t) => {
  const w = book(t);
  const id = w.contract('uvg', [{ part: 'bu', code: 'A', employerPct: '2' }, { part: 'bu', code: 'B', employerPct: '0.1' }, { part: 'nbu', employeePct: '1.2' }]);
  const [a, b] = ['A1', 'B1'].map((code) => {
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    w.link(id, p.id, code);
    return p.id;
  });
  const jan = w.month('2027-01');
  assert.deepEqual([a, b].map((p) => w.insured(jan, p).filter(([c]) => c.startsWith('bu')).map(([, , , , n]) => n)), [[10000], [500]]);
});

test('US-Q04.49: the insured wage is not the AHV wage: no allowance after the reference age, no age, no small wage', (t) => {
  const w = book(t);
  const id = w.contract('uvg', [{ part: 'bu', employerPct: '0.5' }, { part: 'nbu', employeePct: '1.5' }]);
  const [pensioner, minor, small, board] = [
    { amountMinor: 200000, birthDate: '1955-05-05', sex: 'm' }, { amountMinor: 80000, birthDate: '2011-06-01' }, { amountMinor: 10000, birthDate: ADULT }, { amountMinor: 100000, birthDate: ADULT },
  ].map((h) => {
    const p = w.hire({ startsOn: '2027-01-01', ...h });
    w.link(id, p.id, '1');
    return p.id;
  });
  // A fee as a member of the board owes AHV and no premium.
  const jan = w.month('2027-01', { entries: [{ employeeId: board, employment: 1, wagetypeNumber: '2400', amountMinor: 300000 }] });
  const nbu = (p) => w.insured(jan, p).filter(([c]) => c === 'nbu:1').map(([, , , wage, amount]) => [wage, amount]);
  const ahv = (p) => jan.lines.filter((l) => l.employeeId === p && l.origin === 'deduction' && l.code === 'ahv').map((l) => l.baseMinor);
  assert.deepEqual([nbu(pensioner), ahv(pensioner)], [[[200000, -3000]], [60000]]);
  assert.deepEqual([nbu(minor), ahv(minor)], [[[80000, -1200]], []]);
  assert.deepEqual([nbu(small), ahv(small)], [[[10000, -150]], []]);
  assert.deepEqual([nbu(board), ahv(board)], [[[100000, -1500]], [400000]]);
});

test('UVG Art. 91 Abs. 3: a premium for accidents outside work found late is the person’s for one month back, then the company’s', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 650000, birthDate: ADULT });
  const id = w.contract('uvg', UVG);
  const { insurerRowId } = w.link(id, p.id, '3');
  for (const m of ['2027-01', '2027-02', '2027-03']) assert.deepEqual(w.insured(w.month(m), p.id).map(([c, , , , n]) => [c, n]), [['bu:3', 3250]]);
  w.call('payroll_insurer_set', { record: 'link', replaces: insurerRowId, code: '1', reason: 'Falscher Code erfasst' });
  const april = w.month('2027-04');
  // 78.00 a month: April and March from the wage, January and February from the company. The 32.50 at work only change their code.
  assert.deepEqual(w.insured(april, p.id).filter(([c]) => c.startsWith('nbu')).sort((a, b) => (a[0] + a[2] < b[0] + b[2] ? -1 : 1)), [
    ['nbu:1', 'deduction', '', 650000, -7800], ['nbu:1', 'deduction', '2027-03', 650000, -7800],
    ['nbu_late:1', 'employer', '2027-01', 650000, 7800], ['nbu_late:1', 'employer', '2027-02', 650000, 7800],
  ]);
  const flag = w.problem(april, 'nbu_late', p.id);
  assert.deepEqual([flag.months, flag.amountMinor, flag.blocksRelease], [['2027-01', '2027-02'], 15600, undefined]);
  assert.equal(w.insured(april, p.id).filter(([c]) => c.startsWith('bu')).reduce((n, [, , , , x]) => n + x, 0), 3250);
  // May has nothing left to settle.
  assert.deepEqual(w.insured(w.month('2027-05'), p.id).map(([c, , m, , n]) => [c, m, n]).sort(), [['bu:1', '', 3250], ['nbu:1', '', -7800]]);
});

test('US-Q04.50: two codes at once, each on its own part of the wage', (t) => {
  const w = book(t);
  const id = w.contract('uvgz', [{ part: 'uvgz', code: '11', employeePct: '0.1', employerPct: '0.2', ceilingMinor: 14820000 }, { part: 'uvgz', code: '21', employeePct: '0.5', employerPct: '0.5', floorMinor: 14820000, ceilingMinor: 30000000 }]);
  const [both, one, none, asked] = ['11,21', '11', '10', null].map((code) => {
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 1500000, birthDate: ADULT });
    if (code !== null) w.link(id, p.id, code);
    return p.id;
  });
  const jan = w.month('2027-01');
  // 12'350.00 up to the limit: 12.35 and 24.70. Above it 2'650.00: 13.25 each.
  const lower = [['uvgz:11', 'deduction', '', 1235000, -1235], ['uvgz:11', 'employer', '', 1235000, 2470]];
  assert.deepEqual(w.insured(jan, both).sort(), [...lower, ['uvgz:21', 'deduction', '', 265000, -1325], ['uvgz:21', 'employer', '', 265000, 1325]]);
  assert.deepEqual(w.insured(jan, one).sort(), lower);
  assert.deepEqual([w.insured(jan, none), w.problem(jan, 'insurance_code_missing', none)], [[], undefined]);
  assert.deepEqual(((f) => [f.kind, f.codes, f.blocksRelease])(w.problem(jan, 'insurance_code_missing', asked)), ['uvgz', ['11', '21'], true]);
});

test('US-Q04.50: sick pay by sex and age, and a person whose sex the book does not hold is asked about', (t) => {
  const w = book(t);
  w.contract('ktg', [{ part: 'ktg', sex: 'f', ageTo: 64, employeePct: '0.7', employerPct: '0.7' }, { part: 'ktg', sex: 'm', ageTo: 64, employeePct: '0.45', employerPct: '0.45' }]);
  const [f, m, unknown, old] = [{ sex: 'f' }, { sex: 'm' }, {}, { sex: 'm', birthDate: '1962-02-02' }].map((h) => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT, ...h }).id);
  const jan = w.month('2027-01');
  assert.deepEqual([f, m].map((p) => w.insured(jan, p).map(([c, side, , , n]) => [c, side, n])), [[['ktg:', 'deduction', -3500], ['ktg:', 'employer', 3500]], [['ktg:', 'deduction', -2250], ['ktg:', 'employer', 2250]]]);
  assert.deepEqual([w.problem(jan, 'birth_date_missing', unknown)?.field, w.problem(jan, 'insurer_rates_missing', old)?.kind], ['sex', 'ktg']);
});

test('another code starts its own limit, unless only the payer of the premium outside work changes', (t) => {
  const run = (next) => {
    const w = book(t);
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 650000, birthDate: ADULT });
    const id = w.contract('uvg', UVG);
    const { insurerRowId } = w.link(id, p.id, 'A1');
    // 16'500.00 in January, 12'350.00 insured.
    w.month('2027-01', { entries: [w.bonus(p.id, 1000000)] });
    w.call('payroll_insurer_set', { record: 'link', replaces: insurerRowId, validTo: '2027-01-31' });
    w.link(id, p.id, next, '2027-02-01');
    return w.insured(w.month('2027-02'), p.id).filter(([c]) => c.startsWith('bu')).map(([c, , m, wage]) => [c, m, wage]);
  };
  // A1 to A2 goes on: 60 days insure all 23'000.00, so 10'650.00 are new. A1 to B1 and to A3: February alone, 6'500.00.
  assert.deepEqual([run('A2'), run('B1'), run('A3')], [[['bu:A2', '', 1065000]], [['bu:B1', '', 650000]], [['bu:A3', '', 650000]]]);
});

test('a code that changes within a month follows the choice of the company, and is asked about without one', (t) => {
  const run = (choice) => {
    const w = book(t);
    if (choice !== null) w.setting('payroll.fund_change_in_month', choice);
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    const id = w.contract('uvg', UVG);
    const { insurerRowId } = w.link(id, p.id, '1');
    w.call('payroll_insurer_set', { record: 'link', replaces: insurerRowId, validTo: '2027-01-15' });
    w.link(id, p.id, '3', '2027-01-16');
    const jan = w.month('2027-01');
    return [w.insured(jan, p.id).map(([c]) => c).sort(), w.problem(jan, 'insurance_changed_in_month', p.id)?.kind];
  };
  assert.deepEqual([run(null), run('first_day'), run('last_day')], [[[], 'uvg'], [['bu:1', 'nbu:1'], undefined], [['bu:3'], undefined]]);
});

test('a correction takes back what a lower wage does not owe, for each insurer', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 600000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, '1');
  w.contract('ktg', [{ part: 'ktg', employeePct: '0.5', employerPct: '0.5' }]);
  const { runId } = w.release('2027-01');
  w.payOut('2027-01', [{ employeeId: p.id, netMinor: 100000 }], '2027-12-20');
  w.raise(p.id, 500000);
  const { draftId } = w.call('payroll_run_correct', { runId, reason: 'Falscher Lohn' });
  // 1'000.00 less: 12.00 and 5.00 to the person, 5.00 each to the company.
  assert.deepEqual(w.insured(w.read('payroll_run_get', { draftId }), p.id).map(([c, side, , wage, n]) => [c, side, wage, n]).sort(), [['bu:1', 'employer', -100000, -500], ['ktg:', 'deduction', -100000, 500], ['ktg:', 'employer', -100000, -500], ['nbu:1', 'deduction', -100000, 1200]]);
});

test('without the compulsory contract the run says so; without the optional ones it has nothing to say', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const jan = w.month('2027-01');
  assert.deepEqual(jan.flags.filter((f) => f.code === 'insurer_missing').map((f) => f.kind).filter((k) => ['uvg', 'uvgz', 'ktg'].includes(k)), ['uvg']);
  assert.deepEqual(w.codes(jan.flags, p.id), []);
});

test('what cannot be right is refused when it is entered', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', birthDate: ADULT });
  const id = w.contract('uvg', UVG);
  const refused = (input) => ((r) => [r.error, r.field])(w.refusal('payroll_insurer_set', { idempotencyKey: key(), ...input }));
  assert.deepEqual(refused({ record: 'link', contractId: id, employeeId: p.id, code: '4', validFrom: '2027-01-01' }), ['invalid_input', 'code']);
  assert.deepEqual(refused({ record: 'link', contractId: id, employeeId: p.id, code: 'AB1', validFrom: '2027-01-01' }), ['invalid_input', 'code']);
  assert.equal(refused({ record: 'rates', contractId: id, year: 2028, rates: [{ part: 'bu', employeePct: '0.1' }] })[0], 'invalid_input');
});

test('a wage for an earlier work year is insured by the rates of that year, as far as its limits are sure', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 500000, birthDate: ADULT });
  const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'UVG Muster', validFrom: '2026-01-01' });
  w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2026, rates: [{ part: 'bu', employerPct: '0.4' }, { part: 'nbu', employeePct: '1' }] });
  w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates: UVG });
  w.link(contractId, p.id, '1', '2026-01-01');
  const paid = (contributionsMinor) => ({ entries: [w.bonus(p.id, 200000, { workFrom: '2026-10', workTo: '2026-12', workYear: { requestedOn: '2027-01-15', beforeInsuredEvent: true, contributionsMinor, officeReference: 'Verfügung 7' } })] });
  // 424.00 of contributions are 4'000.00 of wage: all of the 2'000.00 fits below 148'200.00. 0.4 % = 8.00, 1 % = 20.00.
  const jan = w.month('2027-01', paid(42400));
  assert.deepEqual(w.insured(jan, p.id).filter(([, , m]) => m === '2026-10').map(([c, side, , wage, n]) => [c, side, wage, n]).sort(), [['bu:1:2026', 'employer', 200000, 800], ['nbu:1:2026', 'deduction', 200000, -2000]]);
  assert.deepEqual(w.insured(jan, p.id).filter(([, , m]) => m === '').map(([c, , , , n]) => [c, n]).sort(), [['bu:1', 2500], ['nbu:1', -6000]]);
});

test('an earlier program’s months are named where the limit of the year is near, and only there', (t) => {
  const w = book(t);
  const people = [1400000, 500000].map((amountMinor) => w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: ADULT }));
  const id = w.contract('uvg', UVG);
  for (const p of people) w.link(id, p.id, '1');
  const rows = [`${people[0].id};2027-01;14000.00;0.00;14000.00;14000.00;12350.00;12350.00`, `${people[1].id};2027-01;5000.00;0.00;5000.00;5000.00;5000.00;5000.00`];
  w.call('payroll_ytd_import', { year: 2027, throughMonth: '2027-01', employmentsConfirmed: true, confirm: true, contentBase64: Buffer.from(['employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base', ...rows].join('\n')).toString('base64') });
  const feb = w.month('2027-02');
  assert.deepEqual(feb.flags.filter((f) => f.code === 'insured_year_from_import').map((f) => [f.employeeId, f.months, f.blocksRelease]), [[people[0].id, ['2027-01'], undefined]]);
});

// --- who pays a late premium, once and for all ------------------------------------------------------------------------------

/** Paid under code 3 until March; the code was 1 all along, found before April. */
const foundLate = (t) => {
  const w = book(t, { live: true });
  const [p, other] = [650000, 500000].map((amountMinor) => w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: ADULT }));
  const id = w.contract('uvg', UVG);
  const { insurerRowId } = w.link(id, p.id, '3');
  w.link(id, other.id, '1');
  const january = w.release('2027-01');
  for (const m of ['2027-02', '2027-03']) w.release(m);
  w.pays('2027-01', p, other);
  w.call('payroll_insurer_set', { record: 'link', replaces: insurerRowId, code: '1', reason: 'Falscher Code erfasst' });
  return { w, p, other, january };
};

test('UVG Art. 91 Abs. 3: what the company paid late stays with the company in a correction', (t) => {
  const { w, p, other, january } = foundLate(t);
  w.release('2027-04');
  assert.equal(w.call('payroll_run_correct', { runId: january.runId, reason: 'Nachgesehen' }).unchanged, true);
  // A colleague's bonus of 1'000.00 is theirs alone: 12.00.
  const bonus = w.correct(january.runId, { entries: [w.bonus(other.id, 100000)] });
  assert.deepEqual([w.nbu(bonus, p.id), w.nbu(bonus, other.id)], [[], [['deduction', '', -1200]]]);
  w.call('payroll_run_discard', { draftId: bonus.draftId, reason: 'Nur geschaut' });
  // 1'000.00 more wage for January, paid only now: its 12.00 are the person's, the 78.00 stay where they are.
  assert.deepEqual(w.nbu(w.correct(january.runId, { entries: [w.bonus(p.id, 100000)] }), p.id), [['deduction', '', -1200]]);
});

test('UVG Art. 91 Abs. 3: a correction that pays no more wage takes no late premium from the person', (t) => {
  const { w, p, january } = foundLate(t);
  // The wages it settles are paid, and whether another follows no correction knows: April's run would still take March's.
  assert.deepEqual(w.nbu(w.correct(january.runId), p.id), [['employer', '', 7800], ['employer', '2027-02', 7800], ['employer', '2027-03', 7800]]);
});

test('a premium taken in time stays the person’s when only its month moves', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 650000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, '1');
  const january = w.release('2027-01', { entries: [w.bonus(p.id, 585000)] });
  w.release('2027-02', { entries: [w.bonus(p.id, 1000000)] });
  for (const m of ['2027-03', '2027-04', '2027-05']) w.release(m);
  w.pays('2027-01', p);
  // Without the 5'850.00 of January the year insures 5'850.00 less: 70.20 back in all, and nothing for the company to pay.
  const back = w.nbu(w.correct(january.runId, { entries: [] }), p.id);
  assert.deepEqual([back.reduce((n, [, , x]) => n + x, 0), back.filter(([side]) => side === 'employer')], [7020, []]);
});

test('UVG Art. 91 Abs. 3: a refund for one reason pays for no late premium of another', (t) => {
  const swapped = book(t);
  const p = swapped.hire({ startsOn: '2027-01-01', amountMinor: 650000, birthDate: ADULT });
  const id = swapped.contract('uvg', UVG);
  const first = swapped.link(id, p.id, '3', '2027-01-01', { validTo: '2027-03-31' }).insurerRowId;
  const second = swapped.link(id, p.id, '1', '2027-04-01').insurerRowId;
  for (const m of [1, 2, 3, 4, 5, 6]) swapped.month(`2027-0${m}`);
  swapped.call('payroll_insurer_set', { record: 'link', replaces: first, code: '1', reason: 'Vertauscht erfasst' });
  swapped.call('payroll_insurer_set', { record: 'link', replaces: second, code: '3', reason: 'Vertauscht erfasst' });
  // 78.00 a month: April to June back to the person, January to March from the company.
  assert.deepEqual(swapped.nbu(swapped.month('2027-07'), p.id), [...['04', '05', '06'].map((m) => ['deduction', `2027-${m}`, 7800]), ...['01', '02', '03'].map((m) => ['employer', `2027-${m}`, 7800])]);

  // The same when a wrong bonus of the newest month goes out while the code of older months is found: 60.00 back, 234.00 late.
  const w = book(t, { live: true });
  const q = w.hire({ startsOn: '2027-01-01', amountMinor: 650000, birthDate: ADULT });
  const c = w.contract('uvg', UVG);
  const { insurerRowId } = w.link(c, q.id, '3', '2027-01-01', { validTo: '2027-03-31' });
  w.link(c, q.id, '1', '2027-04-01');
  for (const m of ['2027-01', '2027-02', '2027-03', '2027-04']) w.release(m);
  const may = w.release('2027-05', { entries: [w.bonus(q.id, 500000)] });
  w.pays('2027-05', q);
  w.call('payroll_insurer_set', { record: 'link', replaces: insurerRowId, code: '1', reason: 'Falscher Code erfasst' });
  assert.deepEqual(w.nbu(w.correct(may.runId, { entries: [] }), q.id), [['deduction', '', 6000], ['employer', '2027-01', 7800], ['employer', '2027-02', 7800], ['employer', '2027-03', 7800]]);
});

test('wage paid by a correction and taken back by the next one gives its premium back to the person', (t) => {
  const { w, p, january } = foundLate(t);
  w.release('2027-04');
  const finish = (run) => { w.review(run.draftId); w.call('payroll_run_release', { draftId: run.draftId }); return w.nbu(run, p.id); };
  const paid = (amountMinor) => finish(w.correct(january.runId, { entries: amountMinor === 0 ? [] : [w.bonus(p.id, amountMinor)] }));
  assert.deepEqual([paid(150000), paid(0), paid(150000)], [[['deduction', '', -1800]], [['deduction', '', 1800]], [['deduction', '', -1800]]]);
});

test('the premium on wage a correction pays only now is the person’s, also where the limit moves it to another month', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 650000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, '1');
  const january = w.release('2027-01');
  for (const m of ['2027-02', '2027-03', '2027-04', '2027-05']) w.release(m);
  w.pays('2027-01', p);
  // 10'000.00: 5'850.00 fit into January, 4'150.00 into February: 70.20 and 49.80.
  assert.deepEqual(w.nbu(w.correct(january.runId, { entries: [w.bonus(p.id, 1000000)] }), p.id), [['deduction', '', -7020], ['deduction', '2027-02', -4980]]);
});

test('a rate corrected late is the company’s, and the limit moving wage in the same correction costs the person nothing', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const id = w.contract('uvg', UVG);
  w.link(id, p.id, '1');
  const january = w.release('2027-01', { entries: [w.bonus(p.id, 300000)] });
  w.release('2027-02');
  w.release('2027-03', { entries: [w.bonus(p.id, 2500000)] });
  for (const m of ['2027-04', '2027-05']) w.release(m);
  w.pays('2027-01', p);
  const row = w.rows('insurers').find((x) => x.record === 'rates');
  w.call('payroll_insurer_set', { record: 'rates', replaces: row.id, rates: [UVG[0], { part: 'nbu', employeePct: '2.4' }], reason: 'Falscher Satz erfasst' });
  // 53'000.00 were charged 1.2 % (636.00); 50'000.00 remain, of which the person owes no more than they had paid in time.
  const fix = w.nbu(w.correct(january.runId, { entries: [] }), p.id);
  assert.ok(fix.filter(([side]) => side === 'deduction').reduce((n, [, , x]) => n + x, 0) >= 0, JSON.stringify(fix));
  // The year owes 2.4 % of 50'000.00 = 1'200.00; both sides together pay the difference to the 636.00.
  assert.equal(fix.reduce((n, [side, , x]) => n + (side === 'deduction' ? -x : x), 0), 120000 - 63600);
});

test('another part of the firm found late: the person keeps what they paid, the company pays the difference', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const id = w.contract('uvg', [{ part: 'bu', employerPct: '0.5' }, { part: 'nbu', code: 'A', employeePct: '1.2' }, { part: 'nbu', code: 'B', employeePct: '1.5' }]);
  const { insurerRowId } = w.link(id, p.id, 'A1');
  for (const m of ['2027-01', '2027-02', '2027-03']) w.month(m);
  w.call('payroll_insurer_set', { record: 'link', replaces: insurerRowId, code: 'B1', reason: 'Falscher Betriebsteil' });
  // 60.00 paid, 75.00 owed: January and February 15.00 each from the company; March and April are in time.
  const april = w.nbu(w.month('2027-04'), p.id);
  const sum = (side, m) => april.filter(([s, x]) => s === side && x === m).reduce((n, [, , x]) => n + x, 0);
  assert.deepEqual([['2027-01', '2027-02', '2027-03', ''].map((m) => sum('deduction', m)), ['2027-01', '2027-02', '2027-03', ''].map((m) => sum('employer', m))], [[0, 0, -1500, -7500], [1500, 1500, 0, 0]]);
});

test('a month taken up again and paid anew takes its own premium from its wage, and touches no other month', (t) => {
  const { w, p } = foundLate(t);
  const april = w.release('2027-04');
  const again = { draftId: w.draft('2027-04', { reopenRunId: april.runId }) };
  Object.assign(again, w.calculate(again.draftId));
  assert.deepEqual(w.nbu(again, p.id), [['deduction', '', -7800], ['deduction', '2027-03', -7800], ['employer', '2027-01', 7800], ['employer', '2027-02', 7800]]);
});

/** What each side bears of the NBU by month, over the runs that stand. */
const nbuStands = (w, id) => {
  const by = {};
  for (const run of w.read('list_payroll_runs', { year: 2027 }).runs.filter((r) => r.runId && r.state !== 'replaced')) {
    for (const [side, m, x] of w.nbu(w.read('payroll_run_get', { runId: run.runId }), id)) {
      const at = (by[m || run.month] ??= { person: 0, company: 0 });
      if (side === 'deduction') at.person -= x;
      else at.company += x;
    }
  }
  return by;
};
const takenUpAgain = (w, month, runId, inputs) => {
  const draftId = w.draft(month, { reopenRunId: runId, reason: 'nochmals' });
  w.calculate(draftId, inputs);
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
};

test('a month taken up again after later runs: what its rate found late costs the person pays for no other month', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const id = w.contract('uvg', UVG);
  w.link(id, p.id, '1', '2027-01-01', { validTo: '2027-02-28' });
  const wrong = w.link(id, p.id, '3', '2027-03-01', { validTo: '2027-03-31' });
  w.link(id, p.id, '1', '2027-04-01');
  w.release('2027-01');
  w.release('2027-02');
  const march = w.release('2027-03', { entries: [w.bonus(p.id, 1235000)] });
  w.call('payroll_insurer_set', { record: 'link', replaces: wrong.insurerRowId, code: '1', reason: 'Code falsch erfasst' });
  w.release('2027-04', { entries: [w.bonus(p.id, 2500000)] });
  // April took March in time: 1.2 % of 17'350.00; its own 22'050.00 reach the limit of four months.
  assert.deepEqual([nbuStands(w, p.id)['2027-03'], nbuStands(w, p.id)['2027-04']], [{ person: 20820, company: 0 }, { person: 26460, company: 0 }]);
  const row = w.rows('insurers').find((x) => x.record === 'rates');
  w.call('payroll_insurer_set', { record: 'rates', replaces: row.id, year: 2027, rates: [UVG[0], { part: 'nbu', employeePct: '2.4' }], reason: 'Satz falsch erfasst' });
  takenUpAgain(w, '2027-03', march.runId, { entries: [w.bonus(p.id, 735000)] });
  // March's own premium rises to 296.40, so nothing of it came back: the 5'000.00 the limit moves to April, and the rate found
  // late there, are the company's: 2.4 % of 27'050.00 less the 264.60.
  assert.deepEqual([nbuStands(w, p.id)['2027-03'], nbuStands(w, p.id)['2027-04']], [{ person: 29640, company: 0 }, { person: 26460, company: 38460 }]);
});

test('a bonus taken out by taking the month up again, and the same month once more with nothing changed', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, '1');
  w.release('2027-01');
  w.release('2027-02');
  const march = w.release('2027-03', { entries: [w.bonus(p.id, 1235000)] });
  w.release('2027-04', { entries: [w.bonus(p.id, 2500000)] });
  takenUpAgain(w, '2027-03', march.runId, { entries: [w.bonus(p.id, 735000)] });
  // The 60.00 that leave March come back for April: the same premium on the same insured wage, all of it the person's.
  const held = { '2027-01': { person: 6000, company: 0 }, '2027-02': { person: 6000, company: 0 }, '2027-03': { person: 14820, company: 0 }, '2027-04': { person: 32460, company: 0 } };
  assert.deepEqual(nbuStands(w, p.id), held);
  const second = w.read('list_payroll_runs', { year: 2027 }).runs.find((r) => r.month === '2027-03' && r.runId && r.state !== 'replaced');
  takenUpAgain(w, '2027-03', second.runId, { entries: [w.bonus(p.id, 735000)] });
  assert.deepEqual(nbuStands(w, p.id), held);
});

test('new wage does not pay for a premium found late in the same month', (t) => {
  const { w, p, january } = foundLate(t);
  // January: 7'500.00 are owed now, 1'000.00 of it new: 12.00 from the person, 78.00 from the company.
  assert.deepEqual(w.nbu(w.correct(january.runId, { entries: [w.bonus(p.id, 100000)] }), p.id).filter(([, m]) => m === ''), [['deduction', '', -1200], ['employer', '', 7800]]);
});

// --- the year of an earlier program, and limits that are not the whole year's ----------------------------------------------------

test('the months of an earlier program count towards the limit: a 13th salary in December is insured in full', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 800000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, '1');
  w.imported(p.id, Array(11).fill(8000), '2027-11');
  // 104'000.00 in the year, 16'000.00 of it now: 1.2 % = 192.00 and 0.5 % = 80.00.
  const december = w.month('2027-12', { entries: [w.bonus(p.id, 800000)] });
  assert.deepEqual(w.insured(december, p.id).map(([c, , m, wage, n]) => [c, m, wage, n]), [['nbu:1', '', 1600000, -19200], ['bu:1', '', 1600000, 8000]]);
  assert.deepEqual([w.problem(december, 'insured_year_from_import', p.id)?.months.length, w.problem(december, 'insured_year_from_import', p.id)?.blocksRelease], [11, undefined]);
});

test('a file that states more insured wage than AHV wage is taken at its word, and the limit is named', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 1000000, birthDate: ADULT });
  w.link(w.contract('uvg', UVG), p.id, '1');
  const file = 'employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base;uvg_base';
  w.call('payroll_ytd_import', { year: 2027, throughMonth: '2027-01', employmentsConfirmed: true, confirm: true, contentBase64: Buffer.from(`${file}\n${p.id};2027-01;12000.00;0.00;8000.00;8000.00;8000.00;8000.00;12000.00\n`).toString('base64') });
  // January 12'000.00, February 10'000.00 and a bonus of 5'000.00: 24'700.00 less 12'000.00 are 12'700.00 of insured wage.
  const february = w.month('2027-02', { entries: [w.bonus(p.id, 500000)] });
  assert.deepEqual(w.nbu(february, p.id), [['deduction', '', -15240]]);
  assert.notEqual(w.problem(february, 'insured_year_from_import', p.id), undefined);
});

test('a wage for an earlier year is charged only within the time under its code', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: 500000, birthDate: ADULT });
  const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'UVG Muster', validFrom: '2026-01-01' });
  for (const year of [2026, 2027]) w.call('payroll_insurer_set', { record: 'rates', contractId, year, rates: UVG });
  w.link(contractId, p.id, 'A1', '2026-01-01', { validTo: '2026-11-30' });
  w.link(contractId, p.id, 'B1', '2026-12-01');
  const late = (amountMinor) => {
    const draftId = w.draft('2027-01');
    const run = w.calculate(draftId, { entries: [w.bonus(p.id, amountMinor, { workFrom: '2026-12', workTo: '2026-12', workYear: { requestedOn: '2027-01-15', beforeInsuredEvent: true, contributionsMinor: 42400, officeReference: 'Verfügung 7' } })] });
    w.call('payroll_run_discard', { draftId, reason: 'Nur geschaut' });
    return [w.problem(run, 'late_pay_insurance_open', p.id)?.blocksRelease, w.nbu(run, p.id).filter(([, m]) => m === '2026-12').map(([, , n]) => n)];
  };
  // One month under B1 insures 12'350.00.
  assert.deepEqual([late(500000), late(1000000)], [[undefined, [-6000]], [true, []]]);
});

test('month by month, the time under a code is evened out when another code follows', (t) => {
  const w = book(t);
  w.setting('payroll.alv_ceiling_method', 'monthly');
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 650000, birthDate: ADULT });
  const id = w.contract('uvg', UVG);
  w.link(id, p.id, 'A1', '2027-01-01', { validTo: '2027-02-28' });
  w.link(id, p.id, 'B1', '2027-03-01');
  w.month('2027-01', { entries: [w.bonus(p.id, 1000000)] });
  w.month('2027-02');
  // 23'000.00 under A1 in 60 days, below 24'700.00: the 4'150.00 above January's own limit are insured after all.
  assert.deepEqual(w.insured(w.month('2027-03'), p.id).filter(([c]) => c.startsWith('bu')).map(([c, , m, wage]) => [c, m, wage]), [['bu:B1', '', 650000], ['bu:A1', '2027-02', 415000]]);
});

test('a policy with a lower limit than the law insures no more than it says', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 1100000, birthDate: ADULT });
  w.link(w.contract('uvg', [{ part: 'bu', employerPct: '0.5' }, { part: 'nbu', employeePct: '1.2', ceilingMinor: 12000000 }]), p.id, '1');
  // 120'000.00 a year are 10'000.00 a month: 120.00.
  assert.deepEqual(w.nbu(w.month('2027-01'), p.id), [['deduction', '', -12000]]);
});

test('a wage taken back in a later month lowers the months in the order the company chose', () => {
  const cover = { contractId: 'c', name: 'Muster', kind: 'uvg', part: 'nbu', year: 2027, code: '1', period: 'c||both', employeePct: '1.2', employerPct: null, floorMinor: 0, ceilingMinor: 14820000 };
  const year = { months: [100000, 100000, -50000].map((uvgMinor, i) => ({ month: `2027-0${i + 1}`, insured: { uvgMinor, ktgMinor: 0, covers: [cover] } })), days: Array(12).fill(30), dayBasis: 360, endMonth: null };
  const wages = (refundOrder) => insuredCharges(year, { alvMethod: 'cumulative', refundOrder }, pctShare).map((c) => [c.period, c.baseMinor]);
  assert.deepEqual([wages('newest_first'), wages('oldest_first')], [[['2027-01', 100000], ['2027-02', 50000]], [['2027-01', 50000], ['2027-02', 100000]]]);
});
