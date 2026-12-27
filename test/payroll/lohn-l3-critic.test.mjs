// @ts-nocheck
// Independent code critic of Lohn slice L3 (`docs/specs/critic/lohn-l3-code-critic.md`), commit 977cc7ddd6.
//
// Every probe names the claim it holds the engine to, and asserts the CLAIM: a red probe is a finding of the report.
// Everything goes through the REST door on the hand-off fixture book.
//
// SYNTHETIC BY CONSTRUCTION: every person, birth date, AHV number, IBAN, wage, insurer and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setup } from './lohn-l3-critic-support.mjs';
import { confirmedStatutory } from '../../dist/core/payroll/inhouse/yearOpen.js';
import { realmRead } from '../../dist/core/payroll/inhouse/realm.js';
import { capAcross, freibetragAcross } from '../../dist/core/payroll/inhouse/caps.js';

const waiverOn = (w, id, day) => w.get(id, day).ahvWaiver?.value ?? false;

// --- The year opening against a later change of mind -------------------------------------------------------------

test('C1 US-Q04.32, .42: a waiver taken back after the year was opened does not come back on 1 January (declared in time, no wage of the year known)', (t) => {
  const w = setup(t);
  const a = w.older(1, '1960-03-02');
  w.at('2026-12-20');
  w.pay({ employeeId: a, kind: 'ahv_waiver' });
  w.at('2027-12-28');
  assert.equal(w.call('payroll_year_open', { year: 2028, confirm: true }).waiversCarried, 1);
  w.at('2027-12-30');
  const back = w.pay({ employeeId: a, kind: 'ahv_waiver', value: false });
  assert.equal(back.validFrom, '2027-01-01', 'the answer: the waiver is off from 1 January 2027');
  assert.equal(waiverOn(w, a, '2027-12-31'), false);
  assert.equal(waiverOn(w, a, '2028-01-01'), false, 'and it stays off in 2028: "bis die Person ihn ändert"');
});

test('C2 US-Q04.32, .42: a year opened ahead (2029 with 2028) does not outlive a waiver taken back in 2028', (t) => {
  const w = setup(t);
  const a = w.older(2, '1960-03-02');
  w.at('2027-01-04');
  w.pay({ employeeId: a, kind: 'ahv_waiver' });
  w.at('2027-12-28');
  w.call('payroll_year_open', { year: 2028, confirm: true });
  w.call('payroll_year_open', { year: 2029, confirm: true });
  w.payWage(a, '2027-12', '2027-12-29');
  w.at('2028-01-10');
  assert.equal(w.pay({ employeeId: a, kind: 'ahv_waiver', value: false }).validFrom, '2028-01-01');
  assert.deepEqual([waiverOn(w, a, '2028-06-01'), waiverOn(w, a, '2029-06-01')], [false, false]);
});

// --- "A small-wage request re-opens no paid month" ----------------------------------------------------------------

test('C3 L3 row, US-Q04.32: a stated lastPaidMonth earlier than a wage the book holds as paid re-opens no paid month', (t) => {
  const w = setup(t);
  const a = w.older(3, '1990-04-04');
  w.payWage(a, '2027-09', '2027-09-24');
  w.payWage(a, '2027-10', '2027-10-25');
  w.at('2027-11-10');
  const { body } = w.raw('payroll_person_pay_set', { employeeId: a, kind: 'small_wage', lastPaidMonth: '2027-03', reason: 'Angabe der Person' });
  assert.ok(body.ok === false || body.validFrom >= '2027-11-01', `September and October are paid in the book, the request holds from ${body.validFrom}`);
});

test('C4 US-Q04.32, R-L52: a stated firstWagePaidOn does not overrule an earlier payment the book holds', (t) => {
  const w = setup(t);
  const a = w.older(4, '1960-03-02');
  w.payWage(a, '2027-01', '2027-01-25');
  w.at('2027-03-12');
  assert.equal(w.pay({ employeeId: a, kind: 'ahv_waiver', preview: true }).validFrom, '2028-01-01');
  const { body } = w.raw('payroll_person_pay_set', { employeeId: a, kind: 'ahv_waiver', firstWagePaidOn: '2027-03-25', reason: 'Angabe der Person' });
  assert.ok(body.ok === false || body.validFrom === '2028-01-01', `the January wage is paid, the waiver holds from ${body.validFrom}`);
});

test('C5 US-Q04.32: a stated payment BEFORE the reference age cannot end the time for the waiver (Art. 6quater Abs. 2: "nach Erreichen")', (t) => {
  const w = setup(t);
  const a = w.older(5, '1962-05-15');
  w.at('2027-04-01');
  const { body } = w.raw('payroll_person_pay_set', { employeeId: a, kind: 'ahv_waiver', firstWagePaidOn: '2027-03-25', reason: 'Angabe der Person' });
  assert.ok(body.ok === false || body.validFrom === '2027-06-01', `six weeks before the reference age, stored from ${body.validFrom} with ${JSON.stringify(body.warnings)}`);
});

