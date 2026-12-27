/**
 * §H-FX, the rate-feed import verb: published rates into `exchange_rate` with `source='rate_api'`.
 *
 * The parser (`./bazgFeed.ts`) establishes WHICH series is admissible and what its payload means.
 * This file is the ledger-facing half: it turns a parsed payload into stored rates, with the
 * provenance an ESTV control needs to walk from a posted entry back to a published figure.
 *
 * ## Three decisions worth reading before changing anything here
 *
 * **This verb never fetches.** `payload` arrives from the caller. TILL is local-first, and a posting must
 * never depend on a network call. `describeRateFeed` tells a caller exactly what to fetch, so an agent with
 * a fetch tool, a CLI with curl and a Studio with a proxy all drive the same verb. Only a book whose
 * `fx.rates_load` a person switched on also asks by itself (`rateLoad.ts`), and hands the document in here.
 *
 * **Every rate goes through `recordExchangeRate`.** Not a second INSERT path. That is what makes the
 * import inherit, for free and without restating them, the write-once rule per
 * (workspace, pair, as_of, source), the `rate_conflict` refusal decided OUTSIDE `rememberIdempotent`,
 * the currency-pair guard, and the Art. 45 Abs. 5 method gate. A feed that wrote rows its own way
 * would be a second money path, and P3 says there is one.
 *
 * **A per-currency refusal does not abort the import.** One conflicting EUR row must not cost the
 * operator the other 71 currencies. Refusals that apply to the WHOLE payload (an unreadable
 * document, the wrong series, a method the workspace is not on) refuse the whole call and write
 * nothing; refusals that are about one currency on one date are reported in `skipped`, with the
 * published figures, so the operator can see precisely what did not land and why.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { baseCurrencyOf, recordExchangeRate } from './rates.js';
import { isCurrencyCode, RATE_DECIMALS } from './rateMath.js';
import { assertFxMethodAdmissible, electedFxMethod, taxPeriodOf } from './method.js';
import { methodFollowedOn } from './methodFollowed.js';
import { parseBazgFeed, RATE_FEED_SERIES, BAZG_DAILY_URL, BAZG_MONTHLY_URL } from './bazgFeed.js';
import type { ParsedFeed, RateFeedSeries } from './bazgFeed.js';
import { bookToday } from '../time/day.js';

export interface ImportExchangeRatesInput {
  /** The published XML, as fetched from the endpoint `describeRateFeed` names. */
  payload: string;
  /** The series the caller BELIEVES it fetched. Checked against what the payload says it is. */
  series?: string;
  /** Import only these currencies. Absent means every currency the payload publishes. */
  currencies?: string[];
  idempotencyKey: string;
}

/** Every published figure is a price in francs. */
const PUBLISHED_IN = 'CHF';

/** A book kept in another currency cannot take the figures: 0.94 francs for a euro would stand there as 0.94 of its own money. */
export function publishedInFrancs(baseCurrency: string): Err | null {
  if (baseCurrency === PUBLISHED_IN) return null;
  return err('rate_feed_in_francs', { baseCurrency, publishedIn: PUBLISHED_IN, reason: 'the published rates are prices in francs and this book is kept in another currency: record its rates with record_exchange_rate' });
}

/**
 * The citation stored on every imported row.
 *
 * An ESTV control has to be able to go from a posted entry to the published figure that priced it.
 * That means the SCALING has to be retraceable too, so the published unit and quote go in verbatim:
 * "100 EGP = 1.60858 CHF" next to a stored rate of 0.0160858 is a complete audit step, where the
 * stored rate alone is a number nobody can find on any BAZG page.
 */
function provenanceFor(
  feed: ParsedFeed,
  rate: { currency: string; unit: number; quotedRate: string },
  asOf: string,
  baseCurrency: string,
): string {
  const series = RATE_FEED_SERIES.find((s) => s.method === feed.series);
  const determination =
    feed.series === 'daily'
      ? `Kurs ermittelt ${feed.determinedOn ?? '?'}${feed.determinedTime !== undefined ? ` ${feed.determinedTime}` : ''}, gültig ${asOf}`
      : `Monatsmittelkurs ${feed.month ?? '?'}, gültig ab ${asOf}`;
  return [
    series?.name ?? feed.series,
    determination,
    `publiziert: ${rate.unit} ${rate.currency} = ${rate.quotedRate} ${baseCurrency}`,
    'MWSTV Art. 45 Abs. 3 (SR 641.201)',
    feed.endpoint,
  ].join('; ');
}

