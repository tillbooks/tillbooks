/**
 * Lohn L5, US-Q04.45 to .48, .53 and .54: AHV/IV/EO, ALV AND FAK OF ONE PERSON IN ONE RUN, a pure function of the run's
 * record. The rates and limits are rows of the statutory table, the FAK and the administration cost those of the book's
 * own contracts; both stand in the record, so a later value changes no calculated run.
 *
 * The year is settled as a whole (`settlement.ts`): the record holds every month of the year as the book stands and what the
 * runs of the year already took, and a run writes the difference, each line naming the month it belongs to.
 *
 * What the book does not hold is never guessed (`problems`): such a person gets no contribution line, the review names what
 * is missing, and the run is not released with them in it.
 */

import { joinedEmployments } from '../../hr/employments.js';
import type { Employment } from '../../hr/employments.js';
import { nextCalendarDay } from '../../time/day.js';
import { chargesOf, insuredCharges, isInsuranceCode, nbuInTime, wageFor } from './insurance.js';
import type { Cover, InsuredKind, InsuredMonth } from './insurance.js';
import { buyInCharges, isBuyIn, isPensionCode, pensionCharges } from './pension.js';
import type { PensionMonth } from './pension.js';
import { familyInKindFree, startedBy } from './personRules.js';
import { roundPayroll } from './round.js';
import type { RunLine, RunRecord, UsedPay, UsedPerson } from './runCompute.js';
import { owedByMonth, settled, summed } from './settlement.js';
import type { Charge, ChargeRow, MonthToSettle, MonthWage, Side } from './settlement.js';

export type AlvMethod = 'cumulative' | 'monthly';
export type SmallWageRule = 'agreed_year' | 'when_crossed';
export type SmallWageCatchup = 'month_crossed' | 'year_end';
export type CatchupShortfall = 'claim' | 'as_negative_net';
/** From which month a contribution goes back first: it decides which fund returns its part. */
export type RefundOrder = 'newest_first' | 'oldest_first';
/** Whose rates a month takes in which the fund, its rate or the canton of work changes. */
export type FundChangeInMonth = 'ask' | 'last_day' | 'first_day';

/** What the whole run computes with: the book's choices. The values of the law are in `RunRecord.statutory`. */
export interface SocialSettings {
  readonly alvMethod: AlvMethod;
  readonly smallWageRule: SmallWageRule;
  readonly smallWageCatchup: SmallWageCatchup;
  readonly catchupShortfall: CatchupShortfall;
  readonly household: boolean;
  readonly culture: boolean;
  readonly refundOrder: RefundOrder;
  readonly fundChangeInMonth: FundChangeInMonth;
  /** Which part of a month a pension fund takes from who comes, leaves or changes the plan in it. */
  readonly bvgPartMonth: 'on_the_15th' | 'days' | 'full_month';
  /** From when a raise counts for an insured wage TILL works out. */
  readonly bvgWageChange: 'from_change' | 'next_january';
  /** Take the age credits of BVG Art. 16 where a plan has no rate for saving. */
  readonly bvgOwnCredits: boolean;
}

/** One rate of the person's compensation office or family fund, already picked for the person. Percent as decimals. */
export interface FundRate {
  readonly contractId: string;
  readonly name: string;
  readonly year: number;
  readonly part: 'admin' | 'fak' | 'levy';
  readonly code: string | null;
  readonly employeePct: string | null;
  readonly employerPct: string | null;
}

/** One month of the year as the book holds it. Of the run's own month the wage is left at 0: the lines of the run say it. */
export interface YearMonth extends MonthToSettle {
  /** The rates of the person's office and fund on the days they were employed in the month. */
  readonly funds: readonly FundRate[];
  /** Why the month has no such rates; a question only where the month owes something. */
  readonly fundProblems?: readonly SocialProblem[];
  /** What the accident and sick-pay insurers insure of the month; absent where another program paid it, and before L6. */
  readonly insured?: InsuredMonth;
  /** Why the month has no such rates, by kind; a question only where the month has a wage of that kind. */
  readonly insuredProblems?: Readonly<Partial<Record<InsuredKind, readonly SocialProblem[]>>>;
  /** What the month owes the pension funds; absent where another program paid it, and before L6. */
  readonly pension?: PensionMonth;
  readonly pensionProblems?: readonly SocialProblem[];
}

/** The rates of the work months of a payment charged by the rules of an earlier work year. */
export interface PeriodFunds extends Pick<YearMonth, 'funds' | 'fundProblems' | 'insuredProblems'> {
  readonly period: string;
  readonly covers?: readonly Cover[];
  /** The days of that year under each of them, by what shares a limit (`Cover.period`). */
  readonly coverDays?: Readonly<Record<string, number>>;
}

/** Something the book does not hold, without which the person's contributions cannot be computed. */
export interface SocialProblem {
  readonly code: string;
  readonly [detail: string]: unknown;
}

