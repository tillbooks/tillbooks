/**
 * A22, FX revaluation: the period-end unrealised gain/loss on foreign-currency monetary positions.
 *
 * Money held and money owed in a foreign currency stand at the rate of the balance-sheet date, by Swiss practice (the
 * audit handbook; OR Art. 960a Abs. 2 caps an asset at its cost, so booking an unrealised gain is a policy, spec §4a).
 * The books carry each position at the rate that priced it when it was booked; at period end the CHF carrying value is
 * restated to the closing rate and the difference is an UNREALISED currency gain or loss. This KMU core books both
 * directions to the one financial-result currency account (6949, seeded bidirectional, see `accounts/kmuSeed.ts`), unless
 * the company names its own (US-A22.10) or books losses only (US-A22.11).
 *
 * ## Why UNREALISED, and why it auto-reverses
 *
 * The difference is unrealised: no money has actually changed hands, the EUR balance is unchanged, only
 * its CHF price moved. When the position later SETTLES (A14 customer payment, A18 creditor payment) the
 * REALISED difference books to the operating currency-difference accounts (3806/4906) at the settlement
 * rate. If A22's period-end adjustment stayed on the books, that realised figure would double-count the
 * slice A22 already recognised. So every revaluation entry is immediately mirrored by a reversing entry
 * dated the FIRST DAY OF THE NEXT PERIOD (a real §H-AUDIT reversal via `reverseOwnedEntry`, never a
 * mutation): on that day the revaluation backs out, the position returns to its original booking basis,
 * and settlement recognises the whole realised difference cleanly. A22 only ever touches the UNREALISED
 * account; realised is A14/A18's job (spec §4, US-A22.4).
 *
 * ## The unit of revaluation: (ledger account × foreign currency)
 *
 * A EUR bank account is one position; account 1100 Debitoren holding both EUR and USD is TWO, revalued independently at
 * each currency's closing rate. WHICH accounts hold foreign money, how much, and in which francs is `./positions.ts`
 * (D330): the open items for customers and suppliers, lines and payments for money held, lines for loans. Here:
 *
 *   revaluedChfMinor = round(fcAmountMinor × closingRate)     (Pattern P2, round once, half away)
 *   diffChfMinor  = revaluedChfMinor - bookChfMinor
 *
 * `diffChfMinor` is the debit-positive adjustment the account needs so its CHF carrying value equals the
 * revalued figure, and the sign is uniform across assets and liabilities BY CONSTRUCTION: an asset
 * carries a positive `fcAmount`/`bookChf` (debit balance), a liability a negative one (credit balance),
 * so `revalued - book` is a gain when positive and a loss when negative for EITHER. `totalUnrealisedMinor
 * = Σ diffChfMinor` is therefore the net P&L: negative is a net loss (the narration's "CHF -80").
 *
 * The adjustment itself is a pure CHF line: it moves the account's carrying value without touching its foreign balance.
 * `./positions.ts` takes the entries of every run out, so `bookChf` is always the ORIGINAL booking basis.
 *
 * ## The one part that stays
 *
 * Francs left on an account whose currency is gone are realised. They go to 6949 in an entry of their own that is not
 * reversed the next day (`residual_entry_id`, spec §4a.4). Whatever the book cannot prove is named and not booked.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate } from '../ledger/inputGuards.js';
import { FX_SOURCE } from '../ledger/postEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import type { FxRevaluationMode } from '../accounts/accounts.js';
import { bookMirrorWithEntry, reverseOwnedEntry } from '../ledger/reverseEntry.js';
import { getSetting } from '../settings/settings.js';
import { baseCurrencyOf, resolveFxRate } from './rates.js';
import { convertMinor } from './rateMath.js';
import { fxHoldingsAsOf, isMoneyAccount } from './positions.js';
import type { FxHolding, FxLeftOut, FxResidual, FxUnknownCause, FxUnvaluedReason } from './positions.js';
import { fingerprintOf, movedSince, seenGuard } from '../accruals/seen.js';
import { isRejection } from '../payments/accounts.js';
import { resolveDifferenceAccount } from '../payments/differenceAccounts.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';

/** US-A22.11: the company books unrealised losses only, and a gain stays out until the money moves. */
const UNREALISED_GAINS_SETTING = 'closing.fx_unrealised_gains';

/**
 * The verb that OWNS the reversal of every entry this module mints (A, B, C, D). `FX_SOURCE` sits in
 * `OWNED_REVERSAL_SOURCES` under this name, so the raw `reverse_entry` refuses `owned_by` on the
 * pair and its mirrors, and the run's own B and D are minted through `reverseOwnedEntry` under it:
 * only the run row (`fx_revaluation`) knows whether a revaluation stands, and only this module
 * keeps that row in step with the ledger (critic finding, BLOCKING, 2026-09-10).
 */
const FX_OWNER = 'fx_revaluation_reverse';

/**
 * Abort a write transaction with a structured cause. A better-sqlite3 `db.transaction(fn)()` commits
 * unless the callback THROWS: a plain `return err(...)` from inside the tx would commit whatever was
 * written before the failure (and memoise it under the idempotency key). Throwing this instead is the
 * ONLY way to roll the revaluation entry back atomically with its failed next-period reversal, so the
 * books never carry a revaluation without the reversal that backs it out.
 */