export interface ImportedRate {
  currency: string;
  asOf: string;
  rate: string;
  created: boolean;
}

export interface SkippedRate {
  currency: string;
  reason: string;
  [key: string]: unknown;
}

/**
 * Import a published BAZG payload into the rate store.
 *
 * §H-IDEMPOTENT: the caller's key is not consumed by an outer wrapper but SPREAD over the per-rate
 * writes, one derived key per (currency, validity date). A replay therefore replays each individual
 * rate through its own `rememberIdempotent` and writes nothing, which settles the import on ROWS
 * rather than on a memoised blob. Storing one giant result under one key would also mean a partially
 * completed import could never be resumed, and a feed import is exactly the operation an operator
 * retries.
 *
 * Those per-rate memos live in this verb's OWN inner scope (`import_exchange_rates>record_exchange_rate`,
 * K1), never in the public `record_exchange_rate` scope a caller could pre-claim. A replay of an import
 * run before K1 finds no inner memo and re-reads each rate instead: the rows are unchanged (an existing
 * identical rate answers `created: false`), only that replay's `created` count reads 0.
 *
 * `keepExisting` (US-A22.9, `rateLoad.ts` alone; no field of the verb): a day that holds a rate of this pair already,
 * from whatever source, keeps it, and a day on which the book follows another method gets none. The newest rate prices
 * the day, so one that came by itself would otherwise push a person's own aside.
 */