export interface PersonSocial {
  readonly birthDate: string | null;
  /** The month the reference age is reached (YYYY-MM); null when it is not reached in the year or before it. */
  readonly referenceMonth: string | null;
  readonly waiver: boolean;
  readonly family: boolean;
  /** Every employment, oldest first. */
  readonly employments: readonly Employment[];
  /** From January to the last month the year holds. */
  readonly months: readonly YearMonth[];
  /** What the runs of the year took and still stands. */
  readonly stands: readonly ChargeRow[];
  /** What this month's own runs took on payments charged by the rules of an earlier work year. */
  readonly workYearStands: readonly ChargeRow[];
  readonly workYearFunds: readonly PeriodFunds[];
  /** Of a correction, and of a run taken up again: the wage insured for the UVG its month was paid with before. */
  readonly insuredBeforeMinor?: number;
  /** Of a run taken up again: what the run it replaces and its corrections took, for every month. It is no part of `stands`. */
  readonly replaced?: readonly ChargeRow[];
  readonly problems: readonly SocialProblem[];
}

/** The keys of the statutory table a month computes with. */
export const SOCIAL_KEYS = ['ahv.rate_total_pct', 'iv.rate_total_pct', 'eo.rate_total_pct', 'alv.rate_total_pct', 'alv.max_insured_year', 'uvg.max_insured_year', 'alv.day_basis', 'ahv.freibetrag_month', 'ahv.small_wage_year', 'person.ahv_after_birthday', 'person.family_in_kind_free_until_birthday'] as const;
export const HOUSEHOLD_KEYS = ['ahv.household_wage_year', 'ahv.household_until_birthday'] as const;
const RATE_KEYS = ['ahv.rate_total_pct', 'iv.rate_total_pct', 'eo.rate_total_pct', 'alv.rate_total_pct'] as const;
/** What a payment under the Sonderregelung reads of its work year. */
export const WORK_YEAR_KEYS = [...RATE_KEYS, 'alv.max_insured_year', 'person.ahv_after_birthday'] as const;

const yearOf = (day: string): number => Number(day.slice(0, 4));
const monthNo = (month: string): number => Number(month.slice(5, 7));

/** A decimal in millionths, so no float ever decides a Rappen. */
export function micros(decimal: string): bigint {
  const [whole = '0', part = ''] = decimal.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(part.padEnd(6, '0').slice(0, 6));
}
const rappen = (chf: string): number => Number(micros(chf) / 10_000n);
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

/** A percent as a fraction in lowest terms: 5.3 % is 53/1000. `parts` splits it (2: each side pays half). */
export function pctShare(pcts: readonly string[], parts = 1): { num: number; den: number } {
  const num = pcts.reduce((n, p) => n + micros(p), 0n);
  const den = 100_000_000n * BigInt(parts);
  const by = num === 0n ? den : gcd(num, den);
  return { num: Number(num / by), den: Number(den / by) };
}

/**
 * US-Q04.47, the insurance days of a year (Swissdec Richtlinien 6.0.1, §8.7.3.1 and §8.7.3.2): 30 a month. An entry before
 * the year counts from 1 January, no exit in it to the 30 December, and a first or last day on the 31st or at the end of
 * February counts as the 30th.
 */
export function svDays(year: number, from: string, to: string | null): number {
  const day = (d: string): number => {
    const n = Number(d.slice(8, 10));
    return n === 31 || (monthNo(d) === 2 && n >= 28) ? 30 : n;
  };
  const early = yearOf(from) < year;
  const open = to === null || yearOf(to) > year;
  if (yearOf(from) > year || (to !== null && (yearOf(to) < year || to < from))) return 0;
  const [em, et] = early ? [1, 1] : [monthNo(from), day(from)];
  const [am, at] = open ? [12, 30] : [monthNo(to!), day(to!)];
  return (am - em) * 30 + at - et + 1;
}

/** The insurance days of each month of a year, over every employment in it: never more than 30 a month. */
export function insuranceDays(employments: readonly Employment[], year: number): number[] {
  const stretches = joinedEmployments(employments);
  return monthsBetween(`${year}-01`, `${year}-12`).map((m) => Math.min(30, stretches.reduce((n, j) => n + svDays(year, later(j.startsOn, `${m}-01`), j.endsOn === null ? lastDay(m) : earlier(j.endsOn, lastDay(m))), 0)));
}

/** Every month from `from` to `to`, both included (YYYY-MM). */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let i = yearOf(from) * 12 + monthNo(from) - 1; i <= yearOf(to) * 12 + monthNo(to) - 1; i += 1) out.push(`${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`);
  return out;
}

/** The month the last employment of a year ends; null when it goes on after the year. Without a day in the year: before it. */
export function exitMonthOf(employments: readonly Employment[], year: number): string | null {
  const last = employments.filter((j) => j.startsOn <= `${year}-12-31`).pop();
  if (last === undefined) return `${year}-01`;
  return last.endsOn === null || last.endsOn > `${year}-12-31` ? null : last.endsOn.slice(0, 7);
}

/** The value of a key for a year as the record holds it, or undefined. */
export function valueIn(record: Pick<RunRecord, 'statutory'>, year: number, key: string): string | undefined {
  return record.statutory.find((r) => r.key === key && r.year === year)?.value as string | undefined;
}

/** An amount of the table in Rappen. */
export const rappenOf = (statutory: RunRecord['statutory'], year: number, key: string): number => rappen(valueIn({ statutory }, year, key)!);

/** Whether a person is under the AHV at any time of the year: from 1 January after the birthday the table names. */
export const liableInYear = (record: Pick<RunRecord, 'statutory'>, year: number, birthDate: string): boolean => startedBy(birthDate, Number(valueIn(record, year, 'person.ahv_after_birthday')), `${year}-12`);

