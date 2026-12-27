/**
 * SEARCH, FILTER, SORT, PAGE AND FOLD THE JOURNAL (A02 §4c, Journal of 22.12.2026). Works on the rows `list_journal` has
 * already mapped FOR THIS READER, never on the table: a text withheld from an agent (`settlement/entryText.ts`) is null
 * here too, so it can neither match a search, nor place a row in an order, nor reach a fold. That is the whole masking
 * argument of this module, and the reason it takes rows instead of reading them.
 *
 * Every filter of a column reads the signs of the shared head (`query/headerQuery.ts`), over ALL values the entry has in
 * that column: a positive term matches when one of them does, a `!` term drops the entry when any of them does.
 */
import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { parseRecordQuery, recordMatches, searchText, type QueryToken } from '../search/recordQuery.js';
import { headerTerms, type HeaderKind, type HeaderTerm, type HeaderValue } from '../query/headerQuery.js';
import { bookThisYear } from '../time/day.js';
import type { JournalLeg, JournalSideAccount } from './journalFacts.js';
import { legsOn } from './journalFacts.js';
import type { JournalListEntry } from './reads.js';

/** The columns a filter and an order may name. */
export const JOURNAL_COLUMNS = ['number', 'date', 'text', 'debit', 'credit', 'amount', 'receipt'] as const;
export type JournalColumn = (typeof JOURNAL_COLUMNS)[number];

/** What `list_journal` and `journal_summary` take beside the filters that stood before. */
export interface JournalQueryInput {
  /** Every word must match: number, text, partner, source number, account, amount or date. */
  q?: string;
  /** Per column, the filter text of its head. */
  columns?: Partial<Record<JournalColumn, string>>;
  sort?: { by: JournalColumn; dir?: 'asc' | 'desc' };
  /** Leave out reversed entries and their reversals. */
  hideReversed?: boolean;
  /** Only the entries of one fold (`journal_summary` items carry the key). */
  fold?: string;
  limit?: number;
  cursor?: string;
}

/** The most rows one page may ask for. */
export const JOURNAL_PAGE_MAX = 1000;

/** One entry with the legs its filters read. */
export interface JournalRowRead {
  readonly entry: JournalListEntry;
  readonly legs: readonly JournalLeg[];
}

/** The entry's amount as the books hold it: the base total where the entry was converted, else its total. */
export function baseAmountOf(entry: JournalListEntry): number {
  return entry.baseTotal ?? entry.total;
}

/** The key equal bookings share: kind, main Soll account, main Haben account. */
export function foldKeyOf(entry: JournalListEntry): string {
  return [entry.kind, entry.debitAccount?.accountId ?? '', entry.creditAccount?.accountId ?? ''].join('|');
}

// --- reading the input ---------------------------------------------------------------------------------------

/** `kind:invoice` in the text column names a KIND of booking, never a word of its text. */
const KIND_TERM = /^=?\s*kind:([a-z_]+)$/;

type RowTest = (row: JournalRowRead) => boolean;

interface ColumnFilter {
  column: JournalColumn;
  passes: RowTest;
}

type Key = string | number | null;

/** Where a line stands in the asked order: its sort key, then day, moment and id. */
type JournalPlace = readonly [key: Key, date: string, createdAt: string, id: string];

export interface JournalQuery {
  /** Whether anything of `JournalQueryInput` but the page was asked. */
  readonly active: boolean;
  readonly tokens: readonly QueryToken[] | null;
  readonly filters: readonly ColumnFilter[];
  readonly hideReversed: boolean;
  readonly fold: string | null;
  readonly sort: { by: JournalColumn; dir: 1 | -1 } | null;
  /** Terms that say nothing for their column, by column: not applied, and named in the answer. */
  readonly ignoredTerms: Partial<Record<JournalColumn, string[]>>;
  readonly page: { limit: number; after: JournalPlace | null; folds: string | null } | null;
}