export function importExchangeRates(ctx: WorkspaceContext, input: ImportExchangeRatesInput, how: { keepExisting?: boolean } = {}): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;

  const guard = requireString(input.idempotencyKey, 'idempotencyKey') ?? requireString(input.payload, 'payload');
  if (guard) return guard;
  if (input.series !== undefined && input.series !== 'daily' && input.series !== 'monthly_avg') {
    return err('invalid_input', { field: 'series', allowed: ['daily', 'monthly_avg'] });
  }
  let wanted: Set<string> | null = null;
  if (input.currencies !== undefined) {
    if (!Array.isArray(input.currencies) || !input.currencies.every((c) => isCurrencyCode(c))) {
      return err('invalid_input', { field: 'currencies', expected: 'an array of ISO 4217 codes' });
    }
    wanted = new Set(input.currencies);
  }

  const feed = parseBazgFeed(input.payload);
  if (!feed.ok) return err(feed.error, { reason: feed.reason, endpoints: [BAZG_DAILY_URL, BAZG_MONTHLY_URL] });

  // The mis-paired-payload guard. A monthly average dated like a daily rate would price a single day
  // with a month's mean and leave the rest of the month refusing, which is the class of silent
  // one-day shift the foundation refused to risk. The payload names its own series, so the two can
  // simply be compared.
  if (input.series !== undefined && input.series !== feed.series) {
    return err('rate_feed_series_mismatch', {
      expected: input.series,
      found: feed.series,
      reason: 'the payload is not the series it was imported as: fetch the endpoint for the series you meant',
    });
  }

  const method: RateFeedSeries = feed.series;
  const base = baseCurrencyOf(ctx);
  const otherMoney = publishedInFrancs(base);
  if (otherMoney !== null) return otherMoney;

  // The Art. 45 Abs. 5 gate, applied to the WHOLE payload before anything lands. Every row in a
  // payload carries the same method, so if the workspace is not on that basis the answer is the same
  // for all of them, and 200 identical per-currency skips would bury the one thing the operator
  // needs to read.
  const admissible = feed.validFor.filter(
    (asOf) =>
      assertFxMethodAdmissible(ctx, asOf, method, 'import the series this workspace has elected') === null,
  );
  if (admissible.length === 0) {
    const elected = electedFxMethod(ctx, feed.validFor[0] as string);
    return err('fx_method_not_elected', {
      method,
      electedMethod: elected?.method ?? null,
      electedFor: elected?.electedFor ?? null,
      validFor: feed.validFor,
      recommendedEndpoint: RATE_FEED_SERIES.find((s) => s.method === elected?.method)?.endpoint ?? null,
      reason:
        'this workspace converts on a different MWSTV Art. 45 basis for this Steuerperiode, and the chosen basis must be kept for at least one Steuerperiode (Abs. 5): import the series it has elected',
    });
  }

  const imported: ImportedRate[] = [];
  const skipped: SkippedRate[] = [];
  let created = 0;
  // Judged before the first row is written: afterwards the rows of this very document would answer.
  // A day of the coming tax year waits until that year has begun: its method may still be chosen until then.
  const thisYear = taxPeriodOf(bookToday(ctx));
  const nextYear = new Set(how.keepExisting === true ? admissible.filter((day) => taxPeriodOf(day) > thisYear) : []);
  const otherMethod = new Set(
    how.keepExisting !== true
      ? []
      : admissible.filter((day) => {
          const follows = methodFollowedOn(ctx, day);
          return 'mixed' in follows || (follows.method !== null && follows.method !== method);
        }),
  );

  for (const rate of feed.rates) {
    if (wanted !== null && !wanted.has(rate.currency)) continue;
    if (rate.currency === base) {
      skipped.push({ currency: rate.currency, reason: 'base_currency', unit: rate.unit, quotedRate: rate.quotedRate });
      continue;
    }
    if (rate.rate === null) {
      // Never rounded into the books. The published figures travel with the refusal so the operator
      // can decide their own rounding, as their own assertion, with `record_exchange_rate`.
      skipped.push({
        currency: rate.currency,
        reason: rate.reason ?? 'unrepresentable',
        unit: rate.unit,
        quotedRate: rate.quotedRate,
        ...(rate.exact !== undefined ? { exact: rate.exact, rateDecimals: rate.rateDecimals } : {}),
      });
      continue;
    }

    for (const asOf of admissible) {
      if (nextYear.has(asOf) || otherMethod.has(asOf)) {
        skipped.push({ currency: rate.currency, asOf, reason: nextYear.has(asOf) ? 'year_not_begun' : 'other_method_in_use', rate: rate.rate, unit: rate.unit, quotedRate: rate.quotedRate });
        continue;
      }
      if (how.keepExisting === true && holdsAnyRate(ctx, rate.currency, base, asOf)) {
        skipped.push({ currency: rate.currency, asOf, reason: 'rate_on_file', rate: rate.rate, unit: rate.unit, quotedRate: rate.quotedRate });
        continue;
      }
      // K1: the per-rate key is DERIVED from the import's own key, so it runs in this composite's own
      // idempotency scope: a `record_exchange_rate` made first under the same key (any currency, any
      // day) used to be replayed here and reported as this rate imported while no such rate existed.
      const stored = ctx.store.innerWrite('import_exchange_rates', () =>
        recordExchangeRate(ctx, {
          baseCurrency: rate.currency,
          quoteCurrency: base,
          rate: rate.rate as string,
          asOf,
          source: 'rate_api',
          method,
          provenance: provenanceFor(feed, rate, asOf, base),
          idempotencyKey: `${input.idempotencyKey}:${feed.series}:${rate.currency}:${asOf}`,
        }),
      );
      // ...and a rate it reports as imported is READ BACK: the row the store holds for this pair, day and
      // source. One that is not is a per-currency refusal like any other, never a line in `imported`.
      if (stored.ok && !holdsImportedRate(ctx, stored.rateId, rate.currency, base, asOf)) {
        skipped.push({ currency: rate.currency, asOf, reason: 'inner_write_not_own', rate: rate.rate, unit: rate.unit, quotedRate: rate.quotedRate });
        continue;
      }
      if (!stored.ok) {
        skipped.push({
          currency: rate.currency,
          asOf,
          reason: stored.error,
          rate: rate.rate,
          unit: rate.unit,
          quotedRate: rate.quotedRate,
          ...(stored.storedRate !== undefined ? { storedRate: stored.storedRate } : {}),
        });
        continue;
      }
      imported.push({ currency: rate.currency, asOf, rate: rate.rate, created: stored.created === true });
      if (stored.created === true) created += 1;
    }
  }

  return ok({
    series: feed.series,
    method,
    source: 'rate_api',
    endpoint: feed.endpoint,
    baseCurrency: base,
    ...(feed.determinedOn !== undefined ? { determinedOn: feed.determinedOn } : {}),
    ...(feed.determinedTime !== undefined ? { determinedTime: feed.determinedTime } : {}),
    ...(feed.month !== undefined ? { month: feed.month } : {}),
    validFor: admissible,
    imported,
    skipped,
    counts: { imported: imported.length, created, unchanged: imported.length - created, skipped: skipped.length },
  });
}