class FxRevalAbort {
  constructor(public readonly result: Result) {}
}

/** Run `body` and translate an `FxRevalAbort` thrown to escape the tx back into its failure Result. */
function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof FxRevalAbort) return e.result;
    throw e;
  }
}

/** One revalued monetary position: an (account × foreign currency) slice at the closing rate. */
export interface FxPosition {
  /** `bank` (an A19 register account), `money` (any other account of money held), `debtor` (another monetary asset), or `creditor` (a monetary liability). */
  readonly kind: 'bank' | 'money' | 'debtor' | 'creditor';
  readonly accountId: string;
  readonly accountNumber: string;
  readonly currency: string;
  /** The foreign-currency balance in minor units (signed: positive asset, negative liability). */
  readonly fcAmountMinor: number;
  /** The CHF the books currently carry for it (the original booking basis), minor units. */
  readonly bookChfMinor: number;
  /** The closing rate applied, canonical decimal string; null for a foreign amount of zero, which needs none. */
  readonly rate: string | null;
  /** The validity date of the closing rate used. */
  readonly rateAsOf: string | null;
  /** The CHF value at the closing rate, minor units. */
  readonly revaluedChfMinor: number;
  /** `revaluedChfMinor - bookChfMinor`: positive is an unrealised gain, negative a loss. */
  readonly diffChfMinor: number;
  /** The company leaves unrealised gains out (US-A22.11): this one is shown, in no total and not booked. */
  readonly gainLeftOut?: true;
  /**
   * Only on an account valued by `always`: the francs on it that are in no value here and stay as they are. On 1100 and
   * 2000 what the account does not match its open items by, on any other account what has no foreign amount on file.
   */
  readonly gapChfMinor?: number;
  readonly unknownChfMinor?: number;
  /** Beside `unknownChfMinor`: what the book proves about those francs (`FxUnknownCause`). */
  readonly unknownCause?: FxUnknownCause;
  /** Beside either: the setting of the account, which is what let it be valued. */
  readonly fxRevaluation?: FxRevaluationMode;
}

/** Whether a booking of the day moves this position. */
export const isBooked = (p: { diffChfMinor: number; gainLeftOut?: true }): boolean => p.diffChfMinor !== 0 && p.gainLeftOut !== true;

/** A currency with an open FC position but no admissible closing rate on file (P9, `needs_rate`). */
export interface FxNeedsRate {
  readonly currency: string;
  readonly latestAsOf: string | null;
}

/** A position that is not valued, and why: what waits for a rate or for a person, never a guess of its value (§4a.3). */
export interface FxUnvaluedPosition {
  readonly reason: FxUnvaluedReason;
  /** `items_do_not_match`: the open items less the account, as their own check says it, whatever currency it belongs to. */
  readonly gapChfMinor?: number;
  /** `foreign_balance_unknown`: the francs nobody can put a foreign amount to, and what the book proves about them. */
  readonly unknownChfMinor?: number;
  readonly unknownCause?: FxUnknownCause;
  /** The setting of the account now: an undo puts back this one, not a default. */
  readonly fxRevaluation: FxRevaluationMode;
  readonly kind: FxPosition['kind'];
  readonly accountId: string;
  readonly accountNumber: string;
  readonly currency: string;
  readonly fcAmountMinor: number;
  readonly bookChfMinor: number;
}

export interface ComputeFxRevaluationInput {
  /** The balance-sheet date to revalue at (`YYYY-MM-DD`), the last day of the period being closed. */
  periodEnd: string;
}

/** A foreign account whose currency is gone: `diffChfMinor` books its francs to zero for good (§4a.4). */
export interface FxResidualPosition {
  readonly kind: FxPosition['kind'];
  readonly accountId: string;
  readonly accountNumber: string;
  readonly currency: string;
  readonly bookChfMinor: number;
  readonly diffChfMinor: number;
}

/**
 * Every foreign holding of the book at `periodEnd`, valued at the closing rate. Pure read model
 * (Pattern P5): nothing is posted. §H-TENANT: every row is workspace-scoped.
 *
 * WHICH accounts hold foreign money, how much and in which francs is `./positions.ts` (spec §4a.1);
 * this function finds the rate and values. It answers the positions it could value, the francs left on
 * emptied accounts (`residuals`), every position it did not value with its reason, what the rules left
 * out, the per-currency subtotals, and `needsRate`, so a caller can offer the "add a rate" CTA rather
 * than silently omitting the position. `totalUnrealisedMinor` is what the booking moves on the difference accounts (6949):
 * `totalResidualMinor` of it is realised and is not booked back.
 */
