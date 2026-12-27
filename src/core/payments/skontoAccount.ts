/**
 * Where the net of a CUSTOMER's Skonto books (`payments.skonto_account`), the twin of `payments.write_off_account`.
 *
 * A Skonto is a reduction of the consideration of the sale it is taken on (MWSTG Art. 41 Abs. 1). Where the Saldo
 * Tätigkeiten are attributed by account (MWSTV Art. 84 Abs. 3, Art. 88 Abs. 1) the account IS the Tätigkeit, so a Skonto
 * booked on 3800 whatever the sale was taxed at the rate of the Tätigkeit 3800 happened to be mapped to, or the return
 * refused for an unmapped account (VAT benchmark of 26.12.2026, V1). The Skonto is therefore split over the accounts the
 * invoice's lines were booked on, by their net, and each part books on its own account.
 *
 * This file owns no posting: `payment.ts` books the parts it returns. It returns its reasons and never guesses an account.
 * The weights are the write-off's (`remainingInvoiceWeights`): what is left of each line after live credit notes and
 * live write-offs. Its own are four things: the setting, the comparison of Tätigkeiten, the day the sale was booked,
 * and the election of MWSTV Art. 88 Abs. 6.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import type { ResolvedAccount } from './accounts.js';
import { electedDeclarationBasis } from '../vat/saldoGenerations.js';
import { accountById, perActivityGeneration, regimeReasons, remainingInvoiceWeights, remainingNet, splitLargestRemainder, type CorrectionDoc } from './vatCorrection.js';

export const SKONTO_ACCOUNT_MODES = ['auto', 'discount_account', 'revenue_account'] as const;
export type SkontoAccountMode = (typeof SKONTO_ACCOUNT_MODES)[number];

export interface SkontoAccountPart {
  account: ResolvedAccount;
  netMinor: number;
  /** The net still standing on the lines of this account: no part takes more (absent: no bound, the discount account). */
  leftMinor?: number;
  /** The positions of the invoice's lines this part was weighed from. */
  positions: number[];
}

export interface SkontoAccountPlan {
  /** One part per account the Skonto books on, in the order of the invoice's lines. The nets sum to the Skonto. */
  parts: SkontoAccountPart[];
  /** Why TILL books nothing by itself (empty: the parts stand). */
  why: string[];
  /**
   * Why the VAT of the Skonto cannot be taken back by itself: the sale lies under another MWST method, another Saldo
   * approval or another rate era than the payment (the write-off's own list, `regimeReasons`; benchmark N3).
   */
  regime: string[];
  /** Whether the Tätigkeiten are attributed by account on `date`. */
  byActivity: boolean;
}

/**
 * The accounts a customer's Skonto of `netMinor` books on at `date`.
 *
 * `auto` (the default): the discount account (3800), as before, except where the Tätigkeiten are attributed by account:
 * there the sale's own accounts. `discount_account`: always 3800. `revenue_account`: always the sale's accounts.
 *
 * In a book attributed by account every part must lie in the Tätigkeit of its sale, whatever the setting: a part whose
 * account lies in no Tätigkeit (`account_not_in_activity`), in another one (`account_in_other_activity`), or whose sale
 * TILL cannot name (`revenue_account_unknown`) is a reason, never a booking.
 */
