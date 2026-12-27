/**
 * Lohn L3, US-Q04.32: FROM WHEN A WAIVER OF THE AHV FREIBETRAG AND A SMALL-WAGE REQUEST ACT. Pure functions over days.
 *
 * AHVV Art. 6quater (SR 831.101, version 20270101) and Merkblatt 2.01 Ziff. 16 and 19 (Stand 1.1.2026), quoted with
 * their links in Q04 US-Q04.32: the person tells the employer "spätestens bei der Auszahlung des ersten Lohnes nach
 * Erreichen des Referenzalters oder des ersten Lohnes jedes folgenden Jahres"; the choice carries over until changed.
 * Which wage is the first one in the year of the reference age is an interpretation, so it is the setting
 * `payroll.freibetrag_waiver_deadline`. A small-wage request acts only on wages not yet paid.
 */

import { nextMonthStart } from '../../time/day.js';

/** `payroll.freibetrag_waiver_deadline`. */
export const WAIVER_DEADLINES = ['first_wage_after_age', 'first_reduced_wage'] as const;
export type WaiverDeadline = (typeof WAIVER_DEADLINES)[number];

/** A wage the book holds as paid (or ordered): the month it is for and the day it is paid. */
export interface PaidWage {
  readonly month: string;
  readonly paidOn: string;
}

export interface WaiverEffect {
  readonly validFrom: string;
  /** The payment day that decided; null when no such wage is known. */
  readonly deadlineOn: string | null;
  readonly late: boolean;
}

/** The payment day of the wage that ends the time for a decision declared in `year`, or null when none is known. */
export function waiverDeadlineOn(year: string, referenceDay: string, wages: readonly PaidWage[], reading: WaiverDeadline): string | null {
  const inReferenceYear = referenceDay.slice(0, 4) === year;
  const counts = (w: PaidWage): boolean => {
    if (!inReferenceYear) return w.paidOn.slice(0, 4) === year;
    return reading === 'first_wage_after_age' ? w.paidOn >= referenceDay : w.month > referenceDay.slice(0, 7);
  };
  const days = wages.filter(counts).map((w) => w.paidOn).sort();
  return days[0] ?? null;
}

/**
 * From when a decision declared on `declaredOn` holds. In time (on or before the deciding payment): from the month after
 * the reference age is reached, or from 1 January of the year in every later year. Late: from 1 January of the next
 * year. The Freibetrag itself never starts before the month after the reference age (Art. 6quater Abs. 1).
 */
export function waiverEffect(declaredOn: string, referenceDay: string, wages: readonly PaidWage[], reading: WaiverDeadline): WaiverEffect {
  const startDay = nextMonthStart(referenceDay.slice(0, 7));
  const year = declaredOn.slice(0, 4);
  // Declared in a year before the reference age: early, so in time.
  if (year < referenceDay.slice(0, 4)) return { validFrom: startDay, deadlineOn: null, late: false };
  const deadlineOn = waiverDeadlineOn(year, referenceDay, wages, reading);
  if (deadlineOn !== null && declaredOn > deadlineOn) return { validFrom: `${Number(year) + 1}-01-01`, deadlineOn, late: true };
  const january = `${year}-01-01`;
  return { validFrom: startDay > january ? startDay : january, deadlineOn, late: false };
}

export interface SmallWageEffect {
  readonly validFrom: string;
  /** The months of that calendar year paid without contributions, which stay so. */
  readonly paidMonthsFree: readonly string[];
}

/**
 * From when a small-wage request holds: the month after the last wage paid. With no paid wage known the book cannot tell
 * which months are open, so it holds from the month it was declared.
 */
export function smallWageEffect(declaredOn: string, wages: readonly PaidWage[]): SmallWageEffect {
  const months = [...new Set(wages.map((w) => w.month))].sort();
  const last = months[months.length - 1];
  if (last === undefined) return { validFrom: `${declaredOn.slice(0, 7)}-01`, paidMonthsFree: [] };
  const validFrom = nextMonthStart(last);
  return { validFrom, paidMonthsFree: months.filter((m) => m.slice(0, 4) === validFrom.slice(0, 4)) };
}
