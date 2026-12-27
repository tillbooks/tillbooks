/**
 * Lohn L6, US-Q04.51: WHAT HOLDS ABOUT PENSION FUNDS FOR A PERSON ON A DAY, read once (docs/planning/lane-rulings/lohn-l6/pension-answer.md).
 * The amounts, the stop of a run, the note of a month, the question who is not insured and the reach of an answer all ask here, so what a
 * run takes and what it asks cannot differ by reading. Reads what it is given and writes nothing.
 */

import { joinedEmployments } from '../../hr/employments.js';
import type { Employment } from '../../hr/employments.js';
import { nextCalendarDay } from '../../time/day.js';
import type { InsurerRow } from './insurers.js';
import { answersOf, pensionFundsOn, personPayOn } from './personPay.js';
import type { PersonPayRow } from './personPay.js';
import type { SocialProblem } from './social.js';
import type { WagetypeRow } from './wagetypes.js';

export interface PensionPerson {
  readonly id: string;
  readonly birthDate: string;
  readonly referenceMonth: string | null;
  readonly employments: readonly Employment[];
  readonly rows: readonly PersonPayRow[];
}

/** What the days are read from. */
export interface DaysGiven {
  readonly insurers: readonly InsurerRow[];
  readonly person: PensionPerson;
  /** The newest version of a wage type. */
  readonly typeOf: (number: string) => WagetypeRow | undefined;
  /** The entry threshold in Rappen of the year the days are read for. Asked only where it decides. */
  readonly threshold: () => number;
  /** Other days on which something about the person or the contracts changes. */
  readonly changes: readonly string[];
}

/** A pension fund that holds on a day: the plan row and the contract it goes with. */
export interface FundHeld {
  readonly row: PersonPayRow;
  readonly contract: InsurerRow;
}

export interface PensionDays {
  /** Nothing changes between two of these days. */
  readonly bounds: readonly string[];
  /** The days from `first` up to, not including, `before` on which anything can change, the first one included. */
  readonly daysFrom: (first: string, before: string) => string[];
  /** The unbroken employment a day lies in. */
  readonly stretchOn: (day: string) => Employment | undefined;
  /** Whether a day lies after the month of the reference age. */
  readonly past: (day: string) => boolean;
  /** The funds that hold on a day, a plain «not insured», and the rows whose fund nobody can tell. */
  readonly plansOn: (day: string) => { readonly stated: PersonPayRow | undefined; readonly funds: ReadonlyMap<string, FundHeld>; readonly problems: readonly SocialProblem[] };
  /** Twelve times the fixed pay of a day of the wage types that count, and whether some pay is by the hour. */
  readonly fixedOn: (day: string, counts: (w: WagetypeRow) => boolean) => { readonly yearMinor: number; readonly hourly: boolean };
  /** Whether the fixed pay of a day, of every wage type any fund counts, is above the threshold: one question for the whole employment. */
  readonly aboveOn: (day: string) => boolean;
  /** Whether a fund insures the day: one holds, and either its figures are notified or the day is above the threshold. */
  readonly insuredOn: (day: string) => boolean;
  /** The last day an answer «not insured» reaches from its first one; null: it reaches nothing. */
  readonly reachOf: (answer: PersonPayRow) => string | null;
  /** The days of a year answers reach, as ranges that neither touch nor overlap, in order. */
  readonly answered: (year: number) => readonly { readonly from: string; readonly to: string }[];
}

/** Wage types that count for some pension fund, for one of them, and those that are AHV wage. */
export const forAnyFund = (w: WagetypeRow): boolean => w.bvg !== 'none';
export const forFund = (contractId: string) => (w: WagetypeRow): boolean => w.bvg === 'all' || (w.bvg !== 'none' && (JSON.parse(w.bvg) as string[]).includes(contractId));
export const forAhv = (w: WagetypeRow): boolean => w.ahv === 1;

export const dayBefore = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const monthEnd = (month: string): string => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
const earliest = (days: readonly (string | null)[]): string => days.filter((d): d is string => d !== null).sort()[0]!;

