/**
 * Lohn L4, US-Q04.38, .39 and US-Q02.20: THE COMPUTATION OF A RUN, a pure function of its record.
 *
 * The record is everything a calculation read, frozen: the month, the rounding and pro-rata settings, each person's
 * employment days, their pay rows, the exact wage-type versions, the one-off lines a person entered, and for a
 * correction the lines of the run it corrects. It is stored with the calculation and with the released run, so the same
 * function over the same record gives the same lines ten years later, whatever the shipped tables say by then.
 *
 * The gross wage with the pro rata of an entry, an exit or a raise within the month (L4), then AHV/IV/EO, ALV and FAK
 * (L5, `social.ts`). The insurers and the pension funds follow (L6, `insurance.ts`, `pension.ts`); source tax is not taken yet. Integer Rappen throughout; a
 * computed line is rounded once (US-Q02.11), an entered amount never, a sum never. Consecutive days at one wage are one
 * amount, however many lines show it (R-L92). A record written before L5 holds no `social` and gives the same lines as then.
 */

import type { PensionQuestion } from './pensionDuty.js';
import type { GivenBack } from './pensionGivenBack.js';
import { roundPayroll } from './round.js';
import type { PayrollRounding } from './round.js';
import { markShortfall, socialOf } from './social.js';
import type { PersonSocial, SocialOutcome, SocialSettings } from './social.js';

export type ProrataBasis = 'calendar_days' | 'thirty_days' | 'working_days';
export type RunKind = 'regular' | 'correction';
export type LineKind = 'cash' | 'in_kind' | 'flat_allowance';

/** The version of a wage type a line was computed with, as it stood. */
export interface UsedWagetype {
  readonly id: string;
  readonly number: string;
  readonly version: number;
  readonly name: string;
  readonly kind: LineKind;
  readonly flags: Readonly<Record<string, number>>;
  readonly bvg: string;
  readonly laZiffer: string | null;
  readonly qstCategory: string | null;
  readonly accountNumber: string;
  readonly costCenterId: string | null;
  readonly projectId: string | null;
  readonly phaseId: string | null;
}

/** One statement about a person's pay as the run used it. */
export interface UsedPay {
  readonly sourceId: string;
  readonly origin: 'basis' | 'recurring' | 'entry';
  readonly employment: number | null;
  readonly basis: 'monthly' | 'hourly' | null;
  readonly amountMinor: number;
  readonly label: string | null;
  readonly wagetype: UsedWagetype;
  readonly accountNumber: string;
  readonly costCenterId: string | null;
  readonly projectId: string | null;
  readonly phaseId: string | null;
  /** The days of the month a monthly basis holds, first and last; null for an amount that does not follow the days. */
  readonly from: string | null;
  readonly to: string | null;
  /** A book row the line names is gone: the line is listed and nothing is computed on it (Q00, r5 critic N1). */
  readonly referenceMissing: boolean;
  /** Of a one-off line for earlier work: the months it was earned in (YYYY-MM). Left out: the month of the run. */
  readonly workFrom?: string;
  readonly workTo?: string;
  /** Of a one-off line charged by the rules of its work year (the Sonderregelung, US-Q04.53): what allows it. */
  readonly workYear?: WorkYearCase;
}

/** The four facts of the Sonderregelung (Merkblatt 2.01 Ziff. 23), as a person entered them. */
export interface WorkYearCase {
  readonly requestedOn: string;
  readonly beforeInsuredEvent: true;
  /** AHV/IV/EO paid for the work year, both sides. */
  readonly contributionsMinor: number;
  readonly officeReference: string;
}

export interface UsedPerson {
  readonly employeeId: string;
  readonly name: string;
  /** The dates of the employee record: those of the newest employment. Every employment is in `social`. */
  readonly startsOn: string;
  readonly endsOn: string | null;
  readonly pay: readonly UsedPay[];
  /** Buy-ins into a pension fund, from the wage of the month. */
  readonly buyIns?: readonly { readonly contractId: string; readonly amountMinor: number }[];
  /** What the contributions are computed from; absent in a record from before L5. */
  readonly social?: PersonSocial;
}