const part = (amount: number, num: number, den: number): number => (num === den ? amount : roundPayroll(BigInt(amount) * BigInt(num), den, 'one_rappen'));

/** The months a payment was earned in: its own work months, else the month of the run. */
const workMonths = (record: Pick<RunRecord, 'month'>, p: UsedPay): string[] => (p.workFrom === undefined ? [record.month] : monthsBetween(p.workFrom, p.workTo!));

/** How much of a payment is AHV wage, how much of that was earned after the reference age, and how much is ALV wage. */
function wageOfLine(record: Pick<RunRecord, 'month' | 'statutory'>, social: Pick<PersonSocial, 'birthDate' | 'referenceMonth' | 'family'>, p: UsedPay, amount: number, year: number): MonthWage {
  const born = social.birthDate!;
  const months = workMonths(record, p);
  const start = Number(valueIn(record, year, 'person.ahv_after_birthday'));
  const until = Number(valueIn(record, yearOf(record.month), 'person.family_in_kind_free_until_birthday'));
  const kindFree = (m: string): boolean => social.family && p.wagetype.kind === 'in_kind' && familyInKindFree(born, until, social.referenceMonth, m);
  const liable = months.filter((m) => startedBy(born, start, m) && !kindFree(m));
  const after = social.referenceMonth === null ? [] : liable.filter((m) => m > social.referenceMonth!);
  const ahv = p.wagetype.flags.ahv === 1 ? amount : 0;
  const alv = p.wagetype.flags.alv === 1 ? amount : 0;
  return {
    ahvMinor: part(ahv, liable.length, months.length),
    afterMinor: part(ahv, after.length, months.length),
    alvMinor: part(alv, liable.length - after.length, months.length),
  };
}

const NO_WAGE: MonthWage = { ahvMinor: 0, afterMinor: 0, alvMinor: 0 };

/** What the pay of a month adds to its year; a payment charged by the rules of its work year is in none. */
export function wageOf(record: Pick<RunRecord, 'month' | 'statutory'>, social: Pick<PersonSocial, 'birthDate' | 'referenceMonth' | 'family'>, pay: readonly UsedPay[], gross: readonly RunLine[]): MonthWage {
  return pay.reduce<MonthWage>((n, p, i) => {
    if (p.workYear !== undefined) return n;
    const w = wageOfLine(record, social, p, gross[i]!.amountMinor, yearOf(record.month));
    return { ahvMinor: n.ahvMinor + w.ahvMinor, afterMinor: n.afterMinor + w.afterMinor, alvMinor: n.alvMinor + w.alvMinor };
  }, NO_WAGE);
}

/** The wage a month's pay insures against accidents and sickness, by the flags of its lines alone. */
export function insuredWageOf(pay: readonly UsedPay[], gross: readonly RunLine[]): Pick<InsuredMonth, 'uvgMinor' | 'ktgMinor'> {
  const sum = (flag: 'uvg' | 'ktg'): number => pay.reduce((n, p, i) => (p.workYear === undefined && p.wagetype.flags[flag] === 1 ? n + gross[i]!.amountMinor : n), 0);
  return { uvgMinor: sum('uvg'), ktgMinor: sum('ktg') };
}

const later = (a: string, b: string): string => (a > b ? a : b);
const earlier = (a: string, b: string): string => (a < b ? a : b);

/** The wage a year may reach without contributions, unless the person asks for them (AHVV Art. 34d). */
export const SMALL_WAGE_KEYS = ['ahv.small_wage_year', 'ahv.household_wage_year', 'ahv.household_until_birthday', 'person.ahv_after_birthday'] as const;

/** Up to which yearly wage contributions are taken only when asked for; an unknown birth date is taken for a young one. */
export function smallWageLimit(record: Pick<RunRecord, 'month' | 'statutory'>, settings: Pick<SocialSettings, 'culture' | 'household'>, birthDate: string | null): number {
  const year = yearOf(record.month);
  const value = (key: string): number => rappen(valueIn(record, year, key)!);
  if (settings.culture) return 0;
  if (!settings.household) return value('ahv.small_wage_year');
  return birthDate === null || year <= yearOf(birthDate) + Number(valueIn(record, year, 'ahv.household_until_birthday')) ? value('ahv.household_wage_year') : 0;
}

/** What the monthly pay agreed in the month still brings until the end of the year, over the days employed. */
export function agreedToCome(month: string, pay: readonly UsedPay[], employments: readonly Employment[]): number {
  const newest = pay.reduce<string>((d, p) => (p.to !== null && p.to > d ? p.to : d), '');
  const monthly = pay
    .filter((p) => p.wagetype.kind === 'cash' && p.wagetype.flags.ahv === 1 && ((p.origin === 'basis' && p.basis === 'monthly' && p.to === newest) || p.origin === 'recurring'))
    .reduce((n, p) => n + p.amountMinor, 0);
  return insuranceDays(employments, yearOf(month))
    .slice(monthNo(month))
    .reduce((n, days) => n + (days === 30 ? monthly : Math.floor((monthly * days) / 30)), 0);
}