export function computeFxRevaluation(ctx: WorkspaceContext, input: ComputeFxRevaluationInput): Result {
  const guard = requireDate(input.periodEnd, 'periodEnd');
  if (guard) return guard;

  const base = baseCurrencyOf(ctx);
  const holdings = fxHoldingsAsOf(ctx, input.periodEnd);

  const bankAccountIds = new Set(
    (
      ctx.store.db
        .prepare('SELECT ledger_account_id FROM bank_account WHERE workspace_id = ?')
        .all(ctx.workspaceId) as { ledger_account_id: string }[]
    ).map((r) => r.ledger_account_id),
  );
  const kindOf = (h: { accountId: string; accountNumber: string; accountType: string }): FxPosition['kind'] =>
    bankAccountIds.has(h.accountId) ? 'bank' : isMoneyAccount(h.accountNumber) ? 'money' : h.accountType === 'liability' ? 'creditor' : 'debtor';
  const named = (h: FxHolding) => ({ kind: kindOf(h), accountId: h.accountId, accountNumber: h.accountNumber, currency: h.currency, fcAmountMinor: h.fcAmountMinor, bookChfMinor: h.bookChfMinor });

  /** The francs beside a holding that its value leaves out, named with it. */
  const besides = (h: FxHolding) => ({
    ...(h.gapChfMinor === undefined ? {} : { gapChfMinor: h.gapChfMinor }),
    ...(h.unknownChfMinor === undefined ? {} : { unknownChfMinor: h.unknownChfMinor, unknownCause: h.unknownCause }),
  });

  const positions: FxPosition[] = [];
  const needsRate: FxNeedsRate[] = [];
  const unvaluedPositions: FxUnvaluedPosition[] = [];
  const leavesGainsOut = getSetting<string>(ctx, UNREALISED_GAINS_SETTING) === 'leave_out';
  const byCurrency = new Map<string, { fcAmountMinor: number; bookChfMinor: number; revaluedChfMinor: number; diffChfMinor: number }>();

  for (const h of holdings.positions) {
    const resolved = resolveFxRate(ctx, { currency: h.currency, date: input.periodEnd, closing: true });
    // A foreign amount of zero is worth zero at every rate (§4a.1), so it waits for none.
    if (!resolved.ok && h.fcAmountMinor !== 0) {
      // Any rate rejection (no rate, too stale, inadmissible method) surfaces as `needs_rate` for the
      // currency, deduplicated so a currency held on several accounts is reported once.
      if (!needsRate.some((n) => n.currency === h.currency)) {
        needsRate.push({ currency: h.currency, latestAsOf: typeof resolved.latestAsOf === 'string' ? resolved.latestAsOf : null });
      }
      unvaluedPositions.push({ ...named(h), reason: 'needs_rate', fxRevaluation: h.mode, ...besides(h) });
      continue;
    }
    const revaluedChfMinor = resolved.ok ? convertMinor(h.fcAmountMinor, resolved.resolved.rateScaled) : 0;
    const diffChfMinor = revaluedChfMinor - h.bookChfMinor;
    positions.push({
      ...named(h),
      rate: resolved.ok ? resolved.resolved.rate : null,
      rateAsOf: resolved.ok ? resolved.resolved.rateAsOf : null,
      revaluedChfMinor,
      diffChfMinor,
      ...(leavesGainsOut && diffChfMinor > 0 ? { gainLeftOut: true as const } : {}),
      ...(h.gapChfMinor === undefined && h.unknownChfMinor === undefined ? {} : { ...besides(h), fxRevaluation: h.mode }),
    });

    const agg = byCurrency.get(h.currency) ?? { fcAmountMinor: 0, bookChfMinor: 0, revaluedChfMinor: 0, diffChfMinor: 0 };
    agg.fcAmountMinor += h.fcAmountMinor;
    agg.bookChfMinor += h.bookChfMinor;
    agg.revaluedChfMinor += revaluedChfMinor;
    agg.diffChfMinor += diffChfMinor;
    byCurrency.set(h.currency, agg);
  }
  for (const h of holdings.uncertain) {
    unvaluedPositions.push({ ...named(h), reason: h.reason, fxRevaluation: h.mode, ...besides(h) });
  }
  const residuals: FxResidualPosition[] = holdings.residuals.map((r: FxResidual) => ({
    kind: kindOf(r),
    accountId: r.accountId,
    accountNumber: r.accountNumber,
    currency: r.currency,
    bookChfMinor: r.bookChfMinor,
    diffChfMinor: 0 - r.bookChfMinor,
  }));

  const totalResidualMinor = residuals.reduce((sum, r) => sum + r.diffChfMinor, 0);
  const gainsLeftOut = positions.filter((p) => p.gainLeftOut === true);
  const totalUnrealisedMinor = positions.reduce((sum, p) => (isBooked(p) ? sum + p.diffChfMinor : sum), totalResidualMinor);

  return ok({
    periodEnd: input.periodEnd,
    baseCurrency: base,
    positions,
    byCurrency: [...byCurrency.entries()].map(([currency, agg]) => ({ currency, ...agg })),
    totalUnrealisedMinor,
    ...(leavesGainsOut ? { gainsLeftOutMinor: gainsLeftOut.reduce((sum, p) => sum + p.diffChfMinor, 0) } : {}),
    residuals,
    totalResidualMinor,
    needsRate,
    unvaluedPositions,
    // What a person still has to look at (§4a.3): every position, except a gain the company leaves out (US-A22.11), which no booking follows.
    openCount: positions.length - gainsLeftOut.length + residuals.length + unvaluedPositions.length,
    leftOut: holdings.leftOut.map((l: FxLeftOut) => ({ ...named(l), reason: l.reason })),
    // Every figure the entries are made of and what is still missing: send it back as `seen` with the booking.
    // `leftOut` is not in it, nothing of it is booked. The parts of a book without any of the new cases are what they were.
    fingerprint: fingerprintOf([
      'fx_revaluation',
      input.periodEnd,
      base,
      positions.map((p) => [p.accountId, p.currency, p.fcAmountMinor, p.bookChfMinor, p.rate, p.revaluedChfMinor]),
      unvaluedPositions.map((p) => [p.accountId, p.currency, p.fcAmountMinor, p.bookChfMinor, p.reason, p.gapChfMinor ?? null, p.unknownChfMinor ?? null]),
      residuals.map((r) => [r.accountId, r.currency, r.bookChfMinor]),
      ...(gainsLeftOut.length === 0 ? [] : [['gains_left_out', gainsLeftOut.map((p) => [p.accountId, p.currency])]]),
    ]),
  });
}

