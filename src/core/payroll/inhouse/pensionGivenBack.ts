/**
 * Lohn L6, US-Q04.51: PENSION CONTRIBUTIONS OF A RELEASED MONTH THAT A RUN GIVES BACK (docs/planning/lane-rulings/lohn-l6/pension-answer.md, B).
 * They come back only by the release of a run, so that is where a person confirms it, whatever caused it: a plan, a contract, a date, a wage.
 * Told from the lines alone, before and after, so nobody is missed whom the new run does not hold.
 */

import type { PayrollRealm } from './realm.js';
import type { RunLine } from './runCompute.js';
import { releasedRuns, runLines, standingChain, standingRuns } from './runStore.js';

/**
 * What a run takes back of a person's contributions to one fund: the months of which the person's or the company's part falls by
 * `payroll.bvg_given_back_percent` of itself or more. A run that lowers them to a few Rappen gives back as much as one that ends them.
 */
export interface GivenBack {
  readonly employeeId: string;
  readonly contractId: string;
  readonly months: readonly string[];
  /** What comes back of the person's and of the company's part of these months; below zero: that part grows. */
  readonly amountMinor: number;
  readonly employerMinor: number;
  /** What these months keep, person and company; left out when nothing is left. */
  readonly leftMinor?: number;
  readonly employerLeftMinor?: number;
}

interface Taken {
  person: number;
  company: number;
}

/** Contributions to pension funds by person, contract and the month they are for, positive where they are taken. Buy-ins are none of them. */
function takenIn(into: Map<string, Taken>, month: string, lines: readonly RunLine[]): void {
  for (const l of lines) {
    if (l.sourceId?.startsWith('bvg:') !== true || (l.origin !== 'deduction' && l.origin !== 'employer')) continue;
    const key = JSON.stringify([l.employeeId, l.sourceId.split(':')[1], (l.from ?? month).slice(0, 7)]);
    const of = into.get(key) ?? { person: 0, company: 0 };
    if (l.origin === 'deduction') of.person -= l.amountMinor;
    else of.company += l.amountMinor;
    into.set(key, of);
  }
}

/** One part of a month falls by `percent` of itself or more. */
const falls = (was: number, now: number, percent: number): boolean => was > now && was > 0 && (was - now) * 100 >= was * percent;

/** `run`: a draft, with the run it takes the place of, and `lines` as it was calculated. A trial payroll releases nothing and gives nothing back. */
export function pensionGivenBack(realm: PayrollRealm, workspaceId: string, run: { readonly month: string; readonly reopens: string | null }, lines: readonly RunLine[], percent: number): GivenBack[] {
  const runs = releasedRuns(realm, workspaceId);
  const replaced = new Set(run.reopens === null ? [] : standingChain(runs, run.reopens).map((r) => r.id));
  const [before, after] = [new Map<string, Taken>(), new Map<string, Taken>()];
  for (const r of standingRuns(runs)) {
    if (r.run_month.slice(0, 4) !== run.month.slice(0, 4)) continue;
    const own = runLines(realm, workspaceId, r.id);
    takenIn(before, r.run_month, own);
    if (!replaced.has(r.id)) takenIn(after, r.run_month, own);
  }
  // A month taken back and released again is measured against what stands without it too, not only against its own first try.
  for (const [key, own] of after) {
    const all = before.get(key) ?? { person: 0, company: 0 };
    before.set(key, { person: Math.max(all.person, own.person), company: Math.max(all.company, own.company) });
  }
  takenIn(after, run.month, lines);
  const back = new Map<string, { employeeId: string; contractId: string; months: string[]; amountMinor: number; employerMinor: number; leftMinor: number; employerLeftMinor: number }>();
  for (const [key, was] of before) {
    const now = after.get(key) ?? { person: 0, company: 0 };
    if (!falls(was.person, now.person, percent) && !falls(was.company, now.company, percent)) continue;
    const [employeeId, contractId, month] = JSON.parse(key) as [string, string, string];
    const of = back.get(`${employeeId}|${contractId}`) ?? { employeeId, contractId, months: [], amountMinor: 0, employerMinor: 0, leftMinor: 0, employerLeftMinor: 0 };
    const [person, company] = [Math.max(now.person, 0), Math.max(now.company, 0)];
    of.months.push(month);
    of.amountMinor += was.person - person;
    of.employerMinor += was.company - company;
    of.leftMinor += person;
    of.employerLeftMinor += company;
    back.set(`${employeeId}|${contractId}`, of);
  }
  return [...back.values()]
    .map(({ leftMinor, employerLeftMinor, ...b }) => ({ ...b, months: b.months.sort(), ...(leftMinor + employerLeftMinor > 0 ? { leftMinor, employerLeftMinor } : {}) }))
    .sort((a, b) => `${a.employeeId}|${a.contractId}`.localeCompare(`${b.employeeId}|${b.contractId}`));
}