export interface SocialOutcome {
  readonly problems: readonly SocialProblem[];
  readonly lines: readonly RunLine[];
  /** Months with a wage and no day of employment: late pay, or a wrong date. */
  readonly paidWithoutEmployment: readonly string[];
  /** Months that still hold a wage from before the first employment, when this correction takes back its own month alone. */
  readonly beforeEmployment: readonly string[];
}

const NOTHING: SocialOutcome = { problems: [], lines: [], paidWithoutEmployment: [], beforeEmployment: [] };

/** The payslip line of a row. A row of the run's own month names no days; every other names its month or its work months. */
function lineOf(employeeId: string, row: ChargeRow, days: { readonly from: string; readonly to: string } | null): RunLine {
  return {
    employeeId,
    employment: null,
    origin: row.side,
    sourceId: row.code,
    reversesLineId: null,
    wagetypeId: null,
    wagetypeNumber: null,
    label: labelOf(row.code),
    lineKind: 'cash',
    from: days?.from ?? null,
    to: days?.to ?? null,
    rateMinor: row.baseMinor,
    shareNum: row.num,
    shareDen: row.den,
    amountMinor: row.side === 'employer' || row.amountMinor === 0 ? row.amountMinor : -row.amountMinor,
    accountNumber: null,
    costCenterId: null,
    projectId: null,
    phaseId: null,
    referenceMissing: false,
    catchupAsNegativeNet: false,
  };
}

/** One office and one fund per person and month: the code names the contract, the line needs no name. */
function labelOf(code: string): string {
  const [kind, , levy] = code.split(':');
  const insured: Readonly<Record<string, string>> = { bu: 'BUV', nbu: 'NBUV', nbu_late: 'NBUV (Nachbelastung Arbeitgeber)', uvgz: 'UVGZ', ktg: 'KTG' };
  if (isInsuranceCode(code)) return insured[kind!]!;
  if (kind === 'bvg_buyin') return 'BVG Einkauf';
  if (isPensionCode(code)) return `BVG${({ saving: ' Sparen', risk: ' Risiko', admin: ' Verwaltung' } as Readonly<Record<string, string>>)[code.split(':').pop()!] ?? ''}`;
  return kind === 'ahv' ? 'AHV/IV/EO' : kind === 'alv' ? 'ALV' : kind === 'admin' ? 'Verwaltungskosten' : kind === 'fak' ? 'FAK' : (levy ?? 'Abgabe FAK');
}

/** A stored contribution line as the row it is. `month`: of the run that wrote it. */
export function rowOfLine(l: RunLine, month: string): ChargeRow {
  const period = l.from === null ? month : yearOf(l.from) === yearOf(month) ? l.from.slice(0, 7) : periodOf(l.from, l.to!);
  return { period, code: l.sourceId!, side: l.origin as Side, num: l.shareNum!, den: l.shareDen!, baseMinor: l.rateMinor!, amountMinor: l.origin === 'employer' || l.amountMinor === 0 ? l.amountMinor : -l.amountMinor };
}

export const periodOf = (from: string, to: string): string => `${from}..${to}`;
/** Whether a contribution line belongs to an earlier work year and so to no sum of its run's year. */
export const ofWorkYear = (l: RunLine, month: string): boolean => l.from !== null && yearOf(l.from) !== yearOf(month);

const SIDES: readonly Side[] = ['deduction', 'employer'];

/** The office's cost and the fund's rates as charges: the cost on the AHV/IV/EO contributions it collects, the fund on the AHV wage. */
function fundCharges(funds: readonly FundRate[], period: string, ahvMinor: number, contributionsMinor: number, suffix = ''): Charge[] {
  return funds.flatMap((f): Charge[] => {
    const code = `${f.part === 'levy' ? 'fak_levy' : f.part}:${f.contractId}${f.code === null || f.part !== 'levy' ? '' : `:${f.code}`}${suffix}`;
    const baseMinor = f.part === 'admin' ? contributionsMinor : ahvMinor;
    if (baseMinor === 0) return [];
    return ([['deduction', f.employeePct], ['employer', f.employerPct]] as const).filter(([, pct]) => pct !== null && micros(pct) > 0n).map(([side, pct]) => ({ period, code, side, ...pctShare([pct!]), baseMinor }));
  });
}

/** AHV/IV/EO and ALV as charges, half of the rate on each side, at the rates of `year`. */
function wageCharges(record: RunRecord, year: number, period: string, ahvMinor: number, alvMinor: number, suffix = ''): Charge[] {
  const rate = (key: string): string => valueIn(record, year, key)!;
  const ahv = pctShare(RATE_KEYS.slice(0, 3).map(rate), 2);
  const alv = pctShare([rate('alv.rate_total_pct')], 2);
  return [
    ...(ahvMinor === 0 ? [] : SIDES.map((side): Charge => ({ period, code: `ahv${suffix}`, side, ...ahv, baseMinor: ahvMinor }))),
    ...(alvMinor === 0 ? [] : SIDES.map((side): Charge => ({ period, code: `alv${suffix}`, side, ...alv, baseMinor: alvMinor }))),
  ];
}

/** What a provider took is worked out from its base the same way in every run, whatever the book rounds by at the time. */
const PROVIDER_ROUNDING = 'five_rappen' as const;