/** One line of a run: an amount and what it was computed from. */
export interface RunLine {
  readonly employeeId: string;
  readonly employment: number | null;
  readonly origin: 'basis' | 'recurring' | 'entry' | 'deduction' | 'employer';
  readonly sourceId: string | null;
  /** Of a correction: the released line this one takes back (minus old). */
  readonly reversesLineId: string | null;
  readonly wagetypeId: string | null;
  readonly wagetypeNumber: string | null;
  readonly label: string | null;
  readonly lineKind: LineKind;
  readonly from: string | null;
  readonly to: string | null;
  readonly rateMinor: number | null;
  readonly shareNum: number | null;
  readonly shareDen: number | null;
  readonly amountMinor: number;
  readonly accountNumber: string | null;
  readonly costCenterId: string | null;
  readonly projectId: string | null;
  readonly phaseId: string | null;
  readonly referenceMissing: boolean;
  readonly catchupAsNegativeNet: boolean;
}

/** A line of a released run, by its id. */
export type StoredLine = RunLine & { readonly id: string };

export interface RunRecord {
  readonly month: string;
  readonly kind: RunKind;
  readonly prorataBasis: ProrataBasis;
  readonly rounding: PayrollRounding;
  readonly people: readonly UsedPerson[];
  /** The statutory rows the calculation read (key, year, value, origin). */
  readonly statutory: readonly Readonly<Record<string, unknown>>[];
  /** The book's choices about contributions; absent in a record from before L5. */
  readonly social?: SocialSettings;
  /** The kinds of contract the book had none of; left out when it had each. */
  readonly insurersMissing?: readonly string[];
  /** The premiums for accidents and sick pay were computed; absent in a record from before L6. */
  readonly insurances?: true;
  /** The contributions to the pension funds were computed; absent in a record from before that part of L6. */
  readonly pension?: true;
  /** Employed in the month and without a wage in it, so in no line; left out when there is nobody. */
  readonly withoutPay?: readonly { readonly employeeId: string; readonly name: string }[];
  /** Left out of the run though their year does not add up: it stays so for now; left out when there is nobody. */
  readonly unsettled?: readonly { readonly employeeId: string; readonly name: string }[];
  /** Not in the run, and what nobody answered about their pension fund; left out when there is nobody. */
  readonly pensionAsked?: readonly { readonly employeeId: string; readonly name: string; readonly questions: readonly PensionQuestion[] }[];
  /** Pension contributions of released months this run takes back, whole or for the greater part (`pensionGivenBack.ts`); left out when there are none. */
  readonly givenBack?: readonly (GivenBack & { readonly name: string; readonly contract: string })[];
  /** Of a correction: whoever was left out of it. Their month stays as it stood before, so it is read from there. */
  readonly untouched?: readonly { readonly employeeId: string; readonly name: string; readonly buyIns?: UsedPerson['buyIns'] }[];
  /** Of a correction: the run it corrects and that run's lines as they stand (less earlier corrections). */
  readonly corrects: { readonly runId: string; readonly lines: readonly StoredLine[] } | null;
}

export interface RunSums {
  readonly grossMinor: number;
  readonly deductionsMinor: number;
  readonly netMinor: number;
  readonly employerMinor: number;
}

export interface ComputedRun {
  readonly lines: readonly RunLine[];
  readonly sums: RunSums;
}

const dayNumber = (day: string): number => Number(day.slice(8, 10));

/** The number of days of a month (YYYY-MM). */
export function daysInMonth(month: string): number {
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
}

/** Monday to Friday of `month` from day `from` to day `to` (public holidays are ordinary paid days, R-L76). */
function weekdays(month: string, from: number, to: number): number {
  let n = 0;
  for (let d = from; d <= to; d += 1) {
    const w = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, d)).getUTCDay();
    if (w !== 0 && w !== 6) n += 1;
  }
  return n;
}

/**
 * The share of a month from `from` to `to` (both in the month), as days over the days of the month in the basis chosen.
 * `thirty_days`: every month has 30, the last day of the month is the 30th, so the parts of a full month always add up
 * to 30; one day worked at the end of the month is one day (an entry on the 31st counts as the 30th).
 */