function valuesIn(column: JournalColumn, { entry, legs }: JournalRowRead): HeaderValue[] {
  switch (column) {
    case 'number':
      return entry.number === null ? [] : [entry.number];
    case 'date':
      return [entry.date];
    case 'text':
      return [entry.description, entry.partner, entry.ref, entry.sourceLink?.label ?? null].filter((v) => v !== null && v !== '');
    case 'debit':
    case 'credit':
      return legsOn(legs, column).map((l) => ({ number: l.number, name: l.name }));
    case 'amount': {
      if (entry.currency === null) return [];
      // The figure the column shows, under the entry's own currency: `!CHF` finds the converted ones.
      return [{ minor: baseAmountOf(entry), currency: entry.currency }];
    }
    case 'receipt':
      // `present` is what a person asks for: a file, or a source that is its own voucher.
      return entry.receipt.state === 'attached' || entry.receipt.state === 'source' ? [entry.receipt.state, 'present'] : [entry.receipt.state];
  }
}

const KIND_OF_COLUMN: Record<Exclude<JournalColumn, 'number'>, HeaderKind> = {
  date: 'date',
  text: 'text',
  debit: 'account',
  credit: 'account',
  amount: 'amount',
  receipt: 'category',
};

/** The last run of digits in a Belegnummer (`2026-0007` is 7), so `>100` and `100-120` read it as a number. */
function numberValue(display: string): number | null {
  const m = /(?<!\d)(\d+)$/.exec(display);
  return m === null ? null : Number(m[1]);
}

/** Whether this book has Belegnummern that begin so (`2026-`). */
function seriesInUse(ctx: WorkspaceContext, series: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM journal_entry_number WHERE workspace_id = ? AND substr(display, 1, ?) = ? LIMIT 1').get(ctx.workspaceId, series.length, series) !== undefined;
}

function columnFilter(column: JournalColumn, src: string, year: () => number, inUse: (series: string) => boolean): { filter: ColumnFilter | null; bad: string[] } {
  type Term = { negated: boolean; raw: string; hits: RowTest | null };
  const over = (term: HeaderTerm, values: (row: JournalRowRead) => HeaderValue[]): RowTest | null => {
    const test = term.test;
    if (test === null) return null;
    return (row) => {
      const all = values(row);
      return all.length === 0 ? test(null) : all.some((v) => test(v));
    };
  };
  let terms: Term[];
  if (column === 'number') {
    // As a number where the term is one, else as the text it is shown as.
    const asText = headerTerms('text', src, { year });
    // `2026-0007` is a number in a book that counts per year, and the range 7 to 2026 in none.
    const namesANumber = (t: HeaderTerm): boolean => {
      const m = /^!?\s*(\d{4}-)\d+$/.exec(t.raw);
      return m !== null && inUse(m[1] as string);
    };
    terms = headerTerms('number', src, { year }).map((t, i) => ({
      negated: t.negated,
      raw: t.raw,
      hits:
        t.test !== null && !namesANumber(t)
          ? over(t, ({ entry }) => (entry.number === null ? [] : [numberValue(entry.number)]))
          : over(asText[i] as HeaderTerm, (row) => valuesIn('number', row)),
    }));
  } else {
    terms = headerTerms(KIND_OF_COLUMN[column], src, { year }).map((t) => {
      const named = column === 'text' ? KIND_TERM.exec(t.negated ? t.raw.slice(1).trim() : t.raw) : null;
      return {
        negated: t.negated,
        raw: t.raw,
        hits: named !== null ? ({ entry }: JournalRowRead) => entry.kind === named[1] : over(t, (row) => valuesIn(column, row)),
      };
    });
  }
  const bad = terms.filter((t) => t.hits === null).map((t) => t.raw);
  const pos = terms.filter((t) => !t.negated && t.hits !== null).map((t) => t.hits as RowTest);
  const neg = terms.filter((t) => t.negated && t.hits !== null).map((t) => t.hits as RowTest);
  if (pos.length + neg.length === 0) return { filter: null, bad };
  return { filter: { column, passes: (row) => (pos.length === 0 || pos.some((p) => p(row))) && !neg.some((p) => p(row)) }, bad };
}

