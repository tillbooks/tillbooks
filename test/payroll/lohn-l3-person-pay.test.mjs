// Lohn L3 (Q04 US-Q04.30 to .35, .42) through the REST door: person pay, insurers and the year opening.
//
// Each test names the L3 attack of the slice row it covers: the hand-off export golden stays byte for byte after pay
// entries and after a year opening, both readings of the waiver deadline, a small-wage request that re-opens no paid
// month, two employments, §H-TENANT, idempotency on rows, append-only rows, the salary right, and the move of a shadow
// file and of a live book from the L2 tables to the L3 ones.
//
// SYNTHETIC BY CONSTRUCTION: every person, birth date, AHV number, IBAN, wage, insurer and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { shadowPathOf, SHADOW_GENERATION } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { INHOUSE_TABLES } from '../../dist/core/payroll/inhouse/schema.js';
import { confirmedStatutory } from '../../dist/core/payroll/inhouse/yearOpen.js';
import { realmRead } from '../../dist/core/payroll/inhouse/realm.js';
import { fixtureDb } from '../support/access-fixture.mjs';
import { recordPromotion } from './promotions-support.mjs';
import { buildHandoffFixture, checksumDiff, inventedAhv, must, renderHandoffOutputs, rest, tableChecksums } from './guard-support.mjs';

function fixture(t, { file = false, ...opts } = {}) {
  if (!file) return { fx: buildHandoffFixture(opts).fx };
  const dir = mkdtempSync(join(tmpdir(), 'till-l3-'));
  const path = join(dir, 'book.sqlite');
  const { fx } = buildHandoffFixture({ location: path, ...opts });
  t.after(() => {
    fx.store.close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return { fx, dir, path };
}

let n = 0;
const key = () => `l3-${(n += 1)}`;
const call = (fx, verb, input) => {
  const { body } = rest(fx, verb, { idempotencyKey: key(), ...input });
  assert.equal(body?.ok, true, `${verb}: ${JSON.stringify(body)}`);
  return body;
};
const refusal = (fx, verb, input) => {
  const { body } = rest(fx, verb, { idempotencyKey: key(), ...input });
  assert.equal(body?.ok, false, `${verb} must refuse: ${JSON.stringify(body)}`);
  return body;
};
const read = (fx, verb, input) => {
  const { body } = rest(fx, verb, input);
  assert.equal(body?.ok, true, `${verb}: ${JSON.stringify(body)}`);
  return body;
};
const pay = (fx, input) => call(fx, 'payroll_person_pay_set', input);
const person = (fx, id, asOf, more = {}) => read(fx, 'payroll_person_pay_get', { employeeId: id, asOf, ...more });
const monthly = (fx, employeeId, amountMinor, validFrom, more = {}) => pay(fx, { employeeId, kind: 'basis', basis: 'monthly', amountMinor, validFrom, ...more });
const setting = (fx, k, value) => call(fx, 'settings_set', { key: k, value });
const shadowRows = (path, ws, name) => {
  const db = new Database(shadowPathOf(path, ws), { readonly: true });
  try {
    return db.prepare(`SELECT * FROM payroll_shadow_${name} ORDER BY rowid`).all();
  } finally {
    db.close();
  }
};

/** A person with a birth date and sex in the payroll profile. */
function older(fx, k, birthDate, sex = 'm') {
  const employeeId = must(fx, 'hr_employee_upsert', {
    employee: { firstName: 'Balz', lastName: `Rentnerhofer ${k}`, ahvNr: inventedAhv(`31415926${k}`), employmentPct: 40, startsOn: '2026-01-01' }, idempotencyKey: key(),
  }).employeeId;
  must(fx, 'payroll_profile_set', { employeeId, profile: { birthDate, sex, residenceCanton: 'BE', workCanton: 'BE' }, idempotencyKey: key() });
  must(fx, 'payroll_payout_profile_set', { employeeId, iban: 'CH9300762011623852957', idempotencyKey: key() });
  return employeeId;
}

/** Pay one person's wage of a month on a day, through the hand-off's own net-pay run. */
function payWage(fx, employeeId, runMonth, executionDate, supplementary = false) {
  fx.clock.set(`${executionDate}T07:00:00.000Z`);
  return must(fx, 'payroll_net_pay', {
    runMonth, bankAccountId: fx.bankAccountId, lines: [{ employeeId, netMinor: 180000 }], executionDate, overrideReason: 'Zahltag im Test', ...(supplementary ? { supplementary: true } : {}), confirm: true, idempotencyKey: key(),
  });
}

// --- The hand-off is untouched ---------------------------------------------------------------------------------------

test('L3 (r3 probe 1, r3 R1, R2): three salaries and an opened year with a waiver leave every hand-off output and every book table byte for byte', (t) => {
  const { fx } = fixture(t);
  must(fx, 'payroll_profile_set', { employeeId: fx.people.p3, profile: { birthDate: '1958-02-03', sex: 'f' }, idempotencyKey: key() });
  const book = tableChecksums(fx.db);
  const before = renderHandoffOutputs(fx);
  for (const [p, amount] of [['p1', 600000], ['p2', 520000], ['p3', 433333]]) monthly(fx, fx.people[p], amount, '2026-01-01');
  pay(fx, { employeeId: fx.people.p3, kind: 'ahv_waiver', declaredOn: '2026-01-05' });
  pay(fx, { employeeId: fx.people.p1, kind: 'recurring', direction: 'deduction', label: 'Parkplatz', accountNumber: '3600', amountMinor: 5000, validFrom: '2026-01-01' });
  const opened = call(fx, 'payroll_year_open', { year: 2027, confirm: true });
  assert.equal(opened.waiversCarried, 1, 'the year opening carried a waiver');
  assert.deepEqual(checksumDiff(book, tableChecksums(fx.db)), [], 'no book table moved, `payroll_profile` included');
  const after = renderHandoffOutputs(fx);
  assert.equal(JSON.stringify(after), JSON.stringify(before));
  for (const needle of ['600000', '6000.00', '433333', '4333.33']) assert.equal(JSON.stringify(after).includes(needle), false, `no salary (${needle}) in a hand-off output`);
});

// --- US-Q04.30: the pay basis and recurring items -------------------------------------------------------------------

test('US-Q04.30: a raise is a new row, the past stays readable; an overlap is refused; a correction names its row and its reason', (t) => {
  const { fx, path } = fixture(t, { file: true });
  const { p1 } = fx.people;
  const first = monthly(fx, p1, 600000, '2026-01-01');
  monthly(fx, p1, 620000, '2026-07-01');
  const amountOn = (day) => person(fx, p1, day).employments.map((e) => e.amountMinor);
  assert.deepEqual([amountOn('2025-12-31'), amountOn('2026-06-30'), amountOn('2026-07-01')], [[], [600000], [620000]]);
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 1, validFrom: '2026-07-01' }).error, 'person_pay_overlap');
  // No reason is ever mandatory (D204).
  const fixed = pay(fx, { employeeId: p1, replaces: first.personPayId, amountMinor: 610000 });
  assert.deepEqual([amountOn('2026-06-30'), amountOn('2026-07-01')], [[610000], [620000]]);
  assert.deepEqual([refusal(fx, 'payroll_person_pay_set', { employeeId: p1, replaces: first.personPayId, amountMinor: 1, reason: 'x' })].map((r) => [r.error, r.replacedBy]), [['row_already_replaced', fixed.personPayId]]);
  assert.equal(shadowRows(path, fx.workspaceId, 'person_pay').length, 3, 'three rows, none overwritten');
  const db = new Database(shadowPathOf(path, fx.workspaceId));
  for (const table of ['person_pay', 'insurers', 'years']) {
    call(fx, 'payroll_insurer_set', { record: 'contract', kind: 'uvg', name: `Muster ${table}`, validFrom: '2026-01-01' });
    call(fx, 'payroll_year_open', { year: 2026, confirm: true });
    assert.throws(() => db.prepare(`UPDATE payroll_shadow_${table} SET created_by = 'x'`).run(), /append-only|immutable/i, `${table}: no update`);
    assert.throws(() => db.prepare(`DELETE FROM payroll_shadow_${table}`).run(), /append-only|immutable/i, `${table}: no delete`);
  }
  db.close();
});

