/**
 * The MWST hint (Einrichten, owner answer 7 of 02.12.2026): a Pendenz once the running year's turnover of a book that
 * is not registered for MWST reaches `setup.vat_hint_turnover` (CHF 80'000 by default; 0 shows none). The MWST duty
 * begins at CHF 100'000 of turnover a year (MWSTG Art. 10 Abs. 2 lit. a), so the hint arrives while there is time to
 * register. It never answers the MWST question and never changes a book default (D257): it links to the question,
 * the last row of Buchhaltung on the Einrichten page.
 *
 * Silent when the book is registered (`workspace.vat_registered`), when a person answered `setup.vat_liable = yes`
 * (the registration is then on its way), or when the threshold is 0. A pure read fenced by `workspace_id`
 * (§H-TENANT): the turnover is `turnover_summary`'s figure for the window `setup.vat_hint_period` names (critic B2):
 * by default the running fiscal year to date OR the last completed fiscal year (`workspace.fiscal_year_start`), so
 * the hint never goes quiet on the first day of the year after the one that crossed the threshold, the month the
 * registration is due; or the last twelve months. A book kept in another currency (critic S4) is converted to CHF
 * at a rate for CHF a PERSON or an official feed recorded (never an agent seat's: security review, 02.12.2026), the
 * newest within the rate window of the window's last day. With no such rate the hint FAILS LOUD: it still shows,
 * as an open question with the book's own sum in its own currency ("Kurs CHF zu EUR fehlt"), linking to the rates, and
 * claims nothing about the threshold. A sum is never labelled CHF unless it is in CHF. Registered in
 * `ATTENTION_PROVIDERS` as one line. The entity kind is a hoisted const (the audit-vocabulary scraper must not read a
 * provider as an audit emitter).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { isVatRegisteredFrom } from '../vat/generatedLineTax.js';
import { turnoverSummary } from '../settlement/turnover.js';
import { fiscalYearStartOf } from '../checklists/periods.js';
import { baseCurrencyOf, maxRateAgeDays } from '../fx/rates.js';
import { RATE_SCALE } from '../fx/rateMath.js';
import { isGovernedSeat } from '../access/capability.js';
import { fiscalYearStartFor } from '../accruals/taxProvision.js';
import {
  SETUP_VAT_HINT_DEFAULT,
  SETUP_VAT_HINT_KEY,
  SETUP_VAT_HINT_NONPROFIT_KEY,
  SETUP_VAT_HINT_PERIOD_KEY,
  type SetupVatHintPeriod,
  SETUP_VAT_HINT_VEREIN_DEFAULT,
  SETUP_VAT_HINT_VEREIN_KEY,
} from './setupSettings.js';
import { VAT_QUESTION_KEY } from './setupCatalog.js';
import { bookToday } from '../time/day.js';

const WORKSPACE_ENTITY_KIND = 'workspace';
const VAT_HINT_QUEUE = 'setup_vat_hint';

export interface VatHintStatus {
  /** The window's label: the fiscal year (`2026`, or `2026/27` for a year that does not start on 1 January). */
  readonly year: string;
  /** The window the turnover was read for. */
  readonly from: string;
  readonly to: string;
  readonly period: 'fiscal_year_running' | 'fiscal_year_last' | 'rolling_12_months';
  /** The turnover in CHF (converted when the book is kept in another currency). */
  readonly turnoverMinor: number;
  readonly thresholdMinor: number;
  /** A book in another currency: its own figure and the rate that converted it (CHF priced in the book currency). */
  readonly converted?: { readonly currency: string; readonly turnoverMinor: number; readonly rate: string; readonly rateAsOf: string | null };
  /**
   * A book in another currency with no usable rate for CHF: the hint shows its own sum in its own currency and asks
   * for the rate. `turnoverMinor` and `thresholdMinor` are then 0: no claim about the threshold is made.
   */
  readonly missingRate?: { readonly currency: string; readonly turnoverMinor: number };
}

const HINT_CURRENCY = 'CHF';

/**
 * The newest rate for CHF (priced in the book currency) that a person or an official feed recorded, within the
 * rate window of `date` (`maxRateAgeDays`, or the month of a Monatsmittelkurs). An agent seat's rate is never
 * used: a tiny rate would silence the hint. A row with no recorder is of unknown provenance and is not used either.
 */
