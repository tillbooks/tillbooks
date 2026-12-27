/**
 * THE FIGURES OF ONE CHART ON THE UMSATZ BOARD, AND THE BOOKINGS BEHIND EACH (turnover-2). Both come from `evaluate`:
 * it lays every booking of the window into the cell it counts in (a category of a series), `chartFigures` adds each cell
 * up and `chartEntries` lists it. So a figure and what opens below it cannot disagree, whatever the chart shows
 * (`test/settlement/turnover-board.test.mjs` holds this over random invented books).
 *
 * WHICH BOOKING COUNTS is `turnover.ts`'s own rule (`readWindow`, `amountIn`), the same the summary sums. What is added
 * here is only where it stands:
 *  - the turnover of a booking on two revenue accounts is two shares, one per account, so the accounts add up;
 *  - a sale is one sale: it stands on the account most of it went to, so the sales by account add up as well, and the
 *    average is its whole net divided by the number;
 *  - a payout stands under the source whose clearing account it left, where one source alone used that account that day;
 *  - a month or a quarter is a calendar one, clipped to the window.
 *
 * THE COMPARISON of whole months steps back by whole months (`compareWindowOf`, the one rule for it): the period before
 * October to December is July to September, never 92 days. A period stands beside the one in the same place, and only
 * where both windows have as many of them; the total is compared either way.
 *
 * WHO MAY READ A CUSTOMER is decided by the attribution (`turnover.ts`): a masked reader sees one row for all payers. A
 * person's saved filter is matched with the buyer behind it, so the figures are the person's and the name is not there.
 */

import type { WorkspaceContext } from '../context.js';
import { methodOn } from '../vat/saldoGenerations.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { addDays, bucketLabel, bucketsOf, shiftMonths } from '../insights/period.js';
import type { Bucket, Window } from '../insights/period.js';
import type { Text } from '../insights/spec.js';
import { zurichParts } from '../banking/ebics/autoSync.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { fiscalYearStartOf } from '../ledger/periods.js';
import { periodAround, reviewPeriodOf } from './review.js';
import { accountsIn, ambiguous, amountIn, boundedInt, compareWindowOf, customerOf, entryRowOf, inputVatDeductedIn, namesOfPayer, readRange, readWindow, sourceKeyOf, TURNOVER_ENTRIES_DEFAULT, TURNOVER_ENTRIES_MAX } from './turnover.js';
import type { Attribution, EntryAgg, MovedPayout, TurnoverCompare, TurnoverEntriesOk, TurnoverFigure, WindowRead } from './turnover.js';
import { ClearingBook, settlementSourceKey } from './clearingDays.js';
import { NOT_TAKEN_BACK } from './clearingMoney.js';
import { hiddenCustomer, isAlias, MASKED_CONTACT, MASKED_PAYER, shownKeys } from './turnoverMask.js';
import type { BoardReader } from './turnoverMask.js';
import { alsoOf, groupingsOf, isTime, TURNOVER_DIMENSIONS, turnoverMeasureDef, turnoverTitle, typesOf } from './turnoverSpec.js';
import type { TurnoverChart, TurnoverDimension, TurnoverMeasure, TurnoverPeriod, TurnoverType } from './turnoverSpec.js';

/** Parts of a stack before the rest is one, and of a ring. */
const SPLIT_MAX = 6;
const RING_MAX = 6;
/** The most rows one answer names; past it the smallest are one row, so the answer still adds up. */
const ROWS_CEILING = 1000;
const CHOICES_MAX = 500;

export const REST = 'rest';
export const PREVIOUS = 'previous';
export const TREND = 'trend';
const NOBODY = 'none';

/** One booking's share in one cell. */
interface Share {
  e: EntryAgg;
  a: Attribution;
  minor: number;
  account: string | null;
  source: string;
}

interface Category {
  key: string;
  label: Text;
  from?: string;
  to?: string;
  /** The period still runs today. */
  partial?: true;
  /** How many the rest row stands for. */
  count?: number;
  /** The period of the comparison this one stands beside. */
  previous?: { key: string; label: Text; from: string; to: string };
}

interface Series {
  key: string;
  label: Text;
  measure: TurnoverMeasure;
  role: 'in' | 'previous';
  window: Window;
  cells: Share[][];
  all: Share[];
  /** False where the earlier window has not as many periods: only its total is compared. */
  beside: boolean;
}

interface Evaluated {
  window: Window;
  before: Window | null;
  categories: Category[];
  series: Series[];
  trend: { bucket: Bucket; shares: Share[] }[] | null;
  now: WindowRead;
  asked: { read: WindowRead; shares: Share[] }[];
  paidFrom: PaidFrom;
  clearing: ClearingBook;
}

const same = (s: string): Text => ({ en: s, 'de-CH': s });

