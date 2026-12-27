// @ts-nocheck
// Independent code critic of Lohn slice L3, round 2 (on fbeafa76e7): the repairs of round 1 and what they touch.
// Report: `docs/specs/critic/lohn-l3-code-critic.md`.
//
// SYNTHETIC BY CONSTRUCTION: every person, birth date, AHV number, IBAN, wage, insurer and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { capAcross, freibetragAcross } from '../../dist/core/payroll/inhouse/caps.js';
import { confirmedStatutory } from '../../dist/core/payroll/inhouse/yearOpen.js';
import { paidWagesOf } from '../../dist/core/payroll/inhouse/bookFacts.js';
import { realmRead } from '../../dist/core/payroll/inhouse/realm.js';
import { rest } from './guard-support.mjs';
import { setup } from './lohn-l3-critic-support.mjs';

const sum = (a) => a.reduce((n, x) => n + x, 0);

test('C35 US-Q04.33: over 20000 random splits, negative parts included, the parts sum to the whole under the limit and no part exceeds its base', () => {
  let seed = 20261222;
  const rnd = (n) => ((seed = (seed * 48271) % 2147483647) % n);
  for (let i = 0; i < 20000; i += 1) {
    const bases = Array.from({ length: 1 + rnd(4) }, () => rnd(2000000) - 600000);
    const limit = rnd(2500000);
    const whole = sum(bases);
    const capped = capAcross(bases, limit);
    const liable = freibetragAcross(bases, limit);
    const at = JSON.stringify({ bases, limit, capped, liable });
    assert.equal(sum(capped), Math.min(whole, limit), at);
    assert.equal(sum(liable), whole <= 0 ? whole : Math.max(0, whole - limit), at);
    for (const [k, b] of bases.entries()) for (const part of [capped[k], liable[k]]) assert.ok(part <= b && (b <= 0 ? part === b : part >= 0), at);
  }
});

test('C36 US-Q04.31: a wage type taken back into use never names a pension contract that is withdrawn', (t) => {
  const w = setup(t);
  w.setting('payroll.custom_wagetypes', 'on');
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  w.call('payroll_wagetype_set', { number: '2200', bvg: [c.contractId] });
  assert.equal(w.raw('payroll_insurer_set', { record: 'contract', replaces: c.insurerRowId, withdraw: true, reason: 'Irrtum' }).body.error, 'insurer_in_use');
  w.call('payroll_wagetype_retire', { number: '2200', reason: 'nicht gebraucht' });
  const gone = w.raw('payroll_insurer_set', { record: 'contract', replaces: c.insurerRowId, withdraw: true, reason: 'Irrtum' }).body;
  const back = w.raw('payroll_wagetype_set', { number: '2200', reactivate: true }).body;
  assert.ok(gone.error === 'insurer_in_use' || back.error === 'insurer_unknown', JSON.stringify({ gone, back }).slice(0, 600));
});

test('C37 US-Q04.32, .42: over three opened years a take-back, its withdrawal and a new declaration each decide every carried year', (t) => {
  const w = setup(t);
  const a = w.older(1, '1960-03-02');
  const on = () => ['2027-06-01', '2028-06-01', '2029-06-01', '2030-06-01'].map((d) => w.get(a, d).ahvWaiver?.value ?? null);
  w.at('2027-01-04');
  w.pay({ employeeId: a, kind: 'ahv_waiver' });
  for (const year of [2028, 2029, 2030]) assert.equal(w.call('payroll_year_open', { year, confirm: true }).waiversCarried, 1);
  assert.deepEqual(on(), [true, true, true, true]);
  w.payWage(a, '2028-01', '2028-01-25');
  w.at('2028-02-10');
  const late = w.pay({ employeeId: a, kind: 'ahv_waiver', value: false });
  assert.equal(late.validFrom, '2029-01-01');
  assert.deepEqual(on(), [true, true, false, false]);
  assert.equal(w.call('payroll_year_open', { year: 2029, confirm: true }).waiversCarried, 0);
  const undone = w.pay({ employeeId: a, replaces: late.personPayId, withdraw: true, reason: 'Irrtum' });
  assert.equal(undone.withdrawn, true);
  assert.deepEqual(on(), [true, true, true, true]);
  w.pay({ employeeId: a, kind: 'ahv_waiver', value: false });
  w.at('2029-01-05');
  assert.equal(w.pay({ employeeId: a, kind: 'ahv_waiver' }).validFrom, '2029-01-01');
  assert.deepEqual(on(), [true, true, true, true]);
  assert.equal(w.call('payroll_year_open', { year: 2030, confirm: true }).waiversCarried, 1);
  assert.equal(w.call('payroll_year_open', { year: 2030, confirm: true }).waiversCarried, 0, 'carried once');
  assert.deepEqual(on(), [true, true, true, true]);
});

