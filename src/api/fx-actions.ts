/**
 * §H-FX, the verb surface: the rate store reachable from every shipped face.
 *
 * A rate that only the engine can reach is not a feature, it is a private field. These three verbs
 * put the `exchange_rate` store where a human (Studio, over REST) and an agent (MCP) can both use
 * it: record the rate, list what is on file, and ask what rate WOULD price a posting on a given date
 * before committing to one. Without the last of those, the only way to learn the answer is to
 * attempt a posting, which is not a question a money path should make anyone ask by trying.
 *
 * These are defined here rather than inline in `registry.ts` for ONE reason: the registry is the
 * single append-only tool list and several agents append to it at once, so the smaller the hunk the
 * cheaper the merge. `registry.ts` gains an import and a one-line spread; everything else lives here.
 *
 * The helpers arrive as a parameter rather than an import to keep the module graph acyclic:
 * `registry.ts` imports this file, and this file must not import `registry.ts` back at runtime (its
 * `const` helpers would be in the temporal dead zone while the cycle resolved). Only TYPES cross the
 * boundary in this direction, and those are erased.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  recordExchangeRate,
  listExchangeRates,
  getExchangeRate,
  setFxMethod,
  getFxMethod,
  importExchangeRates,
  correctExchangeRate,
  exchangeRateHistory,
  describeRateFeed,
  loadExchangeRates,
  publishedRateFeed,
  rateLoadStatus,
  computeFxRevaluation,
  postFxRevaluation,
  prevalidatePostFxRevaluation,
  reverseFxRevaluation,
} from '../core/fx/index.js';
import type { ActionKind } from './actionKind.js';

export interface ActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** D158: attach the verb's pure pre-draft validation (`ActionDef.prevalidate`). */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
}