/** What a figure of the board reads in `turnover_entries` terms. */
const FIGURE: Partial<Record<TurnoverMeasure, TurnoverFigure>> = { turnover: 'turnover', sales: 'sales', average: 'sales', payouts: 'payouts', output_vat: 'output_vat', fee_input_vat: 'fee_input_vat' };

/** The period a chart stands for: the page's, or its own around today. A year is the business year, a quarter the calendar's, as on the page. */
export function periodOfChart(c: Pick<TurnoverChart, 'period' | 'from' | 'to'>, page: Window, today: string, yearStart: string): Window {
  const month = `${today.slice(0, 7)}-01`;
  const byPeriod: Record<TurnoverPeriod, () => Window> = {
    page: () => page,
    this_month: () => periodAround(today, 'month', yearStart),
    this_quarter: () => periodAround(today, 'quarter', yearStart),
    this_year: () => periodAround(today, 'year', yearStart),
    last_12_months: () => ({ from: shiftMonths(month, -11), to: addDays(shiftMonths(month, 1), -1) }),
    last_year: () => periodAround(addDays(periodAround(today, 'year', yearStart).from, -1), 'year', yearStart),
    custom: () => ({ from: c.from as string, to: c.to as string }),
  };
  return byPeriod[c.period]();
}

export const todayOf = (ctx: WorkspaceContext): string => zurichParts(ctx.clock.now()).date;

/** The page's period out of `from` and `to`; without them the one the page opens on (`settlement.review_period`). */
export function pageWindow(ctx: WorkspaceContext, input: { from?: unknown; to?: unknown }): Window | Err {
  if (input.from === undefined && input.to === undefined) return periodAround(todayOf(ctx), reviewPeriodOf(ctx), fiscalYearStartOf(ctx));
  return readRange(input);
}

/** The account most of a sale went to (the lower number on a tie). */
function mainAccount(e: EntryAgg): string | null {
  let best: string | null = null;
  for (const [number, { minor }] of [...e.revenueBy].sort((x, y) => x[0].localeCompare(y[0]))) if (best === null || minor > (e.revenueBy.get(best)?.minor ?? 0)) best = number;
  return best;
}

/** The sources a payout can belong to: one is its source, several leave it open. */
type PaidFrom = (payout: EntryAgg) => string[];
/** How long after its sales a payout can come: a processor pays out at least monthly. */
const PAID_WITHIN_DAYS = 31;
const NO_PAYOUTS: PaidFrom = () => [];

/**
 * A payout is its source's by the clearing account the source had ON ITS DAY, so sources that part or swap accounts keep
 * their past. Where the days are told, they decide (`clearingDays.ts`). Where they are not, the changes of the template do:
 * the first account counts for every day before as well (a book is filled in later), the day of a change counts for both,
 * and of several settings on one day only the last, so a slip corrected at once leaves no trace.
 * What was booked counts beside it: a source whose own events stand on the account in the month before comes into question
 * as well. Where none does, whoever ever had it. A reversal is read on the day of the payout it takes back, so the two
 * always stand together.
 */