test('C6 US-Q04.32, R-L52: with wages of last year only, a waiver of March says that no payment of this year decided', (t) => {
  const w = setup(t);
  const a = w.older(6, '1960-03-02');
  w.payWage(a, '2026-12', '2026-12-22');
  w.at('2027-03-12');
  const got = w.pay({ employeeId: a, kind: 'ahv_waiver', preview: true });
  assert.deepEqual([got.validFrom, (got.warnings ?? []).map((x) => x.code)], ['2027-01-01', ['wage_payments_unknown']]);
});

// --- Two employments ------------------------------------------------------------------------------------------------

test('C7 US-Q04.33: two monthly bases never hold on one day, also after a withdrawal', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.setting('payroll.multiple_employments', 'on');
  w.basis(p1, 800000, '2026-01-01');
  const hourly = w.pay({ employeeId: p1, kind: 'basis', basis: 'hourly', amountMinor: 4000, validFrom: '2026-07-01' });
  w.basis(p1, 600000, '2026-07-01', { employment: 2 });
  w.raw('payroll_person_pay_set', { employeeId: p1, replaces: hourly.personPayId, withdraw: true, reason: 'Irrtum' });
  const monthly = w.get(p1, '2026-08-01').employments.filter((e) => e.basis === 'monthly');
  assert.ok(monthly.length <= 1, `on 01.08.2026: ${JSON.stringify(monthly.map((e) => [e.employment, e.amountMinor]))}`);
});

test('C8 US-Q04.33: two monthly bases are refused also when the first carries the open end 9999-12-31', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.setting('payroll.multiple_employments', 'on');
  w.basis(p1, 800000, '2026-01-01', { validTo: '9999-12-31' });
  w.raw('payroll_person_pay_set', { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 600000, employment: 2, validFrom: '2026-07-01' });
  const monthly = w.get(p1, '2026-08-01').employments.filter((e) => e.basis === 'monthly');
  assert.ok(monthly.length <= 1, `on 01.08.2026: ${JSON.stringify(monthly.map((e) => [e.employment, e.amountMinor]))}`);
});

test('C9 US-Q04.33: with payroll.multiple_employments off no new row lands on a second employment', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.setting('payroll.multiple_employments', 'on');
  const item = w.pay({ employeeId: p1, kind: 'recurring', employment: 2, direction: 'addition', label: 'Zulage', wagetypeNumber: '2200', amountMinor: 5000, validFrom: '2026-01-01' });
  w.setting('payroll.multiple_employments', 'off');
  const { body } = w.raw('payroll_person_pay_set', { employeeId: p1, kind: 'recurring', itemId: item.itemId, amountMinor: 9000, validFrom: '2026-07-01' });
  assert.equal(body.error, 'multiple_employments_off', JSON.stringify(body));
});

test('C10 US-Q04.33, caps.ts: "the parts always sum to the whole", also when one employment is corrected below zero', () => {
  const sum = (xs) => xs.reduce((n, x) => n + x, 0);
  // Invented: 13'000.00 in one employment, a correction of -1'000.00 in the other, a ceiling of 12'350.00.
  assert.equal(sum(capAcross([1300000, -100000], 1235000)), 1200000);
  // 3'000.00 and -1'000.00 less one Freibetrag of 1'400.00: 600.00 liable.
  assert.equal(sum(freibetragAcross([300000, -100000], 140000)), 60000);
});

// --- Who may read a salary ----------------------------------------------------------------------------------------------

test('C11 US-Q04.30: without hr.sensitive no text of a salary row is read, its reason included', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  const row = w.basis(p1, 612300, '2026-01-01');
  w.pay({ employeeId: p1, replaces: row.personPayId, amountMinor: 645600, reason: 'Lohn 6456.00 statt 6123.00 laut Vertrag' });
  w.withoutSensitive();
  const seen = w.get(p1, '2026-02-01', { history: true });
  assert.equal(seen.sensitiveRestricted, true);
  assert.equal(/6456|6123/.test(JSON.stringify(seen)), false, JSON.stringify(seen.employments));
});

// --- Insurers ----------------------------------------------------------------------------------------------------------

test('C12 US-Q04.31: a pension contract a person\'s BVG plan names cannot be withdrawn (insurer_in_use)', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  w.pay({ employeeId: p1, kind: 'bvg_plan', plan: 'Kader', contractId: c.contractId, validFrom: '2026-01-01' });
  const { body } = w.raw('payroll_insurer_set', { record: 'contract', replaces: c.insurerRowId, withdraw: true, reason: 'Doppelt' });
  assert.equal(body.error, 'insurer_in_use', `${JSON.stringify(body)}; the plan still names ${w.get(p1, '2026-06-01').bvgPlan?.contractId}, warnings ${JSON.stringify(w.get(p1, '2026-06-01').warnings)}`);
});