/** An account a booked run left alone, by number, and why: `not_in_run` once somebody has decided and nobody booked it. */
export interface FxLeftByRun {
  readonly accountId: string;
  readonly accountNumber: string;
  readonly currency: string;
  readonly reason: FxUnvaluedReason | 'not_in_run';
}

/**
 * What still waits after a booking (§4a.3): the positions that cannot be valued now, and the ones the run named that can
 * be valued since (a person said `always`, or the rate or the missing entry came): their difference is in no entry
 * until the run is reversed and booked again. A closing is not done with either.
 */
export function leftByRun(ctx: WorkspaceContext, run: RevaluationRun, periodEnd: string): FxLeftByRun[] {
  const live = computeFxRevaluation(ctx, { periodEnd });
  if (!live.ok) return [];
  const left: FxLeftByRun[] = (live.unvaluedPositions as FxUnvaluedPosition[]).map((p) => ({ accountId: p.accountId, accountNumber: p.accountNumber, currency: p.currency, reason: p.reason }));
  const named = run.not_valued_json === null ? [] : (JSON.parse(run.not_valued_json) as FxUnvaluedPosition[]);
  const toBook = [...(live.positions as FxPosition[]), ...(live.residuals as FxResidualPosition[])].filter(isBooked);
  // A hand line the run named beside a position it booked (§4a.1) is missing in the run only once it can be placed.
  const waits = (n: FxUnvaluedPosition): boolean => n.reason === 'hand_lines_unclear' && left.some((l) => l.accountId === n.accountId && l.currency === n.currency && l.reason === n.reason);
  for (const p of toBook) {
    if (named.some((n) => n.accountId === p.accountId && n.currency === p.currency && !waits(n))) left.push({ accountId: p.accountId, accountNumber: p.accountNumber, currency: p.currency, reason: 'not_in_run' });
  }
  return left;
}

/** What a booking of this day would book and leave alone, for the approval card and its pin (D330). Null: refused. */
export function revaluationToApprove(ctx: WorkspaceContext, periodEnd: string): { fingerprint: string; totalMinor: number; baseCurrency: string; parts: { amountRappen: number; booked: boolean; text: { 'de-CH': string; en: string } }[] } | null {
  const live = computeFxRevaluation(ctx, { periodEnd });
  if (!live.ok) return null;
  const said = (p: { accountNumber: string; currency: string }) => `${p.accountNumber} ${p.currency}`;
  const same = (p: { accountNumber: string; currency: string }) => ({ 'de-CH': said(p), en: said(p) });
  return {
    fingerprint: live.fingerprint as string,
    totalMinor: live.totalUnrealisedMinor as number,
    baseCurrency: live.baseCurrency as string,
    parts: [
      ...[...(live.positions as FxPosition[]), ...(live.residuals as FxResidualPosition[])].filter(isBooked).map((p) => ({ amountRappen: p.diffChfMinor, booked: true, text: same(p) })),
      ...(live.positions as FxPosition[]).filter((p) => p.gainLeftOut === true).map((p) => ({ amountRappen: p.diffChfMinor, booked: false, text: { 'de-CH': `${said(p)} Gewinn nicht gebucht`, en: `${said(p)} gain not booked` } })),
      ...(live.unvaluedPositions as FxUnvaluedPosition[]).map((p) => ({ amountRappen: p.bookChfMinor, booked: false, text: { 'de-CH': `${said(p)} nicht bewertet`, en: `${said(p)} not valued` } })),
    ],
  };
}

/** A proposal a person approves later names the figures it was made on, or it is no proposal (D330). */
export function prevalidatePostFxRevaluation(ctx: WorkspaceContext, input: PostFxRevaluationInput): Result | undefined {
  const guard = requireDate(input.periodEnd, 'periodEnd') ?? seenGuard(input.seen);
  if (guard) return guard;
  const run = revaluationRunOf(ctx, input.periodEnd);
  // A day already booked: the verb answers that itself, and no figures are missing for it.
  if (run !== undefined && run.reversed_at === null) return undefined;
  if (input.seen === undefined) return err('invalid_input', { field: 'seen', hint: 'read fx_revaluation {periodEnd} and send its fingerprint as seen: a person approves those figures' });
  const live = computeFxRevaluation(ctx, { periodEnd: input.periodEnd });
  return live.ok && movedSince(input.seen, live.fingerprint as string) ? err('figures_changed', { periodEnd: input.periodEnd }) : undefined;
}

