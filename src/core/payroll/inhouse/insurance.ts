/**
 * Lohn L6, US-Q04.49 and .50: WHAT THE ACCIDENT AND SICK-PAY INSURERS ARE OWED, in numbers only: UVG (accidents at work and
 * outside it), the supplement to it (UVGZ) and the daily sick pay (KTG), each on the wage its contract insures.
 *
 * The premium wage of the UVG is the sum of the lines flagged for it, before any AHV Freibetrag and at every age (UVV Art.
 * 22 Abs. 2 lit. a, Art. 115): never derived from the AHV wage. A yearly maximum counts for the days insured, 30 a month
 * (Art. 115 Abs. 3; Swissdec Richtlinien 6.0.1, §8.7.3), over the time a person is under one code: another code or insurer
 * starts its own (§8.7.4). The year is settled like the AHV (`settlement.ts`): owed less what stands.
 */

import { roundPayroll } from './round.js';
import { spread } from './settlement.js';
import type { Charge, ChargeRow, SettleChoices } from './settlement.js';

export const INSURED_KINDS = ['uvg', 'uvgz', 'ktg'] as const;
export type InsuredKind = (typeof INSURED_KINDS)[number];

/** One rate line a person is under in a month, already picked for them. Percent as decimals. */
export interface Cover {
  readonly contractId: string;
  readonly name: string;
  readonly kind: InsuredKind;
  readonly part: 'bu' | 'nbu' | 'uvgz' | 'ktg';
  readonly year: number;
  /** The person's code, as the insurer names it; null where the contract knows none. */
  readonly code: string | null;
  /** What shares one yearly maximum: the contract and the code; of the UVG the part of the firm and whether both accidents are covered. */
  readonly period: string;
  readonly employeePct: string | null;
  readonly employerPct: string | null;
  /** The wage of a year this line insures: from (0 where the policy names none) and up to (null: without an end). */
  readonly floorMinor: number;
  readonly ceilingMinor: number | null;
}

/** What a month insures: its wage by flag and the lines the person was under. */
export interface InsuredMonth {
  /** The wage flagged for the UVG; the UVGZ takes the same. */
  readonly uvgMinor: number;
  readonly ktgMinor: number;
  readonly covers: readonly Cover[];
}

export interface InsuredYear {
  /** `provider`: another program paid the month and its premiums; it only counts towards the limits of the year. */
  readonly months: readonly { readonly month: string; readonly insured?: InsuredMonth; readonly provider?: unknown }[];
  /** The insurance days of the twelve months. */
  readonly days: readonly number[];
  readonly dayBasis: number;
  /** The month the year ends for the person, once it is among `months`: December or the last one employed. Null before that. */
  readonly endMonth: string | null;
}

/** The wage of a month a kind of insurance counts. */
export const wageFor = (kind: InsuredKind, m: InsuredMonth): number => (kind === 'ktg' ? m.ktgMinor : m.uvgMinor);

/** Whether a contribution line belongs to one of these insurers. */
export const isInsuranceCode = (code: string): boolean => /^(bu|nbu|nbu_late|uvgz|ktg):/.test(code);

/** The part of a wage between the two limits, both for the days given. */
function within(cover: Cover, wageMinor: number, days: number, dayBasis: number): number {
  const upTo = (yearMinor: number): number => roundPayroll(BigInt(yearMinor) * BigInt(days), dayBasis, 'one_rappen');
  const floor = upTo(cover.floorMinor);
  const top = cover.ceilingMinor === null ? wageMinor : Math.min(wageMinor, upTo(cover.ceilingMinor));
  return Math.max(0, top - floor);
}

/** The rates of a cover on a base, each side its own charge. `pctShare` turns a percent into a fraction. */
export function chargesOf(cover: Cover, period: string, baseMinor: number, pctShare: (pcts: readonly string[]) => { num: number; den: number }, suffix = ''): Charge[] {
  if (baseMinor === 0) return [];
  const code = `${cover.part}:${cover.contractId}:${cover.code ?? ''}${suffix}`;
  return ([['deduction', cover.employeePct], ['employer', cover.employerPct]] as const).flatMap(([side, pct]): Charge[] => (pct === null || pctShare([pct]).num === 0 ? [] : [{ period, code, side, ...pctShare([pct]), baseMinor }]));
}

