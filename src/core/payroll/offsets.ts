/**
 * Lohn US-Q02.13 (li-offset-limit, D282 point 10, slice L4): what a net-pay run takes from a person's net for what they
 * owe, and what it adds for what they are owed.
 *
 *  - THE CAP. `payroll.offset_cap = none` (default, today) takes up to the whole net. `existenzminimum` takes only what
 *    lies above the Existenzminimum in the person's payout profile (OR 323b Abs. 2); without that figure nothing is
 *    taken and the run names the person. It governs every deduction the same way: advances first, then, only under
 *    `payroll.claim_offset = by_run`, open claims, each oldest first.
 *  - THE EXCEPTION the law makes, a claim for damage done on purpose: a person lifts the cap for ONE person's claims in
 *    ONE run with a reason (R-L69). Never for an advance.
 *  - THE OTHER WAY: under `payroll.claim_overpaid = pay_with_next_run` what a claim owes the person is added. A
 *    write-off beyond the claim is never owed (R-L20), so it is never added.
 *
 * Read only; `payout.ts` writes. It reads only the payout profile and hand-off tables, so it is right in every mode.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { claimShares } from './claimAccounts.js';
import type { AccountShare } from './claimAccounts.js';
import { claimsOfPerson } from './claimState.js';

export interface ClaimShare {
  claimId: string;
  claimMonth: string;
  amountMinor: number;
  /** The accounts the claim stands on, with the part of the amount on each (R-L89). */
  parts: AccountShare[];
  /** Only when the cap was lifted for it: the reason a person gave. */
  unlimitedReason?: string;
}

export interface PersonOffsets {
  advances: { advanceId: string; amountMinor: number; accountId: string }[];
  claims: ClaimShare[];
  refunds: ClaimShare[];
  /** The cap is on, something is open, and the profile names no Existenzminimum: nothing was taken. */
  basisMissing: boolean;
  /** Write-offs beyond a claim, named where the refund would have been (never added). */
  excessWriteoffs: { claimId: string; excessWriteoffMinor: number }[];
}

export interface OffsetInput {
  employeeId: string;
  netMinor: number;
  existenzminimumMinor: number | null;
  /** Open advances the run may deduct, oldest first (none while the payroll program deducts them). */
  openAdvances: readonly { id: string; openMinor: number; accountId: string }[];
  unlimitedReason?: string;
}

export function planOffsets(ctx: WorkspaceContext, input: OffsetInput): PersonOffsets {
  const capped = getSetting<string>(ctx, 'payroll.offset_cap') === 'existenzminimum';
  const byRun = getSetting<string>(ctx, 'payroll.claim_offset') === 'by_run';
  const payBack = getSetting<string>(ctx, 'payroll.claim_overpaid') === 'pay_with_next_run';
  const claims = byRun || payBack ? claimsOfPerson(ctx, input.employeeId) : [];
  const open = byRun ? claims.filter((c) => c.state.openMinor > 0) : [];

  const room = !capped ? input.netMinor : input.existenzminimumMinor === null ? 0 : Math.max(0, input.netMinor - input.existenzminimumMinor);
  const out: PersonOffsets = { advances: [], claims: [], refunds: [], basisMissing: false, excessWriteoffs: [] };
  let taken = 0;
  for (const a of input.openAdvances) {
    const take = Math.min(a.openMinor, room - taken);
    if (take <= 0) break;
    out.advances.push({ advanceId: a.id, amountMinor: take, accountId: a.accountId });
    taken += take;
  }
  const lifted = capped && input.unlimitedReason !== undefined;
  for (const c of open) {
    const take = Math.min(c.state.openMinor, (lifted ? input.netMinor : room) - taken);
    if (take <= 0) break;
    out.claims.push({ claimId: c.claim.id, claimMonth: c.claim.claim_month, amountMinor: take, parts: claimShares(ctx, c.claim.id, 'open', take), ...(lifted ? { unlimitedReason: input.unlimitedReason as string } : {}) });
    taken += take;
  }
  out.basisMissing = capped && input.existenzminimumMinor === null && (input.openAdvances.length > 0 || (open.length > 0 && !lifted));
  if (payBack) {
    for (const c of claims) {
      if (c.state.owedMinor > 0) out.refunds.push({ claimId: c.claim.id, claimMonth: c.claim.claim_month, amountMinor: c.state.owedMinor, parts: claimShares(ctx, c.claim.id, 'owed', c.state.owedMinor) });
      if (c.state.excessWriteoffMinor > 0) out.excessWriteoffs.push({ claimId: c.claim.id, excessWriteoffMinor: c.state.excessWriteoffMinor });
    }
  }
  return out;
}

/** What a garnishment takes from what is left of the net after the offsets, and why it takes nothing. */
export interface GarnishTerms {
  garnish_iban: string | null;
  garnish_amount_minor: number | null;
  garnish_share_bp: number | null;
  garnish_floor_minor: number | null;
  garnish_until: string | null;
}

/**
 * US-Q02.14: a fixed amount, a share, or everything above a floor, up to and including its last day (the run's pay day
 * decides). `shareOf` is the one rounding of a share.
 */
export function garnishOf(p: GarnishTerms, payableMinor: number, payDay: string, shareOf: (amountMinor: number, shareBp: number) => number): { amountMinor: number; nothing?: 'ended' | 'below_floor' } {
  if (p.garnish_iban === null) return { amountMinor: 0 };
  if (p.garnish_until !== null && payDay > p.garnish_until) return { amountMinor: 0, nothing: 'ended' };
  if (p.garnish_floor_minor !== null) {
    const amountMinor = Math.max(0, payableMinor - p.garnish_floor_minor);
    return amountMinor === 0 ? { amountMinor, nothing: 'below_floor' } : { amountMinor };
  }
  if (payableMinor === 0) return { amountMinor: 0 };
  return { amountMinor: p.garnish_amount_minor !== null ? Math.min(p.garnish_amount_minor, payableMinor) : shareOf(payableMinor, p.garnish_share_bp as number) };
}

/** One payment of a month that stands, net of what was kept for something else, and what it handed over. */
export interface MonthPayment {
  readonly payableMinor: number;
  readonly garnishedMinor: number;
  /** Paid under the order as it stands today; false: before it, or under other terms. */
  readonly underOrder: boolean;
}

/**
 * The garnishment of one more payment of a month: a fixed amount and a floor are the month's, so today's order is laid on the
 * month with this payment, less what counts as handed over for the payments `before` (oldest first): what they really handed over,
 * or, where they were paid before the order or under other terms, what it would have been: that is not made up for.
 * `sameMonthClaimsMinor`: what this payment keeps for a claim of the same month: that wage was taken off the month when the claim
 * arose. Never more than the payment itself.
 */
export function garnishOfMonth(p: GarnishTerms, payableMinor: number, sameMonthClaimsMinor: number, before: readonly MonthPayment[], payDay: string, shareOf: (amountMinor: number, shareBp: number) => number): { amountMinor: number; nothing?: 'ended' | 'below_floor' } {
  const of = (monthMinor: number): ReturnType<typeof garnishOf> => garnishOf(p, Math.max(0, monthMinor), payDay, shareOf);
  let [monthMinor, handedMinor] = [0, 0];
  for (const b of before) {
    monthMinor += b.payableMinor;
    handedMinor += b.garnishedMinor;
    if (!b.underOrder) handedMinor = Math.max(handedMinor, of(monthMinor).amountMinor);
  }
  const month = of(monthMinor + sameMonthClaimsMinor + payableMinor);
  return { ...month, amountMinor: Math.min(payableMinor, Math.max(0, month.amountMinor - handedMinor)) };
}
