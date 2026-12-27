// @ts-nocheck
// Support of the Lohn L4 run tests: the hand-off fixture book with people hired for the test. SYNTHETIC BY CONSTRUCTION:
// names, AHV numbers, IBANs and wages are invented.

import assert from 'node:assert/strict';

import { setup, key } from './lohn-l3-critic-support.mjs';
import { inventedAhv, must, rest } from './guard-support.mjs';
import { recordPromotion } from './promotions-support.mjs';

export { key, must, rest };
export const IBAN = 'CH9300762011623852957';
export const MONTH = '2026-06';

let n = 0;

/** The fixture book on 15.07.2026 or `day`, with `hire`, a run step by step, and the refusal of a verb. */
export function runBook(t, { day = '2026-07-15', ...opts } = {}) {
  const w = setup(t, opts);
  w.at(day);
  /**
   * A person with a monthly wage; `amountMinor: null` hires without pay. Born 2012: too young for the AHV in every year these
   * tests run in, so the tests about wages have no contribution lines (`lohn-l5-*` has the others).
   */
  const hire = ({ startsOn = '2026-01-01', endsOn, amountMinor = 600000, basis = 'monthly', iban = IBAN, workCanton = 'BE', birthDate = '2012-03-14', sex } = {}) => {
    n += 1;
    const ahvNr = inventedAhv(`31415926${n % 10}`);
    const { employeeId } = must(w.fx, 'hr_employee_upsert', { employee: { firstName: 'Orsina', lastName: `Probenhalder ${n}`, ahvNr, employmentPct: 100, startsOn, ...(endsOn === undefined ? {} : { endsOn }) }, idempotencyKey: key() });
    must(w.fx, 'payroll_profile_set', { employeeId, profile: { residenceCanton: workCanton, workCanton, personnelNumber: `T-${n}`, birthDate, ...(sex === undefined ? {} : { sex }) }, idempotencyKey: key() });
    if (iban !== null) must(w.fx, 'payroll_payout_profile_set', { employeeId, iban, idempotencyKey: key() });
    if (amountMinor !== null) w.pay({ employeeId, kind: 'basis', basis, amountMinor, validFrom: startsOn });
    return { id: employeeId, ahvNr, personnelNumber: `T-${n}` };
  };
  const refusal = (verb, input) => {
    const { body } = w.raw(verb, input);
    assert.equal(body?.ok, false, `${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const draft = (month = MONTH, more = {}) => w.call('payroll_run_create', { month, ...more }).draftId;
  const calculate = (draftId, more = {}) => w.call('payroll_run_calculate', { draftId, ...more });
  const review = (draftId) => w.call('payroll_run_review', { draftId });
  /** A released run of `month`. `giveBack`: the person confirms the pension contributions it gives back. */
  const release = (month = MONTH, { giveBack = false, ...more } = {}) => {
    const draftId = draft(month);
    calculate(draftId, more);
    const { version } = review(draftId);
    return { draftId, ...w.call('payroll_run_release', { draftId, ...(giveBack ? { givenBackConfirmed: true, expectedVersion: version } : {}) }) };
  };
  /** The person's pay row in force corrected to another amount (the row named in `replaces`). */
  const raise = (employeeId, amountMinor) => {
    const rows = w.rows('person_pay').filter((r) => r.employee_id === employeeId && r.kind === 'basis');
    const row = rows[rows.length - 1];
    return w.pay({ employeeId, kind: 'basis', basis: row.basis, amountMinor, validFrom: row.valid_from, replaces: row.id, reason: 'Falscher Lohn erfasst' });
  };
  /** Pay these people their month in the hand-off's own pay step. */
  const payOut = (runMonth, lines, executionDate) => must(w.fx, 'payroll_net_pay', { runMonth, bankAccountId: w.fx.bankAccountId, lines, executionDate, overrideReason: 'Zahltag im Test', confirm: true, idempotencyKey: key() });
  const of = (answer, employeeId) => answer.lines.filter((l) => l.employeeId === employeeId).map((l) => l.amountMinor);
  const codes = (flags, employeeId) => flags.filter((f) => employeeId === undefined || f.employeeId === employeeId).map((f) => f.code);
  const promote = (workspaceId, more = {}) => recordPromotion(w.fx.db, workspaceId, more);
  return { ...w, promote, hire, refusal, draft, calculate, review, release, raise, payOut, of, codes };
}