export function planSkontoAccounts(
  ctx: WorkspaceContext,
  doc: CorrectionDoc,
  netMinor: number,
  date: string,
  discount: ResolvedAccount,
  /** The code and Leistungsdatum the Skonto's VAT is taken back with; no code, no VAT question. */
  tax: { taxCode: string | null; supplyDate: string | null } = { taxCode: null, supplyDate: null },
  /** The call's own answer to `skonto_account_needs_decision` (`skontoAccountId`, checked by the caller): the whole Skonto on it. */
  given: ResolvedAccount | null = null,
  /** Only the lines at these positions carry it (N41: one rate era of an invoice whose lines lie in two); null: every line. */
  only: ReadonlySet<number> | null = null,
): SkontoAccountPlan {
  const setting = String(getSetting<string>(ctx, 'payments.skonto_account') ?? 'auto');
  const mode: SkontoAccountMode = (SKONTO_ACCOUNT_MODES as readonly string[]).includes(setting) ? (setting as SkontoAccountMode) : 'auto';
  // MWSTV Art. 88 Abs. 6 elected for the Steuerperiode: the whole turnover is taxed at the highest rate and the return
  // attributes nothing by account, so no account has to lie in a Tätigkeit.
  const elected = electedDeclarationBasis(ctx, date.slice(0, 4)) === 'highest_rate';
  const generation = elected ? null : perActivityGeneration(ctx, date);
  const byActivity = generation !== null;
  const regime: string[] = [];
  const entry =
    doc.posted_entry_id === null
      ? undefined
      : (ctx.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, doc.posted_entry_id) as { date: string } | undefined);
  const bookedOn = entry?.date ?? doc.issue_date ?? null;
  const regimeOf = (accountId: string): void => {
    if (tax.taxCode === null) return;
    // Two days of the sale count: its Leistungsdatum (the rate) and the day it was booked, which is the day the return
    // counted it under a method and an approval. An invoice written before a new approval for a service after it was
    // declared under the old one.
    for (const day of new Set([tax.supplyDate, bookedOn ?? tax.supplyDate])) {
      for (const r of regimeReasons(ctx, { taxCode: tax.taxCode, supplyDate: day, accountId }, date)) {
        // The account's place in a Tätigkeit is this file's own question (`why`), asked with the sale beside it.
        if (r !== 'account_not_in_activity' && !regime.includes(r)) regime.push(r);
      }
    }
  };
  if (given !== null) {
    // A person named the account for this one Skonto, with a reason, audited. The VAT question stays TILL's.
    regimeOf(given.id);
    return { parts: [{ account: given, netMinor, positions: [] }], why: [], regime, byActivity };
  }
  const onRevenue = mode === 'revenue_account' || (mode === 'auto' && byActivity);
  if (!onRevenue && !byActivity) {
    regimeOf(discount.id);
    return { parts: [{ account: discount, netMinor, positions: [] }], why: [], regime, byActivity };
  }

  const activityOf = new Map<string, string>();
  for (const a of generation?.activities ?? []) for (const account of a.accounts) activityOf.set(account.accountId, a.activityId);

  // What is left of the invoice's lines, by the account each was booked on: the write-off's own weights
  // (`remainingInvoiceWeights`), so a line a credit note or a write-off took back carries no Skonto.
  const left = remainingInvoiceWeights(ctx, 'document', doc.id, doc);
  const netByAccount = new Map<string | null, number>();
  const positionsOf = new Map<string | null, number[]>();
  const weights = only === null ? left.weights : left.weights.filter((l) => only.has(l.position));
  for (const l of weights) {
    // A line that lowers the invoice (a rebate) lowers the weight of its account, as invoiced.
    const net = remainingNet(l);
    netByAccount.set(l.revenueId, (netByAccount.get(l.revenueId) ?? 0) + net);
    if (net > 0) positionsOf.set(l.revenueId, [...(positionsOf.get(l.revenueId) ?? []), l.position]);
  }
  // An account left without a net carries nothing.
  const sales = [...netByAccount.entries()].filter(([, net]) => net > 0);
  const why: string[] = [];
  const note = (reason: string): void => {
    if (!why.includes(reason)) why.push(reason);
  };
  // A live credit note that names no line: what is left of each line is not known. That matters only where the
  // Skonto follows the lines and they lie on more than one account; whole on one account it is as right as before.
  const invoiced = new Set(weights.filter((l) => l.netMinor > 0).map((l) => l.revenueId));
  if (left.why.includes('credit_unattributed') && invoiced.size > 1) note('credit_unattributed');
  const shares = splitLargestRemainder(netMinor, sales.map(([, net]) => net));
  const parts: SkontoAccountPart[] = [];
  const add = (account: ResolvedAccount, share: number, positions: number[] = [], leftMinor: number | null = null): void => {
    const same = parts.find((p) => p.account.id === account.id);
    if (same === undefined) parts.push({ account, netMinor: share, positions: [...positions], ...(leftMinor === null ? {} : { leftMinor }) });
    else {
      same.netMinor += share;
      same.positions.push(...positions);
      if (leftMinor === null) delete same.leftMinor;
      else if (same.leftMinor !== undefined) same.leftMinor += leftMinor;
    }
  };
  sales.forEach(([saleId, net], i) => {
    const share = shares[i] as number;
    if (share <= 0) return;
    const sale = saleId === null ? undefined : accountById(ctx, saleId);
    const known = sale !== undefined && sale.archived !== 1;
    if (onRevenue && !known) {
      // No sale to follow. Outside a book attributed by account the discount account is as right as before.
      if (byActivity) note('revenue_account_unknown');
      regimeOf(discount.id);
      add(discount, share);
      return;
    }
    const account: ResolvedAccount = onRevenue && sale !== undefined ? { id: sale.id, number: sale.number, label: sale.label } : discount;
    if (byActivity) {
      const of = activityOf.get(account.id);
      const ofSale = saleId === null ? undefined : activityOf.get(saleId);
      if (of === undefined) note('account_not_in_activity');
      else if (ofSale === undefined) note('revenue_account_unknown');
      else if (of !== ofSale) note('account_in_other_activity');
    }
    regimeOf(account.id);
    // On the sale's own account the part is bounded by what is left of its lines; on the discount account it is not.
    add(account, share, positionsOf.get(saleId) ?? [], account.id === saleId ? net : null);
  });
  if (parts.length === 0) {
    if (byActivity) note('revenue_account_unknown');
    regimeOf(discount.id);
    parts.push({ account: discount, netMinor, positions: [] });
  }
  return { parts, why, regime, byActivity };
}