const onWage = (c: Charge): boolean => /^(ahv|alv)(:|$)/.test(c.code);
const onInsurance = (c: Charge): boolean => isInsuranceCode(c.code);
const onPension = (c: Charge): boolean => isPensionCode(c.code);
const onFund = (c: Charge): boolean => !onWage(c) && !onInsurance(c) && !onPension(c);
/** The AHV/IV/EO contributions of a period, both sides: what the office cost is taken on. */
const contributionsOf = (rows: readonly ChargeRow[], period: string): number => rows.reduce((n, r) => (r.period === period && /^ahv(:|$)/.test(r.code) ? n + r.amountMinor : n), 0);

const inOrder = (lines: readonly RunLine[]): RunLine[] => SIDES.flatMap((s) => lines.filter((l) => l.origin === s));

/** Whether a payment for work after the reference age reaches back into an earlier year, whose Freibetrag TILL does not hold. */
export const earlierFreibetrag = (month: string, social: Pick<PersonSocial, 'referenceMonth' | 'waiver'>, p: UsedPay): boolean =>
  !social.waiver && social.referenceMonth !== null && p.workFrom !== undefined && workMonths({ month }, p).some((m) => m > social.referenceMonth! && yearOf(m) < yearOf(month));

const lastDay = (m: string): string => `${m}-${String(new Date(Date.UTC(yearOf(m), monthNo(m), 0)).getUTCDate()).padStart(2, '0')}`;

/** The most the AHV wage of a year can have been, by the contributions stated for it. */
function mostWageOf(record: RunRecord, year: number, contributionsMinor: number): number {
  const share = pctShare(RATE_KEYS.slice(0, 3).map((k) => valueIn(record, year, k)!));
  return Math.ceil(((contributionsMinor + 60) * share.den) / share.num);
}

/**
 * How much of a payment for an earlier year a cover insures: all of it or nothing, where that is sure; null where it depends
 * on a wage of that year the book does not hold. `wageMinor`: everything paid for that year in this run so far.
 */
function insuredOfWorkYear(record: RunRecord, social: PersonSocial, year: number, contributionsMinor: number, cover: Cover, days: number, wageMinor: number): boolean | null {
  if (cover.floorMinor === 0 && cover.ceilingMinor === null) return true;
  // A wage without contributions for its age, or less an allowance, is not in the contributions stated.
  if (!liableInYear(record, year, social.birthDate!) || (social.referenceMonth !== null && social.referenceMonth < `${year}-12`)) return null;
  const most = mostWageOf(record, year, contributionsMinor) + wageMinor;
  const upTo = (yearMinor: number): number => Math.floor((yearMinor * days) / 360);
  if (cover.floorMinor > 0) return most <= upTo(cover.floorMinor) ? false : null;
  return most <= upTo(cover.ceilingMinor!) ? true : null;
}

/**
 * What an earlier year surely still has room for under its ALV ceiling: the ceiling of the days the person was insured in
 * it, less the most its wage can have been. That wage is the contributions of the year over their rate; each side of each
 * month may have been rounded down by 2.5 Rappen. What does not fit surely is named, never charged on a guess.
 */
export function roomInWorkYear(record: RunRecord, social: PersonSocial, year: number, contributionsMinor: number): number {
  const days = insuranceDays(social.employments, year).reduce((n, d, i) => (social.referenceMonth === null || `${year}-${String(i + 1).padStart(2, '0')}` <= social.referenceMonth ? n + d : n), 0);
  const wage = mostWageOf(record, year, contributionsMinor);
  // 360 days a year in every row of the table; the ceiling is a yearly sum.
  return Math.floor((rappen(valueIn(record, year, 'alv.max_insured_year')!) * days) / 360) - wage;
}

interface Range {
  readonly from: string;
  readonly to: string;
}

/** The days without a pension plan differ from month to month and are joined, so it stays one problem. Every other problem is taken as it is. */
function daysApart(said: SocialProblem): { readonly problem: SocialProblem; readonly days: readonly Range[] } {
  if (said.code !== 'bvg_plan_missing') return { problem: said, days: [] };
  const { days = [], ...problem } = said as SocialProblem & { days?: readonly Range[] };
  return { problem: problem as SocialProblem, days };
}

/** One problem for each thing that is missing; where it is about other months than the run's own, it names them. */
function fundProblems(record: RunRecord, months: readonly YearMonth[], owes: (i: number) => boolean): SocialProblem[] {
  const found = new Map<string, { problem: SocialProblem; months: string[]; days: Range[] }>();
  months.forEach((m, i) => {
    if (!owes(i)) return;
    for (const said of m.fundProblems ?? []) {
      const { problem, days } = daysApart(said);
      const key = JSON.stringify(problem);
      if (!found.has(key)) found.set(key, { problem, months: [], days: [] });
      const of = found.get(key)!;
      of.months.push(m.month);
      for (const d of days) {
        const before = of.days[of.days.length - 1];
        if (before !== undefined && nextCalendarDay(before.to) === d.from) of.days[of.days.length - 1] = { from: before.from, to: d.to };
        else of.days.push(d);
      }
    }
  });
  return [...found.values()].map((f) => ({ ...f.problem, ...(f.months.length === 1 && f.months[0] === record.month ? {} : { months: f.months }), ...(f.days.length === 0 ? {} : { days: f.days, from: f.days[0]!.from }) }));
}