const isColumn = (v: unknown): v is JournalColumn => typeof v === 'string' && (JOURNAL_COLUMNS as readonly string[]).includes(v);
const bad = (field: string, extra: Record<string, unknown> = {}): Err => err('invalid_input', { field, ...extra });

/**
 * A cursor is the PLACE of the last line sent, never its position: the next page starts after that place, so a line
 * that came, went or moved in between costs no other line its turn.
 */
const cursorOf = (place: JournalPlace, folds: string | null): string => Buffer.from(JSON.stringify(folds === null ? place : [...place, folds])).toString('base64url');
function readCursor(cursor: string): { place: JournalPlace; folds: string | null } | null {
  try {
    const p: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(p) || (p.length !== 4 && p.length !== 5)) return null;
    const [key, ...rest] = p as unknown[];
    if (key !== null && typeof key !== 'string' && typeof key !== 'number') return null;
    if (!rest.every((x) => typeof x === 'string')) return null;
    return { place: p.slice(0, 4) as unknown as JournalPlace, folds: (p[4] as string | undefined) ?? null };
  } catch {
    return null;
  }
}

/** The longest search or head filter taken: far beyond what anybody types, far below what costs the engine time. */
const QUERY_MAX = 1000;

export function readJournalQuery(ctx: WorkspaceContext, input: JournalQueryInput): Result<{ query: JournalQuery }> {
  if (input.q !== undefined && (typeof input.q !== 'string' || input.q.length > QUERY_MAX)) return bad('q', { maxLength: QUERY_MAX });
  if (input.fold !== undefined && (typeof input.fold !== 'string' || input.fold.length === 0)) return bad('fold');
  if (input.hideReversed !== undefined && typeof input.hideReversed !== 'boolean') return bad('hideReversed');
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > JOURNAL_PAGE_MAX)) {
    return bad('limit', { min: 1, max: JOURNAL_PAGE_MAX });
  }
  let after: ReturnType<typeof readCursor> = null;
  if (input.cursor !== undefined) {
    after = typeof input.cursor === 'string' && input.limit !== undefined ? readCursor(input.cursor) : null;
    if (after === null) return bad('cursor', { hint: 'pass nextCursor of the last page, with a limit' });
  }
  let sort: JournalQuery['sort'] = null;
  if (input.sort !== undefined) {
    const s = input.sort as { by?: unknown; dir?: unknown } | null;
    if (s === null || typeof s !== 'object' || !isColumn(s.by)) return bad('sort.by', { allowed: JOURNAL_COLUMNS });
    if (s.dir !== undefined && s.dir !== 'asc' && s.dir !== 'desc') return bad('sort.dir', { allowed: ['asc', 'desc'] });
    sort = { by: s.by, dir: s.dir === 'desc' ? -1 : 1 };
  }
  const year = (): number => Number(bookThisYear(ctx));
  const filters: ColumnFilter[] = [];
  const ignoredTerms: Partial<Record<JournalColumn, string[]>> = {};
  if (input.columns !== undefined) {
    if (input.columns === null || typeof input.columns !== 'object' || Array.isArray(input.columns)) return bad('columns');
    for (const [column, src] of Object.entries(input.columns)) {
      if (!isColumn(column)) return bad(`columns.${column}`, { allowed: JOURNAL_COLUMNS });
      if (src === undefined) continue;
      if (typeof src !== 'string' || src.length > QUERY_MAX) return bad(`columns.${column}`, { maxLength: QUERY_MAX });
      const read = columnFilter(column, src, year, (series) => seriesInUse(ctx, series));
      if (read.filter !== null) filters.push(read.filter);
      if (read.bad.length > 0) ignoredTerms[column] = read.bad;
    }
  }
  const q = input.q?.trim() ?? '';
  const tokens = q === '' ? null : parseRecordQuery(q);
  const hideReversed = input.hideReversed === true;
  const fold = input.fold ?? null;
  return ok({
    query: {
      active: tokens !== null || filters.length > 0 || hideReversed || fold !== null || sort !== null,
      tokens,
      filters,
      hideReversed,
      fold,
      sort,
      ignoredTerms,
      page: input.limit === undefined ? null : { limit: input.limit, after: after?.place ?? null, folds: after?.folds ?? null },
    },
  });
}