export interface PostFxRevaluationInput {
  periodEnd: string;
  /** The `fingerprint` `fx_revaluation` answered: other figures than those are not booked. */
  seen?: string;
  idempotencyKey: string;
}

interface FxRevaluationRunRow {
  id: string;
  entry_id: string | null;
  reversal_id: string | null;
  total_unrealised_minor: number;
  idempotency_key: string;
  posted_at: string;
  reversed_at: string | null;
  residual_entry_id: string | null;
  total_residual_minor: number;
  not_valued_json: string | null;
}

interface FxRevaluationReverseRow extends FxRevaluationRunRow {
  period_end: string;
  storno_entry_id: string | null;
  storno_reversal_id: string | null;
  residual_storno_entry_id: string | null;
}

const RUN_COLUMNS =
  'id, entry_id, reversal_id, total_unrealised_minor, idempotency_key, posted_at, reversed_at, residual_entry_id, total_residual_minor, not_valued_json';

const REVALUE_SETTING = 'closing.revalue_after_reversal';

/** The company's choice: may a day whose revaluation was reversed be revalued again? */
export function revaluesAfterReversal(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, REVALUE_SETTING) === 'allowed';
}

export interface RevaluationRun {
  readonly id: string;
  readonly entry_id: string | null;
  readonly reversal_id: string | null;
  readonly storno_entry_id: string | null;
  readonly storno_reversal_id: string | null;
  /** The one word for "no longer standing" (§4a.4): a run of a residual only has no `storno_entry_id`. */
  readonly reversed_at: string | null;
  readonly residual_entry_id: string | null;
  readonly residual_storno_entry_id: string | null;
  readonly not_valued_json: string | null;
}

/** The run that speaks for a day: the standing one, else the newest reversed one. §H-TENANT. */
export function revaluationRunOf(ctx: WorkspaceContext, periodEnd: string): RevaluationRun | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, entry_id, reversal_id, storno_entry_id, storno_reversal_id, reversed_at, residual_entry_id, residual_storno_entry_id, not_valued_json
         FROM fx_revaluation
        WHERE workspace_id = ? AND period_end = ? ORDER BY reversed_at IS NOT NULL, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, periodEnd) as RevaluationRun | undefined;
}

/**
 * Post the period-end unrealised revaluation as a balanced entry (source `fx`) plus its next-period
 * reversal, atomically. The money path in miniature (spec §6b Fixed): §H-LEDGER (balanced in base
 * Rappen, by construction), §H-AUDIT (immutable entry, a real linked reversal, never a mutation),
 * §H-PERIOD (honoured by `postEntry`), §H-IDEMPOTENT (per period end), §H-TENANT (every query scoped).
 *
 * ## Idempotency and the `already_posted` guard
 *
 * A period end carries at most ONE STANDING revaluation. The `fx_revaluation` run rows of `(workspace, period_end)`
 * are the single source of truth: once a run was reversed (`fx_revaluation_reverse`), a corrected one is a NEW entry
 * with a new run row while `closing.revalue_after_reversal` is `allowed`; `blocked` keeps one run per day for good. In
 * both, a retry with the SAME idempotency key replays the stored result and
 * writes nothing (the §H-IDEMPOTENT contract the conformance gate's double call proves); a re-post
 * with a DIFFERENT key returns `already_posted`, because the second run would double-count a period a
 * human already closed. A period whose net revaluation is exactly zero posts NOTHING and records no
 * run, so it stays re-runnable once a rate is recorded (the empty/unchanged-rate case, spec §2).
 */
export function postFxRevaluation(ctx: WorkspaceContext, input: PostFxRevaluationInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;

  const guard = requireDate(input.periodEnd, 'periodEnd') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? seenGuard(input.seen);
  if (guard) return guard;
  // Read and judged under the write lock (G22 §11.5): the other process on this file may have acted in between.
  return ctx.store.tx(() => revalueLocked(ctx, input));
}

