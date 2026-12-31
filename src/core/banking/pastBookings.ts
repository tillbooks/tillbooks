/**
 * WHAT A PAST BOOKING TEACHES ABOUT THE NEXT LINE OF THE SAME COUNTERPARTY (A39 §4.3, rungs d and d2).
 *
 * Both rungs propose ONE account for the WHOLE amount of a line: the largest leg of an earlier booking. A card payout is
 * the money that is left after the provider kept its fees back, so no account of its booking ever stands for a whole
 * credit: learned from, the next payout was proposed as sales with VAT for the net amount, and the sales counted twice
 * once the provider's file was booked. So a payout booking teaches nothing, however it was made:
 *  - `recorded`: the line took a payout of the settlement feed (`payoutEntryIds`: by hand, by a payout rule, or before
 *    the pairs were kept);
 *  - `kept_back`: money came in and the booking holds a leg against it (`keepsBack`): a person entered the gross and what
 *    was kept back. The gross is more than the line, so it cannot stand for it.
 * A split whose parts all run with the money is an ordinary booking and teaches as before.
 *
 * AND AN OLDER BOOKING DOES NOT SPEAK IN ITS PLACE. A payer with a recorded payout is a payment provider, and so is, as
 * far as the book knows, one whose newest credit was `kept_back`. A credit of such a payer is a payout too, so only a
 * booking that put a whole credit on a balance sheet account (the clearing account) may be repeated for it. Money OUT to
 * the same party (the rent of a terminal) learns as always.
 *
 * Pure: no reads.
 */

/** Why a booking is a payout's; null for an ordinary one. */
export type PayoutTrace = 'recorded' | 'kept_back' | null;

export interface PastBooking {
  /** Money came in with it. */
  readonly moneyIn: boolean;
  readonly payout: PayoutTrace;
  /** It put the whole amount on ONE account, an asset or a liability. */
  readonly wholeOnBalanceSheet: boolean;
}

type Leg = { readonly accountId: string; readonly debit: number; readonly credit: number };

/** What a booking leaves on each account it moves, off the bank and off VAT; a Durchlaufkonto ends at zero and is none. */
function movedOn(legs: readonly Leg[], passedOver: (accountId: string) => boolean): [accountId: string, net: number][] {
  const net = new Map<string, number>();
  for (const l of legs) if (!passedOver(l.accountId)) net.set(l.accountId, (net.get(l.accountId) ?? 0) + l.debit - l.credit);
  return [...net].filter(([, n]) => n !== 0);
}

/** Does a booking of money IN hold an account that ends up against it? */
export function keepsBack(legs: readonly Leg[], passedOver: (accountId: string) => boolean): boolean {
  return movedOn(legs, passedOver).some(([, n]) => n > 0);
}

/** Does a booking put its whole amount on this one of `accounts`? */
export function wholeOn(accounts: ReadonlySet<string>, legs: readonly Leg[], passedOver: (accountId: string) => boolean): boolean {
  const moved = movedOn(legs, passedOver);
  return moved.length === 1 && accounts.has(moved[0]![0]);
}

/** The bookings (newest first) a line may learn from, and whether the line is a credit of a payer who pays out cards. */
export function teachingFor<T extends PastBooking>(past: readonly T[], moneyIn: boolean): { hits: T[]; payer: boolean } {
  const credits = moneyIn ? past.filter((p) => p.moneyIn) : [];
  const payer = credits.some((p) => p.payout === 'recorded') || credits[0]?.payout === 'kept_back';
  return { hits: payer ? credits.filter((p) => p.payout === null && p.wholeOnBalanceSheet) : past.filter((p) => p.payout === null), payer };
}
