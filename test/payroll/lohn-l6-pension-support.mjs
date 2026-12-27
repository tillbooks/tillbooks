// @ts-nocheck
// Support of the Lohn L6 pension tests: a live book in December 2027 with a pension contract, people, plans and answers.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, fund and plan is invented.

import { key, must, runBook } from './lohn-l4-run-support.mjs';

export const RATES = [{ part: 'saving', employeePct: '5', employerPct: '5' }, { part: 'risk', employeePct: '1', employerPct: '1.5' }];
export const COMMISSION = '2200';
export const BOARD = '1510';

export const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-12-20', live: true, ...opts });
  const contract = (rates = RATES, more = {}, year = 2027) => {
    const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Kasse Muster', validFrom: `${year}-01-01`, ...more });
    if (rates !== null) w.call('payroll_insurer_set', { record: 'rates', contractId, year, rates });
    return contractId;
  };
  const person = (amountMinor, more = {}) => w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: '1990-04-11', ...more }).id;
  const plan = (employeeId, contractId, more = {}) => w.pay({ employeeId, kind: 'bvg_plan', plan: 'K1', contractId, validFrom: '2027-01-01', ...more });
  const stated = (employeeId, validFrom = '2027-01-01') => w.pay({ employeeId, kind: 'bvg_plan', plan: '0', validFrom });
  const basis = (employeeId, amountMinor, validFrom) => w.pay({ employeeId, kind: 'basis', basis: 'monthly', amountMinor, validFrom });
  const month = (m, more = {}) => w.calculate(w.draft(m), more);
  /** Release the months one after the other; `entries(m)`: [person, amount, wage type]. What each said of the pension fund, by person. */
  const year = (months, entries = () => [], more = {}) => Object.fromEntries(months.map((m) => {
    const lines = entries(m).map(([employeeId, amountMinor, wagetypeNumber = COMMISSION]) => ({ employeeId, wagetypeNumber, amountMinor }));
    return [m, w.read('payroll_run_get', { draftId: w.release(`2027-${m}`, { ...(lines.length === 0 ? {} : { entries: lines }), ...more }).draftId })];
  }));
  const bvg = (answer, id) => answer.flags.filter((f) => f.employeeId === id && f.code.startsWith('bvg_')).map((f) => f.code);
  const flag = (answer, code, id) => answer.flags.find((f) => f.code === code && f.employeeId === id);
  /** A person's answer that somebody needs no pension fund. */
  const answer = (employeeId, ground, validFrom = '2027-01-01', more = {}) => w.pay({ employeeId, kind: 'bvg_not_insured', ground, validFrom, ...more });
  /** The days an answer of the person reaches, as `payroll_person_pay_get` says it. */
  const reaches = (employeeId, asOf = '2027-06-15') => (w.read('payroll_person_pay_get', { employeeId, asOf }).bvgNotInsured ?? []).map((a) => [a.validFrom, a.reachesTo]);
  /** In which months a code was said of a person. */
  const said = (answers, code, id) => Object.keys(answers).sort().filter((m) => flag(answers[m], code, id) !== undefined);
  const own = (answer, id) => answer.lines.filter((l) => l.employeeId === id && l.origin === 'deduction' && l.code.startsWith('bvg:')).reduce((n, l) => n - l.amountMinor, 0);
  const dates = (id, more) => must(w.fx, 'hr_employee_upsert', { employee: { id, ...more }, idempotencyKey: key() });
  /** Whether a run says that the book has no pension contract for somebody who needs one. */
  const none = (answer) => answer.flags.some((f) => f.code === 'insurer_missing' && f.kind === 'bvg');
  return { ...w, answer, reaches, dates, none, contract, person, plan, stated, basis, month, year, bvg, flag, said, own };
};
export const upTo = (n, from = 1) => Array.from({ length: n - from + 1 }, (_, i) => String(from + i).padStart(2, '0'));