function holdsAnyRate(ctx: WorkspaceContext, baseCurrency: string, quoteCurrency: string, asOf: string): boolean {
  return ctx.store.db
    .prepare('SELECT 1 FROM exchange_rate WHERE workspace_id = ? AND base_currency = ? AND quote_currency = ? AND as_of = ? LIMIT 1')
    .get(ctx.workspaceId, baseCurrency, quoteCurrency, asOf) !== undefined;
}

/** K1 read-back: the row `rateId` names is a `rate_api` rate for this pair on this day. */
function holdsImportedRate(ctx: WorkspaceContext, rateId: unknown, baseCurrency: string, quoteCurrency: string, asOf: string): boolean {
  if (typeof rateId !== 'string') return false;
  const row = ctx.store.db
    .prepare('SELECT base_currency, quote_currency, as_of, source FROM exchange_rate WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, rateId) as { base_currency: string; quote_currency: string; as_of: string; source: string } | undefined;
  return row !== undefined && row.base_currency === baseCurrency && row.quote_currency === quoteCurrency && row.as_of === asOf && row.source === 'rate_api';
}

/**
 * What to fetch, from where, and why it is the admissible series.
 *
 * This exists because the alternative is a user or an agent guessing an endpoint, and the §H-FX
 * foundation refused to wire a feed precisely because the wrong series shifts every conversion by a
 * day. A verb that ANSWERS the question is the difference between a documented endpoint and a
 * reachable one: the caller asks TILL what to fetch, fetches it with its own tool, and hands the
 * payload straight back to `import_exchange_rates`.
 */
export function describeRateFeed(ctx: WorkspaceContext, load: Record<string, unknown>): Result {
  const today = bookToday(ctx);
  const elected = electedFxMethod(ctx, today);
  // None in a book not kept in francs: every published figure is a price in francs.
  const recommended = publishedInFrancs(baseCurrencyOf(ctx)) !== null ? null : (RATE_FEED_SERIES.find((s) => s.method === elected?.method) ?? null);
  return ok({
    baseCurrency: baseCurrencyOf(ctx),
    // Whether TILL asks for the rates itself. Off unless a person switched `fx.rates_load` on.
    fetchedByEngine: load.mode !== 'off',
    load,
    howToUse:
      'fetch the endpoint for the series this workspace has elected, then pass the response body verbatim to import_exchange_rates as `payload`. Or, once a person has set fx.rates_load to on_request or daily, call load_exchange_rates and TILL asks for it itself. A posting never waits for the network: it reads the rates on file.',
    electedMethod: elected?.method ?? null,
    recommended:
      recommended === null
        ? null
        : { method: recommended.method, name: recommended.name, endpoint: recommended.endpoint },
    series: RATE_FEED_SERIES.map((s) => ({
      method: s.method,
      name: s.name,
      endpoint: s.endpoint,
      validity: s.validity,
      citations: s.citations,
    })),
    limits: [
      'every published figure is a price in francs: a book kept in another currency records its own rates.',
      'some currencies are quoted per 100, 1000 or 10000 units (<waehrung>); the importer scales them and never assumes 1.',
      `a published rate that needs more than ${RATE_DECIMALS} decimal places once divided by its unit is reported, never rounded: record your own figure with record_exchange_rate if you need it. The whole BAZG daily series is within that today (its deepest is nine places).`,
      'a group conversion rate (MWSTV Art. 45 Abs. 4) and a domestic bank rate (Abs. 3bis) are not published series: record those with record_exchange_rate.',
    ],
  });
}