/** The same for the insurers, where a month has a wage they insure. */
function insuredProblems(record: RunRecord, months: readonly YearMonth[]): SocialProblem[] {
  return (['uvg', 'uvgz', 'ktg'] as const).flatMap((kind) => fundProblems(record, months.map((m) => ({ ...m, fundProblems: m.insuredProblems?.[kind] ?? [] })), (i) => months[i]!.insured !== undefined && wageFor(kind, months[i]!.insured!) !== 0));
}

/** The contributions of one person in a run: `gross` are the lines of their pay, in the order of `person.pay`. */
export function socialOf(record: RunRecord, person: UsedPerson, gross: readonly RunLine[]): SocialOutcome {
  const { social } = person;
  const choices = record.social;
  if (social === undefined || choices === undefined) return NOTHING;
  const problems: SocialProblem[] = [...social.problems];
  for (const p of person.pay) if (earlierFreibetrag(record.month, social, p)) problems.push({ code: 'late_pay_allowance_open', from: p.workFrom, to: p.workTo });
  if (problems.length > 0 || social.birthDate === null) return { ...NOTHING, problems };

  const year = yearOf(record.month);
  const money = (key: string): number => rappen(valueIn(record, year, key)!);
  const months = social.months.map((m) => (m.month === record.month && (person.pay.length > 0 || m.provider === undefined) ? { ...m, ...wageOf(record, social, person.pay, gross), toComeMinor: agreedToCome(record.month, person.pay, social.employments), ...(m.insured === undefined ? {} : { insured: { ...m.insured, ...insuredWageOf(person.pay, gross) } }) } : m));
  const days = insuranceDays(social.employments, year);

  // A wage before the first employment, or in a year without a day of employment up to it, stands in no year for sure.
  const insures = (m: YearMonth): boolean => (m.insured?.covers ?? []).some((c) => wageFor(c.kind, m.insured!) > 0);
  const holds = (m: YearMonth): boolean => insures(m) || m.ahvMinor > 0 || m.alvMinor > 0 || (m.provider !== undefined && (m.provider.ahvMinor > 0 || m.provider.alvMinor > 0));
  const paid = months.filter(holds).map((m) => m.month);
  const first = social.employments[0]!.startsOn.slice(0, 7);
  const early = paid.filter((m) => m < first);
  if (early.length > 0 && record.corrects !== null && person.pay.length === 0) {
    // The first day was entered too early and each paid month is taken back by its own correction: a month without a wage
    // owes nothing, whatever the others hold. They are named until they are corrected too.
    const back = settled(social.stands.filter((r) => r.period === record.month), [], record.rounding).flat().map((r) => lineOf(person.employeeId, r, null));
    const late = workYearRows(record, person, social, gross);
    return Array.isArray(late) ? { ...NOTHING, lines: inOrder([...back, ...late]), beforeEmployment: early } : { ...NOTHING, problems: late.problems };
  }
  if (early.length > 0) return { ...NOTHING, problems: [{ code: 'earlier_employment', months: early }] };
  const placeless = paid.filter((m) => days.slice(0, monthNo(m)).every((d) => d === 0));
  if (placeless.length > 0) return { ...NOTHING, problems: [{ code: 'late_pay_work_year_missing', months: placeless }] };

  // Work before the reference age paid in a year that has no day before it: its ceiling is that of the work year, which TILL does not hold.
  const insured = months.reduce((n, m) => (social.referenceMonth === null || m.month <= social.referenceMonth ? n + days[monthNo(m.month) - 1]! : n), 0);
  const unplaced = insured > 0 ? [] : months.filter((m) => m.alvMinor > 0).map((m) => m.month);
  if (unplaced.length > 0) return { ...NOTHING, problems: [{ code: 'late_pay_ceiling_open', months: unplaced }] };

  const owed = owedByMonth(
    {
      months,
      days,
      referenceMonth: social.referenceMonth,
      waiver: social.waiver,
      exitMonth: exitMonthOf(social.employments, year),
      smallWageMinor: smallWageLimit(record, choices, social.birthDate),
      freibetragMinor: money('ahv.freibetrag_month'),
      alvYearMinor: money('alv.max_insured_year'),
      alvDayBasis: Number(valueIn(record, year, 'alv.day_basis')),
    },
    choices,
  );
  const open = fundProblems(record, months, (i) => owed.ahv[i] !== (months[i]!.provider?.ahvMinor ?? 0));
  const uncovered = [...insuredProblems(record, months), ...fundProblems(record, months.map((m) => ({ ...m, fundProblems: m.pensionProblems ?? [] })), () => true)];
  if (open.length + uncovered.length > 0) return { ...NOTHING, problems: [...open, ...uncovered] };

  // The run's own month first, the others in time: so do the lines of the payslip.
  const order = months.map((_m, i) => i).sort((a, b) => Number(months[b]!.month === record.month) - Number(months[a]!.month === record.month) || a - b);
  // What a provider before TILL charged stands as if TILL had: its file has the wages, the amounts follow from the rates.
  const provided = months.flatMap(({ provider: p, ...m }): ChargeRow[] => {
    if (p === undefined) return [];
    const wage = settled([], wageCharges(record, year, m.month, p.ahvMinor, p.alvMinor), PROVIDER_ROUNDING).flat();
    return [...wage, ...settled([], fundCharges(m.funds, m.month, p.ahvMinor, contributionsOf(wage, m.month)), PROVIDER_ROUNDING).flat()];
  });
  const stands = [...social.stands, ...provided];
  const wageRows = settled(stands.filter(onWage), order.flatMap((i) => wageCharges(record, year, months[i]!.month, owed.ahv[i]!, owed.alv[i]!)), record.rounding);
  const contributions = [...stands.filter(onWage), ...wageRows.flat()];
  const fundRows = settled(stands.filter(onFund), order.flatMap((i) => fundCharges(months[i]!.funds, months[i]!.month, owed.ahv[i]!, contributionsOf(contributions, months[i]!.month))), record.rounding);
  const newest = months[months.length - 1]!.month;
  const exit = exitMonthOf(social.employments, year) ?? `${year}-12`;
  const premiumsOf = (of: readonly YearMonth[]): Charge[] => insuredCharges({ months: of, days, dayBasis: Number(valueIn(record, year, 'alv.day_basis')), endMonth: exit <= newest ? exit : null }, choices, pctShare);
  const after = premiumsOf(months);
  const before = premiumsOf(months.map((m) => (m.month !== record.month || m.insured === undefined || m.provider !== undefined ? m : { ...m, insured: { ...m.insured, uvgMinor: social.insuredBeforeMinor ?? 0 } })));
  const place = new Map(order.map((i, k) => [months[i]!.month, k]));
  const insuredStands = stands.filter(onInsurance);
  // Who pays goes by what each had paid until now, also in a run this one takes the place of.
  const premiums = nbuInTime(summed([...insuredStands, ...(social.replaced ?? []).filter(onInsurance)]), { month: record.month, kind: record.corrects === null ? 'regular' : 'correction', before, after });
  const insuredRows = settled(insuredStands, premiums.sort((a, b) => place.get(a.period)! - place.get(b.period)!), record.rounding);
  const at = (r: ChargeRow): number => (r.period === record.month ? 0 : 1);
  // A buy-in belongs to its own month alone: only that month's run says whether it stands.
  // An amount somebody entered is never rounded.
  const pensionRows = [
    ...settled(stands.filter((r) => onPension(r) && !isBuyIn(r.code)), order.flatMap((i) => pensionCharges(months[i]!.month, months[i]!.pension?.covers ?? [], pctShare)), record.rounding),
    ...settled(stands.filter((r) => isBuyIn(r.code) && r.period === record.month), buyInCharges(record.month, person.buyIns ?? []), 'one_rappen'),
  ];
  const lines = [...wageRows, ...insuredRows, ...pensionRows, ...fundRows].flatMap((line) => [...line].sort((a, b) => at(a) - at(b) || (a.period < b.period ? -1 : 1)))
    .map((r) => lineOf(person.employeeId, r, r.period === record.month ? null : { from: `${r.period}-01`, to: lastDay(r.period) }));

  const late = workYearRows(record, person, social, gross);
  if (!Array.isArray(late)) return { ...NOTHING, problems: late.problems };
  return { ...NOTHING, lines: inOrder([...lines, ...late]), paidWithoutEmployment: paid.filter((m) => days[monthNo(m) - 1] === 0) };
}