// --- applying it ---------------------------------------------------------------------------------------------

function matchesSearch(tokens: readonly QueryToken[], { entry, legs }: JournalRowRead): boolean {
  return recordMatches(tokens, {
    text: searchText([entry.number, entry.description, entry.partner, entry.ref, entry.sourceLink?.label, ...legs.map((l) => `${l.number} ${l.name}`)]),
    amounts: [entry.total, baseAmountOf(entry), ...legs.flatMap((l) => [l.debit, l.credit, l.baseDebit, l.baseCredit])].filter((n) => n !== 0),
    dates: [entry.date],
  });
}

/** The search, the reversed pairs and the fold: what narrows every head's own value list too. */
function passesOutsideHeads(query: JournalQuery, row: JournalRowRead): boolean {
  if (query.hideReversed && (row.entry.reversedBy !== null || row.entry.reverses !== null)) return false;
  if (query.fold !== null && (row.entry.status !== 'posted' || foldKeyOf(row.entry) !== query.fold)) return false;
  return query.tokens === null || matchesSearch(query.tokens, row);
}

const collator = new Intl.Collator('de-CH', { numeric: true, sensitivity: 'base' });

/** The one order of the list. Blank keys come last in either direction; equal keys go newest first. */
function comparePlaces(query: JournalQuery, a: JournalPlace, b: JournalPlace): number {
  const { sort } = query;
  if (sort !== null && sort.by !== 'date' && a[0] !== b[0]) {
    if (a[0] === null || b[0] === null) return a[0] === null ? 1 : -1;
    const c = typeof a[0] === 'number' && typeof b[0] === 'number' ? a[0] - b[0] : collator.compare(String(a[0]), String(b[0]));
    if (c !== 0) return c * sort.dir;
  }
  // The oldest first is the list's own order turned round, not a second rule.
  const turn = sort !== null && sort.by === 'date' && sort.dir === 1 ? 1 : -1;
  for (const i of [1, 2, 3] as const) if (a[i] !== b[i]) return (a[i] < b[i] ? -1 : 1) * turn;
  return 0;
}

/** The place in the list's own order, newest first: it needs the header alone. */
export function dayPlaceOf(entry: Pick<JournalListEntry, 'date' | 'createdAt' | 'id'>): JournalPlace {
  return [null, entry.date, entry.createdAt, entry.id];
}

export function placeOf(query: JournalQuery, row: JournalRowRead): JournalPlace {
  const [, ...day] = dayPlaceOf(row.entry);
  return [query.sort === null || query.sort.by === 'date' ? null : sortKey(query.sort.by, row), ...day];
}

const RECEIPT_ORDER: Record<string, number> = { missing: 0, none: 1, source: 2, attached: 3 };

function sortKey(column: JournalColumn, { entry }: JournalRowRead): Key {
  switch (column) {
    case 'number':
      return entry.number;
    case 'date':
      return entry.date;
    case 'text': {
      const text = [entry.description, entry.partner].filter((v) => v !== null && v !== '').join(' ');
      return text === '' ? null : text;
    }
    case 'debit':
      return entry.debitAccount?.number ?? null;
    case 'credit':
      return entry.creditAccount?.number ?? null;
    case 'amount':
      return baseAmountOf(entry);
    case 'receipt':
      return RECEIPT_ORDER[entry.receipt.state] ?? 1;
  }
}