test('C38 US-Q04.42, .44: a value of a canton and a general one that change on different days are confirmed each from its day; a later unconfirmed change asks from its day only', (t) => {
  const w = setup(t);
  const key = 'ahv.rate_total_pct';
  const set = (value, validFrom, canton) => w.call('payroll_statutory_set', { key, year: 2027, value, validFrom, note: 'Beispiel', ...(canton ? { canton } : {}) });
  const at = (asOf, canton) => {
    const r = realmRead(w.ctx(), (realm) => confirmedStatutory(w.ctx(), realm, { key, year: 2027, asOf, ...(canton ? { canton } : {}) }));
    return r.ok ? r.value : r.error;
  };
  set('9', '2027-04-01');
  set('7', '2027-07-01', 'BE');
  w.call('payroll_year_open', { year: 2027, confirm: true });
  const base = at('2027-01-31');
  assert.match(base, /^\d/);
  assert.deepEqual([at('2027-03-31'), at('2027-04-01'), at('2027-12-31')], [base, '9', '9']);
  assert.deepEqual([at('2027-01-31', 'BE'), at('2027-06-30', 'BE'), at('2027-07-01', 'BE'), at('2027-07-01', 'ZH')], [base, '9', '7', '9']);
  set('9.5', '2027-10-01');
  assert.deepEqual([at('2027-09-30'), at('2027-10-01'), at('2027-10-01', 'BE')], ['9', 'statutory_value_missing', '7']);
  w.call('payroll_year_open', { year: 2027, confirm: true });
  assert.equal(at('2027-10-01'), '9.5');
});

test('C39 US-Q04.32, R-L62, R-L63: a reversed run with a carried negative net is no paid month, and a statement may then name an earlier month', (t) => {
  const w = setup(t);
  const a = w.older(2, '1990-04-04');
  w.setting('payroll.negative_net', 'carry_forward');
  w.at('2027-10-25');
  const run = w.call('payroll_net_pay', {
    runMonth: '2027-10', bankAccountId: w.fx.bankAccountId, executionDate: '2027-10-25', overrideReason: 'Zahltag im Test', confirm: true,
    lines: [{ employeeId: a, netMinor: -8000 }, { employeeId: w.fx.people.p1, netMinor: 423133 }],
  });
  assert.deepEqual(paidWagesOf(w.ctx(), a).map((x) => x.month), ['2027-10']);
  assert.equal(w.raw('payroll_person_pay_set', { employeeId: a, kind: 'small_wage', lastPaidMonth: '2027-09', reason: 'Beleg' }).body.lastPaidMonth, '2027-10');
  const { entry_id: entryId } = w.fx.db.prepare("SELECT entry_id FROM payroll_net_pay_runs WHERE run_month = '2027-10'").get();
  assert.ok(run.ok);
  const back = rest(w.fx, 'reverse_entry', { entryId, reason: 'falscher Lauf', idempotencyKey: 'c39-rev' }).body;
  assert.equal(back.ok, true, JSON.stringify(back).slice(0, 400));
  assert.deepEqual(paidWagesOf(w.ctx(), a), []);
  assert.equal(w.pay({ employeeId: a, kind: 'small_wage', lastPaidMonth: '2027-09', reason: 'Beleg' }).validFrom, '2027-10-01');
});