/**
 * US-Q04.53, the Sonderregelung: a payment charged alone, by the rules of the year the work was done in. It is an account of
 * its own: compared only with what this month's runs took on the same work months, and in no sum of any year.
 */
function workYearRows(record: RunRecord, person: UsedPerson, social: PersonSocial, gross: readonly RunLine[]): RunLine[] | { readonly problems: readonly SocialProblem[] } {
  const payments = new Map<string, { from: string; to: string; ahvMinor: number; alvMinor: number; uvgMinor: number; ktgMinor: number }>();
  const taken = new Map<number, number>();
  const insured = new Map<string, number>();
  // Two payments of one work year may state its contributions differently: the higher one leaves less room.
  const stated = (own: number): number => Math.max(...person.pay.map((p) => (p.workYear !== undefined && yearOf(p.workFrom!) === own ? p.workYear.contributionsMinor : 0)));
  for (const [i, p] of person.pay.entries()) {
    if (p.workYear === undefined) continue;
    const own = yearOf(p.workFrom!);
    const w = wageOfLine(record, social, p, gross[i]!.amountMinor, own);
    taken.set(own, (taken.get(own) ?? 0) + w.alvMinor);
    if (taken.get(own)! > 0 && taken.get(own)! > roomInWorkYear(record, social, own, stated(own))) return { problems: [{ code: 'late_pay_ceiling_open', from: p.workFrom, to: p.workTo }] };
    const [from, to] = [`${p.workFrom}-01`, lastDay(p.workTo!)];
    const same = payments.get(periodOf(from, to));
    const amount = (flag: 'uvg' | 'ktg'): number => (p.wagetype.flags[flag] === 1 ? gross[i]!.amountMinor : 0);
    for (const flag of ['uvg', 'ktg'] as const) insured.set(`${own}|${flag}`, (insured.get(`${own}|${flag}`) ?? 0) + amount(flag));
    payments.set(periodOf(from, to), { from, to, ahvMinor: (same?.ahvMinor ?? 0) + w.ahvMinor, alvMinor: (same?.alvMinor ?? 0) + w.alvMinor, uvgMinor: (same?.uvgMinor ?? 0) + amount('uvg'), ktgMinor: (same?.ktgMinor ?? 0) + amount('ktg') });
  }
  const fundsIn = new Map(social.workYearFunds.map((f) => [f.period, f]));
  const open = [...payments].flatMap(([period, w]) => (w.ahvMinor === 0 ? [] : (fundsIn.get(period)?.fundProblems ?? [])));
  const covered = new Map<string, Charge[]>();
  for (const [period, w] of payments) {
    const own = yearOf(w.from);
    const at = fundsIn.get(period);
    const wage = (kind: InsuredKind): number => (kind === 'ktg' ? w.ktgMinor : w.uvgMinor);
    for (const kind of ['uvg', 'uvgz', 'ktg'] as const) if (wage(kind) !== 0) open.push(...(at?.insuredProblems?.[kind] ?? []));
    for (const cover of (at?.covers ?? []).filter((c) => wage(c.kind) !== 0)) {
      const all = insuredOfWorkYear(record, social, own, stated(own), cover, at?.coverDays?.[cover.period] ?? 0, insured.get(`${own}|${cover.kind === 'ktg' ? 'ktg' : 'uvg'}`)!);
      if (all === null) open.push({ code: 'late_pay_insurance_open', kind: cover.kind, contractId: cover.contractId, name: cover.name, from: w.from.slice(0, 7), to: w.to.slice(0, 7) });
      else if (all) covered.set(period, [...(covered.get(period) ?? []), ...chargesOf(cover, period, wage(cover.kind), pctShare, `:${own}`)]);
    }
  }
  if (open.length > 0) return { problems: [...new Map(open.map((p) => [JSON.stringify(p), p])).values()] };
  const periods = [...new Set([...payments.keys(), ...social.workYearStands.map((r) => r.period)])];
  return periods.flatMap((period) => {
    const [from, to] = period.split('..') as [string, string];
    const own = yearOf(from);
    const suffix = `:${own}`;
    const w = payments.get(period) ?? { ahvMinor: 0, alvMinor: 0 };
    const stands = social.workYearStands.filter((r) => r.period === period);
    const wageRows = settled(stands.filter(onWage), wageCharges(record, own, period, w.ahvMinor, w.alvMinor, suffix), record.rounding).flat();
    const contributions = contributionsOf([...stands, ...wageRows], period);
    const fundRows = settled(stands.filter(onFund), fundCharges(fundsIn.get(period)?.funds ?? [], period, w.ahvMinor, contributions, suffix), record.rounding).flat();
    const insuredRows = settled(stands.filter(onInsurance), covered.get(period) ?? [], record.rounding).flat();
    return [...wageRows, ...insuredRows, ...fundRows].map((r) => lineOf(person.employeeId, r, { from, to }));
  });
}