/** What every month of the year owes its insurers, one charge for each line and side. */
export function insuredCharges(year: InsuredYear, choices: Pick<SettleChoices, 'alvMethod' | 'refundOrder'>, pctShare: (pcts: readonly string[]) => { num: number; den: number }): Charge[] {
  const { months, days, dayBasis } = year;
  const groups = new Map<string, { i: number; cover: Cover }[]>();
  months.forEach((m, i) => {
    for (const cover of m.insured?.covers ?? []) {
      const key = JSON.stringify([cover.part, cover.period, cover.floorMinor, cover.ceilingMinor]);
      groups.set(key, [...(groups.get(key) ?? []), { i, cover }]);
    }
  });
  return [...groups.values()].flatMap((group) => {
    let wage = 0;
    let day = 0;
    let single = 0;
    const last = group[group.length - 1]!;
    const upTo = group.map(({ i, cover }) => {
      const own = wageFor(cover.kind, months[i]!.insured!);
      wage += own;
      day += days[i]!;
      single += within(cover, own, days[i]!, dayBasis);
      // Month by month, the time under a code is evened out at its end: in the last month of the year, or once another code follows.
      const whole = choices.alvMethod === 'cumulative' || (year.endMonth !== null && months[i]!.month >= year.endMonth) || (i === last.i && i < months.length - 1);
      return whole ? within(cover, wage, day, dayBasis) : single;
    });
    const owed = spread(upTo, choices.refundOrder);
    return group.flatMap(({ i, cover }, k) => (months[i]!.provider !== undefined ? [] : chargesOf(cover, months[i]!.month, owed[k]!, pctShare)));
  });
}

const monthBefore = (m: string): string => (m.endsWith('-01') ? `${Number(m.slice(0, 4)) - 1}-12` : `${m.slice(0, 5)}${String(Number(m.slice(5)) - 1).padStart(2, '0')}`);
const isNbu = (c: Charge): boolean => c.code.startsWith('nbu:') && c.side === 'deduction';
const isLate = (c: Charge): boolean => c.code.startsWith('nbu_late:');

/** Premiums are compared exactly, before any rounding: a percent has at most six decimals. */
const EXACT = 10n ** 12n;
const exact = (c: Charge, baseMinor = c.baseMinor): bigint => (BigInt(baseMinor) * BigInt(c.num) * EXACT) / BigInt(c.den);
const exactSum = (rows: readonly Charge[]): bigint => rows.reduce((n, c) => n + exact(c), 0n);

/** What is owed, before this run's wage and with it, and which run it is. */
export interface NbuRun {
  readonly month: string;
  readonly kind: 'regular' | 'correction';
  /** What the year owes with the facts of today and the wage the run's month was paid with before (none yet: 0). */
  readonly before: readonly Charge[];
  /** The same with the wage of this run. */
  readonly after: readonly Charge[];
}