test('C40 US-Q04.31, R-L65: two rate lines that are each the special one for the same person are refused (one by code, one by canton)', (t) => {
  const w = setup(t);
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'ktg', name: 'Muster Taggeld', validFrom: '2026-01-01' });
  const { body } = w.raw('payroll_insurer_set', {
    record: 'rates', contractId: c.contractId, year: 2026,
    rates: [{ part: 'ktg', code: 'A1', employeePct: '0.5' }, { part: 'ktg', canton: 'BE', employeePct: '0.9' }],
  });
  assert.equal(body.error, 'invalid_input', 'a person with code A1 working in BE has both lines, and neither goes before the other');
});

test('C41 US-Q04.33: no order of entries, ends, corrections and withdrawals leaves two monthly bases on one day', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.setting('payroll.multiple_employments', 'on');
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 48271) % 2147483647) % n);
  const day = () => `2026-${String(1 + rnd(12)).padStart(2, '0')}-${rnd(2) ? '01' : '15'}`;
  const days = [];
  for (let m = 1; m <= 12; m += 1) for (const d of ['01', '14', '15', '28']) days.push(`2026-${String(m).padStart(2, '0')}-${d}`);
  let accepted = 0;
  const ids = [];
  for (let i = 0; i < 160; i += 1) {
    const act = rnd(4);
    const input = act <= 1 || ids.length === 0
      ? { kind: 'basis', basis: rnd(3) ? 'monthly' : 'hourly', amountMinor: 400000, employment: 1 + rnd(3), validFrom: day(), ...(rnd(2) ? { validTo: day() } : {}) }
      : act === 2 ? { replaces: ids[rnd(ids.length)], withdraw: true, reason: 'Versuch' } : { replaces: ids[rnd(ids.length)], reason: 'Versuch', ...(rnd(2) ? { validFrom: day() } : { validTo: rnd(2) ? null : day() }), ...(rnd(2) ? { basis: 'monthly' } : {}) };
    const { body } = w.raw('payroll_person_pay_set', { employeeId: p1, ...input });
    assert.notEqual(body.error, 'unexpected_error', JSON.stringify({ input, body }));
    if (!body.ok) continue;
    accepted += 1;
    if (!body.withdrawn) ids.push(body.personPayId);
    for (const d of days) {
      const monthly = w.get(p1, d).employments.filter((e) => e.basis === 'monthly');
      assert.ok(monthly.length <= 1, `${d} after step ${i}: ${JSON.stringify(input)}`);
    }
  }
  assert.ok(accepted > 20, `${accepted} accepted`);
});

for (const live of [false, true]) {
  test(`C42 US-Q04.31: in the ${live ? 'live' : 'shadow'} realm a plan and a wage type hold their contract until they let it go, and a withdrawn contract is not named again`, (t) => {
    const w = setup(t, { live });
    const { p1 } = w.fx.people;
    const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
    const plan = w.pay({ employeeId: p1, kind: 'bvg_plan', plan: 'Kader', contractId: c.contractId, validFrom: '2026-01-01' });
    const withdraw = () => w.raw('payroll_insurer_set', { record: 'contract', replaces: c.insurerRowId, withdraw: true, reason: 'Irrtum' }).body;
    assert.equal(withdraw().error, 'insurer_in_use');
    const moved = w.pay({ employeeId: p1, replaces: plan.personPayId, contractId: null, reason: 'ohne Vertrag' });
    w.call('payroll_wagetype_set', { number: '2200', bvg: [c.contractId] });
    assert.equal(withdraw().error, 'insurer_in_use');
    w.call('payroll_wagetype_set', { number: '2200', bvg: 'all' });
    assert.equal(withdraw().ok, true);
    assert.equal(w.raw('payroll_person_pay_set', { employeeId: p1, replaces: moved.personPayId, contractId: c.contractId, reason: 'doch' }).body.error, 'insurer_unknown');
    assert.equal(w.raw('payroll_wagetype_set', { number: '2200', bvg: [c.contractId] }).body.error, 'insurer_unknown');
  });
}

test('C43 US-Q04.42: a contract is listed in a year it is in force on some day of, once, and in no other year', (t) => {
  const w = setup(t);
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster A', validFrom: '2026-03-01', validTo: '2026-06-30' });
  w.call('payroll_insurer_set', { record: 'contract', contractId: c.contractId, name: 'Muster B', validFrom: '2027-12-31', validTo: '2028-01-01' });
  const listed = (year) => w.call('payroll_year_open', { year }).insurers.map((i) => i.name);
  assert.deepEqual([2025, 2026, 2027, 2028, 2029].map(listed), [[], ['Muster A'], ['Muster B'], ['Muster B'], []]);
});

