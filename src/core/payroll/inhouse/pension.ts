/**
 * Lohn L6, US-Q04.51: WHAT A MONTH OWES THE PENSION FUND, in numbers only (docs/planning/lane-rulings/lohn-l6/pension.md).
 *
 * The fund states its contributions for a YEAR from an effective day, and a month takes a twelfth (Swissdec Richtlinien 6.0.1,
 * §8.6.6.4). They follow the insured wage and never the wage of the month, so sick pay or a short month change nothing (BVG Art. 8
 * Abs. 3). A figure that changes late is settled month by month like every contribution (`settlement.ts`): owed less what stands.
 */

import type { DutyFacts } from './pensionDuty.js';
import type { RunRecord } from './runCompute.js';
import type { BuyIn } from './runStore.js';
import type { Charge, Side } from './settlement.js';

export type PensionPart = 'fund' | 'total' | 'saving' | 'risk' | 'admin' | 'credit';

/** What one side owes a fund for a year, already picked for the person: an amount, or a percent of the insured wage. */
export interface PensionCover {
  readonly contractId: string;
  readonly name: string;
  readonly year: number;
  /** The plan, as the fund names it. */
  readonly plan: string;
  /** `fund`: notified by the fund; `credit`: the age credits of the law; else the line of the contract. */
  readonly part: PensionPart;
  readonly side: Side;
  /** Of a year, in Rappen: the contribution itself, or the wage the percent is taken on. */
  readonly baseMinor: number;
  readonly pct: string | null;
  /** The thirtieths of the month it counts for. */
  readonly days: number;
}

/** What a month of a person owes, and what the review says about it. */
export interface PensionMonth {
  readonly covers: readonly PensionCover[];
  /** Both sides of a year may not be below this: the credits of BVG Art. 16 on the coordinated wage of the law. */
  readonly minimumYearMinor?: number;
  readonly notes?: readonly { readonly code: string; readonly [detail: string]: unknown }[];
  /** Of the run's month: what tells whether the wage passes the threshold where the fixed pay does not. */
  readonly duty?: DutyFacts;
}

/** Whether a contribution line belongs to a pension fund. */
export const isPensionCode = (code: string): boolean => /^bvg(_buyin)?:/.test(code);

export const isBuyIn = (code: string): boolean => code.startsWith('bvg_buyin:');

/** Buy-ins as charges of the month: the person's alone, in full. */
export const buyInCharges = (period: string, buyIns: readonly { readonly contractId: string; readonly amountMinor: number }[]): Charge[] =>
  buyIns.map((b) => ({ period, code: `bvg_buyin:${b.contractId}`, side: 'deduction', num: 1, den: 1, baseMinor: b.amountMinor }));

/** The buy-ins given for a run that it does not take, because the person is not in it. One that stands in the month a correction leaves alone was taken. */
export function buyInsNotTaken(record: RunRecord, given: readonly BuyIn[] = []): BuyIn[] {
  const standing = (record.untouched ?? []).flatMap((p) => (p.buyIns ?? []).map((b) => ({ ...b, employeeId: p.employeeId })));
  // Each one that stands answers for one that was given.
  const stands = (b: BuyIn): boolean => {
    const at = standing.findIndex((s) => s.employeeId === b.employeeId && s.contractId === b.contractId && s.amountMinor === b.amountMinor);
    return at >= 0 && standing.splice(at, 1).length > 0;
  };
  return given.filter((b) => !stands(b) && !record.people.some((p) => p.employeeId === b.employeeId));
}

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

/** The covers of a month as charges: a twelfth of the year for a whole month. `pctShare` turns a percent into a fraction. */
export function pensionCharges(period: string, covers: readonly PensionCover[], pctShare: (pcts: readonly string[]) => { num: number; den: number }): Charge[] {
  return covers.flatMap((c): Charge[] => {
    const rate = c.pct === null ? { num: 1, den: 1 } : pctShare([c.pct]);
    if (c.baseMinor === 0 || rate.num === 0 || c.days === 0) return [];
    const [num, den] = [BigInt(rate.num) * BigInt(c.days), BigInt(rate.den) * 360n];
    const by = gcd(num, den);
    return [{ period, code: `bvg:${c.contractId}:${c.plan}:${c.part}`, side: c.side, num: Number(num / by), den: Number(den / by), baseMinor: c.baseMinor }];
  });
}

/** What the covers come to in a year, exact in millionths of a Rappen: to compare sums without any rounding. */
export function pensionYear(covers: readonly PensionCover[], pctShare: (pcts: readonly string[]) => { num: number; den: number }): bigint {
  return covers.reduce((n, c) => {
    const rate = c.pct === null ? { num: 1, den: 1 } : pctShare([c.pct]);
    return n + (BigInt(c.baseMinor) * BigInt(rate.num) * BigInt(c.days) * 1_000_000n) / (BigInt(rate.den) * 30n);
  }, 0n);
}