test('US-Q04.30: amounts, days, wage types, accounts and references are checked; a refused first write leaves no shadow file', (t) => {
  const { fx, dir } = fixture(t, { file: true });
  const { p1 } = fx.people;
  const basis = (more) => refusal(fx, 'payroll_person_pay_set', { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 600000, validFrom: '2026-01-01', ...more });
  assert.equal(basis({ amountMinor: 1.5 }).field, 'amountMinor');
  for (const amountMinor of [0, -1, 1e15]) assert.deepEqual([basis({ amountMinor }).error, basis({ amountMinor }).field], ['invalid_amount', 'amountMinor']);
  assert.equal(basis({ validFrom: '2026-02-30' }).field, 'validFrom');
  assert.equal(basis({ validTo: '2025-12-31' }).field, 'validTo');
  assert.equal(basis({ basis: 'weekly' }).field, 'basis');
  assert.equal(basis({ kind: 'holiday_pct' }).field, 'kind', 'a kind of a later slice is not offered');
  assert.equal(basis({ pct: '50' }).field, 'pct', 'a field of another kind is refused, never dropped');
  assert.equal(basis({ wagetypeNumber: '9999' }).error, 'wagetype_unknown');
  assert.equal(basis({ wagetypeNumber: '1500' }).field, 'wagetypeNumber', 'a benefit in kind is no pay basis');
  assert.equal(basis({ costCenterId: 'cc_nowhere' }).error, 'not_found');
  assert.equal(basis({ employeeId: 'emp_nowhere' }).error, 'not_found');
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: p1, kind: 'recurring', direction: 'deduction', label: 'Parkplatz', amountMinor: 5000, validFrom: '2026-01-01', accountNumber: '9998' }).error, 'account_unmapped');
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: p1, kind: 'other_jobs', pct: '100.5', validFrom: '2026-01-01' }).field, 'pct');
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('payroll-shadow')), []);
});

