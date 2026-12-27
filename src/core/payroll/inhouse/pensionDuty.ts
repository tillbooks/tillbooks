/**
 * Lohn L6, US-Q04.51: WHAT WAGE OF A YEAR somebody comes to, to say whether they belong in a pension fund (BVG Art. 2, 7 and 10).
 * Pure; the rules and their sources: docs/planning/lane-rulings/lohn-l6/pension-duty.md. The fixed pay alone decides where it is
 * above the threshold; this file is for pay that comes and goes, and for a year that is not whole.
 *
 * Rule 7: TILL asks and decides nothing by itself. Every run of the year names the days no fund insures whose wage is above the threshold;
 * nothing but a fund that insures the day, or a wage that is not above, ends that.
 */

import { joinedEmployments } from '../../hr/employments.js';
import type { Employment } from '../../hr/employments.js';
import type { RunLine, UsedPay, UsedPerson } from './runCompute.js';
import { insuranceDays } from './social.js';

/** What a month paid that is AHV wage, and how much of it came and went. */
export interface PaidMonth {
  readonly month: string;
  readonly ahvMinor: number;
  readonly varyingMinor: number;
}

/** An unbroken time of employment with days no fund insures (pension-duty.md, rule 7). */
export interface DutyStretch {
  /** Its days no fund insures, up to the last month the year reaches to. */
  readonly ranges: readonly Employment[];
  /** Those of them whose fixed AHV wage of a year is above the threshold. */
  readonly fixedRanges?: readonly Employment[];
  /** Twelve times the fixed pay of the last such day that is AHV wage. */
  readonly fixedYearMinor: number;
  /** The most of it on a day above the threshold; 0 without such a day. */
  readonly openFixedMinor: number;
  /** Whether the wage paid on those days is asked for already. */
  readonly due: boolean;
  /** «Not insured» holds on one of the days above the threshold, and on one of them all. */
  readonly stated?: { readonly fixed: boolean; readonly any: boolean };
  /** The same for an answer «not insured», where the company lets the question stand (`payroll.bvg_duty` = `ask`). */
  readonly answered?: { readonly fixed: boolean; readonly any: boolean };
  /** An answer took the last day of the stretch out of `ranges`: pay that comes after it still counts for them. */
  readonly endsAnswered?: boolean;
}

/** What tells, in the month of a run, whether somebody has to be asked about. */
export interface DutyFacts {
  readonly stretches: readonly DutyStretch[];
  readonly thresholdMinor: number;
  /** The other months of the year that paid anything. */
  readonly paid: readonly PaidMonth[];
  /** The last month the year reaches to. */
  readonly through: string;
  /** The end of the month of the reference age, where it lies in the year: nothing after it counts. */
  readonly until: string | null;
  /** Whether the book has, or had, a pension contract. */
  readonly contract: boolean;
}

/** What a run paid somebody in its month that is AHV wage (BVG Art. 7 Abs. 2). */
export function paidIn(month: string, pay: readonly UsedPay[], gross: readonly RunLine[]): PaidMonth {
  const sum = (counts: (p: UsedPay) => boolean): number => pay.reduce((n, p, i) => (p.workYear === undefined && p.wagetype.flags.ahv === 1 && counts(p) ? n + gross[i]!.amountMinor : n), 0);
  return { month, ahvMinor: sum(() => true), varyingMinor: sum((p) => p.origin === 'entry' || p.basis === 'hourly') };
}

/** The unbroken stretches of employment up to a day, cut there. */
export const stretchesUntil = (employments: readonly Employment[], until: string | null): Employment[] =>
  joinedEmployments(employments).flatMap((s) => (until === null ? [s] : s.startsOn > until ? [] : [{ startsOn: s.startsOn, endsOn: s.endsOn !== null && s.endsOn <= until ? s.endsOn : until }]));

/**
 * The wage of a year of the days of a stretch that no fund insures: the average paid so far, or the fixed pay with the average of what comes
 * and goes, whichever is more; over those days alone (Art. 2 Abs. 2: who is there for less than a year counts with the wage of a whole one).
 * Days a fund insures, and their pay, say nothing about the others: there is no measure over the year.
 */