/** Rows in the asked order. */
function ordered(query: JournalQuery, rows: readonly JournalRowRead[]): JournalRowRead[] {
  return rows
    .map((row) => ({ row, place: placeOf(query, row) }))
    .sort((a, b) => comparePlaces(query, a.place, b.place))
    .map((x) => x.row);
}

export function queryRows(query: JournalQuery, rows: readonly JournalRowRead[]): JournalRowRead[] {
  return ordered(query, rows.filter((r) => passesOutsideHeads(query, r) && query.filters.every((f) => f.passes(r))));
}

/** One page of a list, and where the next one starts. */
export function pageOf<T>(query: JournalQuery, all: readonly T[], page: NonNullable<JournalQuery['page']>, place: (item: T) => JournalPlace, folds: string | null = null): { items: T[]; nextCursor: string | null } {
  const { after } = page;
  const next = after === null ? 0 : all.findIndex((x) => comparePlaces(query, place(x), after) > 0);
  const start = next === -1 ? all.length : next;
  const items = all.slice(start, start + page.limit);
  const last = items.at(-1);
  return { items, nextCursor: last !== undefined && start + items.length < all.length ? cursorOf(place(last), folds) : null };
}

/**
 * What the folds were when a page was read. A fold moves when a booking joins it, and then its place no longer says
 * whether it was sent: the next page is refused (`stale_cursor`) instead of leaving bookings out without a word.
 */
export function foldsPrint(items: readonly { item: JournalItem; place: JournalPlace }[]): string {
  const hash = createHash('sha256');
  for (const { item, place } of items) if ('fold' in item) hash.update(JSON.stringify([item.fold.key, item.fold.count, place]));
  return hash.digest('base64url').slice(0, 16);
}

// --- the summary: counts, value lists, folds -----------------------------------------------------------------

export type JournalValueCount = { readonly value: string; readonly label?: string; readonly count: number };

/** One fold: equal bookings in one line. It names a kind, accounts, a count and a sum, NEVER a text. */
export type JournalFold = {
  readonly key: string;
  readonly kind: string;
  readonly debitAccount: JournalSideAccount | null;
  readonly creditAccount: JournalSideAccount | null;
  readonly count: number;
  /** The sum in the base currency, from the posted rows. */
  readonly sum: number;
  readonly from: string;
  readonly to: string;
  readonly missingReceipts: number;
};
export type JournalItem = { readonly fold: JournalFold } | { readonly entry: JournalListEntry };

/** The amount bands a head offers, as the filter text each one writes. */
export const AMOUNT_BANDS = ['<100', '100..1000', '>1000'] as const;

export type JournalSummaryRead = {
  count: number;
  total: number;
  days: { date: string; count: number }[];
  values: Record<'text' | 'debit' | 'credit' | 'amount' | 'receipt', JournalValueCount[]>;
};

function tally(map: Map<string, { label?: string; count: number }>, value: string, label?: string): void {
  const held = map.get(value);
  if (held !== undefined) held.count += 1;
  else map.set(value, label === undefined ? { count: 1 } : { label, count: 1 });
}