/** The day's runs, its rates and its figures are read here, in the transaction that posts them. */
function revalueLocked(ctx: WorkspaceContext, input: PostFxRevaluationInput): Result {
  const runs = ctx.store.db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM fx_revaluation WHERE workspace_id = ? AND period_end = ? ORDER BY rowid`,
    )
    .all(ctx.workspaceId, input.periodEnd) as FxRevaluationRunRow[];
  // The key's own run first, reversed or not: a late retry of an old call never books a new revaluation.
  const existing = runs.find((r) => r.idempotency_key === input.idempotencyKey) ?? runs.find((r) => r.reversed_at === null) ?? runs.at(-1);
  if (existing !== undefined && (existing.idempotency_key === input.idempotencyKey || existing.reversed_at === null || !revaluesAfterReversal(ctx))) {
    if (existing.idempotency_key === input.idempotencyKey) {
      // §H-IDEMPOTENT replay: the SAME shape the fresh post returns, so the conformance gate's
      // double call sees byte-identical results. Positions are the read verb's job, not carried here.
      return ok({
        runId: existing.id,
        periodEnd: input.periodEnd,
        posted: true,
        entryId: existing.entry_id,
        reversalId: existing.reversal_id,
        totalUnrealisedMinor: existing.total_unrealised_minor,
        reversalDate: existing.entry_id !== null ? firstDayAfter(input.periodEnd) : null,
        residualEntryId: existing.residual_entry_id,
        totalResidualMinor: existing.total_residual_minor,
        notValued: existing.not_valued_json === null ? [] : JSON.parse(existing.not_valued_json),
      });
    }
    return err('already_posted', {
      periodEnd: input.periodEnd,
      runId: existing.id,
      entryId: existing.entry_id,
      postedAt: existing.posted_at,
      ...(existing.reversed_at === null ? {} : { reversed: true, setting: REVALUE_SETTING }),
    });
  }

  const computed = computeFxRevaluation(ctx, { periodEnd: input.periodEnd });
  if (!computed.ok) return computed;
  if (movedSince(input.seen, computed.fingerprint as string)) return err('figures_changed', { periodEnd: input.periodEnd });

  const needsRate = computed.needsRate as FxNeedsRate[];
  if (needsRate.length > 0) {
    // A period end cannot be honestly closed while any open FC position has no closing rate: posting a
    // partial revaluation and calling the period done would understate the balance sheet. Refuse with
    // the currencies that still need a rate (P9), nothing written.
    return err('needs_rate', { periodEnd: input.periodEnd, currencies: needsRate });
  }

  const totalUnrealisedMinor = computed.totalUnrealisedMinor as number;
  const totalResidualMinor = computed.totalResidualMinor as number;
  const residuals = computed.residuals as FxResidualPosition[];
  // What this run does not value and names (§4a.3): it books the rest, and a person decides about these.
  const notValued = computed.unvaluedPositions as FxUnvaluedPosition[];

  const movements = (computed.positions as FxPosition[]).filter(isBooked);
  if (movements.length === 0 && residuals.length === 0) {
    // Nothing moved (no positions, or every closing rate equals the booking rate). Post nothing and
    // record no run, so a later revaluation of this period end is still possible once a rate changes.
    return ok({
      runId: null,
      periodEnd: input.periodEnd,
      posted: false,
      entryId: null,
      reversalId: null,
      totalUnrealisedMinor: 0,
      reversalDate: null,
      residualEntryId: null,
      totalResidualMinor: 0,
      notValued,
    });
  }

  if (residuals.length > 0) {
    // A residual stays booked, so a run of a later day already counted these francs: that one is reversed first.
    const later = laterStandingRun(ctx, input.periodEnd);
    if (later !== undefined) return err('later_run_exists', { periodEnd: input.periodEnd, blockingRunId: later.id, blockingPeriodEnd: later.period_end });
  }

  // Each position account is adjusted by its diff on the debit-positive convention; the difference
  // accounts (6949, or what the company names, US-A22.10) take the opposite side, so the entry balances in base Rappen BY
  // CONSTRUCTION. A gain (diff > 0) credits, a loss debits; what one account takes nets on it, and when that is
  // zero its line is omitted. The residuals are an entry of their own (§4a.4), because that one is not booked back.
  let refused: Result | null = null;
  const linesFor = (rows: readonly { accountId: string; currency: string; diffChfMinor: number }[]): LineInput[] => {
    const lines: LineInput[] = rows.map((r) => (r.diffChfMinor > 0 ? { account: r.accountId, debit: r.diffChfMinor } : { account: r.accountId, credit: -r.diffChfMinor }));
    const nets = new Map<string, number>();
    for (const r of rows) {
      const account = resolveDifferenceAccount(ctx, 'valuation', r.diffChfMinor > 0 ? 'gain' : 'loss', r.currency);
      if (isRejection(account)) {
        refused ??= account;
        continue;
      }
      nets.set(account.id, (nets.get(account.id) ?? 0) + r.diffChfMinor);
    }
    for (const [account, net] of nets) if (net !== 0) lines.push(net > 0 ? { account, credit: net } : { account, debit: -net });
    return lines;
  };
  const movementLines = linesFor(movements);
  const residualLines = linesFor(residuals);
  if (refused !== null) return refused;

  const nextPeriodStart = firstDayAfter(input.periodEnd);
  // Each revaluation of a day is an entry of its own, so its ledger keys are too: the first keeps the key it always had.
  const attempt = runs.length === 0 ? input.periodEnd : `${input.periodEnd}:${runs.length + 1}`;

  // The whole trio (revaluation entry, its next-period reversal, the run row) commits together or not
  // at all: a reversal blocked by a locked next period, or any post failure, rolls the entry back too,
  // so the books never carry a revaluation without the reversal that backs it out.
  return runGuarded(() =>
    ctx.store.tx(() => {
      // The throw is the ONLY abort that rolls the tx back: a plain `return posted` would COMMIT the
      // partial writes (and memoise the failure under `fxreval:${periodEnd}`), leaving an orphan.
      const book = (key: string, description: string, lines: LineInput[]): string => {
        const posted = postEventInternalChecked(ctx, 'fx revaluation posted', {
          date: input.periodEnd,
          source: FX_SOURCE,
          idempotencyKey: `${key}:${attempt}`,
          description,
          lines,
        }, 'post_fx_revaluation_internal');
        if (!posted.ok) throw new FxRevalAbort(posted);
        return posted.entryId as string;
      };

      let entryId: string | null = null;
      let reversalId: string | null = null;
      if (movements.length > 0) {
        entryId = book('fxreval', `FX-Neubewertung per ${input.periodEnd}`, movementLines);
        // Minted under the owner: the raw `reverse_entry` refuses A (by source) and B (by what it
        // reverses), so the run row stays the one truth about whether this revaluation stands.
        const reversal = bookMirrorWithEntry(
          ctx,
          {
            entryId,
            date: nextPeriodStart,
            idempotencyKey: `fxreval-rev:${attempt}`,
            description: `Storno FX-Neubewertung per ${input.periodEnd}`,
          },
          FX_OWNER,
        );
        // A reversal blocked by a locked next period must roll the posted revaluation entry back TOO,
        // so the trio commits together or not at all (never a revaluation without its backing Storno).
        if (!reversal.ok) throw new FxRevalAbort(reversal);
        reversalId = reversal.reversalId as string;
      }
      const residualEntryId = residuals.length === 0 ? null : book('fxreval-residual', `Kursdifferenz auf leeren Fremdwährungskonten per ${input.periodEnd}`, residualLines);

      const runId = ctx.ids.next('fxreval');
      const at = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO fx_revaluation
             (id, workspace_id, period_end, entry_id, reversal_id, total_unrealised_minor, idempotency_key, posted_at, posted_by,
              residual_entry_id, total_residual_minor, not_valued_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          ctx.workspaceId,
          input.periodEnd,
          entryId,
          reversalId,
          totalUnrealisedMinor,
          input.idempotencyKey,
          at,
          ctx.actor,
          residualEntryId,
          totalResidualMinor,
          notValued.length === 0 ? null : JSON.stringify(notValued),
        );
      ctx.audit.record({
        entityKind: 'fx_revaluation',
        entityId: runId,
        action: 'post',
        actor: ctx.actor,
        at,
      });

      return ok({
        runId,
        periodEnd: input.periodEnd,
        posted: true,
        entryId,
        reversalId,
        totalUnrealisedMinor,
        reversalDate: entryId === null ? null : nextPeriodStart,
        residualEntryId,
        totalResidualMinor,
        notValued,
      });
    }),
  );
}

export interface ReverseFxRevaluationInput {
  runId: string;
  idempotencyKey: string;
}

interface MirrorLineRow {
  account_id: string;
  base_debit_minor: number;
  base_credit_minor: number;
}

/**
 * D129 owner question Q2 (A38 §4.9): revert a posted revaluation run so the FX row of the `year_close`
 * checklist has a "Rückgängig" like every other posting row.
 *
 * ## Why a MIRROR PAIR and not `reverseEntry(E)`
 *
 * The run already posted E (the revaluation, dated the period end) and R = reverseEntry(E) (its
 * next-day backing-out). E's reversal slot is taken, so `reverseEntry(E)` is `already_reversed` by
 * construction, and reversing R alone would leave E standing into the next period. The revert is
 * therefore the design doc's §7.8 pair: C = the mirror lines of E dated the period end (`source='fx'`,
 * so the Journal's Quelle filter and `list_journal` still find it as an FX event) and D = the reversal
 * of C dated the first day after. Every account then nets to zero on BOTH dates, nothing is edited
 * (§H-AUDIT), and the trio (C, D, the run-row link) commits together or not at all (`FxRevalAbort`).
 *
 * ## This verb OWNS the pair
 *
 * `fx` is in `OWNED_REVERSAL_SOURCES` under this verb's name, so the raw `reverse_entry` refuses
 * `owned_by fx_revaluation_reverse` on A, B, C and D alike, and B and D are minted through
 * `reverseOwnedEntry`. Without that, reversing B raw left the run row reading "standing", this verb
 * then answered ok on top of it, and the open period carried the revaluation twice over (critic
 * finding, BLOCKING, 2026-09-10).
 *
 * ## Refusals (P9)
 *
 *   not_found          no such run in this workspace (§H-TENANT)
 *   not_posted         a zero-diff run posted nothing, so there is nothing to revert
 *   already_reversed   the run already carries its Storno pair
 *   later_run_exists   a run for a LATER period end still stands: revert newest first (the H04 shape),
 *                      because a later revaluation was computed from a booking basis this one is part of
 *   period_locked      from `postEntry`, when the period end or the day after is locked (A03)
 *
 * §H-IDEMPOTENT on the key (a replay returns the stored result and writes nothing) and on rows (the
 * `already_reversed` guard). The run row's `storno_entry_id` / `storno_reversal_id` link the pair; the
 * audit chain stamps `fx_revaluation` / `reverse`.
 */
export function reverseFxRevaluation(ctx: WorkspaceContext, input: ReverseFxRevaluationInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;

  const guard = requireString(input?.runId, 'runId') ?? requireString(input?.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  // Read and judged under the write lock (G22 §11.5): the other process on this file may have acted in between.
  return ctx.store.tx(() => reverseLocked(ctx, input));
}

function reverseLocked(ctx: WorkspaceContext, input: ReverseFxRevaluationInput): Result {
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'fx_revaluation_reverse');
  if (replayed !== undefined) return replayed;

  const run = ctx.store.db
    .prepare(
      `SELECT id, period_end, entry_id, reversal_id, total_unrealised_minor, idempotency_key, posted_at,
              storno_entry_id, storno_reversal_id, reversed_at, residual_entry_id, residual_storno_entry_id, total_residual_minor, not_valued_json
         FROM fx_revaluation WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, input.runId) as FxRevaluationReverseRow | undefined;
  if (run === undefined) return err('not_found', { runId: input.runId });
  if (run.entry_id === null && run.residual_entry_id === null) return err('not_posted', { runId: run.id, periodEnd: run.period_end });
  if (run.reversed_at !== null) {
    return err('already_reversed', { runId: run.id, stornoEntryId: run.storno_entry_id, reversedAt: run.reversed_at });
  }

  const later = laterStandingRun(ctx, run.period_end);
  if (later !== undefined) {
    return err('later_run_exists', { runId: run.id, periodEnd: run.period_end, blockingRunId: later.id, blockingPeriodEnd: later.period_end });
  }

  // The mirror of E, read from E's own rows: base-currency lines, so the base columns ARE the lines.
  // A run of a residual only has none.
  const rows = ctx.store.db
    .prepare('SELECT account_id, base_debit_minor, base_credit_minor FROM journal_line WHERE entry_id = ? ORDER BY rowid')
    .all(run.entry_id) as MirrorLineRow[];
  const mirror: LineInput[] = rows.map((r) =>
    r.base_debit_minor > 0 ? { account: r.account_id, credit: r.base_debit_minor } : { account: r.account_id, debit: r.base_credit_minor },
  );
  const nextPeriodStart = firstDayAfter(run.period_end);

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'fx_revaluation_reverse', () => {
      const at = ctx.clock.now();
      const done = (ids: { storno: string | null; stornoReversal: string | null; residualStorno: string | null }): Result => {
        ctx.store.db
          .prepare(
            `UPDATE fx_revaluation SET storno_entry_id = ?, storno_reversal_id = ?, residual_storno_entry_id = ?, reversed_at = ?, reversed_by = ?
              WHERE workspace_id = ? AND id = ?`,
          )
          .run(ids.storno, ids.stornoReversal, ids.residualStorno, at, ctx.actor, ctx.workspaceId, run.id);
        ctx.audit.record({ entityKind: 'fx_revaluation', entityId: run.id, action: 'reverse', actor: ctx.actor, at });
        return ok({
          runId: run.id,
          periodEnd: run.period_end,
          entryId: run.entry_id,
          reversalId: run.reversal_id,
          stornoEntryId: ids.storno,
          stornoReversalId: ids.stornoReversal,
          stornoReversalDate: ids.storno === null ? null : nextPeriodStart,
          totalUnrealisedMinor: run.total_unrealised_minor,
          residualEntryId: run.residual_entry_id,
          residualStornoEntryId: ids.residualStorno,
          totalResidualMinor: run.total_residual_minor,
          reversedAt: at,
        });
      };

      // The residual was never booked back, so its one reversal takes it off the same day.
      let residualStorno: string | null = null;
      if (run.residual_entry_id !== null) {
        const undone = reverseOwnedEntry(
          ctx,
          {
            entryId: run.residual_entry_id,
            date: run.period_end,
            idempotencyKey: `fxreval-residual-storno:${run.id}:${input.idempotencyKey}`,
            description: `Storno Kursdifferenz auf leeren Fremdwährungskonten per ${run.period_end}`,
          },
          FX_OWNER,
        );
        if (!undone.ok) throw new FxRevalAbort(undone);
        residualStorno = undone.reversalId as string;
      }
      if (run.entry_id === null) return done({ storno: null, stornoReversal: null, residualStorno });

      const storno = postEventInternalChecked(ctx, 'fx revaluation reversed', {
        date: run.period_end,
        source: FX_SOURCE,
        idempotencyKey: `fxreval-storno:${run.id}:${input.idempotencyKey}`,
        description: `Storno FX-Neubewertung per ${run.period_end}`,
        lines: mirror,
      }, 'fx_revaluation_reverse_internal');
      if (!storno.ok) throw new FxRevalAbort(storno);

      const stornoReversal = reverseOwnedEntry(
        ctx,
        {
          entryId: storno.entryId,
          date: nextPeriodStart,
          idempotencyKey: `fxreval-storno-rev:${run.id}:${input.idempotencyKey}`,
          description: `Rückbuchung Storno FX-Neubewertung per ${run.period_end}`,
        },
        FX_OWNER,
      );
      if (!stornoReversal.ok) throw new FxRevalAbort(stornoReversal);
      return done({ storno: storno.entryId as string, stornoReversal: stornoReversal.reversalId as string, residualStorno });
    }),
  );
}

/** The newest run of a later day that still stands. §H-TENANT. */
function laterStandingRun(ctx: WorkspaceContext, periodEnd: string): { id: string; period_end: string } | undefined {
  return ctx.store.db
    .prepare('SELECT id, period_end FROM fx_revaluation WHERE workspace_id = ? AND period_end > ? AND reversed_at IS NULL ORDER BY period_end DESC LIMIT 1')
    .get(ctx.workspaceId, periodEnd) as { id: string; period_end: string } | undefined;
}

/** The calendar day after `date` (`YYYY-MM-DD`): the first day of the period that follows period end. */
function firstDayAfter(date: string): string {
  const next = new Date(`${date}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}