test('C44 US-Q04.32, R-L52, R-L63: statements at the edges: the reference day itself, the day the book holds, a day after the declaration', (t) => {
  const w = setup(t);
  const a = w.older(3, '1962-06-15');
  w.at('2027-06-20');
  const say = (firstWagePaidOn, more = {}) => w.raw('payroll_person_pay_set', { employeeId: a, kind: 'ahv_waiver', preview: true, firstWagePaidOn, reason: 'Beleg', ...more }).body;
  assert.equal(say('2027-06-14').error, 'invalid_input');
  assert.deepEqual([say('2027-06-15').validFrom, say('2027-06-20').validFrom, say('2027-06-25').validFrom], ['2028-01-01', '2027-07-01', '2027-07-01']);
  w.payWage(a, '2027-06', '2027-06-25');
  w.at('2027-06-28');
  assert.equal(say('2027-06-25').validFrom, '2028-01-01');
  assert.equal(say('2027-06-26').error, 'invalid_input');
  assert.equal(say('2027-06-25', { declaredOn: '2027-06-25' }).validFrom, '2027-07-01');
});

test('C45 US-Q04.32, R-L62: a month settled by a claim-only run (payroll.claim_only_list = post) is a paid month too; the negative net of another person is not', (t) => {
  const w = setup(t);
  const [a, b] = [w.older(4, '1990-04-04'), w.older(5, '1991-05-05')];
  w.setting('payroll.negative_net', 'carry_forward');
  w.setting('payroll.claim_only_list', 'post');
  for (const e of [a, b]) w.payWage(e, e === a ? '2027-08' : '2027-09', e === a ? '2027-08-25' : '2027-09-24');
  w.at('2027-10-25');
  const run = w.call('payroll_net_pay', { runMonth: '2027-10', bankAccountId: w.fx.bankAccountId, executionDate: '2027-10-25', overrideReason: 'Zahltag im Test', confirm: true, lines: [{ employeeId: a, netMinor: -8000 }] });
  assert.ok(run.claimRunId, JSON.stringify(run).slice(0, 400));
  const second = w.raw('payroll_net_pay', { runMonth: '2027-10', bankAccountId: w.fx.bankAccountId, executionDate: '2027-10-25', overrideReason: 'Zahltag im Test', confirm: true, lines: [{ employeeId: a, netMinor: 1000 }] }).body;
  assert.match(second.error, /already_paid/, 'the book itself calls the month paid');
  w.at('2027-11-10');
  assert.equal(w.pay({ employeeId: b, kind: 'small_wage' }).validFrom, '2027-10-01');
  const { validFrom } = w.pay({ employeeId: a, kind: 'small_wage' });
  assert.equal(validFrom, '2027-11-01');
});

test('C46 US-Q04.32, R-L62, §H-TENANT: the carried negative net of one person in a shared run is no paid month of another (mutant N1)', (t) => {
  const w = setup(t);
  const [a, b] = [w.older(6, '1990-04-04'), w.older(7, '1991-05-05')];
  w.setting('payroll.negative_net', 'carry_forward');
  w.payWage(b, '2027-09', '2027-09-24');
  w.at('2027-10-25');
  w.call('payroll_net_pay', {
    runMonth: '2027-10', bankAccountId: w.fx.bankAccountId, executionDate: '2027-10-25', overrideReason: 'Zahltag im Test', confirm: true,
    lines: [{ employeeId: a, netMinor: -8000 }, { employeeId: w.fx.people.p1, netMinor: 423133 }],
  });
  assert.deepEqual([a, b].map((e) => paidWagesOf(w.ctx(), e).map((x) => x.month)), [['2027-10'], ['2027-09']]);
});

