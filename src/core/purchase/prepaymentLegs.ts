/**
 * A47: what a part of an Anzahlung takes from each of its legs, and which input VAT it gives back. Arithmetic only: no
 * database, no posting. The rules and their cases: docs/planning/design/supplier-prepayment-paper.md, §3.
 *
 * A leg is what the posted Anzahlung booked on one VAT code and one VAT account: a base on the prepayment account and its
 * input VAT. An Anzahlung without VAT has one leg without a code. All amounts are whole minor units, never below zero.
 */

export interface PrepaymentLeg {
  /** The VAT code, null where no input VAT was booked. */
  readonly taxCode: string | null;
  /** The account the input VAT stands on (1170 or 1171), null without one. */
  readonly vatAccountId: string | null;
  readonly baseMinor: number;
  readonly taxMinor: number;
}

/** What is given back of one leg and what is not: the gate wants a base and a tax of a code that fit each other. */
export interface PrepaymentRelease {
  readonly taxCode: string | null;
  readonly vatAccountId: string | null;
  /** The base that carries the code, with the input VAT given back on it. */
  readonly codedBaseMinor: number;
  readonly givenBackMinor: number;
  /** The base that carries no code, and the input VAT that stays claimed. */
  readonly plainBaseMinor: number;
  readonly keptMinor: number;
}

const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);

/** What the legs hold together. */
export const legsTotal = (legs: readonly PrepaymentLeg[]): number => sum(legs.map((l) => l.baseMinor + l.taxMinor));

/**
 * `total` spread over `weights` in whole units: each its share rounded down, the units left over to the largest remainders,
 * the earlier one on a tie. No share is above its weight as long as `total` is not above their sum. BigInt, because the
 * product of two amounts leaves the safe integers.
 */
function spread(total: number, weights: readonly number[]): number[] {
  const all = BigInt(sum(weights));
  if (all === 0n) return weights.map(() => 0);
  const products = weights.map((w) => BigInt(total) * BigInt(w));
  const shares = products.map((p) => Number(p / all));
  const byRemainder = products.map((p, i) => ({ i, rest: p % all })).sort((a, b) => (a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1));
  const over = total - sum(shares);
  for (const { i } of byRemainder.slice(0, over)) shares[i] = (shares[i] as number) + 1;
  return shares;
}

/** A tax needs a base of its code: in what is taken, and in what is left. */
const stands = (baseMinor: number, taxMinor: number): boolean => baseMinor >= 0 && taxMinor >= 0 && (baseMinor > 0 || taxMinor === 0);

/**
 * What a use of `amountMinor` takes from each leg: its share of what the leg still has. The takes add up to the amount, none
 * is above its leg, and when all is used every leg is empty. Null when no such split exists: the amount is not between one
 * unit and all that is open, or so little is left that base and tax cannot be told apart (then all that is open can be used).
 */
export function takeFromLegs(left: readonly PrepaymentLeg[], amountMinor: number): PrepaymentLeg[] | null {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > legsTotal(left)) return null;
  // The bases stand first, so on a tie the base is served before a tax.
  const shares = spread(amountMinor, [...left.map((l) => l.baseMinor), ...left.map((l) => l.taxMinor)]);
  const base = shares.slice(0, left.length);
  const tax = shares.slice(left.length);
  const holds = (i: number, b: number, t: number): boolean => {
    const leg = left[i] as PrepaymentLeg;
    return stands(b, t) && stands(leg.baseMinor - b, leg.taxMinor - t);
  };
  for (const [i, leg] of left.entries()) {
    const b = base[i] as number;
    const t = tax[i] as number;
    if (holds(i, b, t)) continue;
    // Largest remainders miss by a unit or two at most, and only where a leg is down to its last units.
    const taken = b + t;
    const nearest = [1, -1, 2, -2].find((d) => t + d <= leg.taxMinor && holds(i, taken - (t + d), t + d));
    if (nearest !== undefined) {
      tax[i] = t + nearest;
      base[i] = taken - (t + nearest);
      continue;
    }
    // This leg cannot take that amount in any way: another one takes a unit more or less on its base.
    const other = left.findIndex((_, k) => k !== i && [1, -1].some((d) => holds(i, b + d, t) && holds(k, (base[k] as number) - d, tax[k] as number)));
    if (other === -1) return null;
    const d = [1, -1].find((n) => holds(i, b + n, t) && holds(other, (base[other] as number) - n, tax[other] as number)) as number;
    base[i] = b + d;
    base[other] = (base[other] as number) - d;
  }
  if (left.some((_, i) => !holds(i, base[i] as number, tax[i] as number))) return null;
  return left.map((l, i) => ({ taxCode: l.taxCode, vatAccountId: l.vatAccountId, baseMinor: base[i] as number, taxMinor: tax[i] as number }));
}

/** What is left of the legs after `takes` (uses, or credit notes on the Anzahlungsrechnung), matched by code and account. */
export function legsAfter(legs: readonly PrepaymentLeg[], takes: readonly PrepaymentLeg[]): PrepaymentLeg[] {
  return legs.map((leg) => {
    const mine = takes.filter((t) => t.taxCode === leg.taxCode && t.vatAccountId === leg.vatAccountId);
    return { ...leg, baseMinor: leg.baseMinor - sum(mine.map((t) => t.baseMinor)), taxMinor: leg.taxMinor - sum(mine.map((t) => t.taxMinor)) };
  });
}

/**
 * The input VAT of a set-off that the final bill does not claim, so that giving it back would undo no double claim. `claimed`
 * is what the bill still has claimed after its credit notes, its Skonto and what earlier set-offs on it gave back.
 */
export function vatSurplus(takes: readonly PrepaymentLeg[], claimedMinor: number): number {
  return Math.max(0, sum(takes.map((t) => t.taxMinor)) - Math.max(0, claimedMinor));
}

/**
 * The takes with `keptMinor` of their input VAT left claimed. What is given back is spread over the taxes taken, which also
 * says on which code and account a tax stays, and each base is split alike.
 */
export function releaseOf(takes: readonly PrepaymentLeg[], keptMinor: number): PrepaymentRelease[] {
  const taxes = takes.map((t) => t.taxMinor);
  const total = sum(taxes);
  if (!Number.isSafeInteger(keptMinor) || keptMinor < 0 || keptMinor > total) throw new RangeError('keptMinor is outside the input VAT of the takes');
  const back = spread(total - keptMinor, taxes);
  return takes.map((t, i) => {
    const given = back[i] as number;
    // A base for every tax given back, however small; all of it where the whole tax goes back.
    const coded = given === 0 ? 0 : Math.max(1, shareOf(t.baseMinor, given, t.taxMinor));
    return { taxCode: t.taxCode, vatAccountId: t.vatAccountId, codedBaseMinor: coded, givenBackMinor: given, plainBaseMinor: t.baseMinor - coded, keptMinor: t.taxMinor - given };
  });
}

/** `amount` x `part` / `whole`, rounded to the nearest unit, half up. */
function shareOf(amount: number, part: number, whole: number): number {
  return Number((2n * BigInt(amount) * BigInt(part) + BigInt(whole)) / (2n * BigInt(whole)));
}