/** Whether a line is a contribution of the person for another month of the year than the run's own. */
export const isCatchup = (l: RunLine): boolean => l.origin === 'deduction' && (l.sourceId === 'ahv' || l.sourceId === 'alv' || isInsuranceCode(l.sourceId ?? '') || isPensionCode(l.sourceId ?? '')) && l.from !== null;

/** Someone whose month ends below zero, and why: a catch-up larger than the wage, or anything else. */
export interface Shortfall {
  readonly employeeId: string;
  readonly kind: 'catchup' | 'negative_net';
  readonly amountMinor: number;
  /** A catch-up the book treats as a negative net (`payroll.catchup_shortfall`), frozen on the line. */
  readonly catchupAsNegativeNet: boolean;
}

/** US-Q04.54: who is owed nothing this month and owes the company the rest. */
export function shortfallsOf(lines: readonly RunLine[]): Shortfall[] {
  return [...new Set(lines.map((l) => l.employeeId))].flatMap((employeeId): Shortfall[] => {
    const own = lines.filter((l) => l.employeeId === employeeId && l.origin !== 'employer' && l.lineKind !== 'in_kind');
    const short = -own.reduce((n, l) => n + l.amountMinor, 0);
    if (short <= 0) return [];
    const caught = Math.min(short, -own.filter(isCatchup).reduce((n, l) => n + l.amountMinor, 0));
    const asNegativeNet = own.some((l) => l.catchupAsNegativeNet);
    return [
      ...(caught > 0 ? [{ employeeId, kind: asNegativeNet ? ('negative_net' as const) : ('catchup' as const), amountMinor: caught, catchupAsNegativeNet: asNegativeNet }] : []),
      ...(short > caught ? [{ employeeId, kind: 'negative_net' as const, amountMinor: short - Math.max(0, caught), catchupAsNegativeNet: false }] : []),
    ];
  });
}

/** The lines of a person with a catch-up shortfall marked, where the book treats it as a negative net. */
export function markShortfall(lines: readonly RunLine[], settings: SocialSettings | undefined): readonly RunLine[] {
  if (settings?.catchupShortfall !== 'as_negative_net' || !shortfallsOf(lines).some((s) => s.kind === 'catchup')) return lines;
  return lines.map((l) => (isCatchup(l) ? { ...l, catchupAsNegativeNet: true } : l));
}