test('US-Q04.30: a recurring deduction runs until its end date, takes a new amount under the same item, and is never deleted', (t) => {
  const { fx } = fixture(t);
  const { p1 } = fx.people;
  const parking = pay(fx, { employeeId: p1, kind: 'recurring', direction: 'deduction', label: 'Parkplatz', accountNumber: '3600', amountMinor: 5000, validFrom: '2026-01-01' });
  const higher = pay(fx, { employeeId: p1, kind: 'recurring', itemId: parking.itemId, amountMinor: 6000, validFrom: '2026-07-01' });
  assert.equal(higher.itemId, parking.itemId);
  const second = pay(fx, { employeeId: p1, kind: 'recurring', direction: 'addition', label: 'Funktionszulage', wagetypeNumber: '2200', amountMinor: 20000, validFrom: '2026-01-01' });
  assert.notEqual(second.itemId, parking.itemId, 'two items run side by side');
  const on = (day) => person(fx, p1, day).recurring.map((r) => [r.label, r.direction, r.amountMinor]);
  assert.deepEqual(on('2026-06-30'), [['Parkplatz', 'deduction', 5000], ['Funktionszulage', 'addition', 20000]]);
  assert.deepEqual(on('2026-07-01')[0], ['Parkplatz', 'deduction', 6000]);
  // The end needs no reason; the item then stops, and nothing is gone from the history.
  pay(fx, { employeeId: p1, replaces: higher.personPayId, validTo: '2026-09-30' });
  assert.deepEqual([on('2026-09-30').length, on('2026-10-01').length], [2, 1]);
  assert.equal(person(fx, p1, '2026-10-01', { history: true }).history.length, 4);
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: p1, kind: 'recurring', itemId: 'psh_item_99', amountMinor: 1, validFrom: '2026-01-01' }).field, 'itemId');
});

test('US-Q04.30: the salary needs hr.sensitive to write and to read; no answer of the write repeats an amount', (t) => {
  const { fx } = fixture(t);
  const { p1 } = fx.people;
  const answer = monthly(fx, p1, 612345, '2026-01-01');
  assert.equal(JSON.stringify(answer).includes('612345'), false);
  pay(fx, { employeeId: p1, kind: 'recurring', direction: 'addition', label: 'Zulage Nachtdienst', wagetypeNumber: '2200', amountMinor: 71717, validFrom: '2026-01-01' });
  const row = person(fx, p1, '2026-02-01').employments[0].personPayId;
  // A role with every right the verbs need but `hr.sensitive`.
  call(fx, 'invite_member', { email: 'l.o@muster.example', role: 'viewer' });
  const { roleId } = call(fx, 'define_role', { name: 'LohnOhneSensibel', capabilities: ['hr.payroll', 'hr.read', 'hr.manage', 'read_master_data', 'read_members', 'post'] });
  const studio = fx.db.prepare("SELECT id FROM user WHERE actor_id = 'studio'").get().id;
  fixtureDb(fx.store).prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND user_id = ?').run(roleId, fx.workspaceId, studio);
  const seen = read(fx, 'payroll_person_pay_get', { employeeId: p1, asOf: '2026-02-01', history: true });
  assert.equal(seen.sensitiveRestricted, true);
  assert.equal(seen.employments[0].amountMinor, null);
  for (const needle of ['612345', '71717', 'Nachtdienst']) assert.equal(JSON.stringify(seen).includes(needle), false, needle);
  for (const input of [
    { kind: 'basis', basis: 'monthly', amountMinor: 1, validFrom: '2026-05-01' },
    { kind: 'basis', basis: 'monthly', amountMinor: 1, validFrom: '2026-05-01', preview: true },
    { replaces: row, amountMinor: 1, reason: 'ohne kind' },
    { replaces: row, withdraw: true, reason: 'ohne kind' },
  ]) {
    const res = refusal(fx, 'payroll_person_pay_set', { employeeId: p1, ...input });
    assert.deepEqual([res.error, res.capability ?? res.needs], ['permission_denied', 'hr.sensitive'], JSON.stringify(res));
  }
  assert.equal(pay(fx, { employeeId: p1, kind: 'other_jobs', pct: '40', validFrom: '2026-01-01' }).ok, true, 'a value that is no salary needs hr.payroll alone');
});

// --- US-Q04.33: two employments ------------------------------------------------------------------------------------

test('US-Q04.33: a second employment needs payroll.multiple_employments; hourly beside monthly holds, two monthly bases never overlap', (t) => {
  const { fx } = fixture(t);
  const { p1 } = fx.people;
  monthly(fx, p1, 800000, '2026-03-01');
  const second = { employeeId: p1, kind: 'basis', basis: 'hourly', amountMinor: 3500, employment: 2, validFrom: '2026-03-01' };
  assert.equal(refusal(fx, 'payroll_person_pay_set', second).error, 'multiple_employments_off');
  setting(fx, 'payroll.multiple_employments', 'on');
  const hourly = pay(fx, second);
  assert.deepEqual(person(fx, p1, '2026-03-01').employments.map((e) => [e.employment, e.basis, e.amountMinor, e.wagetypeNumber]), [[1, 'monthly', 800000, '1000'], [2, 'hourly', 3500, '1100']]);
  const clash = (validFrom, validTo) => refusal(fx, 'payroll_person_pay_set', { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 600000, employment: 3, validFrom, ...(validTo ? { validTo } : {}) });
  assert.equal(clash('2026-06-01').error, 'person_pay_overlap');
  assert.equal(clash('2026-01-01').error, 'person_pay_overlap', 'an open row that starts earlier runs into it');
  assert.equal(clash('2026-01-01', '2026-03-01').error, 'person_pay_overlap', 'one shared day is an overlap');
  pay(fx, { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 600000, employment: 3, validFrom: '2026-01-01', validTo: '2026-02-28' });
  // Turning the second employment into a monthly one by a correction is the same overlap.
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: p1, replaces: hourly.personPayId, basis: 'monthly', amountMinor: 1, reason: 'x' }).error, 'person_pay_overlap');
  // Off again: the rows stay and can still be ended, no new one is accepted.
  setting(fx, 'payroll.multiple_employments', 'off');
  pay(fx, { employeeId: p1, replaces: hourly.personPayId, validTo: '2026-12-31' });
  assert.equal(refusal(fx, 'payroll_person_pay_set', { ...second, employment: 4 }).error, 'multiple_employments_off');
});