function payoutSources(ctx: WorkspaceContext, book: ClearingBook): PaidFrom {
  const day = (at: string | null): string => (at === null ? '' : zurichParts(at).date);
  const all = ctx.store.db
    .prepare(
      `SELECT t.id, t.source_system AS system, t.source_processor AS processor, c.at, json_extract(COALESCE(c.new_json, t.template_json), '$.clearingAccountId') AS account
         FROM settlement_template t LEFT JOIN settlement_template_change c ON c.template_id = t.id AND c.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND json_valid(COALESCE(c.new_json, t.template_json)) ORDER BY t.id, c.at, c.rowid`,
    )
    .all(ctx.workspaceId) as { id: string; system: string; processor: string; at: string | null; account: string | null }[];
  const rows = all.filter((r, i) => all[i + 1]?.id !== r.id || day(all[i + 1]!.at) !== day(r.at));
  const spans: { source: string; account: string; from: string; to: string }[] = [];
  const told = new Set<string>();
  for (const l of book.lists) {
    if (!l.confirmed) continue;
    const source = settlementSourceKey(l);
    told.add(source);
    l.rows.forEach((r, i) => {
      const next = l.rows[i + 1]?.from ?? null;
      spans.push({ source, account: r.accountId, from: r.from ?? '', to: next === null ? '9999-12-31' : addDays(next, -1) });
    });
  }
  rows.forEach((r, i) => {
    if (r.account === null || told.has(settlementSourceKey(r))) return;
    const next = rows[i + 1];
    spans.push({ source: settlementSourceKey(r), account: r.account, from: rows[i - 1]?.id === r.id ? day(r.at) : '', to: next?.id === r.id ? day(next.at) : '9999-12-31' });
  });
  const booked = ctx.store.db
    .prepare(
      `SELECT DISTINCT s.source_system AS system, s.source_processor AS processor, l.account_id AS account, e.date
         FROM (SELECT source_system, source_processor, entry_id FROM settlement_event WHERE workspace_id = @ws
               UNION SELECT o.source_system, o.source_processor, o.entry_id FROM settlement_event_override o
                WHERE o.workspace_id = @ws AND o.entry_id IS NOT NULL AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK}) s
         JOIN journal_entry e ON e.id = s.entry_id AND e.workspace_id = @ws JOIN journal_line l ON l.entry_id = e.id
        WHERE l.account_id IN (SELECT value FROM json_each(@accounts))`,
    )
    .all({ ws: ctx.workspaceId, accounts: JSON.stringify([...new Set(spans.map((x) => x.account))]) }) as { system: string; processor: string; account: string; date: string }[];
  const on = new Map<string, Map<string, string[]>>();
  for (const b of booked) {
    const of = on.get(b.account) ?? new Map<string, string[]>();
    const source = `settlement:${b.system}:${b.processor}`;
    const dates = of.get(source);
    if (dates === undefined) of.set(source, [b.date]);
    else dates.push(b.date);
    on.set(b.account, of);
  }
  const above = ctx.store.db.prepare('SELECT date, reverses_entry_id AS reverses FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const paidOn = (e: EntryAgg): string => {
    let { date, reverses } = e;
    for (let i = 0; reverses !== null && i < 64; i += 1) {
      const up = above.get(ctx.workspaceId, reverses) as { date: string; reverses: string | null } | undefined;
      if (up === undefined) break;
      ({ date, reverses } = up);
    }
    return date;
  };
  return (payout) => {
    const paidDay = paidOn(payout);
    const since = addDays(paidDay, -PAID_WITHIN_DAYS);
    const out = new Set<string>();
    for (const account of payout.clearingBy.keys()) {
      const had = spans.filter((x) => x.account === account);
      const then = new Set(had.filter((x) => x.from <= paidDay && paidDay <= x.to).map((x) => x.source));
      for (const [source, dates] of on.get(account) ?? []) if (dates.some((d) => d >= since && d <= paidDay)) then.add(source);
      for (const source of then.size > 0 ? then : had.map((x) => x.source)) out.add(source);
    }
    return [...out].sort();
  };
}

/** Every share a figure is made of in one window, before the chart's filter. */
function sharesOf(measure: TurnoverMeasure, read: WindowRead, paidFrom: PaidFrom): Share[] {
  const figure = FIGURE[measure];
  if (figure === undefined) return [];
  const out: Share[] = [];
  for (const e of read.entries.values()) {
    const a = read.attributions.get(e.key) as Attribution;
    const minor = amountIn(figure, e, a, read.sales);
    if (minor === null) continue;
    if (figure === 'turnover') for (const [account, part] of e.revenueBy) out.push({ e, a, minor: part.minor, account, source: sourceKeyOf(a) });
    else if (figure === 'payouts') {
      const from = a.kind === 'settlement' ? [] : paidFrom(e);
      const source = from.length === 1 ? from[0] : undefined;
      out.push({ e, a, minor, account: null, source: source ?? sourceKeyOf(a) });
    } else out.push({ e, a, minor, account: figure === 'sales' ? mainAccount(e) : null, source: sourceKeyOf(a) });
  }
  return out;
}

/** The key a reader sees a share under. */
const keyIn = (s: Share, d: TurnoverDimension): string => (d === 'source' ? s.source : d === 'account' ? (s.account ?? NOBODY) : customerOf(s.a).key);

/** Whether a chart keeps this share: matched with the buyer behind it, which a masked reader is never told. */
function kept(s: Share, only: TurnoverChart['only']): boolean {
  if (only === undefined) return true;
  return TURNOVER_DIMENSIONS.every((d) => {
    const keys = only[d];
    if (keys === undefined) return true;
    if (d !== 'customer') return keys.includes(keyIn(s, d));
    const buyer = s.a.buyer ?? NOBODY;
    return keys.some((k) => k === buyer || (k === MASKED_PAYER && buyer.startsWith('payer:')) || (k === MASKED_CONTACT && buyer.startsWith('contact:')));
  });
}

/** What a cell shows: the sum, the number of sales, or their average (null without a sale). */
export function valueOf(measure: TurnoverMeasure, shares: readonly Share[]): number | null {
  const sum = shares.reduce((x, s) => x + s.minor, 0);
  if (measure === 'sales') return shares.length;
  if (measure === 'average') return shares.length === 0 ? null : Math.round(sum / shares.length);
  return sum;
}

function grouped(shares: readonly Share[], keyOf: (s: Share) => string | null): Map<string, Share[]> {
  const out = new Map<string, Share[]>();
  for (const s of shares) {
    const k = keyOf(s);
    if (k === null) continue;
    const list = out.get(k);
    if (list === undefined) out.set(k, [s]);
    else list.push(s);
  }
  return out;
}