export function pensionDays({ insurers, person, typeOf, threshold, changes }: DaysGiven): PensionDays {
  const stretches = joinedEmployments(person.employments);
  const until = person.referenceMonth === null ? null : monthEnd(person.referenceMonth);
  const bounds = [...new Set([
    ...person.rows.flatMap((r) => [r.valid_from, ...(r.valid_to === null ? [] : [nextCalendarDay(r.valid_to)])]),
    ...changes,
    ...(until === null ? [] : [nextCalendarDay(until)]),
  ])].sort();
  const past: PensionDays['past'] = (day) => until !== null && day > until;
  const stretchOn: PensionDays['stretchOn'] = (day) => stretches.find((s) => s.startsOn <= day && (s.endsOn === null || day <= s.endsOn));
  const daysFrom: PensionDays['daysFrom'] = (first, before) => [first, ...bounds.filter((b) => b > first && b < before)].filter((d) => d < before);

  const plansOn: PensionDays['plansOn'] = (day) => {
    const { stated, funds, unclear, contracts } = pensionFundsOn(person.rows, insurers, person.referenceMonth, day);
    return { stated, funds, problems: unclear.map((row) => ({ code: 'insurer_unclear', kind: 'bvg', contractIds: row.contract_id === null ? contracts.map((c) => c.contract_id) : [row.contract_id] })) };
  };
  const fixedOn: PensionDays['fixedOn'] = (day, counts) => {
    const bases = personPayOn(person.rows, 'basis', day);
    const pay = [...bases.filter((b) => b.basis !== 'hourly'), ...personPayOn(person.rows, 'recurring', day).filter((r) => r.direction === 'addition')];
    const own = pay.filter((r) => { const type = typeOf(r.wagetype_number!); return type !== undefined && counts(type); });
    return { yearMinor: 12 * own.reduce((n, r) => n + r.amount_minor!, 0), hourly: bases.some((b) => b.basis === 'hourly') };
  };
  const aboveOn: PensionDays['aboveOn'] = (day) => fixedOn(day, forAnyFund).yearMinor > threshold();
  const insuredOn: PensionDays['insuredOn'] = (day) => {
    const { funds } = plansOn(day);
    return funds.size > 0 && ([...funds.values()].some(({ row }) => row.insured_year_minor !== null || row.employee_year_minor !== null) || aboveOn(day));
  };

  const reachOf: PensionDays['reachOf'] = (answer) => {
    const from = answer.valid_from;
    const stretch = stretchOn(from);
    if (stretch === undefined || past(from)) return null;
    const last = earliest([
      answer.valid_to,
      `${from.slice(0, 4)}-12-31`,
      stretch.endsOn,
      until,
      ...(answer.ground === 'fixed_term' ? [dayBefore(threeMonthsOver(stretches.filter((s) => s.startsOn <= from)))] : []),
    ]);
    const taken = daysFrom(from, nextCalendarDay(last)).find(insuredOn);
    const to = taken === undefined ? last : dayBefore(taken);
    return to < from ? null : to;
  };
  const answered: PensionDays['answered'] = (year) =>
    answersOf(person.rows)
      .filter((a) => a.valid_from.startsWith(`${year}-`))
      .flatMap((a) => ((to) => (to === null ? [] : [{ from: a.valid_from, to }]))(reachOf(a)))
      .sort((a, b) => a.from.localeCompare(b.from))
      .reduce<{ from: string; to: string }[]>((list, x) => {
        const before = list[list.length - 1];
        return before !== undefined && x.from <= nextCalendarDay(before.to) ? [...list.slice(0, -1), { from: before.from, to: x.to > before.to ? x.to : before.to }] : [...list, x];
      }, []);
  return { bounds, daysFrom, stretchOn, past, plansOn, fixedOn, aboveOn, insuredOn, reachOf, answered };
}

/** A day as a count in months of thirty days. The 31st counts nothing: it stands where the first of the next month does. */
const thirty = (day: string): number => Number(day.slice(0, 4)) * 360 + (Number(day.slice(5, 7)) - 1) * 30 + Number(day.slice(8, 10)) - 1;

/** The day `n` months after the first of `month` with this number in its month; where that month has no such day, the first of the next one. */
const dayIn = (month: string, n: number, number: string): string => {
  const to = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
  return `${to}-${number}` > monthEnd(to) ? nextCalendarDay(monthEnd(to)) : `${to}-${number}`;
};
const monthsOn = (day: string, n: number): string => dayIn(day.slice(0, 7), n, day.slice(8, 10));
const daysOn = (day: string, n: number): string => {
  if (n === 0) return day;
  const at = thirty(day) + n;
  return dayIn(`${Math.floor(at / 360)}-01`, Math.floor(at / 30) % 12, String((at % 30) + 1).padStart(2, '0'));
};

/**
 * The first day after three months of employment in the newest of these stretches: for one stretch the same day three months on. Those before
 * it count, thirty days to the month, while no break is longer than three months (BVV 2 Art. 1k lit. b); what is left goes by whole months and days.
 */
export function threeMonthsOver(stretches: readonly Employment[]): string {
  const present = stretches[stretches.length - 1]!;
  let before = 0;
  for (let i = stretches.length - 2, next = present; i >= 0; i -= 1) {
    const s = stretches[i]!;
    const free = nextCalendarDay(s.endsOn!);
    if (next.startsOn > monthsOn(free, 3)) break;
    before += thirty(free) - thirty(s.startsOn);
    next = s;
  }
  const left = Math.max(0, 90 - before);
  return daysOn(monthsOn(present.startsOn, Math.floor(left / 30)), left % 30);
}