// --- US-Q04.32: the waiver and the small-wage request ----------------------------------------------------------------

test('US-Q04.32 through the book: May paid on 25.05.2027, waived on 20.06.2027: late by default, in time under first_reduced_wage; a reversed run decides nothing', (t) => {
  const { fx } = fixture(t);
  const a = older(fx, 1, '1962-05-15');
  payWage(fx, a, '2027-04', '2027-04-23');
  payWage(fx, a, '2027-05', '2027-05-25');
  fx.clock.set('2027-06-20T08:00:00.000Z');
  const late = pay(fx, { employeeId: a, kind: 'ahv_waiver' });
  assert.deepEqual([late.validFrom, late.deadlineOn, late.warnings.map((w) => w.code)], ['2028-01-01', '2027-05-25', ['waiver_next_year']]);
  assert.deepEqual([person(fx, a, '2027-12-31').ahvWaiver, person(fx, a, '2028-01-01').ahvWaiver?.value], [null, true]);
  // The other reading, as a preview: it answers and writes nothing.
  setting(fx, 'payroll.freibetrag_waiver_deadline', 'first_reduced_wage');
  const preview = pay(fx, { employeeId: a, kind: 'ahv_waiver', preview: true });
  assert.deepEqual([preview.preview, preview.validFrom, preview.warnings], [true, '2027-06-01', undefined]);
  assert.equal(person(fx, a, '2027-07-01').ahvWaiver, null);
  // Declared in time on a day before the May wage, entered later: the declaration counts, not the entry.
  setting(fx, 'payroll.freibetrag_waiver_deadline', 'first_wage_after_age');
  assert.equal(pay(fx, { employeeId: a, kind: 'ahv_waiver', declaredOn: '2027-05-20', preview: true }).validFrom, '2027-06-01');
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: a, kind: 'ahv_waiver', declaredOn: '2027-06-21' }).field, 'declaredOn', 'no declaration from the future');
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: a, kind: 'ahv_waiver', validFrom: '2027-06-01' }).field, 'validFrom', 'the start is never typed');
  // The May run is reversed: no wage after the reference age is paid any more, so the same declaration is in time.
  const run = read(fx, 'list_payroll_net_pay_runs', { runMonth: '2027-05' }).runs[0];
  must(fx, 'reverse_entry', { entryId: run.entryId, date: '2027-06-20', reason: 'Falscher Betrag', idempotencyKey: key() });
  assert.equal(pay(fx, { employeeId: a, kind: 'ahv_waiver', preview: true }).validFrom, '2027-06-01');
});

test('US-Q04.32: a later year is decided by the first wage paid in it; a waiver holds year after year until it is taken back, on the same terms', (t) => {
  const { fx } = fixture(t);
  const a = older(fx, 2, '1960-03-02');
  payWage(fx, a, '2027-01', '2027-01-25');
  fx.clock.set('2027-03-12T08:00:00.000Z');
  const waived = pay(fx, { employeeId: a, kind: 'ahv_waiver' });
  assert.deepEqual([waived.validFrom, waived.warnings[0].code], ['2028-01-01', 'waiver_next_year']);
  assert.equal(person(fx, a, '2031-06-01').ahvWaiver.value, true, 'it never expires');
  payWage(fx, a, '2030-01', '2030-01-25');
  fx.clock.set('2030-01-20T08:00:00.000Z');
  assert.equal(pay(fx, { employeeId: a, kind: 'ahv_waiver', value: false, preview: true }).validFrom, '2030-01-01');
  fx.clock.set('2030-02-02T08:00:00.000Z');
  assert.equal(pay(fx, { employeeId: a, kind: 'ahv_waiver', value: false }).validFrom, '2031-01-01');
  assert.deepEqual([person(fx, a, '2030-12-31').ahvWaiver.value, person(fx, a, '2031-01-01').ahvWaiver.value], [true, false]);
});

test('US-Q04.32: a wage the book does not hold can be stated, a reason is asked of nobody (D204); without it the answer says that nothing decided; the profile must hold birth date and sex', (t) => {
  const { fx } = fixture(t);
  const a = older(fx, 3, '1960-03-02');
  fx.clock.set('2027-03-12T08:00:00.000Z');
  const open = pay(fx, { employeeId: a, kind: 'ahv_waiver', preview: true });
  assert.deepEqual([open.validFrom, open.warnings.map((w) => w.code)], ['2027-01-01', ['wage_payments_unknown']]);
  assert.equal(pay(fx, { employeeId: a, kind: 'ahv_waiver', firstWagePaidOn: '2027-01-25' }).validFrom, '2028-01-01');
  const none = refusal(fx, 'payroll_person_pay_set', { employeeId: fx.people.p1, kind: 'ahv_waiver' });
  assert.deepEqual([none.error, none.field], ['birth_date_missing', 'birthDate']);
});