function trustedRate(ctx: WorkspaceContext, base: string, date: string): { rateScaled: bigint; rate: string; asOf: string } | null {
  const maxAge = maxRateAgeDays(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT rate, rate_scaled, as_of, method, created_by FROM exchange_rate
        WHERE workspace_id = ? AND base_currency = ? AND quote_currency = ? AND as_of <= ?
        ORDER BY as_of DESC, created_at DESC, rowid DESC`,
    )
    .all(ctx.workspaceId, HINT_CURRENCY, base, date) as { rate: string; rate_scaled: number | bigint; as_of: string; method: string | null; created_by: string | null }[];
  for (const r of rows) {
    const ageDays = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${r.as_of}T00:00:00Z`)) / 86_400_000);
    const monthly = r.method === 'monthly_avg' && r.as_of.slice(0, 7) === date.slice(0, 7);
    if (r.method === 'monthly_avg' && !monthly) continue; // an average counts in its own month only
    if (!monthly && ageDays > maxAge) break; // older rows are older still
    if (r.created_by === null || isGovernedSeat(ctx.store, r.created_by)) continue;
    const scaled = BigInt(r.rate_scaled);
    if (scaled <= 0n) continue;
    return { rateScaled: scaled, rate: r.rate, asOf: r.as_of };
  }
  return null;
}

/**
 * The turnover in CHF: as is for a CHF book; otherwise divided by a trusted rate for CHF on `date`, half away from
 * zero. Null when no trusted rate is on file: then the hint asks for one instead of claiming anything.
 */
function inChf(ctx: WorkspaceContext, base: string, minor: number, date: string): { chf: number; converted?: VatHintStatus['converted'] } | null {
  if (base === HINT_CURRENCY) return { chf: minor };
  const rate = trustedRate(ctx, base, date);
  if (rate === null) return null;
  const num = BigInt(minor) * RATE_SCALE;
  const chf = Number((num + rate.rateScaled / 2n) / rate.rateScaled);
  return { chf, converted: { currency: base, turnoverMinor: minor, rate: rate.rate, rateAsOf: rate.asOf } };
}

/** `date` moved by whole years, day kept (29 February falls back to the 28th). */
function shiftYears(date: string, years: number): string {
  const y = String(Number(date.slice(0, 4)) + years).padStart(4, '0');
  const md = date.slice(5);
  const leap = (n: number) => (n % 4 === 0 && n % 100 !== 0) || n % 400 === 0;
  return md === '02-29' && !leap(Number(y)) ? `${y}-02-28` : `${y}-${md}`;
}

