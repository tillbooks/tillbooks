/**
 * Lohn L5: THE YEARLY SETTLEMENT, in numbers only (`docs/planning/lane-rulings/lohn-l5/paper-5/settlement-paper-5.md` §2).
 *
 * A charge is a row: month, contribution, side, rate, base, amount. The year is the sum of its rows. `owedByMonth` says what
 * every month of the year owes as the book stands; `settled` writes owed less what stands, row by row. So a high month, an
 * exit, the Freibetrag, a small wage that grew past its limit and a corrected month all settle by the same subtraction, and
 * a year that owes nothing gives back exactly what was taken, at the fund that took it.
 */

import { roundPayroll } from './round.js';
import type { PayrollRounding } from './round.js';

/** What a month of the year holds, before any limit. The wage before and after the reference age is kept apart. */
export interface MonthWage {
  /** Wage under the AHV by the person's age, before any Freibetrag; `afterMinor` is the part earned after the reference age. */
  readonly ahvMinor: number;
  readonly afterMinor: number;
  readonly alvMinor: number;
}

export interface MonthToSettle extends MonthWage {
  /** YYYY-MM. */
  readonly month: string;
  /** What the newest record of the month saw as agreed for the rest of the year. */
  readonly toComeMinor: number;
  /** The person asked for contributions on a small wage. */
  readonly asked: boolean;
  /** Of a month a provider before TILL paid: the wage it charged. */
  readonly provider?: { readonly ahvMinor: number; readonly alvMinor: number };
}

/** The year of one person: every month from January to the last the year holds, and the limits of the law. */
export interface YearToSettle {
  readonly months: readonly MonthToSettle[];
  /** The insurance days of the twelve months. */
  readonly days: readonly number[];
  /** The month of the reference age (YYYY-MM), also in an earlier year; null when it is not reached in the year. */
  readonly referenceMonth: string | null;
  readonly waiver: boolean;
  /** The month the last employment of the year ends; null when it goes on. */
  readonly exitMonth: string | null;
  readonly smallWageMinor: number;
  readonly freibetragMinor: number;
  readonly alvYearMinor: number;
  readonly alvDayBasis: number;
}

export interface SettleChoices {
  readonly alvMethod: 'cumulative' | 'monthly';
  readonly smallWageRule: 'agreed_year' | 'when_crossed';
  readonly smallWageCatchup: 'month_crossed' | 'year_end';
  readonly refundOrder: 'newest_first' | 'oldest_first';
}

const total = (list: readonly number[]): number => list.reduce((n, x) => n + x, 0);

/** The AHV and the ALV wage each month of the year owes, in the order of `year.months`. */
export function owedByMonth(year: YearToSettle, choices: SettleChoices): { readonly ahv: number[]; readonly alv: number[] } {
  const { months, days, referenceMonth: ref } = year;
  const charged = (m: MonthToSettle): boolean => m.provider !== undefined && (m.provider.ahvMinor > 0 || m.provider.alvMinor > 0);
  const last = months.length === 12 || (year.exitMonth !== null && year.exitMonth <= months[months.length - 1]!.month);
  // US-Q04.54: compared before any Freibetrag; the two never add up.
  let wage = 0;
  let crossed = -1;
  months.forEach((m, i) => {
    wage += m.ahvMinor;
    const agreed = choices.smallWageRule === 'agreed_year' && m.provider === undefined ? m.toComeMinor : 0;
    if (crossed < 0 && (wage > year.smallWageMinor || wage + agreed > year.smallWageMinor)) crossed = i;
  });
  // In the last month only the wage counts, whatever was agreed on the way.
  const pays = last ? wage > year.smallWageMinor : crossed >= 0;
  const waits = pays && choices.smallWageCatchup === 'year_end' && !last;
  const on = (m: MonthToSettle, i: number): boolean => m.asked || (pays && !(waits && i < crossed && !charged(m)));

  const ceiling = (n: number): number => roundPayroll(BigInt(year.alvYearMinor) * BigInt(n), year.alvDayBasis, 'one_rappen');
  const ahvUpTo: number[] = [];
  const alvUpTo: number[] = [];
  const sum = { before: 0, after: 0, alv: 0, monthly: 0, free: 0, days: 0 };
  months.forEach((m, i) => {
    if (on(m, i)) {
      sum.before += m.ahvMinor - m.afterMinor;
      sum.after += m.afterMinor;
      sum.alv += m.alvMinor;
      sum.monthly += Math.min(m.alvMinor, ceiling(days[i]!));
    }
    // US-Q04.46: 1'400 for each started month of employment after the reference month.
    if (ref !== null && m.month > ref && days[i]! > 0) sum.free += year.freibetragMinor;
    if (ref === null || m.month <= ref) sum.days += days[i]!;
    ahvUpTo.push(sum.before + (year.waiver ? sum.after : Math.max(0, sum.after - sum.free)));
    // US-Q04.47: by month until the reference month or the last one, where the year is evened out.
    const whole = choices.alvMethod === 'cumulative' || (ref !== null && m.month >= ref) || (last && m.month >= (year.exitMonth ?? `${m.month.slice(0, 4)}-12`));
    alvUpTo.push(Math.min(sum.alv, whole ? ceiling(sum.days) : sum.monthly));
  });
  return { ahv: spread(ahvUpTo, choices.refundOrder), alv: spread(alvUpTo, choices.refundOrder) };
}