export function monthShare(month: string, from: string, to: string, basis: ProrataBasis): { num: number; den: number } {
  const last = daysInMonth(month);
  const a = dayNumber(from);
  const b = dayNumber(to);
  if (basis === 'calendar_days') return { num: b - a + 1, den: last };
  if (basis === 'working_days') return { num: weekdays(month, a, b), den: weekdays(month, 1, last) };
  const through = (d: number): number => (d >= last ? 30 : Math.min(d, 30));
  return { num: a === 31 ? 1 : through(b) - through(a - 1), den: 30 };
}

const wholeMonth = (p: UsedPay, month: string): boolean => p.from === `${month}-01` && p.to === `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;

const nextDay = (day: string): string => `${day.slice(0, 8)}${String(dayNumber(day) + 1).padStart(2, '0')}`;

/**
 * What the days of `p` earn when the days right before them stand at the same wage in the same employment (the month is
 * split for another reason, a new cost centre say): the rounded amount up to the end of `p` less the rounded amount up to
 * its start. So the lines of an unbroken stretch add up to the stretch rounded once, and those of a whole month to the
 * month's wage (R-L92). `num` holds the share of each stretch, over one denominator.
 */
function earnedBy(p: UsedPay, monthly: readonly UsedPay[], num: ReadonlyMap<UsedPay, number>, den: number, rounding: PayrollRounding): number {
  let before = 0;
  for (let first = p; ; ) {
    const earlier = monthly.find((o) => o.to !== null && nextDay(o.to) === first.from && o.employment === p.employment && o.amountMinor === p.amountMinor);
    if (earlier === undefined) break;
    before += num.get(earlier)!;
    first = earlier;
  }
  const upTo = (days: number): number => (days === den ? p.amountMinor : roundPayroll(BigInt(p.amountMinor) * BigInt(days), den, rounding));
  return upTo(before + num.get(p)!) - (before === 0 ? 0 : upTo(before));
}

/** The pay lines of one person: their pay in the order of the record, one line each. */
export function linesOfPerson(record: RunRecord, person: UsedPerson): RunLine[] {
  const monthly = person.pay.filter((p) => p.origin === 'basis' && p.basis === 'monthly' && p.from !== null && p.to !== null);
  const shares = new Map(
    monthly.map((p) => {
      const share = monthShare(record.month, p.from!, p.to!, record.prorataBasis);
      // A raise on the 31st: the 30 days of the month are already paid at the rate that held on the 30th.
      const paid = record.prorataBasis === 'thirty_days' && dayNumber(p.from!) === 31 && monthly.some((o) => o.employment === p.employment && o.to === `${record.month}-30`);
      return [p, paid ? { num: 0, den: 30 } : share] as const;
    }),
  );
  const num = new Map([...shares].map(([p, s]) => [p, s.num]));
  return person.pay.map((p) => {
    let share: { num: number; den: number } | null = null;
    let amount = p.amountMinor;
    if (p.origin === 'basis' && p.basis === 'hourly') {
      // The hours of the month come with slice L8 (US-Q04.43): none entered, nothing to pay, and the review says so.
      amount = 0;
    } else if (p.from !== null && p.to !== null && !wholeMonth(p, record.month)) {
      share = shares.get(p)!;
      amount = earnedBy(p, monthly, num, share.den, record.rounding);
    }
    return {
      employeeId: person.employeeId,
      employment: p.employment,
      origin: p.origin,
      sourceId: p.sourceId,
      reversesLineId: null,
      wagetypeId: p.wagetype.id,
      wagetypeNumber: p.wagetype.number,
      label: p.label,
      lineKind: p.wagetype.kind,
      from: p.workFrom === undefined ? p.from : `${p.workFrom}-01`,
      to: p.workTo === undefined ? p.to : `${p.workTo}-${String(daysInMonth(p.workTo)).padStart(2, '0')}`,
      rateMinor: p.amountMinor,
      shareNum: share?.num ?? null,
      shareDen: share?.den ?? null,
      amountMinor: p.referenceMissing ? 0 : amount,
      accountNumber: p.accountNumber,
      costCenterId: p.costCenterId,
      projectId: p.projectId,
      phaseId: p.phaseId,
      referenceMissing: p.referenceMissing,
      catchupAsNegativeNet: false,
    };
  });
}

export const isContribution = (l: RunLine): boolean => l.origin === 'deduction' || l.origin === 'employer';
/** What makes two pay lines the same for a correction: whose, for which employment and wage type, the amount and days. */
const sameLine = (l: RunLine): string => JSON.stringify([l.employeeId, l.employment, l.origin, l.wagetypeNumber, l.from, l.to, l.amountMinor]);

/**
 * Minus old for every pay line that changed, then plus right (US-Q04.39). A line that stayed the same is in neither. The
 * contributions are no part of it: a run writes them as the difference to what stands already (`settlement.ts`).
 */
function correctionLines(old: readonly StoredLine[], right: readonly RunLine[]): RunLine[] {
  const unmatched = new Map<string, number>();
  for (const l of right) unmatched.set(sameLine(l), (unmatched.get(sameLine(l)) ?? 0) + 1);
  const gone = old.filter((l) => {
    const n = unmatched.get(sameLine(l)) ?? 0;
    if (n > 0) unmatched.set(sameLine(l), n - 1);
    return n === 0;
  });
  const added = right.filter((l) => {
    const n = unmatched.get(sameLine(l)) ?? 0;
    if (n > 0) unmatched.set(sameLine(l), n - 1);
    return n > 0;
  });
  const reversals = gone.map(({ id, ...l }): RunLine => ({ ...l, reversesLineId: id, amountMinor: l.amountMinor === 0 ? 0 : -l.amountMinor }));
  return [...reversals, ...added];
}

const sum = (lines: readonly RunLine[], keep: (l: RunLine) => boolean): number => lines.filter(keep).reduce((n, l) => n + l.amountMinor, 0);

/** The four sums: a wage in kind is part of the gross and is never paid out; a flat allowance is paid and is no wage. */
export function sumsOf(lines: readonly RunLine[]): RunSums {
  const pay = lines.filter((l) => l.origin !== 'employer');
  const deductions = -sum(pay, (l) => l.origin === 'deduction');
  return {
    grossMinor: sum(pay, (l) => l.origin !== 'deduction' && l.lineKind !== 'flat_allowance'),
    deductionsMinor: deductions === 0 ? 0 : deductions,
    netMinor: sum(pay, (l) => l.lineKind !== 'in_kind'),
    employerMinor: sum(lines, (l) => l.origin === 'employer'),
  };
}

/** The lines and sums of a run: the same record always gives the same answer. Person by person, the pay before the contributions. */
export function computeRun(record: RunRecord): ComputedRun {
  const pay = new Map(record.people.map((p) => [p.employeeId, linesOfPerson(record, p)]));
  const social = new Map(record.people.map((p) => [p.employeeId, socialOf(record, p, pay.get(p.employeeId)!).lines]));
  const right = [...pay.values()].flat();
  const changed = record.corrects === null ? right : correctionLines(record.corrects.lines.filter((l) => !isContribution(l)), right);
  const people = [...new Set([...changed.map((l) => l.employeeId), ...record.people.map((p) => p.employeeId)])];
  const lines = people.flatMap((id) => markShortfall([...changed.filter((l) => l.employeeId === id), ...(social.get(id) ?? [])], record.social));
  return { lines, sums: sumsOf(lines) };
}

/** Of everybody in a run: what keeps their contributions from being computed, and what they come to (`socialOf`). */
export function socialOutcomes(record: RunRecord): ({ readonly employeeId: string; readonly name: string } & SocialOutcome)[] {
  return record.people.map((p) => ({ employeeId: p.employeeId, name: p.name, ...socialOf(record, p, linesOfPerson(record, p)) }));
}

/** The net of one person in a list of lines. */
export const netOf = (lines: readonly RunLine[], employeeId: string): number => sumsOf(lines.filter((l) => l.employeeId === employeeId)).netMinor;