/** The §H-FX verbs, in append order. `ApiDeps` is referenced so the module's contract stays explicit. */
export function fxActions(h: ActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR } = h;
  return [
    ctxAction(
      'record_exchange_rate',
      'write:correctable:books',
      "Record a foreign-currency rate (§H-FX). `rate` is a DECIMAL STRING and is the price of one unit of `baseCurrency` in the workspace base currency, so EUR/CHF 0.9412 means 1 EUR = 0.9412 CHF. `asOf` is the date the rate is valid FOR. `method` names the admissible MWSTV Art. 45 basis (daily | monthly_avg | bank | group). Recording the same rate twice is one row; a different rate under the same date and source is refused, because it may already have priced a posted entry. `asOfTo` records the same rate for every day from `asOf` to it (31 days at most), all or none: a day that holds the same rate stays, one with another rate refuses the whole call and `clashes` names each; `days` in the answer lists the rows. `otherRates` names a different rate another source holds for such a day: both stand, and the one recorded last prices the day. A typed rate (source manual) more than fx.rate_check_percent away from the last one of its currency is stored and named in `warnings` (rate_far_from_last, with lastRate and lastAsOf): check it, and correct it with exchange_rate_correct before anything uses it.",
      ctxSchema(
        {
          baseCurrency: STR,
          quoteCurrency: STR,
          rate: STR,
          asOf: STR,
          asOfTo: STR,
          source: STR,
          method: STR,
          provenance: STR,
          idempotencyKey: STR,
        },
        ['baseCurrency', 'rate', 'asOf', 'idempotencyKey'],
      ),
      (ctx, input) => recordExchangeRate(ctx, input as never),
    ),
    ctxAction(
      'list_exchange_rates',
      'read',
      'List recorded foreign-currency rates, newest validity date first, optionally filtered by currency pair and date range. `createdBy` says who recorded each; what was changed or taken back since: exchange_rate_history.',
      ctxSchema({ baseCurrency: STR, quoteCurrency: STR, from: STR, to: STR }),
      (ctx, input) => listExchangeRates(ctx, input as never),
    ),
    ctxAction(
      'get_exchange_rate',
      'read',
      'Resolve which rate WOULD convert a currency into the workspace base currency on a date, and report the validity date, source and method of the rate that governs. Answers `needs_fx_rate` when none is admissible, rather than inventing one.',
      ctxSchema({ currency: STR, date: STR }, ['currency']),
      (ctx, input) => getExchangeRate(ctx, input as never),
    ),
    ctxAction(
      'set_fx_method',
      'write:reversible:statutory',
      "Elect the MWSTV Art. 45 conversion basis for a Steuerperiode: `daily` (Tageskurs, Devisenkurs Verkauf), `monthly_avg` (Monatsmittelkurs) or `group` (Konzernumrechnungskurs, group members only). `taxPeriod` is a calendar year (MWSTG Art. 34 Abs. 2) and defaults to the current one. The election carries forward until it is changed. Art. 45 Abs. 5 binds it for at least one Steuerperiode, so it may only be written while that period, and every period after it, still holds no posted foreign-currency entry. `bank` (Abs. 3bis) is not electable: it is the mandated fallback for currencies the ESTV publishes no rate for and stays admissible under every election.",
      ctxSchema({ method: STR, taxPeriod: STR }, ['method']),
      (ctx, input) => setFxMethod(ctx, input as never),
    ),
    ctxAction(
      'get_fx_method',
      'read',
      'Report which MWSTV Art. 45 conversion basis governs a Steuerperiode, whether that period is already settled by a posted foreign-currency entry, the earliest period whose basis may still be chosen, and the full election history. Ask by `taxPeriod` (YYYY) or by any `date` inside it.',
      ctxSchema({ taxPeriod: STR, date: STR }),
      (ctx, input) => getFxMethod(ctx, input as never),
    ),
    ctxAction(
      'describe_rate_feed',
      'read',
      'Report which published rate series MWSTV Art. 45 admits, the endpoint each one lives at, how its validity dates and per-unit quotations work, and the pages that establish it. Call this first, then fetch the endpoint and hand the response body to `import_exchange_rates`, or call `load_exchange_rates` where a person switched that on. `load` says whether TILL asks for the rates itself (`mode` off, on_request or daily), for which currencies, what the `last` request brought and when the `next` one is due. No booking waits for the network.',
      ctxSchema(),
      (ctx) => describeRateFeed(ctx, rateLoadStatus(ctx)),
    ),
    ctxAction(
      'exchange_rate_correct',
      'write:reversible:internal',
      'Change a rate somebody typed (source manual), or take it back with rate: null, while nothing has used it: rateId comes from record_exchange_rate or list_exchange_rates, rate (always named) is the new decimal string. A rate that priced something is never changed: refused rate_in_use when any record of the book carries this currency at this rate (however it got there) or a period end from its day on was revalued; period_locked when its day is locked; rate_not_manual for an imported one. The old value stays on record. Returns { rateId, baseCurrency, asOf, rate, previousRate }, and `warnings` as record_exchange_rate does.',
      ctxSchema({ rateId: STR, rate: { type: ['string', 'null'] }, idempotencyKey: STR }, ['rateId', 'idempotencyKey']),
      (ctx, input) => correctExchangeRate(ctx, input as never),
    ),
    ctxAction(
      'exchange_rate_history',
      'read',
      'Who changed or took back a typed rate, newest change first: { total, changes: [{ rateId, baseCurrency, quoteCurrency, asOf, kind (corrected | withdrawn), oldRate, newRate (null when taken back), changedAt, changedBy }] }. Filter by rateId, baseCurrency and the day the rate counts for (from, to); limit 1 to 200, 50 when not named.',
      ctxSchema({ rateId: STR, baseCurrency: STR, from: STR, to: STR, limit: { type: 'integer', minimum: 1, maximum: 200 } }),
      (ctx, input) => exchangeRateHistory(ctx, input as never),
    ),
    ctxAction(
      'import_exchange_rates',
      'write:correctable:books',
      "Import a published BAZG rate payload into the rate store as `source='rate_api'`. `payload` is the response body from the endpoint `describe_rate_feed` names, verbatim. The payload identifies its own series; pass `series` to have a mis-paired payload refused rather than mis-dated. Daily rates are stored on each date in the payload's validity window (not on the determination date), monthly averages once on the first of their month, and per-unit quotations (100, 1000, 10000) are scaled. A published rate TILL cannot hold exactly at twelve decimal places is reported rather than rounded; the whole BAZG daily series is within that (its deepest is nine places). Refuses rate_feed_in_francs in a book not kept in francs.",
      ctxSchema(
        { payload: STR, series: STR, currencies: { type: 'array' }, idempotencyKey: STR },
        ['payload', 'idempotencyKey'],
      ),
      (ctx, input) => importExchangeRates(ctx, input as never),
    ),
    ctxAction(
      'load_exchange_rates',
      'write:correctable:books',
      "Have TILL ask the federal customs office (BAZG) for the published rates and put them on file. Only while a person has set `fx.rates_load` to on_request or daily; otherwise refused `setting_off` and nobody is asked. The book decides what is loaded: the series of its MWSTV Art. 45 method (while none is chosen, the one its rates on file follow, else the daily rate) and the currencies it uses, or those of `fx.rates_load_currencies`. A day that holds a rate already keeps it (`skipped`, rate_on_file), and a day on which the rates on file follow another method gets none (other_method_in_use); a day of the coming year waits until it begins (year_not_begun). If the newest document does not cover today, the one that does is asked for too. Returns { series, currencies, validFor, imported, skipped, notPublished, noRateToday }: a currency in `noRateToday` has no rate of today itself. Refuses rate_feed_unreachable or invalid_rate_feed (try again later), no_foreign_currency, rate_series_not_published (the book converts at a group rate), fx_method_not_chosen (its rates follow two methods: choose one), rate_feed_in_francs (the book is not kept in francs), and rate_load_too_soon within a minute of the last request.",
      ctxSchema({ idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input, deps) => loadExchangeRates(ctx, input as never, deps.rateFeed ?? publishedRateFeed),
    ),
    ctxAction(
      'fx_revaluation',
      'read',
      "What the foreign money of the book is worth at the closing rate of `periodEnd` (OR Art. 960a: Bilanzstichtagskurs). Customers (1100) and suppliers (2000) are valued from the open items of that day, bank and cash accounts from their foreign lines and payments, loans from their foreign lines. Returns each position with its foreign-currency amount, book CHF, closing rate, revalued CHF and the UNREALISED diff, the per-currency subtotals and the net total. `residuals`: accounts whose currency is gone and francs are left, booked to zero for good (`totalResidualMinor`, part of the total). `unvaluedPositions`: named, in no total and not booked, each with a `reason`: needs_rate (record one, `needsRate`), items_do_not_match (francs of 1100 or 2000 that neither its open items nor its hand lines explain, `gapChfMinor`), hand_lines_unclear (foreign hand lines on 1100 or 2000 that may be the opening of a migrated item: correct the booking, always does not count them), foreign_balance_unknown (francs nobody can put a foreign amount to, `unknownChfMinor`; `unknownCause` says what the book proves: no_foreign_amount, other_currency, or not_told when it does not tell), advance_rate_fixed (setting bank.anzahlung_fx_mode), kind_unknown (an account whose number says nothing about whether it is money). A person decides about those with update_account fxRevaluation always or never; `fxRevaluation` on each says what is set now. A position, or one that waits for its rate, carries the same `gapChfMinor` (open items less account, a claim and a debt both positive) or `unknownChfMinor` when always values it all the same: these francs belong to the account, not to one currency, and are in no total. `kind` is bank, money (cash or transfer accounts without a bank account), debtor or creditor. `leftOut`: foreign lines on accounts that hold no money (stock, machines), on VAT, securities, transit, accrual or value adjustment accounts, on an account kept in the book currency, or set to never. While the setting closing.fx_unrealised_gains is leave_out, a position with a gain carries `gainLeftOut: true`: it is not booked and not in the total, and `gainsLeftOutMinor` is the sum of them; `byCurrency` shows the values with them. `openCount` is positions, residuals and unvalued together, without the gains left out. `fingerprint` stands for all these figures. A read model: nothing is posted. Negative total is a net loss.",
      ctxSchema({ periodEnd: STR }, ['periodEnd']),
      (ctx, input) => computeFxRevaluation(ctx, input as never),
    ),
    withPrevalidate(ctxAction(
      'post_fx_revaluation',
      'write:correctable:books',
      "Post the period-end UNREALISED currency gain/loss as a balanced entry (source `fx`) plus its next-period reversal, atomically. The unrealised difference books to account 6949 against each revalued position, or to the accounts the company names for gains and losses (settings fx.valuation_gain_account and fx.valuation_loss_account; `needs_account` names the setting when one cannot be booked on), and only for losses while closing.fx_unrealised_gains is leave_out, and the entry auto-reverses on the first day of the next period so the REALISED figure at settlement (A14/A18) is never double-counted. Idempotent per `periodEnd`: a re-post with the same key replays, a different key returns `already_posted` while a revaluation of that day stands, a zero-diff period posts nothing. Francs left on an account whose currency is gone are booked to the same accounts in an entry of their own, whatever that setting says, `residualEntryId`, which is NOT reversed the next day (refused `later_run_exists` while a run of a later day stands). `notValued` names the positions this booking left alone and why. Refuses `needs_rate` when any open FC position lacks a closing rate, and `period_locked` for a locked target period (A03). After `fx_revaluation_reverse` a corrected revaluation of the same day is a new entry; the setting `closing.revalue_after_reversal` = blocked refuses it (`already_posted`, `reversed: true`). `seen`: the `fingerprint` fx_revaluation answered; figures that moved since are refused `figures_changed`, nothing posted. An agent's proposal needs it (`invalid_input`, field seen), a direct call may leave it out.",
      ctxSchema({ periodEnd: STR, seen: STR, idempotencyKey: STR }, ['periodEnd', 'idempotencyKey']),
      (ctx, input) => postFxRevaluation(ctx, input as never),
    ), (ctx, input) => prevalidatePostFxRevaluation(ctx, input as never)),
    ctxAction(
      'fx_revaluation_reverse',
      'write:final:books',
      "Revert a posted FX revaluation run (D129 Q2): books the mirror of the revaluation entry dated the period end (`source` `fx`) plus its own next-day reversal, atomically, so every position and difference account net to zero on both dates and nothing is edited; the entry for francs on emptied accounts, if the run has one, is mirrored on the period end. `runId` is the run `post_fx_revaluation` returned. Refuses `not_posted` for a run that posted nothing, `already_reversed`, `later_run_exists` naming the later period end whose run still stands (revert newest first), and `period_locked` for a locked period. Idempotent on `idempotencyKey`.",
      ctxSchema({ runId: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => reverseFxRevaluation(ctx, input as never),
    ),
  ];
}

/** Re-exported so a host that only imports this module still sees the deps shape it must supply. */
export type { ApiDeps };