export function expectedWage(facts: DutyFacts, stretch: DutyStretch, now: PaidMonth, employments: readonly Employment[]): number {
  const year = Number(facts.through.slice(0, 4));
  const whole = joinedEmployments(employments);
  const everyDay = insuranceDays(whole, year);
  const over = (stretches: readonly Employment[]): number => {
    const days = insuranceDays(stretches, year);
    const at = (month: string): number => Number(month.slice(5)) - 1;
    /** The part of a month's wage these stretches earned: by its days; without any, of whoever worked last before it. */
    const part = (month: string, minor: number): number => {
      const all = everyDay[at(month)]!;
      if (all > 0) return Math.floor((minor * days[at(month)]!) / all);
      const last = whole.filter((s) => s.startsOn < `${month}-01`).pop() ?? whole[0]!;
      return stretches.some((s) => s.endsOn === last.endsOn || (stretch.endsAnswered === true && s.startsOn >= last.startsOn && (last.endsOn === null || s.startsOn <= last.endsOn))) ? minor : 0;
    };
    const own = [...facts.paid, now].map((m) => ({ days: days[at(m.month)]!, ahv: part(m.month, m.ahvMinor), varying: part(m.month, m.varyingMinor) })).filter((m) => m.ahv > 0);
    // Paid only after the last day: the work was done on the days before it.
    const d = own.reduce((n, m) => n + m.days, 0) || days.slice(0, Number(facts.through.slice(5))).reduce((n, x) => n + x, 0);
    const ofYear = (minor: number): number => (d === 0 ? 0 : Math.floor((minor * 360) / d));
    return Math.max(stretch.fixedYearMinor + ofYear(own.reduce((n, m) => n + m.varying, 0)), ofYear(own.reduce((n, m) => n + m.ahv, 0)));
  };
  return over(stretch.ranges);
}

/** A stretch of days, first and last. */
export interface DayRange {
  readonly from: string;
  readonly to: string | null;
}

export type PensionQuestion = {
  readonly code: 'bvg_plan_check' | 'bvg_contract_missing';
  readonly annualMinor: number;
  readonly thresholdMinor: number;
  /** The days no fund insures that the wage is of: those whose fixed wage is above the threshold, or without any, all of the stretches measured above it. */
  readonly days: readonly DayRange[];
  /** The first of them. */
  readonly from: string;
  /** «Not insured» holds on one of them: the person's word, shown and never taken for an answer. */
  readonly stated: boolean;
};

/** What a run asks about a person: the greatest wage, by the fixed pay at once and by the pay of the days once it is due. */
function dutyQuestion(facts: DutyFacts, now: PaidMonth, employments: readonly Employment[]): PensionQuestion | undefined {
  const each = facts.stretches.map((s) => ({ s, wageMinor: Math.max(s.openFixedMinor, s.due ? expectedWage(facts, s, now, employments) : 0) })).filter((x) => x.wageMinor > facts.thresholdMinor);
  if (each.length === 0) return undefined;
  const fixed = each.filter(({ s }) => s.openFixedMinor > facts.thresholdMinor);
  const ranges = fixed.length > 0 ? fixed.flatMap(({ s }) => s.fixedRanges ?? s.ranges) : each.flatMap(({ s }) => s.ranges);
  const days = ranges.map((r) => ({ from: r.startsOn, to: r.endsOn })).sort((a, b) => a.from.localeCompare(b.from));
  const stated = fixed.length > 0 ? fixed.some(({ s }) => s.stated?.fixed === true) : each.some(({ s }) => s.stated?.any === true);
  const answered = fixed.length > 0 ? fixed.some(({ s }) => s.answered?.fixed === true) : each.some(({ s }) => s.answered?.any === true);
  return { code: facts.contract ? 'bvg_plan_check' : 'bvg_contract_missing', annualMinor: Math.max(...each.map((x) => x.wageMinor)), thresholdMinor: facts.thresholdMinor, days, from: days[0]!.from, stated, ...(answered ? { answered } : {}) };
}

/**
 * What a run asks about a person's pension fund. `inRun`: the person is in its lines, so a missing plan that stops it is said by itself and the
 * question waits behind it; for whoever is not, the stop stops nothing and the question stands.
 */
export function pensionQuestions(month: string, p: UsedPerson, gross: readonly RunLine[], inRun = true): readonly PensionQuestion[] {
  const months = p.social?.months ?? [];
  const duty = months.find((m) => m.month === month)?.pension?.duty;
  const stops = inRun && months.some((m) => m.pensionProblems?.some((x) => x.code === 'bvg_plan_missing'));
  const question = stops || duty === undefined ? undefined : dutyQuestion(duty, paidIn(month, p.pay, gross), p.social!.employments);
  if (question !== undefined) return [question];
  // A month of TILL without a plan in a book without a pension contract: said also where nothing else asks.
  const noContract = months.flatMap((m) => m.pension?.notes ?? []).find((n) => n.code === 'bvg_contract_missing');
  return noContract === undefined ? [] : [noContract as unknown as PensionQuestion];
}