test('US-Q04.32: a small-wage request of 10.11.2027 after the October wage holds from November and lists the months that stay free', (t) => {
  const { fx } = fixture(t);
  const a = older(fx, 4, '1990-04-04');
  payWage(fx, a, '2027-09', '2027-09-24');
  payWage(fx, a, '2027-10', '2027-10-25');
  fx.clock.set('2027-11-10T08:00:00.000Z');
  const asked = pay(fx, { employeeId: a, kind: 'small_wage' });
  assert.deepEqual([asked.validFrom, asked.paidMonthsFree], ['2027-11-01', ['2027-09', '2027-10']]);
  assert.deepEqual([person(fx, a, '2027-10-31').smallWageRequest, person(fx, a, '2027-11-01').smallWageRequest.value], [null, true]);
});

// --- US-Q04.31: insurers ---------------------------------------------------------------------------------------------

test('US-Q04.31: a contract has dated versions, rates per year and people with a code; a missing kind and a missing BVG plan are named', (t) => {
  const { fx } = fixture(t);
  const { p1 } = fx.people;
  const uvg = call(fx, 'payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster Unfall', contractNumber: 'U-1', validFrom: '2026-01-01' });
  const rates = [{ part: 'bu', code: 'A1', employerPct: '0.45' }, { part: 'nbu', code: 'A1', employeePct: '1.234' }];
  const entered = call(fx, 'payroll_insurer_set', { record: 'rates', contractId: uvg.contractId, year: 2026, rates });
  call(fx, 'payroll_insurer_set', { record: 'link', contractId: uvg.contractId, employeeId: p1, code: 'A1', validFrom: '2026-01-01' });
  call(fx, 'payroll_insurer_set', { record: 'contract', contractId: uvg.contractId, name: 'Muster Unfall neu', validFrom: '2027-01-01' });
  const on = (asOf) => read(fx, 'list_payroll_insurers', { asOf });
  const now = on('2026-06-01');
  assert.deepEqual(now.contracts.map((c) => [c.name, c.contractNumber, c.rates, c.people.map((x) => [x.employeeId, x.code])]), [['Muster Unfall', 'U-1', rates, [[p1, 'A1']]]]);
  assert.deepEqual(now.insurerMissing, ['ausgleichskasse', 'fak', 'uvgz', 'ktg', 'bvg']);
  assert.deepEqual(on('2027-01-01').contracts.map((c) => [c.name, c.contractNumber, c.rates]), [['Muster Unfall neu', 'U-1', null]], 'no rate slides into the next year');
  const taken = refusal(fx, 'payroll_insurer_set', { record: 'rates', contractId: uvg.contractId, year: 2026, rates });
  assert.deepEqual([taken.error, taken.insurerRowId], ['insurer_overlap', entered.insurerRowId]);
  assert.equal(refusal(fx, 'payroll_insurer_set', { record: 'rates', contractId: 'psh_contract_9', year: 2026, rates }).error, 'insurer_unknown');
  assert.equal(refusal(fx, 'payroll_insurer_set', { record: 'contract', contractId: uvg.contractId, kind: 'ktg', validFrom: '2028-01-01' }).field, 'kind');
  assert.deepEqual(person(fx, p1, '2026-06-01').insurers.map((l) => l.code), ['A1']);
  // BVG: 2'000.00 a month is 24'000.00 a year, above the 2026 threshold of 22'680.00; 1'890.00 is exactly on it.
  monthly(fx, p1, 189000, '2026-01-01');
  const codes = (day) => (person(fx, p1, day).warnings ?? []).map((w) => w.code);
  assert.deepEqual(codes('2026-06-01'), []);
  monthly(fx, p1, 200000, '2026-07-01');
  assert.deepEqual(codes('2026-07-01'), ['plan_missing']);
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: p1, kind: 'bvg_plan', plan: 'Kader', contractId: uvg.contractId, validFrom: '2026-07-01' }).error, 'insurer_unknown', 'a UVG contract is no pension fund');
  pay(fx, { employeeId: p1, kind: 'bvg_plan', plan: 'Basis', validFrom: '2026-07-01' });
  assert.deepEqual(codes('2026-07-01'), []);
});

test('US-Q04.31: a contract that rates or people name cannot be withdrawn; after them it can', (t) => {
  const { fx } = fixture(t);
  const c = call(fx, 'payroll_insurer_set', { record: 'contract', kind: 'ktg', name: 'Muster Taggeld', validFrom: '2026-01-01' });
  const link = call(fx, 'payroll_insurer_set', { record: 'link', contractId: c.contractId, employeeId: fx.people.p2, validFrom: '2026-01-01' });
  const back = (row) => ({ record: row === link ? 'link' : 'contract', replaces: row.insurerRowId, withdraw: true, reason: 'Doppelt erfasst' });
  assert.equal(refusal(fx, 'payroll_insurer_set', back(c)).error, 'insurer_in_use');
  call(fx, 'payroll_insurer_set', back(link));
  call(fx, 'payroll_insurer_set', back(c));
  assert.deepEqual(read(fx, 'list_payroll_insurers', { asOf: '2026-06-01' }).contracts, []);
});

// --- US-Q04.42: the year -----------------------------------------------------------------------------------------------