/** Premium of a month, exact: what is owed, what is on the person and what on the company. */
interface NbuShare {
  person: bigint;
  company: bigint;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const positive = (a: bigint): bigint => (a > 0n ? a : 0n);

/** The most the wage of this run adds to the person's premiums: the rise of the insured wage of the year, whoever pays for it, at the highest rate. */
function onNewWage(run: NbuRun): bigint {
  const insured = (charges: readonly Charge[]): number => {
    // Both sides of a line are taken on one wage.
    const wages = new Map<string, number>();
    for (const c of charges) if (c.code.startsWith('nbu:')) wages.set(`${c.period}|${c.code}|${c.side}`, (wages.get(`${c.period}|${c.code}|${c.side}`) ?? 0) + c.baseMinor);
    const lines = new Map<string, number>();
    for (const [key, wage] of wages) lines.set(key.slice(0, key.lastIndexOf('|')), Math.max(wage, lines.get(key.slice(0, key.lastIndexOf('|'))) ?? 0));
    return [...lines.values()].reduce((n, w) => n + w, 0);
  };
  const more = Math.max(0, insured(run.after) - insured(run.before));
  return run.after.filter(isNbu).map((c) => exact(c, more)).reduce((a, b) => (a > b ? a : b), 0n);
}

/**
 * UVG Art. 91: the company owes the whole premium for accidents outside work; the person's part may be taken only from the wage
 * of its own month or of the next one. What comes later is the company's (`nbu_late`) and stays so. Why a month changed is
 * not guessed but worked out in two steps (docs/planning/lane-rulings/lohn-l6/late-nbu.md):
 *
 * A. The facts, with the wages as they were: what the person paid stands as far as it is owed. The rest is the person's in
 *    the month of a regular run and the one before, else the company's.
 * B. The wage of this run, which alone explains every further difference, also where the yearly limit moves it to other
 *    months. Where a month falls, the person gets back first. Where one rises, the person pays no more than they get
 *    back of what stood before, and the premium on wage paid now.
 */
export function nbuInTime(stands: readonly ChargeRow[], run: NbuRun): Charge[] {
  const taken = stands.filter(isNbu);
  const late = stands.filter(isLate);
  const due = run.after.filter(isNbu);
  const earlier = run.before.filter(isNbu);
  const periods = [...new Set([...taken, ...late, ...earlier, ...due].map((c) => c.period))].sort();
  const of = (rows: readonly Charge[], period: string): bigint => exactSum(rows.filter((c) => c.period === period));
  const inTime = (p: string): boolean => run.kind === 'regular' && (p === run.month || p === monthBefore(run.month));

  let back = 0n;
  let stood = 0n;
  let change = 0n;
  const shares = new Map(periods.map((p): [string, NbuShare] => {
    const [owedBefore, owedNow, paid] = [of(earlier, p), of(due, p), of(taken, p)];
    let person = min(paid, owedBefore);
    let company = owedBefore - person;
    if (inTime(p)) {
      company = min(company, positive(of(late, p)));
      person = owedBefore - company;
    }
    change += owedNow - owedBefore;
    const fall = positive(owedBefore - owedNow);
    const returned = min(person, fall);
    back += returned;
    // Not what step A has just added: only what the person had paid of it before.
    stood += min(returned, positive(paid - (person - returned)));
    return [p, { person: person - returned, company: company - (fall - returned) }];
  }));
  const added = onNewWage(run);
  let allowance = min(back + positive(change), stood + added);
  const rank = (p: string): number => (p === run.month ? 0 : inTime(p) ? 1 : 2);
  for (const p of [...periods].sort((a, b) => rank(a) - rank(b))) {
    const rise = positive(of(due, p) - of(earlier, p));
    const mine = inTime(p) ? rise : min(rise, allowance);
    allowance = positive(allowance - mine);
    shares.get(p)!.person += mine;
    shares.get(p)!.company += rise - mine;
  }
  return [...run.after.filter((c) => !isNbu(c)), ...periods.flatMap((p) => rowsOf(shares.get(p)!, due.filter((c) => c.period === p), taken.filter((c) => c.period === p)))];
}

const plain = ({ period, code, side, num, den, baseMinor }: Charge): Charge => ({ period, code, side, num, den, baseMinor });

/** The first part of some rows, as much as gives a premium of `amount` (exact), down to a Rappen of wage. */
function upTo(rows: readonly Charge[], amount: bigint): Charge[] {
  let left = amount;
  return rows.flatMap((c) => {
    const base = Number(min(BigInt(c.baseMinor), (left * BigInt(c.den)) / (BigInt(c.num) * EXACT)));
    left -= exact(c, base);
    return base <= 0 ? [] : [{ ...plain(c), baseMinor: base }];
  });
}

/**
 * A month's shares as lines. The person's: the lines owed where all of it is theirs; those that stand, and what comes on top,
 * where they are of the codes owed; else the first part of the lines owed. The company's: the lines owed less the person's.
 */
function rowsOf(share: NbuShare, due: readonly Charge[], taken: readonly Charge[]): Charge[] {
  if (share.company === 0n) return due.map(plain);
  const paid = exactSum(taken);
  const codes = new Set(due.map((c) => c.code));
  const person = share.person >= paid && taken.every((c) => codes.has(c.code)) ? [...taken.map(plain), ...upTo(due, share.person - paid)] : upTo(due, share.person);
  const toCompany = (c: Charge, sign: 1 | -1): Charge => ({ ...plain(c), code: c.code.replace(/^nbu:/, 'nbu_late:'), side: 'employer', baseMinor: sign * c.baseMinor });
  return [...person, ...due.map((c) => toCompany(c, 1)), ...person.map((c) => toCompany(c, -1))];
}
