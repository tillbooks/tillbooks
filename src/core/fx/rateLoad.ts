/**
 * US-A22.9: TILL loads the published rates itself, once somebody switched that on (`fx.rates_load`, off by default).
 *
 * What is loaded is decided by the book, never by the caller: the currencies it uses, and the series of the method it
 * converts by (MWSTV Art. 45). While no method is chosen, the rates on file say which one it is, for each day (`methodFollowed.ts`): a book
 * that converts by monthly averages would otherwise be moved to daily rates by a load nobody looks at. The rates go in
 * through `import_exchange_rates`'s own path, and a day that holds a rate already keeps it: the rate recorded last prices
 * the day, and a person's own must not lose to one that came by itself.
 *
 * NO BOOKING WAITS FOR THIS. A posting reads the rates on file, as before; a day without one is refused as before.
 *
 * WHEN. `on_request`: only through `load_exchange_rates`. `daily`: also once a Swiss day from `fx.rates_load_time` on,
 * by the scheduler of `till up`, at most three attempts, an hour apart. A rate is published on the working day before the
 * days it counts for. So the newest document may say nothing about today when TILL was not running yesterday: then the
 * earlier documents are asked for, back to the one that covers today.
 */

import type { WorkspaceContext } from '../context.js';
import type { Err, Result } from '../result.js';
import { err, ok } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/index.js';
import { bookToday } from '../time/day.js';
import { nextDay, zurichInstant, zurichParts } from '../banking/ebics/autoSync.js';
import { BAZG_DAILY_URL, BAZG_MONTHLY_URL, parseBazgFeed } from './bazgFeed.js';
import type { RateFeedSeries } from './bazgFeed.js';
import { importExchangeRates, publishedInFrancs } from './importRates.js';
import type { ImportedRate, SkippedRate } from './importRates.js';
import type { RateFeedPort } from './rateFeedHost.js';
import { methodFollowedOn } from './methodFollowed.js';
import { RATES_LOAD_CURRENCIES_SETTING, RATES_LOAD_SETTING, RATES_LOAD_TIME_SETTING, currencyListOf, isRatesLoadTime } from './rateLoadSettings.js';
import { isCurrencyCode } from './rateMath.js';
import { baseCurrencyOf } from './rates.js';

export const RATE_LOAD_DEFAULT_TIME = '07:00';
export const RATE_LOAD_MAX_ATTEMPTS = 3;
export const RATE_LOAD_RETRY_MS = 60 * 60_000;
/** Two requests of one book are at least this far apart, whoever asks. */
export const RATE_LOAD_MIN_GAP_MS = 60_000;
const RATE_LOAD_TIMEOUT_MS = 5000;
/** How many days back an earlier document is asked for: Easter's Thursday still prices the Tuesday after. */
const RATE_LOAD_LOOK_BACK_DAYS = 5;

/** Refusals another attempt later the same day can clear; every other one waits for a person or the next day. */
const RETRYABLE = new Set(['rate_feed_unreachable', 'invalid_rate_feed']);

export type RatesLoadMode = 'off' | 'on_request' | 'daily';

function modeOf(ctx: WorkspaceContext): RatesLoadMode {
  const mode = getSetting<string>(ctx, RATES_LOAD_SETTING);
  return mode === 'on_request' || mode === 'daily' ? mode : 'off';
}

function timeOf(ctx: WorkspaceContext): string {
  const time = getSetting<string>(ctx, RATES_LOAD_TIME_SETTING);
  return isRatesLoadTime(time) ? time : RATE_LOAD_DEFAULT_TIME;
}

/** The currencies to load and whether the setting names them (`setting`) or the book's use does (`book`). */
function currenciesOf(ctx: WorkspaceContext): { currencies: string[]; from: 'setting' | 'book' } {
  const base = baseCurrencyOf(ctx);
  const named = currencyListOf(getSetting<string>(ctx, RATES_LOAD_CURRENCIES_SETTING)).filter((c) => isCurrencyCode(c));
  const from = named.length > 0 ? 'setting' : 'book';
  return { currencies: [...new Set(from === 'setting' ? named : currenciesInUse(ctx))].filter((c) => c !== base).sort(), from };
}