test('US-Q04.42: opening 2028 for three waivers writes four rows, once; the list alone writes nothing; a waiver taken back stays back', (t) => {
  const { fx, path, dir } = fixture(t, { file: true });
  const people = [older(fx, 5, '1960-03-02'), older(fx, 6, '1959-07-01'), older(fx, 7, '1958-11-30', 'f')];
  fx.clock.set('2027-01-04T08:00:00.000Z');
  const list = call(fx, 'payroll_year_open', { year: 2028 });
  assert.deepEqual([list.confirmed, list.waiversCarried, list.askAboutFreibetrag], [false, 0, undefined]);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('payroll-shadow')), [], 'the list creates no shadow file');
  const waivers = people.map((employeeId) => pay(fx, { employeeId, kind: 'ahv_waiver' }));
  fx.clock.set('2027-12-28T08:00:00.000Z');
  const before = shadowRows(path, fx.workspaceId, 'person_pay').length;
  const opened = call(fx, 'payroll_year_open', { year: 2028, confirm: true, idempotencyKey: 'open-2028' });
  assert.equal(opened.waiversCarried, 3);
  assert.ok(opened.missing.some((m) => m.code === 'statutory_value_missing' && m.key === 'ahv.rate_total_pct'), '2028 ships no rate yet');
  const count = () => [shadowRows(path, fx.workspaceId, 'person_pay').length - before, shadowRows(path, fx.workspaceId, 'years').length];
  assert.deepEqual(count(), [3, 1]);
  assert.deepEqual(call(fx, 'payroll_year_open', { year: 2028, confirm: true, idempotencyKey: 'open-2028' }), opened, 'the same key answers the same');
  assert.equal(call(fx, 'payroll_year_open', { year: 2028, confirm: true }).unchanged, true, 'another key finds nothing new');
  assert.deepEqual(count(), [3, 1]);
  const carried = person(fx, people[0], '2028-01-01').ahvWaiver;
  assert.deepEqual([carried.origin, carried.carriedFrom, carried.value], ['year_open', waivers[0].personPayId, true]);
  assert.equal(refusal(fx, 'payroll_person_pay_set', { employeeId: people[0], replaces: carried.personPayId, withdraw: true, reason: 'x' }).carriedFrom, waivers[0].personPayId);
  // Entered by mistake: taking the declaration back takes the carried year with it.
  pay(fx, { employeeId: people[0], replaces: waivers[0].personPayId, withdraw: true, reason: 'Falsche Person' });
  assert.equal(person(fx, people[0], '2028-06-01').ahvWaiver, null);
  assert.equal(person(fx, people[1], '2028-06-01').ahvWaiver.value, true);
});

test('US-Q04.42: a value counts as confirmed only as it was confirmed; a missing one is entered, confirmed, and then readable by the run', (t) => {
  const { fx } = fixture(t);
  const ctx = { store: fx.store, workspaceId: fx.workspaceId, clock: fx.clock, ids: fx.ids, actor: 'studio' };
  const at = (k, year = 2027) => realmRead(ctx, (realm) => confirmedStatutory(ctx, realm, { key: k, year }));
  assert.deepEqual([at('ahv.rate_total_pct').error, at('ahv.rate_total_pct').confirmed], ['statutory_value_missing', false]);
  call(fx, 'payroll_year_open', { year: 2027, confirm: true });
  assert.equal(at('ahv.rate_total_pct').value, '8.7');
  assert.deepEqual([at('in_kind.car_pct_month').error, at('in_kind.car_pct_month').confirmed], ['statutory_value_missing', undefined], 'missing, not merely unconfirmed');
  call(fx, 'payroll_statutory_set', { key: 'in_kind.car_pct_month', year: 2027, value: '0.9', note: 'Vom Treuhänder bestätigt' });
  assert.equal(at('in_kind.car_pct_month').confirmed, false);
  const again = call(fx, 'payroll_year_open', { year: 2027, confirm: true });
  assert.equal(again.unchanged, undefined);
  assert.equal(at('in_kind.car_pct_month').value, '0.9');
  call(fx, 'payroll_statutory_set', { key: 'ahv.rate_total_pct', year: 2027, value: '8.8', note: 'Nachträglich' });
  assert.equal(at('ahv.rate_total_pct').confirmed, false, 'a later change asks again');
});