test('C47 US-Q04.42, R-L60: before 2028 the list names the texts of the rules this slice itself applies, AHVV Art. 6quater (waiver) and Art. 34d (small wage), read in the version of 2027', (t) => {
  const w = setup(t);
  const texts = JSON.stringify(w.call('payroll_year_open', { year: 2028 }).sourcesToCheck);
  assert.match(texts, /6quater/);
  assert.match(texts, /34d/);
});

test('C48 US-Q04.31, R-L65: neighbouring lines are taken (men and women, ages that follow each other, wage bands that touch), lines that share one age or one franc are refused (mutants N6 to N8)', (t) => {
  const w = setup(t);
  const c = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  let year = 2025;
  const set = (one, two) => {
    const { body } = w.raw('payroll_insurer_set', { record: 'rates', contractId: c.contractId, year: (year += 1), rates: [{ part: 'risk', employeePct: '1', ...one }, { part: 'risk', employeePct: '2', ...two }] });
    return body.ok ? 'taken' : body.error;
  };
  assert.deepEqual([
    set({ sex: 'f' }, { sex: 'm' }), set({ ageFrom: 25, ageTo: 34 }, { ageFrom: 35, ageTo: 44 }), set({ ceilingMinor: 100000 }, { floorMinor: 100000 }),
  ], ['taken', 'taken', 'taken']);
  assert.deepEqual([
    set({ sex: 'f' }, {}), set({ ageFrom: 25, ageTo: 35 }, { ageFrom: 35, ageTo: 44 }), set({ ceilingMinor: 100001 }, { floorMinor: 100000 }),
  ], ['invalid_input', 'invalid_input', 'invalid_input']);
});

test('C49 US-Q04.42: a value entered only from 1 July of a year without a shipped one stays named as missing, and a January run gets none (mutant N16)', (t) => {
  const w = setup(t);
  const key = 'ahv.rate_total_pct';
  const ask = (more = {}) => w.call('payroll_year_open', { year: 2028, ...more }).missing.some((m) => m.key === key);
  assert.equal(ask(), true);
  w.call('payroll_statutory_set', { key, year: 2028, value: '9', validFrom: '2028-07-01', note: 'Beispiel' });
  assert.equal(ask({ confirm: true }), true);
  const at = (asOf) => realmRead(w.ctx(), (realm) => confirmedStatutory(w.ctx(), realm, { key, year: 2028, asOf }));
  assert.deepEqual([at('2028-01-31').error, at('2028-07-31').value], ['statutory_value_missing', '9']);
  w.call('payroll_statutory_set', { key, year: 2028, value: '8.9', note: 'Beispiel' });
  assert.equal(ask(), false);
});

test('C50 US-Q04.32, .33: a stated last month equal to the one the book holds is taken; the employments come by number also when the second was entered first (mutants N21, N26)', (t) => {
  const w = setup(t);
  const a = w.older(8, '1990-04-04');
  w.setting('payroll.multiple_employments', 'on');
  w.payWage(a, '2027-09', '2027-09-24');
  assert.equal(w.pay({ employeeId: a, kind: 'small_wage', lastPaidMonth: '2027-09', reason: 'Beleg' }).validFrom, '2027-10-01');
  w.pay({ employeeId: a, kind: 'basis', basis: 'hourly', amountMinor: 3500, employment: 2, validFrom: '2027-01-01' });
  w.basis(a, 300000, '2027-01-01');
  assert.deepEqual(w.get(a, '2027-06-01').employments.map((e) => e.employment), [1, 2]);
});

test('C51 US-Q04.33, R-L53: with payroll.multiple_employments off again a row of employment 2 may be ended, not given another amount (mutant N33)', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.setting('payroll.multiple_employments', 'on');
  const { personPayId } = w.pay({ employeeId: p1, kind: 'basis', basis: 'hourly', amountMinor: 3500, employment: 2, validFrom: '2026-01-01' });
  w.setting('payroll.multiple_employments', 'off');
  assert.equal(w.raw('payroll_person_pay_set', { employeeId: p1, replaces: personPayId, amountMinor: 3600, reason: 'Tippfehler' }).body.error, 'multiple_employments_off');
  assert.equal(w.raw('payroll_person_pay_set', { employeeId: p1, replaces: personPayId, validTo: '2026-06-30' }).body.ok, true);
});