/** The counts of the whole answer: each head's values are counted under the OTHER heads' filters, as the head shows them. */
export function summarise(query: JournalQuery, rows: readonly JournalRowRead[], matched: readonly JournalRowRead[], baseCurrency: string): JournalSummaryRead {
  const lists = { text: new Map(), debit: new Map(), credit: new Map(), amount: new Map(), receipt: new Map() } as Record<
    keyof JournalSummaryRead['values'],
    Map<string, { label?: string; count: number }>
  >;
  for (const row of rows) {
    if (!passesOutsideHeads(query, row)) continue;
    const failing = query.filters.filter((f) => !f.passes(row)).map((f) => f.column);
    if (failing.length > 1) continue;
    const counts = (column: keyof typeof lists): boolean => failing.length === 0 || failing[0] === column;
    const { entry, legs } = row;
    if (counts('text')) tally(lists.text, entry.kind);
    for (const side of ['debit', 'credit'] as const) {
      if (counts(side)) for (const [number, name] of new Map(legsOn(legs, side).map((l) => [l.number, l.name]))) tally(lists[side], number, name);
    }
    if (counts('receipt')) tally(lists.receipt, entry.receipt.state);
    if (counts('amount')) {
      const minor = baseAmountOf(entry);
      // A draft without a line has no amount: no band holds it, and "not in francs" does, as the filter reads it.
      if (entry.currency !== null) tally(lists.amount, minor < 100_00 ? AMOUNT_BANDS[0] : minor <= 1000_00 ? AMOUNT_BANDS[1] : AMOUNT_BANDS[2]);
      if (entry.currency !== baseCurrency) tally(lists.amount, `!${baseCurrency}`);
    }
  }
  const days = new Map<string, number>();
  for (const { entry } of matched) days.set(entry.date, (days.get(entry.date) ?? 0) + 1);
  const listed = (map: Map<string, { label?: string; count: number }>): JournalValueCount[] =>
    [...map].map(([value, x]) => ({ value, ...x })).sort((a, b) => collator.compare(a.value, b.value));
  return {
    count: matched.length,
    total: rows.length,
    days: [...days].map(([date, count]) => ({ date, count })),
    values: {
      text: listed(lists.text),
      debit: listed(lists.debit),
      credit: listed(lists.credit),
      amount: listed(lists.amount),
      receipt: listed(lists.receipt),
    },
  };
}

/**
 * Equal bookings in one line, from `foldFrom` of them; the rest stand alone. Folds and single entries share one order: by
 * the column asked, else by day (a fold by its newest day, or its oldest when the oldest come first).
 */
export function foldRows(query: JournalQuery, matched: readonly JournalRowRead[], foldFrom: number): { item: JournalItem; place: JournalPlace }[] {
  const groups = new Map<string, JournalRowRead[]>();
  for (const row of matched) {
    if (row.entry.status !== 'posted') continue;
    const key = foldKeyOf(row.entry);
    const held = groups.get(key);
    if (held === undefined) groups.set(key, [row]);
    else held.push(row);
  }
  const items: { item: JournalItem; place: JournalPlace }[] = [];
  const done = new Set<string>();
  for (const row of matched) {
    const place = placeOf(query, row);
    const key = foldKeyOf(row.entry);
    const group = row.entry.status === 'posted' ? (groups.get(key) ?? []) : [];
    if (foldFrom === 0 || group.length < foldFrom) {
      items.push({ item: { entry: row.entry }, place });
      continue;
    }
    if (done.has(key)) continue;
    done.add(key);
    const days = group.map((r) => r.entry.date).sort();
    const side = (of: 'debitAccount' | 'creditAccount'): JournalSideAccount | null => {
      const first = row.entry[of];
      // The fold's side is the account they share; how many further ones a single booking has is that booking's own.
      return first === null ? null : { ...first, more: 0 };
    };
    const fold: JournalFold = {
      key,
      kind: row.entry.kind,
      debitAccount: side('debitAccount'),
      creditAccount: side('creditAccount'),
      count: group.length,
      sum: group.reduce((sum, r) => sum + baseAmountOf(r.entry), 0),
      from: days[0] as string,
      to: days.at(-1) as string,
      missingReceipts: group.filter((r) => r.entry.receipt.state === 'missing').length,
    };
    items.push({ item: { fold }, place: query.sort?.by === 'amount' ? [fold.sum, place[1], place[2], place[3]] : place });
  }
  // `matched` is in the asked order already, and a fold stands where its first booking does: its newest day when the
  // newest come first, its oldest when the oldest do. By amount it stands with its sum.
  return query.sort?.by === 'amount' ? items.sort((a, b) => comparePlaces(query, a.place, b.place)) : items;
}