function dayBefore(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function dayAfter(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** A fiscal year's label: its start year, with the end year when it does not start on 1 January. */
function fiscalLabel(start: string): string {
  const y = Number(start.slice(0, 4));
  return start.slice(5) === '01-01' ? String(y) : `${y}/${String(y + 1).slice(2)}`;
}

/** The windows the hint reads, in the order it reports them (the running one first). */
export function hintWindows(period: SetupVatHintPeriod, today: string, fiscalYearStart: string): { from: string; to: string; year: string; period: VatHintStatus['period'] }[] {
  if (period === 'rolling_12_months') {
    return [{ from: dayAfter(shiftYears(today, -1)), to: today, year: fiscalLabel(fiscalYearStartFor(today, fiscalYearStart)), period: 'rolling_12_months' }];
  }
  const runningStart = fiscalYearStartFor(today, fiscalYearStart);
  const lastStart = shiftYears(runningStart, -1);
  return [
    { from: runningStart, to: today, year: fiscalLabel(runningStart), period: 'fiscal_year_running' },
    { from: lastStart, to: dayBefore(runningStart), year: fiscalLabel(lastStart), period: 'fiscal_year_last' },
  ];
}

/**
 * The threshold in CHF. Security review (02.12.2026): the club threshold is chosen ONLY by a person's declaration
 * (`setup.vat_hint_nonprofit`, humanOnly), never by the menu areas or the Betriebsart, which an agent may change.
 * Undeclared, the stricter of the two applies (the lower one above 0), so no agent-settable value raises it.
 * 0 in the general setting silences the hint (a person's choice).
 */
export function effectiveThreshold(ctx: WorkspaceContext): number {
  const general = getSetting<number>(ctx, SETUP_VAT_HINT_KEY) ?? SETUP_VAT_HINT_DEFAULT;
  const verein = getSetting<number>(ctx, SETUP_VAT_HINT_VEREIN_KEY) ?? SETUP_VAT_HINT_VEREIN_DEFAULT;
  if (getSetting<boolean>(ctx, SETUP_VAT_HINT_NONPROFIT_KEY) === true) return typeof verein === 'number' ? verein : 0;
  if (typeof general !== 'number' || general <= 0) return 0;
  return typeof verein === 'number' && verein > 0 ? Math.min(general, verein) : general;
}

/** The hint, or null when it stays silent: the first window (running, then last fiscal year) at the threshold. */
export function vatHint(ctx: WorkspaceContext): VatHintStatus | null {
  const threshold = effectiveThreshold(ctx);
  if (threshold <= 0) return null;
  if (isVatRegisteredFrom(ctx)) return null;
  if (getSetting<string>(ctx, VAT_QUESTION_KEY) === 'yes') return null;
  const today = bookToday(ctx);
  const period = getSetting<SetupVatHintPeriod>(ctx, SETUP_VAT_HINT_PERIOD_KEY) === 'rolling_12_months' ? 'rolling_12_months' : 'fiscal_year';
  const thresholdMinor = threshold * 100;
  const base = baseCurrencyOf(ctx);
  let loud: VatHintStatus | null = null;
  for (const w of hintWindows(period, today, fiscalYearStartOf(ctx))) {
    const summary = turnoverSummary(ctx, { from: w.from, to: w.to, compare: 'none', top: 0 });
    if (!summary.ok) continue;
    const own = summary.totals.turnoverNetMinor;
    const chf = inChf(ctx, base, own, w.to);
    if (chf === null) {
      // Fail loud (coordinator, after the security review): no trusted rate never silences the hint. A window with
      // turnover asks for the rate, unless another window crosses the threshold at a trusted rate.
      if (loud === null && own > 0) loud = { ...w, turnoverMinor: 0, thresholdMinor: 0, missingRate: { currency: base, turnoverMinor: own } };
      continue;
    }
    if (chf.chf >= thresholdMinor) return { ...w, turnoverMinor: chf.chf, thresholdMinor, ...(chf.converted !== undefined ? { converted: chf.converted } : {}) };
  }
  return loud;
}

function hintItems(ctx: WorkspaceContext): AttentionItem[] {
  const hint = vatHint(ctx);
  if (hint === null) return [];
  if (hint.missingRate !== undefined) {
    return [
      {
        queueId: VAT_HINT_QUEUE,
        entityKind: WORKSPACE_ENTITY_KIND,
        entityId: `${ctx.workspaceId}:vat-hint:${hint.year}:rate`,
        titleKey: 'attention.item.setupVatHint.titleNoRate',
        titleParams: { currency: hint.missingRate.currency },
        // The book's own sum in its own currency: never labelled CHF.
        amountMinor: hint.missingRate.turnoverMinor,
        currency: hint.missingRate.currency,
        since: hint.from,
        urgency: 'open',
        deepLink: { route: '/wechselkurse', params: { currency: HINT_CURRENCY } },
        reasonCode: 'vat_turnover_rate_missing',
      },
    ];
  }
  return [
    {
      queueId: VAT_HINT_QUEUE,
      entityKind: WORKSPACE_ENTITY_KIND,
      entityId: `${ctx.workspaceId}:vat-hint:${hint.year}`,
      titleKey: hint.period === 'rolling_12_months' ? 'attention.item.setupVatHint.titleRolling' : 'attention.item.setupVatHint.title',
      titleParams: { year: hint.year },
      amountMinor: hint.turnoverMinor,
      currency: HINT_CURRENCY,
      since: hint.from,
      urgency: 'open',
      deepLink: { route: '/einrichten', params: { area: 'buchhaltung', step: 'B7' } },
      reasonCode: 'vat_turnover_near_threshold',
    },
  ];
}

export const setupVatHintProvider: QueueProvider = {
  queueId: VAT_HINT_QUEUE,
  labelKey: 'attention.queue.setupVatHint',
  area: 'accounting',
  kind: 'note',
  readCapability: 'read_books',
  rank: 30,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/einrichten',
  count(ctx: WorkspaceContext): number {
    return vatHint(ctx) === null ? 0 : 1;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return hintItems(ctx).slice(0, opts.limit);
  },
};