/** The currencies the book works with: its bank accounts and cash registers, its documents, its supplier bills and its orders. */
function currenciesInUse(ctx: WorkspaceContext): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT currency FROM bank_account WHERE workspace_id = :w AND archived = 0
       UNION SELECT currency FROM cash_register WHERE workspace_id = :w
       UNION SELECT currency FROM document WHERE workspace_id = :w
       UNION SELECT currency FROM vendor_bill WHERE workspace_id = :w
       UNION SELECT currency FROM purchase_order WHERE workspace_id = :w
       UNION SELECT currency FROM sales_order WHERE workspace_id = :w`,
    )
    .all({ w: ctx.workspaceId }) as { currency: string | null }[];
  return rows.map((r) => r.currency).filter((c): c is string => isCurrencyCode(c));
}

/** What a request would ask for, or why the book cannot take any published rate. Asks nobody. */
function planOf(ctx: WorkspaceContext): { series: RateFeedSeries; currencies: string[] } | Err {
  const otherMoney = publishedInFrancs(baseCurrencyOf(ctx));
  if (otherMoney !== null) return otherMoney;
  const inUse = methodFollowedOn(ctx, bookToday(ctx));
  if ('mixed' in inUse) {
    return err('fx_method_not_chosen', { methods: inUse.mixed, reason: 'the rates on file follow more than one method and none is chosen: choose one with set_fx_method, or go on recording the rates yourself' });
  }
  const method = inUse.method ?? 'daily';
  if (method !== 'daily' && method !== 'monthly_avg') {
    return err('rate_series_not_published', { method, reason: 'the book converts at a rate nobody publishes: record it with record_exchange_rate' });
  }
  const { currencies } = currenciesOf(ctx);
  if (currencies.length === 0) {
    return err('no_foreign_currency', { setting: RATES_LOAD_CURRENCIES_SETTING, reason: 'no bank account, cash register, document, supplier bill or order of the book is in a foreign currency, and the setting names none' });
  }
  return { series: method, currencies };
}

interface LoadRow {
  id: string;
  local_date: string;
  daily: number;
  started_at: string;
  finished_at: string;
  outcome_ok: number;
  outcome_code: string;
  run_as: string;
  answer: string;
}

const COLUMNS = 'id, local_date, daily, started_at, finished_at, outcome_ok, outcome_code, run_as, answer';

function lastLoad(ctx: WorkspaceContext): LoadRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM exchange_rate_load WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 1`)
    .get(ctx.workspaceId) as LoadRow | undefined;
}

function loadsOn(ctx: WorkspaceContext, day: string): LoadRow[] {
  return ctx.store.db
    .prepare(`SELECT ${COLUMNS} FROM exchange_rate_load WHERE workspace_id = ? AND local_date = ? ORDER BY rowid`)
    .all(ctx.workspaceId, day) as LoadRow[];
}