test('C13 US-Q04.31: the code of a rate line and the code of a person\'s link are the same text for the same input', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster Unfall', validFrom: '2026-01-01' });
  w.call('payroll_insurer_set', { record: 'rates', contractId: c.contractId, year: 2026, rates: [{ part: 'bu', code: 'A1 ', employerPct: '0.5' }] });
  w.call('payroll_insurer_set', { record: 'link', contractId: c.contractId, employeeId: p1, code: 'A1 ', validFrom: '2026-01-01' });
  const got = w.read('list_payroll_insurers', { asOf: '2026-06-01' }).contracts[0];
  assert.equal(got.rates[0].code, got.people[0].code);
});

test('C14 US-Q04.31: two rate lines never both apply to one person (overlapping age bands of one part and code)', (t) => {
  const w = setup(t);
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  const { body } = w.raw('payroll_insurer_set', { record: 'rates', contractId: c.contractId, year: 2026, rates: [{ part: 'saving', ageFrom: 25, ageTo: 40, employeePct: '3.5' }, { part: 'saving', ageFrom: 35, ageTo: 44, employeePct: '5' }] });
  assert.equal(body.ok, false, 'a person of 37 has two saving rates');
});

test('C15 US-Q04.42: opening a year names a contract that starts later in it, whose rates are missing', (t) => {
  const w = setup(t);
  w.call('payroll_insurer_set', { record: 'contract', kind: 'ktg', name: 'Muster Taggeld', validFrom: '2027-04-01' });
  const list = w.call('payroll_year_open', { year: 2027 });
  assert.equal(list.missing.filter((m) => m.code === 'insurer_rates_missing').length, 1, JSON.stringify(list.insurers));
});

// --- The confirmed values ----------------------------------------------------------------------------------------------

test('C16 US-Q04.42, .44: with a value that changes on 1 July, a confirmed year gives a January run the January value', (t) => {
  const w = setup(t);
  const k = 'bvg.entry_threshold_year';
  w.call('payroll_statutory_set', { key: k, year: 2027, value: '23500', validFrom: '2027-07-01', note: 'Erfundene Änderung zur Jahresmitte' });
  w.call('payroll_year_open', { year: 2027, confirm: true });
  const listed = w.read('list_payroll_statutory', { year: 2027, key: k, asOf: '2027-01-31' }).values[0].value;
  assert.equal(listed, '23040');
  const ctx = w.ctx();
  const ask = (more) => realmRead(ctx, (realm) => confirmedStatutory(ctx, realm, { key: k, year: 2027, ...more }));
  const answers = [ask({}), ask({ asOf: '2027-01-31' })].map((r) => (r.ok ? r.value : `${r.error}, confirmed ${r.confirmed}`));
  assert.ok(answers.includes(listed), `in force on 31.01.2027: ${listed}; as the function is typed: ${answers[0]}; with the day passed on: ${answers[1]}`);
});

// --- Hostile input -------------------------------------------------------------------------------------------------------

test('C17 US-Q04.32: a last paid month in the future is refused, and no request ever starts on a day that is no calendar day', (t) => {
  const w = setup(t);
  const a = w.older(7, '1990-04-04');
  w.at('2027-11-10');
  const ahead = w.raw('payroll_person_pay_set', { employeeId: a, kind: 'small_wage', lastPaidMonth: '9999-12', reason: 'Tippfehler' }).body;
  const on = w.get(a, '2027-11-10').smallWageRequest;
  assert.ok(ahead.ok === false, `stored from ${ahead.validFrom}; in force on 10.11.2027: ${on?.value}`);
});

test('C18 US-Q04.31: a rate line holds the fields of the policy only, and an unknown record or a wrong type is a named refusal', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster Unfall', validFrom: '2026-01-01' });
  const got = [
    w.raw('payroll_insurer_set', { record: 'rates', contractId: c.contractId, year: 2026, rates: [{ part: 'bu', employerPct: '1', constructor: 'x' }] }),
    w.raw('payroll_insurer_set', { record: 'constructor', contractId: c.contractId }),
    w.raw('payroll_person_pay_set', { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 1000, validFrom: '2026-01-01', wagetypeNumber: {} }),
  ].map(({ body }) => (body.ok ? 'stored' : [body.error, body.field].join(' ')));
  // The boundary names an unknown nested field first (mcp.unknown_nested_fields = refuse).
  assert.deepEqual(got, ['unknown_field rates[0].constructor', 'invalid_input record', 'invalid_input wagetypeNumber']);
});