/** The year's sum up to each month as what each month owes. Where it falls, the newest months give way first, or the oldest. */
export function spread(upTo: readonly number[], order: SettleChoices['refundOrder']): number[] {
  const owed: number[] = [];
  upTo.forEach((sum, i) => {
    const more = sum - (upTo[i - 1] ?? 0);
    owed.push(Math.max(0, more));
    let back = Math.max(0, -more);
    for (let k = 0; k < i && back > 0; k += 1) {
      const at = order === 'newest_first' ? i - 1 - k : k;
      const part = Math.min(owed[at]!, back);
      owed[at]! -= part;
      back -= part;
    }
  });
  return owed;
}

export type Side = 'deduction' | 'employer';

/** A base a contribution is owed on. */
export interface Charge {
  /** The month it is owed for, or the period of a payment charged by itself. */
  readonly period: string;
  readonly code: string;
  readonly side: Side;
  readonly num: number;
  readonly den: number;
  readonly baseMinor: number;
}

/** A charge with its amount, both sides positive; what goes back is negative. */
export interface ChargeRow extends Charge {
  readonly amountMinor: number;
}

interface OpenRow {
  readonly charge: Charge;
  owed: number;
  base: number;
  amount: number;
}

const lineKey = (c: Charge): string => [c.code, c.side, c.num, c.den].join('|');
const rowKey = (c: Charge): string => `${c.period}|${lineKey(c)}`;

/**
 * Owed less what stands. Rows of one contribution, side and rate are one line of the payslip: rounded once, and the parts of
 * its months add up to it. A base that goes back to nothing returns exactly what stands. The same base at the same rate: no row. Returned by line, each in the order of time.
 */
export function settled(stands: readonly ChargeRow[], owed: readonly Charge[], rounding: PayrollRounding): ChargeRow[][] {
  const rows = new Map<string, OpenRow>();
  const at = (c: Charge): OpenRow => {
    const key = rowKey(c);
    if (!rows.has(key)) rows.set(key, { charge: c, owed: 0, base: 0, amount: 0 });
    return rows.get(key)!;
  };
  for (const c of owed) at(c).owed += c.baseMinor;
  for (const c of stands) {
    const row = at(c);
    row.base += c.baseMinor;
    row.amount += c.amountMinor;
  }
  const lines = new Map<string, OpenRow[]>();
  for (const r of rows.values()) {
    if (r.owed === r.base && (r.owed !== 0 || r.amount === 0)) continue;
    lines.set(lineKey(r.charge), [...(lines.get(lineKey(r.charge)) ?? []), r]);
  }
  return [...lines.values()].map((line) => {
    const inTime = [...line].sort((a, b) => (a.charge.period < b.charge.period ? -1 : 1));
    const part = inTime.filter((r) => r.owed !== 0);
    const { num, den } = line[0]!.charge;
    const whole = roundPayroll(BigInt(total(part.map((r) => r.owed - r.base))) * BigInt(num), den, rounding);
    let base = 0;
    let done = 0;
    return inTime.map((r): ChargeRow => {
      if (r.owed === 0) return { ...r.charge, baseMinor: -r.base, amountMinor: -r.amount };
      base += r.owed - r.base;
      const upTo = r === part[part.length - 1] ? whole : roundPayroll(BigInt(base) * BigInt(num), den, 'one_rappen');
      const amountMinor = upTo - done;
      done = upTo;
      return { ...r.charge, baseMinor: r.owed - r.base, amountMinor };
    });
  });
}

/** Rows of one month, contribution, side and rate as one, without those that are even. */
export function summed(rows: readonly ChargeRow[]): ChargeRow[] {
  const sums = new Map<string, ChargeRow>();
  for (const r of rows) {
    const key = [r.period, r.code, r.side, r.num, r.den].join('|');
    const was = sums.get(key);
    sums.set(key, { ...r, baseMinor: (was?.baseMinor ?? 0) + r.baseMinor, amountMinor: (was?.amountMinor ?? 0) + r.amountMinor });
  }
  return [...sums.values()].filter((r) => r.baseMinor !== 0 || r.amountMinor !== 0);
}