function record(ctx: WorkspaceContext, row: { startedAt: string; daily: boolean; key: string; result: Result; answer: Record<string, unknown> }): string {
  const id = ctx.ids.next('rload');
  ctx.store.db
    .prepare(
      `INSERT INTO exchange_rate_load (id, workspace_id, local_date, daily, started_at, finished_at, outcome_ok, outcome_code, run_as, idempotency_key, answer)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      zurichParts(row.startedAt).date,
      row.daily ? 1 : 0,
      row.startedAt,
      ctx.clock.now(),
      row.result.ok ? 1 : 0,
      row.result.ok ? 'loaded' : row.result.error,
      ctx.actor,
      row.key,
      JSON.stringify(row.answer),
    );
  return id;
}

/** The currencies of `wanted` that hold no rate of `day` itself, whoever recorded it. */
function withoutRateOn(ctx: WorkspaceContext, wanted: readonly string[], day: string): string[] {
  const has = ctx.store.db.prepare('SELECT 1 FROM exchange_rate WHERE workspace_id = ? AND base_currency = ? AND quote_currency = ? AND as_of = ? LIMIT 1');
  const base = baseCurrencyOf(ctx);
  return wanted.filter((c) => has.get(ctx.workspaceId, c, base, day) === undefined);
}

function dayBefore(day: string): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const isWeekend = (day: string): boolean => [0, 6].includes(new Date(`${day}T12:00:00.000Z`).getUTCDay());

/** The earlier documents whose days may include today, newest first; a weekend has no document of its own. */
function earlierDocuments(today: string): string[] {
  const days: string[] = [];
  let day = today;
  for (let i = 0; i < RATE_LOAD_LOOK_BACK_DAYS; i += 1) {
    day = dayBefore(day);
    if (!isWeekend(day)) days.push(day);
  }
  return days;
}

export interface LoadExchangeRatesInput {
  idempotencyKey: string;
}

/**
 * Ask for the published rates now and put them on file. `daily` says the scheduler's step asked. Reads and requests
 * first, then one write transaction, so no request is made while the book is locked for others.
 */
export function loadExchangeRates(ctx: WorkspaceContext, input: LoadExchangeRatesInput, feed: RateFeedPort, daily = false): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const done = ctx.store.db
    .prepare('SELECT answer FROM exchange_rate_load WHERE workspace_id = ? AND idempotency_key = ? AND outcome_ok = 1 LIMIT 1')
    .get(ctx.workspaceId, input.idempotencyKey) as { answer: string } | undefined;
  if (done !== undefined) return ok(JSON.parse(done.answer) as Record<string, unknown>);

  if (modeOf(ctx) === 'off') {
    return err('setting_off', {
      setting: RATES_LOAD_SETTING,
      reason: 'TILL asks nobody for rates while this setting is off: a person switches it on, or fetch the document yourself (describe_rate_feed) and hand it to import_exchange_rates',
    });
  }
  const plan = planOf(ctx);
  if ('error' in plan) return plan;
  const { series, currencies } = plan;
  const today = bookToday(ctx);
  const startedAt = ctx.clock.now();
  const last = lastLoad(ctx);
  const since = last === undefined ? Number.POSITIVE_INFINITY : Date.parse(startedAt) - Date.parse(last.started_at);
  if (since >= 0 && since < RATE_LOAD_MIN_GAP_MS) {
    return err('rate_load_too_soon', { lastAt: last?.started_at, retryAfterSeconds: Math.ceil((RATE_LOAD_MIN_GAP_MS - since) / 1000) });
  }

  const failed = (result: Result): Result => {
    ctx.store.tx(() => record(ctx, { startedAt, daily, key: input.idempotencyKey, result, answer: result as unknown as Record<string, unknown> }));
    return result;
  };
  const endpoint = series === 'daily' ? BAZG_DAILY_URL : BAZG_MONTHLY_URL;
  let newest: string;
  try {
    newest = feed.get(endpoint, RATE_LOAD_TIMEOUT_MS);
  } catch {
    return failed(err('rate_feed_unreachable', { endpoint, retryable: true }));
  }
  const parsed = parseBazgFeed(newest);
  if (!parsed.ok) return failed(err(parsed.error, { endpoint, reason: parsed.reason }));
  if (parsed.series !== series) return failed(err('invalid_rate_feed', { endpoint, reason: 'the address answered with the other series' }));

  const documents = [newest];
  if (series === 'daily' && !parsed.validFor.includes(today) && withoutRateOn(ctx, currencies, today).length > 0) {
    // Best effort: without the earlier document the newest one still counts, and `noRateToday` says what is missing.
    try {
      for (const day of earlierDocuments(today)) {
        const earlier = feed.get(`${endpoint}?d=${day.replace(/-/g, '')}`, RATE_LOAD_TIMEOUT_MS);
        const read = parseBazgFeed(earlier);
        if (!read.ok || read.series !== 'daily' || !read.validFor.includes(today)) continue;
        documents.unshift(earlier);
        break;
      }
    } catch {
      // The address stopped answering: keep what came.
    }
  }

  return ctx.store.tx(() => {
    const imported: ImportedRate[] = [];
    const skipped: SkippedRate[] = [];
    const validFor = new Set<string>();
    let refused: Err | null = null;
    for (const [i, payload] of documents.entries()) {
      const result = ctx.store.innerWrite('load_exchange_rates', () =>
        importExchangeRates(ctx, { payload, series, currencies, idempotencyKey: `${input.idempotencyKey}:${i}` }, { keepExisting: true }),
      );
      if (!result.ok) {
        // On the last day of a year the newest document can count for a year with another method: today's still counts.
        refused = result;
        continue;
      }
      imported.push(...(result.imported as ImportedRate[]));
      skipped.push(...(result.skipped as SkippedRate[]));
      for (const day of result.validFor as string[]) validFor.add(day);
    }
    if (refused !== null && validFor.size === 0) {
      record(ctx, { startedAt, daily, key: input.idempotencyKey, result: refused, answer: refused as unknown as Record<string, unknown> });
      return refused;
    }
    const published = new Set(parsed.rates.map((r) => r.currency));
    const answer = {
      series,
      endpoint,
      currencies,
      validFor: [...validFor].sort(),
      imported,
      skipped,
      notPublished: currencies.filter((c) => !published.has(c)),
      // A monthly rate stands on the first of its month and counts for all of it.
      noRateToday: withoutRateOn(ctx, currencies, series === 'daily' ? today : `${today.slice(0, 7)}-01`),
    };
    record(ctx, { startedAt, daily, key: input.idempotencyKey, result: ok({}), answer });
    return ok(answer);
  });
}

/** `reason`: off, before_time, loaded_today, attempts_exhausted, needs_person, retry_later, or the refusal a request would get. */
export type RateLoadDecision = { due: true } | { due: false; reason: string; nextAt: string | null };

/** Is the daily load due now? Off reads no clock. The one rule the scheduler and `describe_rate_feed` share. */
export function rateLoadDecision(ctx: WorkspaceContext): RateLoadDecision {
  if (modeOf(ctx) !== 'daily') return { due: false, reason: 'off', nextAt: null };
  const now = ctx.clock.now();
  const time = timeOf(ctx);
  const day = zurichParts(now).date;
  const at = zurichInstant(day, time);
  const tomorrow = zurichInstant(nextDay(day), time);
  if (now < at) return { due: false, reason: 'before_time', nextAt: at };
  const rows = loadsOn(ctx, day);
  if (rows.some((r) => r.outcome_ok === 1 && r.started_at >= at)) return { due: false, reason: 'loaded_today', nextAt: tomorrow };
  const own = rows.filter((r) => r.daily === 1);
  const last = own[own.length - 1];
  const plan = planOf(ctx);
  if ('error' in plan) return { due: false, reason: plan.error, nextAt: null };
  if (last === undefined) return { due: true };
  if (own.length >= RATE_LOAD_MAX_ATTEMPTS) return { due: false, reason: 'attempts_exhausted', nextAt: tomorrow };
  if (!RETRYABLE.has(last.outcome_code)) return { due: false, reason: 'needs_person', nextAt: tomorrow };
  const retryAt = new Date(Date.parse(last.finished_at) + RATE_LOAD_RETRY_MS).toISOString();
  return now < retryAt ? { due: false, reason: 'retry_later', nextAt: retryAt } : { due: true };
}

/** Nobody the daily load may run as holds the right to record rates: written down once, so the day says why. */
export function recordRateLoadWithoutActor(ctx: WorkspaceContext, key: string): void {
  const result = err('rate_load_no_actor', { needs: 'post', seat: 'studio', reason: 'the owner seat may not record rates' });
  ctx.store.tx(() => record(ctx, { startedAt: ctx.clock.now(), daily: true, key, result, answer: result as unknown as Record<string, unknown> }));
}

/** What `describe_rate_feed` says about loading: the setting, the currencies, the last request and the next one. */
export function rateLoadStatus(ctx: WorkspaceContext): Record<string, unknown> {
  const { currencies, from } = currenciesOf(ctx);
  const row = lastLoad(ctx);
  const next = rateLoadDecision(ctx);
  const answer = row === undefined ? null : (JSON.parse(row.answer) as Record<string, unknown>);
  return {
    mode: modeOf(ctx),
    time: timeOf(ctx),
    currencies,
    currenciesFrom: from,
    last:
      row === undefined
        ? null
        : {
            at: row.started_at,
            ok: row.outcome_ok === 1,
            code: row.outcome_code,
            by: row.run_as,
            daily: row.daily === 1,
            ...(row.outcome_ok === 1 ? { validFor: answer?.validFor, noRateToday: answer?.noRateToday, notPublished: answer?.notPublished } : {}),
          },
    next: next.due ? { due: true, at: null } : { due: false, at: next.nextAt, reason: next.reason },
  };
}