test('US-Q04.42: opening a year names the official texts to look up again: rule texts of an older version, and values not read in a text of that year', (t) => {
  const { fx } = fixture(t);
  const at = (year) => call(fx, 'payroll_year_open', { year }).sourcesToCheck;
  const rules = (year) => at(year).filter((x) => x.kind === 'rule').map((x) => x.article.split(' ')[0]);
  assert.deepEqual(rules(2027), ['UVV', 'AHVV', 'Merkblatt', 'FamZG', 'Wegleitung']);
  assert.deepEqual(rules(2028).filter((r) => r === 'AHVV').length, 3, 'the texts read in the version of 2027 as well');
  assert.deepEqual(rules(2026), ['FamZG'], 'the others were read in the version of 2026');
  assert.match(at(2027).find((x) => x.article?.startsWith('AHVV')).note, /AS 2026 541/);
  const values = at(2027).filter((x) => x.kind === 'value');
  assert.ok(values.some((x) => x.keys.includes('alv.rate_total_pct')));
  assert.ok(!values.some((x) => x.keys.includes('ahv.rate_total_pct')), 'read in the text of 2027');
  assert.ok(at(2027).every((x) => /^https:\/\/([a-z.]+\.admin|www\.ahv-iv)\.ch\//.test(x.source)));
  assert.deepEqual(call(fx, 'payroll_year_open', { year: 2027, confirm: true }).sourcesToCheck, at(2027), 'the confirmation names them too');
});

test('US-Q04.31: a FAK contract carries its own rate, split and ceiling per canton; without one entered there is none, and nothing is assumed', (t) => {
  const { fx } = fixture(t);
  const { contractId } = call(fx, 'payroll_insurer_set', { record: 'contract', kind: 'fak', name: 'Muster Familienausgleichskasse', validFrom: '2027-01-01' });
  const rates = [
    { part: 'fak', canton: 'BE', employerPct: '1.5' },
    { part: 'fak', canton: 'VS', employeePct: '0.17', employerPct: '2.5', ceilingMinor: 14820000 },
  ];
  assert.deepEqual(call(fx, 'payroll_year_open', { year: 2027 }).missing.filter((m) => m.contractId === contractId), [{ code: 'insurer_rates_missing', year: 2027, contractId }]);
  call(fx, 'payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates });
  assert.deepEqual(call(fx, 'payroll_year_open', { year: 2027 }).insurers.find((i) => i.contractId === contractId).rates, rates);
});

test('US-Q04.42, .32: payroll.freibetrag_reminder names everyone past the reference age, with their waiver', (t) => {
  const { fx } = fixture(t);
  const a = older(fx, 8, '1960-03-02');
  older(fx, 9, '1995-03-02');
  setting(fx, 'payroll.freibetrag_reminder', 'on');
  assert.deepEqual(call(fx, 'payroll_year_open', { year: 2027 }).askAboutFreibetrag, [{ employeeId: a, name: 'Balz Rentnerhofer 8', waiver: false }]);
});

// --- Realm, tenant, idempotency, migration ---------------------------------------------------------------------------

test('L3 §H-TENANT and idempotency on rows: another workspace reads and names nothing of W-A; a repeated key writes one row and a changed one is refused', (t) => {
  const { fx, path } = fixture(t, { file: true });
  const { p1 } = fx.people;
  const input = { employeeId: p1, kind: 'basis', basis: 'monthly', amountMinor: 600000, validFrom: '2026-01-01', idempotencyKey: 'l3-once' };
  const first = pay(fx, input);
  assert.deepEqual(pay(fx, input), first);
  assert.equal(shadowRows(path, fx.workspaceId, 'person_pay').length, 1);
  assert.deepEqual(rest(fx, 'payroll_person_pay_set', { ...input, amountMinor: 700000 }).body.fields, ['amountMinor'], 'the same key with another amount');
  assert.equal(shadowRows(path, fx.workspaceId, 'person_pay').length, 1);
  const contract = call(fx, 'payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  const wsB = getAction('create_workspace').run(fx.deps, { name: 'Zweite Muster AG', idempotencyKey: 'l3-ws-b' }).workspaceId;
  const b = { ...fx, workspaceId: wsB };
  assert.equal(refusal(b, 'payroll_person_pay_set', { ...input, idempotencyKey: key() }).error, 'reference_other_workspace');
  assert.equal(rest(b, 'payroll_person_pay_get', { employeeId: p1 }).body.error, 'not_found');
  assert.deepEqual(read(b, 'list_payroll_insurers', { asOf: '2026-06-01', history: true }).history, []);
  assert.equal(refusal(b, 'payroll_insurer_set', { record: 'rates', contractId: contract.contractId, year: 2026, rates: [{ part: 'total', employeePct: '5' }] }).error, 'insurer_unknown');
  assert.equal(refusal(b, 'payroll_insurer_set', { record: 'link', contractId: contract.contractId, employeeId: p1, validFrom: '2026-01-01' }).error, 'reference_other_workspace');
});

test('L3 §H-TENANT in the live realm: two workspaces share the tables, and rows of the other one are never read, not even for the same person id', (t) => {
  const { fx } = fixture(t);
  const wsB = getAction('create_workspace').run(fx.deps, { name: 'Zweite Muster AG', idempotencyKey: 'l3-live-b' }).workspaceId;
  const b = { ...fx, workspaceId: wsB };
  for (const ws of [fx.workspaceId, wsB]) {
    fx.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio')").run(ws);
    recordPromotion(fx.db, ws);
  }
  const { p1 } = fx.people;
  assert.equal(monthly(fx, p1, 600000, '2026-01-01').realm, 'live');
  const contract = call(fx, 'payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  assert.deepEqual(read(b, 'list_payroll_insurers', { asOf: '2026-06-01', history: true }), { ...read(b, 'list_payroll_insurers', { asOf: '2026-06-01', history: true }), contracts: [], history: [] });
  assert.equal(refusal(b, 'payroll_insurer_set', { record: 'rates', contractId: contract.contractId, year: 2026, rates: [{ part: 'total', employeePct: '5' }] }).error, 'insurer_unknown');
  // A row of W-B that names W-A's person (no verb writes one) must stay out of W-A's answer.
  const cols = fx.db.prepare('PRAGMA table_info(payroll_person_pay)').all().map((c) => c.name);
  const row = { ...fx.db.prepare('SELECT * FROM payroll_person_pay WHERE workspace_id = ?').get(fx.workspaceId), id: 'ppay_foreign', workspace_id: wsB, amount_minor: 999900 };
  fx.db.prepare(`INSERT INTO payroll_person_pay (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`).run(row);
  assert.deepEqual(person(fx, p1, '2026-06-01').employments.map((e) => e.amountMinor), [600000]);
  // A year opened by W-A confirms nothing for W-B.
  call(fx, 'payroll_year_open', { year: 2027, confirm: true });
  const at = (ws) => realmRead({ store: fx.store, workspaceId: ws, clock: fx.clock, ids: fx.ids, actor: 'studio' }, (realm) => confirmedStatutory({ store: fx.store, workspaceId: ws, clock: fx.clock, ids: fx.ids, actor: 'studio' }, realm, { key: 'ahv.rate_total_pct', year: 2027 }));
  assert.equal(at(fx.workspaceId).value, '8.7');
  assert.equal(at(wsB).confirmed, false);
});

for (const [generation, gone] of [[1, ['insurers', 'person_pay', 'years', 'ytd', 'run_drafts', 'run_draft_lines']], [2, ['ytd', 'run_drafts', 'run_draft_lines']]]) test(`L3, L4 migration: a shadow file of generation ${generation} gains the new tables on the next write and keeps every row; a live book gains them too`, (t) => {
  const { fx, path } = fixture(t, { file: true });
  assert.equal(SHADOW_GENERATION, 5);
  call(fx, 'payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis' });
  const file = shadowPathOf(path, fx.workspaceId);
  const old = new Database(file);
  for (const table of gone) old.exec(`DROP TABLE payroll_shadow_${table}`);
  old.pragma(`user_version = ${generation}`);
  old.close();
  const before = shadowRows(path, fx.workspaceId, 'wagetypes');
  assert.deepEqual(person(fx, fx.people.p1, '2026-06-01').employments, [], 'a read of the older file answers');
  assert.deepEqual([read(fx, 'list_payroll_runs', {}).runs, read(fx, 'list_payroll_ytd', {}).imports], [[], []]);
  monthly(fx, fx.people.p1, 600000, '2026-01-01');
  assert.deepEqual(shadowRows(path, fx.workspaceId, 'wagetypes'), before);
  assert.equal(shadowRows(path, fx.workspaceId, 'person_pay').length, 1);
  const now = new Database(file, { readonly: true });
  assert.equal(now.pragma('user_version', { simple: true }), 5);
  const names = now.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const table of gone) assert.ok(names.includes(`payroll_shadow_${table}`), table);
  now.close();

  const live = fixture(t).fx;
  live.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', '2026-12-01T08:00:00.000Z', 'studio')").run(live.workspaceId);
  recordPromotion(live.db, live.workspaceId);
  call(live, 'payroll_wagetype_set', { number: '1000', name: 'Monatslohn Basis' });
  for (const table of gone) live.db.exec(`DROP TABLE payroll_${table}`);
  // Read before any L3 write: the L2 rows are all there, the new tables read as empty, and the read creates nothing.
  assert.equal(read(live, 'list_payroll_wagetypes', { number: '1000' }).wagetypes[0].name, 'Monatslohn Basis');
  assert.deepEqual(person(live, live.people.p1, '2026-06-01').employments, []);
  assert.deepEqual(read(live, 'list_payroll_insurers', {}).contracts, []);
  assert.deepEqual([read(live, 'list_payroll_runs', {}).runs, read(live, 'list_payroll_ytd', {}).imports], [[], []]);
  assert.equal(call(live, 'payroll_year_open', { year: 2027 }).confirmed, false);
  assert.equal(live.db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'payroll_person_pay'").get().c, gone.includes('person_pay') ? 0 : 1);
  assert.equal(monthly(live, live.people.p1, 600000, '2026-01-01').realm, 'live');
  assert.deepEqual(INHOUSE_TABLES.map((x) => live.db.prepare(`SELECT COUNT(*) AS c FROM payroll_${x.name}`).get().c > 0), [true, false, false, true, false, false, false, false]);
  assert.equal(person(live, live.people.p1, '2026-06-01').employments[0].amountMinor, 600000);
  // In the live realm the book's own claim answers a spent key: the same answer, or the field that differs.
  const twice = { employeeId: live.people.p2, kind: 'other_jobs', pct: '40', validFrom: '2026-01-01', idempotencyKey: 'l3-live-once' };
  const once = pay(live, twice);
  assert.deepEqual(pay(live, twice), once);
  assert.deepEqual(rest(live, 'payroll_person_pay_set', { ...twice, pct: '60' }).body.fields, ['pct']);
  assert.equal(live.db.prepare("SELECT COUNT(*) AS c FROM payroll_person_pay WHERE kind = 'other_jobs'").get().c, 1);
});

test('L3 reference_missing: a cost centre the book no longer holds is named on the pay row that uses it', (t) => {
  const { fx } = fixture(t);
  const kst = call(fx, 'create_cost_center', { code: 'KST-77', name: 'Kurz' }).costCenterId;
  monthly(fx, fx.people.p1, 100000, '2026-01-01', { costCenterId: kst });
  fx.db.pragma('foreign_keys = OFF');
  fx.db.prepare('DELETE FROM cost_center WHERE id = ?').run(kst);
  const got = person(fx, fx.people.p1, '2026-06-01');
  assert.deepEqual([got.employments[0].referenceMissing, got.warnings.map((w) => w.code)], [['cost_center_id'], ['reference_missing']]);
});