/** Largest first by what the figure shows, a key without a value last, ties by key. */
function ranked(keys: Iterable<string>, by: ReadonlyMap<string, Share[]>, measure: TurnoverMeasure): string[] {
  const v = (k: string): number => (by.has(k) ? (valueOf(measure, by.get(k) as Share[]) ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY);
  return [...new Set(keys)].sort((x, y) => (v(y) === v(x) ? x.localeCompare(y) : v(y) - v(x)));
}

const restLabel = (n: number): Text => ({ en: `Other (${n})`, 'de-CH': `Übrige ${n}` });

const bucketText = (key: string): Text => {
  const q = /^(\d{4})-Q([1-4])$/.exec(key);
  return q === null ? bucketLabel(key) : { en: `Q${q[2]} ${q[1]}`, 'de-CH': `${q[2]}. Quartal ${q[1]}` };
};

/** What a key is called, for this reader. */
function labelsOf(ctx: WorkspaceContext, reader: BoardReader, shares: readonly Share[]): (d: TurnoverDimension, key: string) => Text {
  const accounts = new Map<string, string>();
  const customers = new Map<string, string>();
  for (const s of shares) {
    for (const [number, { name }] of s.e.revenueBy) accounts.set(number, name);
    const c = customerOf(s.a);
    const word = c.name ?? c.email;
    if (!c.masked && word !== null && !customers.has(c.key)) customers.set(c.key, word);
  }
  const accountName = ctx.store.db.prepare('SELECT name FROM account WHERE workspace_id = ? AND number = ?');
  const contactName = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?');
  return (d, key) => {
    if (d === 'source') {
      if (key === 'invoices') return { en: 'Invoices', 'de-CH': 'Rechnungen' };
      if (!key.startsWith('settlement:')) return { en: 'Other bookings', 'de-CH': 'Übrige Buchungen' };
      const [, system = '', processor = ''] = key.split(':');
      return same(processor === '' ? system : `${system} · ${processor}`);
    }
    if (key === NOBODY) return d === 'customer' ? { en: 'No customer', 'de-CH': 'Ohne Kunde' } : { en: 'No account', 'de-CH': 'Ohne Konto' };
    if (d === 'account') {
      const name = accounts.get(key) ?? (accountName.get(ctx.workspaceId, key) as { name: string } | undefined)?.name;
      return same(name === undefined ? key : `${key} ${name}`);
    }
    if (isAlias(key)) return { en: 'This hidden customer', 'de-CH': 'Dieser verborgene Kunde' };
    if (key === MASKED_PAYER || key === MASKED_CONTACT || hiddenCustomer(key, reader)) return { en: 'Customer hidden', 'de-CH': 'Kunde verborgen' };
    const found = customers.get(key) ?? (key.startsWith('contact:') ? (contactName.get(ctx.workspaceId, key.slice('contact:'.length)) as { name: string } | undefined)?.name : undefined);
    return same(found ?? key.slice(key.indexOf(':') + 1));
  };
}

const PREVIOUS_WORD: Record<Exclude<TurnoverCompare, 'none'>, Text> = {
  previous_period: { en: 'Previous period', 'de-CH': 'Vorperiode' },
  previous_year: { en: 'Previous year', 'de-CH': 'Vorjahr' },
};

type Labels = (d: TurnoverDimension, key: string) => Text;

/** Every booking of the chart in the cell it counts in. */
function evaluate(ctx: WorkspaceContext, reader: BoardReader, c: TurnoverChart, page: Window): Evaluated & { labels: Labels } {
  const today = todayOf(ctx);
  const yearStart = fiscalYearStartOf(ctx);
  const window = periodOfChart(c, page, today, yearStart);
  const before = compareWindowOf(window.from, window.to, c.compare, yearStart);
  const clearing = new ClearingBook(ctx);
  const paidFrom = c.measure === 'payouts' || (c.also ?? []).includes('payouts') ? payoutSources(ctx, clearing) : NO_PAYOUTS;
  const read = (w: Window): WindowRead => readWindow(ctx, w.from, w.to, clearing);
  const now = read(window);
  const then = before === null ? null : read(before);
  // What the filter was asked about, in every window read: `notesOf` says what it left out.
  const asked: { read: WindowRead; shares: Share[] }[] = [];
  const of = (m: TurnoverMeasure, r: WindowRead): Share[] => {
    const shares = sharesOf(m, r, paidFrom);
    asked.push({ read: r, shares });
    return c.only === undefined ? shares : shares.filter((s) => kept(s, c.only));
  };

  const own = [c.measure, ...(c.also ?? [])].map((m) => ({ measure: m, all: of(m, now) }));
  const main = own[0]!;
  const past = then === null ? null : of(c.measure, then);
  const labels = labelsOf(ctx, reader, [...own.flatMap((x) => x.all), ...(past ?? [])]);

  type Draft = Omit<Series, 'cells' | 'beside'>;
  const drafts: Draft[] = [];
  if (c.split === 'none') {
    for (const x of own) drafts.push({ key: x.measure, label: turnoverMeasureDef(x.measure).short, measure: x.measure, role: 'in', window, all: x.all });
    if (past !== null && before !== null && c.compare !== 'none') drafts.push({ key: PREVIOUS, label: PREVIOUS_WORD[c.compare], measure: c.measure, role: 'previous', window: before, all: past });
  } else {
    const split = c.split;
    const by = grouped(main.all, (s) => keyIn(s, split));
    const keys = ranked(by.keys(), by, c.measure);
    const named = keys.length > SPLIT_MAX ? keys.slice(0, SPLIT_MAX - 1) : keys;
    for (const k of named) drafts.push({ key: k, label: labels(split, k), measure: c.measure, role: 'in', window, all: by.get(k) as Share[] });
    const rest = keys.slice(named.length);
    if (rest.length > 0) drafts.push({ key: REST, label: restLabel(rest.length), measure: c.measure, role: 'in', window, all: rest.flatMap((k) => by.get(k) as Share[]) });
  }

  let categories: Category[] = [];
  let series: Series[] = [];
  if (c.groupBy === 'none') series = drafts.map((d) => ({ ...d, cells: [], beside: true }));
  else if (isTime(c.groupBy)) {
    const cut = (w: Window): Bucket[] => bucketsOf(w, c.groupBy as 'month' | 'quarter', today);
    const buckets = cut(window);
    const earlier = before === null ? [] : cut(before);
    const beside = earlier.length === buckets.length;
    categories = buckets.map((b, i) => {
      const p = beside ? earlier[i] : undefined;
      return { key: b.key, label: bucketText(b.key), from: b.from, to: b.to, ...(b.partial ? { partial: true as const } : {}), ...(p === undefined ? {} : { previous: { key: p.key, label: bucketText(p.key), from: p.from, to: p.to } }) };
    });
    series = drafts.map((d) => {
      const spans = d.role === 'previous' ? earlier : buckets;
      const by = grouped(d.all, (s) => spans.find((b) => s.e.date >= b.from && s.e.date <= b.to)?.key ?? null);
      return { ...d, cells: spans.map((b) => by.get(b.key) ?? []), beside: d.role !== 'previous' || beside };
    });
  } else {
    const dim = c.groupBy as TurnoverDimension;
    const by = drafts.map((d) => grouped(d.all, (s) => keyIn(s, dim)));
    const keys = ranked(by.flatMap((m) => [...m.keys()]), by[0]!, c.measure);
    const cap = c.type === 'donut' ? RING_MAX : c.type === 'table' || c.top === 0 ? ROWS_CEILING : c.top;
    const cutAt = keys.length <= cap ? keys.length : c.type === 'donut' ? cap - 1 : cap;
    const named = keys.slice(0, cutAt);
    const rest = keys.slice(cutAt);
    categories = named.map((k) => ({ key: k, label: labels(dim, k) }));
    if (rest.length > 0) categories.push({ key: REST, label: restLabel(rest.length), count: rest.length });
    series = drafts.map((d, i) => ({ ...d, beside: true, cells: [...named.map((k) => by[i]!.get(k) ?? []), ...(rest.length > 0 ? [rest.flatMap((k) => by[i]!.get(k) ?? [])] : [])] }));
  }

  // The twelve months behind a large key figure, read once over all of them.
  let trend: Evaluated['trend'] = null;
  if (c.groupBy === 'none' && c.h >= 2 && !turnoverMeasureDef(c.measure).fixed) {
    const first = shiftMonths(`${window.to.slice(0, 7)}-01`, -11);
    const buckets = bucketsOf({ from: first, to: addDays(shiftMonths(`${window.to.slice(0, 7)}-01`, 1), -1) }, 'month', today);
    const all = of(c.measure, read({ from: first, to: buckets[buckets.length - 1]!.to }));
    trend = buckets.map((bucket) => ({ bucket, shares: all.filter((s) => s.e.date >= bucket.from && s.e.date <= bucket.to) }));
  }
  return { window, before, categories, series, trend, now, labels, asked, paidFrom, clearing };
}

const basisOf = (shares: readonly Share[]): { minor: number; count: number } => ({ minor: shares.reduce((x, s) => x + s.minor, 0), count: shares.length });

/** The types that suit what the chart holds now: a ring has no place for a part below zero, nor for one part alone. */
function typesForData(c: TurnoverChart, series: readonly Series[]): TurnoverType[] {
  const cells = series[0]?.cells ?? [];
  const ring = cells.length > 1 && cells.every((x) => (valueOf(c.measure, x) ?? 0) >= 0);
  return typesOf(c).filter((t) => t !== 'donut' || ring || c.type === 'donut');
}

/** Whether a chart says anything in this book: fees carry no input VAT in a book that was always under Saldo or Pauschal, which deduct none. */
export const applies = (ctx: WorkspaceContext, c: Pick<TurnoverChart, 'measure'>): boolean => c.measure !== 'fee_input_vat' || inputVatDeductedIn(ctx);

/** What a figure leaves out although a reader could think it is in there. */
type Note =
  | { code: 'nothing_booked'; dimension: TurnoverDimension; key: string; label: Text }
  | { code: 'nothing_together' }
  | { code: 'also_called'; key: string; label: Text; others: { key: string; label: Text }[] }
  | { code: 'clearing_shared'; key: string; label: Text; account: string; others: { key: string; label: Text }[] }
  | { code: 'clearing_moved'; accounts: { number: string; amountMinor: number; elsewhere?: true }[]; confirm: { system: string; processor: string }[] };

/**
 * The payouts the figure is without, by the account they left: what the chart's own period lacks. An account that lacks
 * something only in the period before it or in the months of its line comes with that sum and `elsewhere`. With a filter
 * only the accounts of its sources.
 */
function movedOf(r: Evaluated, sources: readonly string[] | undefined): { id: string; number: string; amountMinor: number; elsewhere?: true }[] {
  const ours = (id: string): boolean => sources === undefined || r.clearing.sourcesOf(id).some((s) => sources.includes(s));
  const sums = (moved: readonly MovedPayout[]): Map<string, { number: string; minor: number }> => {
    const out = new Map<string, { number: string; minor: number }>();
    for (const m of moved) if (ours(m.account.id)) out.set(m.account.id, { number: m.account.number, minor: (out.get(m.account.id)?.minor ?? 0) + m.minor });
    return new Map([...out].filter(([, x]) => x.minor !== 0));
  };
  const own = sums(r.now.moved);
  const seen = new Map<string, MovedPayout>();
  for (const a of r.asked) if (a.read !== r.now) for (const m of a.read.moved) seen.set(`${m.entryId}#${m.account.id}`, m);
  const others = [...sums([...seen.values()])].filter(([id]) => !own.has(id));
  return [
    ...[...own].map(([id, x]) => ({ id, number: x.number, amountMinor: x.minor })),
    ...others.map(([id, x]) => ({ id, number: x.number, amountMinor: x.minor, elsewhere: true as const })),
  ].sort((a, b) => a.number.localeCompare(b.number));
}

/**
 * A zero is never left alone where it could be read wrongly:
 *  - a key of the filter nothing is booked under in the period (`nothing_booked`);
 *  - filters that each have bookings and share none (`nothing_together`);
 *  - a payer whose name the feed also gives under another key, an e-mail that came or changed (`also_called`). Two people
 *    can share a name, so they are named and never joined;
 *  - a source whose clearing account another one uses as well, where a payout left it that is not known to be either's
 *    (`clearing_shared`);
 *  - payouts that left an account which is no clearing account on that day (`clearing_moved`), with the sum per account
 *    and the sources whose days nobody has confirmed.
 * A reader who may not see a customer reads the note without the name.
 */
function notesOf(ctx: WorkspaceContext, reader: BoardReader, c: TurnoverChart, r: Evaluated & { labels: Labels }): Note[] {
  const notes: Note[] = [];
  const now = r.asked.filter((x) => x.read === r.now).flatMap((x) => x.shares);
  const word = (d: TurnoverDimension, key: string): { key: string; label: Text } => {
    const shown = shownKeys([key], reader)[0] as string;
    return { key: shown, label: r.labels(d, shown) };
  };
  const every = r.asked.flatMap((x) => x.shares);
  const paid = c.measure === 'payouts' || (c.also ?? []).includes('payouts');
  const said = new Set<string>();
  const say = (n: Note): void => {
    const once = JSON.stringify(n);
    if (!said.has(once)) notes.push(n);
    said.add(once);
  };
  for (const d of TURNOVER_DIMENSIONS) {
    for (const key of c.only?.[d] ?? []) {
      const open = d === 'source' && paid ? every.filter((s) => s.e.revenueLines === 0 && s.a.kind !== 'settlement' && s.source === 'other' && r.paidFrom(s.e).includes(key)) : [];
      if (open.length > 0) {
        const account = [...new Set(open.flatMap((s) => [...s.e.clearingBy.values()].map((x) => x.number)))].sort().join(', ');
        const others = [...new Set(open.flatMap((s) => r.paidFrom(s.e)))].sort().filter((x) => x !== key);
        say({ code: 'clearing_shared', ...word(d, key), account, others: others.map((x) => word(d, x)) });
      } else if (!now.some((s) => kept(s, { [d]: [key] }))) say({ code: 'nothing_booked', dimension: d, ...word(d, key) });
      if (d !== 'customer' || !key.startsWith('payer:') || key === MASKED_PAYER) continue;
      const names = namesOfPayer(ctx, key);
      const chosen = c.only?.customer ?? [];
      const { customer: _c, ...rest } = c.only ?? {};
      const others = new Set(every.flatMap((s) => (s.a.called !== null && names.has(s.a.called) && s.a.buyer !== null && !chosen.includes(s.a.buyer) && kept(s, rest) ? [s.a.buyer] : [])));
      if (others.size > 0) say({ code: 'also_called', ...word(d, key), others: reader.payers ? [...others].sort().map((x) => ({ key: x, label: same(x.slice('payer:'.length)) })) : [] });
    }
  }
  const met = TURNOVER_DIMENSIONS.filter((d) => c.only?.[d] !== undefined);
  if (met.length > 1 && met.every((d) => now.some((s) => kept(s, { [d]: c.only?.[d] }))) && !now.some((s) => kept(s, c.only))) say({ code: 'nothing_together' });
  if (paid) {
    const accounts = movedOf(r, c.only?.source);
    const waiting = r.clearing.lists.filter((l) => !l.confirmed && accounts.some((a) => l.former.includes(a.id)));
    if (accounts.length > 0) {
      say({
        code: 'clearing_moved',
        accounts: accounts.map(({ id: _id, ...a }) => a),
        confirm: waiting.map(({ system, processor }) => ({ system, processor })),
      });
    }
  }
  return notes;
}

/** `turnover_chart_data`: one chart's figures (module header). */
export function chartFigures(ctx: WorkspaceContext, reader: BoardReader, c: TurnoverChart, page: Window, withChoices: boolean): Result {
  const def = turnoverMeasureDef(c.measure);
  const named = { name: turnoverTitle(c), currency: baseCurrencyOf(ctx), unit: def.unit };
  if (def.fromReview) return ok({ ...named, period: page, source: { tool: 'settlement_review', input: { from: page.from, to: page.to } }, categories: [], series: [], total: null, types: typesOf(c) });
  let r: ReturnType<typeof evaluate>;
  let notes: Note[];
  try {
    r = evaluate(ctx, reader, c, page);
    notes = notesOf(ctx, reader, c, r);
  } catch (x) {
    return ambiguous(x);
  }
  const main = r.series.find((s) => s.key === c.measure);
  const all = main?.all ?? r.series.flatMap((s) => s.all);
  const total = valueOf(c.measure, all);
  const past = r.series.find((s) => s.role === 'previous');
  const average = c.measure === 'average';
  const f = r.now.figures;
  const filters = Object.fromEntries(TURNOVER_DIMENSIONS.flatMap((d) => (c.only?.[d] === undefined ? [] : [[d, shownKeys(c.only[d]!, reader).map((key) => ({ key, label: r.labels(d, key) }))]])));
  return ok({
    ...named,
    period: r.window,
    compare: r.before === null ? null : { mode: c.compare, ...r.before },
    total,
    ...(average ? { basis: basisOf(all) } : {}),
    previousTotal: past === undefined ? null : valueOf(c.measure, past.all),
    categories: r.categories,
    series: r.series
      .filter((s) => s.beside && (c.groupBy !== 'none' || s.role === 'in'))
      .map((s) => ({
        key: s.key,
        label: s.label,
        measure: s.measure,
        role: s.role,
        values: c.groupBy === 'none' ? [valueOf(s.measure, s.all)] : s.cells.map((x) => valueOf(s.measure, x)),
        total: valueOf(s.measure, s.all),
        ...(s.measure === 'average' ? { basis: (c.groupBy === 'none' ? [s.all] : s.cells).map(basisOf), totalBasis: basisOf(s.all) } : {}),
      })),
    ...(r.trend === null ? {} : { trend: r.trend.map((t) => ({ key: t.bucket.key, label: bucketText(t.bucket.key), from: t.bucket.from, to: t.bucket.to, value: valueOf(c.measure, t.shares) })) }),
    filters,
    ...(notes.length === 0 ? {} : { notes }),
    types: typesForData(c, r.series),
    groupings: groupingsOf(c),
    also: alsoOf(c),
    ...(def.fixed ? { vat: { method: methodOn(ctx, r.window.to).method, output: f.outputVat, input: f.feeInputVat } } : {}),
    ...(c.measure === 'payouts' ? { clearing: r.clearing.within(r.window.from, r.window.to).map((a) => a.number) } : {}),
    ...(withChoices ? { choices: choicesOf(ctx, reader, c, r) } : {}),
  });
}

/** What «Nur» offers: everything the turnover of the chart's period stands on, largest first, and what is chosen. */
function choicesOf(ctx: WorkspaceContext, reader: BoardReader, c: TurnoverChart, r: Evaluated): Record<TurnoverDimension, { key: string; label: Text }[]> {
  const shares = sharesOf('turnover', r.now, NO_PAYOUTS);
  const labels = labelsOf(ctx, reader, shares);
  const of = (d: TurnoverDimension): { key: string; label: Text }[] => {
    const by = grouped(shares, (s) => keyIn(s, d));
    return [...new Set([...shownKeys(c.only?.[d] ?? [], reader), ...ranked(by.keys(), by, 'turnover')])].slice(0, CHOICES_MAX).map((key) => ({ key, label: labels(d, key) }));
  };
  return { source: of('source'), account: of('account'), customer: of('customer') };
}

/**
 * The bookings behind one value of a chart: `key` a category (or `rest`), `series` one of its series; without a key the
 * total of the series; `series: trend` a month of a key figure's line. One row per booking, its shares in the cell
 * added up.
 */
export function chartEntries(ctx: WorkspaceContext, reader: BoardReader, c: TurnoverChart, page: Window, input: { key?: unknown; series?: unknown; limit?: unknown; offset?: unknown }): Result<Omit<TurnoverEntriesOk, 'payoutsNotRead'> & { value: number | null; measure: TurnoverMeasure }> {
  type Out = Result<Omit<TurnoverEntriesOk, 'payoutsNotRead'> & { value: number | null; measure: TurnoverMeasure }>;
  const figure = FIGURE[c.measure];
  if (figure === undefined) return err('invalid_input', { field: 'chart', reason: 'not_in_the_books', use: 'settlement_review' }) as Out;
  const limit = boundedInt(input.limit, 'limit', TURNOVER_ENTRIES_MAX, TURNOVER_ENTRIES_DEFAULT);
  if (typeof limit !== 'number') return limit;
  const offset = boundedInt(input.offset, 'offset', Number.MAX_SAFE_INTEGER, 0);
  if (typeof offset !== 'number') return offset;
  for (const k of ['key', 'series'] as const) if (input[k] !== undefined && typeof input[k] !== 'string') return err('invalid_input', { field: k, reason: 'a key from turnover_chart_data' }) as Out;
  let r: ReturnType<typeof evaluate>;
  try {
    r = evaluate(ctx, reader, input.series === TREND ? c : { ...c, h: 1 }, page);
  } catch (x) {
    return ambiguous(x) as Out;
  }
  const missing = (field: string, allowed: readonly string[]): Out => err('invalid_input', { field, reason: 'not_in_this_chart', allowed: allowed.slice(0, 50) }) as Out;
  let shares: Share[];
  let period: Window = r.window;
  let measure: TurnoverMeasure = c.measure;
  if (input.series === TREND) {
    const point = r.trend?.find((t) => t.bucket.key === input.key);
    if (point === undefined) return missing('key', (r.trend ?? []).map((t) => t.bucket.key));
    shares = point.shares;
    period = { from: point.bucket.from, to: point.bucket.to };
  } else {
    // A split has no series of its own total: without a name it is all of them.
    const s = input.series === undefined ? (c.split === 'none' ? r.series[0] : undefined) : r.series.find((x) => x.key === input.series);
    if (s === undefined && (input.series !== undefined || c.split === 'none')) return missing('series', r.series.map((x) => x.key));
    const from = s === undefined ? r.series : [s];
    if (s !== undefined) ({ measure, window: period } = s);
    if (input.key === undefined) shares = from.flatMap((x) => x.all);
    else {
      const i = r.categories.findIndex((x) => x.key === input.key);
      if (i < 0) return missing('key', r.categories.map((x) => x.key));
      if (s?.beside === false) return missing('series', r.series.filter((x) => x.beside).map((x) => x.key));
      shares = from.flatMap((x) => x.cells[i] ?? []);
      const cat = r.categories[i] as Category;
      const span = s?.role === 'previous' ? cat.previous : cat;
      if (span?.from !== undefined && span.to !== undefined) period = { from: span.from, to: span.to };
    }
  }
  const fig = FIGURE[measure] as TurnoverFigure;
  const byEntry = grouped(shares, (s) => s.e.key);
  const list = [...byEntry.values()].sort((x, y) => y[0]!.e.date.localeCompare(x[0]!.e.date) || y[0]!.e.id.localeCompare(x[0]!.e.id) || (x[0]!.e.part ?? 0) - (y[0]!.e.part ?? 0));
  const row = entryRowOf(ctx);
  const rows = list.slice(offset, offset + limit).map((of) => {
    const { e, a, source } = of[0] as Share;
    const on = accountsIn(fig, e);
    const accounts = fig === 'turnover' ? on.filter((x) => of.some((s) => s.account === x.number)) : on;
    return { ...row(e, a, of.reduce((x, s) => x + s.minor, 0), accounts), source };
  });
  return ok({ period, currency: baseCurrencyOf(ctx), figure: fig, measure, value: valueOf(measure, shares), rows, count: list.length, totalMinor: shares.reduce((x, s) => x + s.minor, 0), limit, offset });
}
