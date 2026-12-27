/**
 * WHAT A PERSON SAYS ABOUT A SECOND READING OF A SOURCE (A43 §2a; the rules are `readings.ts`'s):
 *
 *  - `state_settlement_reading`: which days a reading counts for. Refused (`reading_days_held`) when a reading would have
 *    events on the books on days it no longer counts for: other days, or take the rows in one by one. In the same act the rows
 *    that count now go through the import, and the others stand outside.
 *  - `answer_settlement_rows`: rows outside, taken in by hand, or seen.
 *  - `settlement_readings` (read): the readings, the question, the lists, and either act tried without doing it.
 *
 * An agent proposes, a person decides. Everything of one act happens in one transaction, or nothing of it.
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import type { Err, Ok, OkFields, Result } from '../result.js';
import { refundAnswerForReader } from '../debtors/refundCredit.js';
import { isGovernedSeat } from '../access/index.js';
import { decisionReplayCovers } from '../agent/decisionGrant.js';
import { filingPeriodLabelOf } from '../vat/abrechnung.js';
import { shiftDay } from './dayMode.js';
import { isSettlementDay } from './format.js';
import { PRODUCER, readingOfMapping } from './readingKeys.js';
import { booksDirect, openNow } from './openNow.js';
import { isOpenRow, isPayoutKind, READING_ANSWERS, ReadingBook, readingLabelOf } from './readings.js';
import type { LiveEvent, ReadingAnswer, ReadingRow, RowState, Statement } from './readings.js';
import { readStoredTableMapping } from './tableMapping.js';
import { linesToBook } from './saleBooking.js';
import type { LineToBook } from './saleBooking.js';
import { readSource } from './template.js';
import { Abort, send } from './send.js';
import type { Sent } from './send.js';

const REASON_MAX = 500;
const LISTED = 200;

/** One sentence per refusal, for an agent or a person reading the answer. */
export const READING_REFUSALS: Readonly<Record<string, string>> = {
  person_decides: 'an agent proposes what a reading of a source is; a person decides it',
  reading_unknown: 'this source was never read this way: settlement_readings lists its readings',
  reading_which: 'more than one reading has these days: name in instead the ones that stop counting there',
  reading_days_held: 'a reading has events on the books on days it would no longer count for: choose other days; a row outside them is taken in by itself (answer_settlement_rows)',
  reading_unanswered: 'nobody has said yet what this reading is, so its rows are not answered one by one: state_settlement_reading first',
  reading_rows_unknown: 'these ids do not stand outside the books for this reading',
};

const refuse = (code: string, extra: Record<string, unknown> = {}): Err => err(code, { ...extra, reason: READING_REFUSALS[code] ?? code }) as Err;
const isErr = <T>(x: T | Err): x is Err => (x as { ok?: unknown }).ok === false;
const invalid = (field: string, reason: string): Err => err('invalid_input', { field, reason }) as Err;

export type Sum = {
  events: number;
  amountMinor: number;
};

const sumOf = (list: readonly { amountMinor: number | null }[]): Sum => ({ events: list.length, amountMinor: list.reduce((s, e) => s + (e.amountMinor ?? 0), 0) });

/** By MWST period, oldest first. */
export function byPeriod(ctx: WorkspaceContext, list: readonly { day: string; events: number; amountMinor: number }[]): (Sum & { period: string; from: string; to: string })[] {
  const out = new Map<string, Sum & { period: string; from: string; to: string }>();
  for (const d of [...list].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))) {
    const period = filingPeriodLabelOf(ctx, d.day);
    const p = out.get(period) ?? { period, from: d.day, to: d.day, events: 0, amountMinor: 0 };
    out.set(period, { ...p, to: d.day, events: p.events + d.events, amountMinor: p.amountMinor + d.amountMinor });
  }
  return [...out.values()];
}

type Input = Readonly<Record<string, unknown>>;

interface Common {
  system: string;
  processor: string;
  reading: string;
  reason: string | null;
}

function commonOf(ctx: WorkspaceContext, input: Input): Common | Err {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable as Err;
  if (typeof input['idempotencyKey'] !== 'string' || input['idempotencyKey'].length === 0) return invalid('idempotencyKey', 'a key of your own for this answer');
  const source = readSource(input);
  if (isErr(source)) return source;
  const { reading, reason } = input;
  if (typeof reading !== 'string' || !/^(producer|table:[0-9a-z-]{1,80})$/.test(reading)) return invalid('reading', 'a reading as settlement_readings names it');
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > REASON_MAX)) return invalid('reason', `why, in a line (at most ${REASON_MAX} characters)`);
  if (!knownReadingsOf(new ReadingBook(ctx, source.system, source.processor)).includes(reading)) return refuse('reading_unknown', { system: source.system, processor: source.processor, reading });
  return { system: source.system, processor: source.processor, reading, reason: typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null };
}

/** Every reading of the source: on the books, waiting, stated, the saved mapping's and a saved feed's. */
function knownReadingsOf(book: ReadingBook): string[] {
  const { ctx, system, processor } = book;
  const out = new Set<string>(book.statements().map((s) => s.reading));
  for (const [key, n] of book.held()) if (n > 0) out.add(key);
  const rows = ctx.store.db
    .prepare('SELECT DISTINCT reading FROM settlement_reading_row WHERE workspace_id = ? AND source_system = ? AND source_processor = ?')
    .all(ctx.workspaceId, system, processor) as { reading: string }[];
  for (const r of rows) out.add(r.reading);
  const saved = readStoredTableMapping(ctx, system, processor);
  if (saved !== null) out.add(readingOfMapping(saved.mapping));
  if (ctx.store.db.prepare('SELECT 1 FROM settlement_source WHERE workspace_id = ? AND source_system = ? AND source_processor = ?').get(ctx.workspaceId, system, processor) !== undefined) out.add(PRODUCER);
  return [...out].sort();
}

/** Days as the caller names them; `to` null is open. */
function daysOf(input: Input, required: boolean): { from: string | null; to: string | null } | Err {
  const from = input['from'] ?? null;
  const to = input['to'] ?? null;
  if (from === null ? required : !isSettlementDay(from)) return invalid('from', 'the first day (YYYY-MM-DD)');
  if (to !== null && !isSettlementDay(to)) return invalid('to', 'the last day (YYYY-MM-DD), or nothing for no end');
  if (from !== null && to !== null && (from as string) > (to as string)) return invalid('to', 'not before the first day');
  return { from: from as string | null, to: to as string | null };
}

// --- the two acts, inside the caller's transaction ----------------------------------------------------------------

export type StateSettlementReadingOk = {
  statementId: string;
  system: string;
  processor: string;
  reading: string;
  answer: ReadingAnswer;
  from: string | null;
  to: string | null;
  instead: string[];
  /** What of any source is free and not booked now: `book_settlement_sales` books it, a word said again does not. */
  toBook: LineToBook[];
} & Settled;

type Settled = {
  /** Events the word freed: they waited or stood outside, did not count before it and count now. */
  takenIn: Sum;
  /** What stands outside now, and what still waits, for this source. */
  outside: Sum;
  waiting: Sum;
} & Sent;

function rowFieldsOf(r: ReadingRow): Parameters<ReadingBook['writeRow']>[0] {
  return { reading: r.reading, mintedId: r.mintedId, kind: r.kind, day: r.day, amountMinor: r.amountMinor, netMinor: r.netMinor, vatMinor: r.vatMinor, documentNumber: r.documentNumber, payoutRef: r.payoutRef };
}

/** Rows into the books, through the import. */
function takeIn(book: ReadingBook, rows: readonly { row: ReadingRow; byHand: boolean }[], reason: string | null): { takenIn: Sum } & Sent {
  const { answer } = send(book.ctx, [], rows.map((r) => ({ system: book.system, processor: book.processor, ...r })), reason);
  book.forget();
  return { takenIn: sumOf(rows.map((r) => r.row)), ...answer };
}

/**
 * After a statement: every row stands where it belongs, and those the word freed go in: they did not count before it (`counted`)
 * and count now. One that counted already waits for `book_settlement_sales`, like all of them without `take`.
 */
function settle(book: ReadingBook, reason: string | null, take: boolean, counted: ReadonlySet<string>): Settled {
  const freed: ReadingRow[] = [];
  for (const r of book.rows(['waiting', 'outside', 'seen'])) {
    if (r.state === 'waiting' && r.byHand) continue;
    const counts = book.counts(r.reading, r.day);
    if (counts === false ? r.state === 'waiting' : r.state !== 'waiting') book.writeRow(rowFieldsOf(r), { state: counts === false ? 'outside' : 'waiting', eventId: null, eventJson: r.eventJson });
    if (counts === true && take && !counted.has(rowKey(r))) freed.push(r);
  }
  book.forget();
  const done = takeIn(book, freed.map((row) => ({ row, byHand: false })), reason);
  return { ...done, outside: sumOf(book.rows(['outside', 'seen'])), waiting: sumOf(book.rows(['waiting'])) };
}

/** `book` of an act: true (the default) books what the answer frees in the same act, false leaves it to `book_settlement_sales`. */
export function bookOf(input: Input): { book: boolean } | Err {
  const book = input['book'] ?? true;
  return typeof book === 'boolean' ? { book } : invalid('book', 'true (the default) or false');
}

const rowKey = (r: ReadingRow): string => JSON.stringify([r.reading, r.mintedId]);

/** The waiting rows that were answered and nobody has taken in: their day counts, or a person took them in by hand. With the payouts. */
const isAnswered = (book: ReadingBook, r: ReadingRow): boolean => r.state === 'waiting' && (r.byHand || book.counts(r.reading, r.day) === true);
const answeredRows = (book: ReadingBook): ReadingRow[] => book.rows(['waiting']).filter((r) => isAnswered(book, r));

/** Of them, number and sum without the payouts. */
export const statedRowsOf = (book: ReadingBook): Sum => sumOf(answeredRows(book).filter((r) => !isPayoutKind(r.kind)));

/** The same rows through the import: the second half of an act with `book: false`. `sent` counts the payouts too. */
export function takeInStated(ctx: WorkspaceContext, system: string, processor: string, reason: string | null): { sales: Sum } & Sent {
  const book = new ReadingBook(ctx, system, processor);
  const sales = statedRowsOf(book);
  const { takenIn: _takenIn, ...done } = takeIn(book, answeredRows(book).map((row) => ({ row, byHand: row.byHand })), reason);
  return { sales, ...done };
}

interface StatePrepared extends Common {
  answer: ReadingAnswer;
  /** False: the answer alone; `book_settlement_sales` books. */
  book: boolean;
  from: string | null;
  to: string | null;
  instead: string[];
}

function prepareState(ctx: WorkspaceContext, input: Input): StatePrepared | Err {
  const c = commonOf(ctx, input);
  if (isErr(c)) return c;
  const answer = input['answer'] as ReadingAnswer;
  if (!READING_ANSWERS.includes(answer)) return invalid('answer', `one of ${READING_ANSWERS.join(', ')}`);
  const book = bookOf(input);
  if (isErr(book)) return book;
  if (answer !== 'days') {
    if (['from', 'to', 'instead'].some((k) => input[k] !== undefined && input[k] !== null)) return invalid('answer', 'only days takes from, to and instead');
    return { ...c, answer, book: book.book, from: null, to: null, instead: [] };
  }
  const days = daysOf(input, true);
  if (isErr(days)) return days;
  const others = new ReadingBook(ctx, c.system, c.processor).othersOf(c.reading);
  const given = input['instead'];
  if (given !== undefined && given !== null && (!Array.isArray(given) || given.some((r) => typeof r !== 'string' || !others.includes(r)))) {
    return invalid('instead', `readings of this source that count today: ${others.join(', ') || 'there are none'}`);
  }
  if ((given === undefined || given === null) && others.length > 1) return refuse('reading_which', { system: c.system, processor: c.processor, readings: others });
  return { ...c, answer, book: book.book, ...days, instead: [...new Set((given as string[] | undefined | null) ?? others)].sort() };
}

function doState(ctx: WorkspaceContext, p: StatePrepared): StateSettlementReadingOk {
  const book = new ReadingBook(ctx, p.system, p.processor);
  const base = book.isBase(p.reading);
  const counted = new Set(answeredRows(book).map(rowKey));
  const id = ctx.ids.next('stlstm');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO settlement_source_statement (id, workspace_id, source_system, source_processor, topic, reading, answer, from_day, to_day, instead_json, base, reason, actor, at)
       VALUES (?, ?, ?, ?, 'reading', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, p.system, p.processor, p.reading, p.answer, p.from, p.to, JSON.stringify(p.instead), base ? 1 : 0, p.reason, ctx.actor, now);
  ctx.audit.record({ entityKind: 'settlement_source_statement', entityId: id, action: 'create', actor: ctx.actor, at: now });
  book.forget();
  const clash = new Map<string, { day: string; events: number; amountMinor: number }[]>();
  for (const d of book.heldDays(true)) if (book.counts(d.reading, d.day) !== true) clash.set(d.reading, [...(clash.get(d.reading) ?? []), d]);
  if (clash.size > 0) {
    throw new Abort(refuse('reading_days_held', { system: p.system, processor: p.processor, held: [...clash].map(([reading, list]) => ({ reading, periods: byPeriod(ctx, list) })) }));
  }
  const { answer, from, to, instead } = p;
  const done = settle(book, p.reason, p.book && p.answer !== 'withdraw', counted);
  return { statementId: id, system: p.system, processor: p.processor, reading: p.reading, answer, from, to, instead, ...done, toBook: linesToBook(ctx) };
}

export type AnswerSettlementRowsOk = {
  system: string;
  processor: string;
  reading: string;
  answer: 'take_in' | 'seen';
  rows: Sum;
  /** What of any source is free and not booked now: `book_settlement_sales` books it, a word said again does not. */
  toBook: LineToBook[];
} & Sent;

interface RowsPrepared extends Common {
  answer: 'take_in' | 'seen';
  ids: string[] | null;
  /** False: the answer alone; `book_settlement_sales` books. */
  book: boolean;
}

function prepareRows(ctx: WorkspaceContext, input: Input): RowsPrepared | Err {
  const c = commonOf(ctx, input);
  if (isErr(c)) return c;
  const { answer, ids } = input;
  if (answer !== 'take_in' && answer !== 'seen') return invalid('answer', 'take_in or seen');
  if (ids === undefined || ids === null ? answer === 'take_in' : !Array.isArray(ids) || ids.length === 0 || ids.length > 5000 || ids.some((i) => typeof i !== 'string')) {
    return invalid('ids', 'the ids of the rows, as the reading gives them (1 to 5000); only seen may leave them out, for the whole list');
  }
  const book = bookOf(input);
  if (isErr(book)) return book;
  return { ...c, answer, ids: (ids as string[] | undefined) ?? null, book: book.book };
}

const NOTHING_SENT: Sent = { sent: 0, booked: 0, withPayout: 0, refused: [] };

function doRows(ctx: WorkspaceContext, p: RowsPrepared): AnswerSettlementRowsOk {
  const { system, processor, reading, answer } = p;
  const book = new ReadingBook(ctx, system, processor);
  // A row taken in by hand and not booked yet is put back, or booked, by this act too. So is one its statement counts: named, it goes in.
  const isCounted = (r: ReadingRow): boolean => r.state === 'waiting' && !r.byHand && book.counts(r.reading, r.day) === true;
  const mayTake = (r: ReadingRow): boolean => r.state !== 'waiting' || (p.ids !== null && (r.byHand || (answer === 'take_in' && isCounted(r))));
  const outside = new Map(book.rows(['outside', 'seen', 'waiting'], reading).flatMap((r) => (mayTake(r) ? [[r.mintedId, r]] : [])));
  // A sale taken in brings its fee along: alone it would leave the fee on the clearing account.
  const wanted = p.ids === null ? null : new Set(p.ids.flatMap((id) => (answer === 'take_in' ? [id, `${id}:fee`] : [id])));
  if (p.ids !== null) {
    // Taken in before and refused by the books (the month was locked): no error, and nothing to do here. `toBook` names it.
    const direct = booksDirect(ctx);
    const refusedBefore = answer === 'take_in' ? new Set(openNow(ctx, [p]).filter((e) => e.state === 'refused' || (e.state === 'free' && direct)).map((e) => e.eventId)) : new Set<string>();
    const taken = new Set(refusedBefore.size === 0 ? [] : book.rows(['taken_in'], reading).flatMap((r) => (refusedBefore.has(r.eventId ?? '') ? [r.mintedId] : [])));
    const unknown = p.ids.filter((id) => !outside.has(id) && !taken.has(id));
    const waits = unknown.some((id) => book.rowOf(reading, id)?.state === 'waiting');
    if (unknown.length > 0) throw new Abort(refuse(waits ? 'reading_unanswered' : 'reading_rows_unknown', { system, processor, reading, ids: unknown.slice(0, 50) }));
  }
  const rows = [...outside.values()].filter((r) => (wanted === null || wanted.has(r.mintedId)) && (answer === 'take_in' || r.state !== 'seen'));
  if (answer === 'take_in' && !p.book) {
    for (const r of rows) if (r.state !== 'waiting') book.writeRow(rowFieldsOf(r), { state: 'waiting', eventId: null, eventJson: r.eventJson, byHand: true, reason: p.reason });
    return { system, processor, reading, answer, rows: sumOf(rows), ...NOTHING_SENT, toBook: linesToBook(ctx) };
  }
  if (answer === 'take_in') {
    const { takenIn, ...done } = takeIn(book, rows.map((row) => ({ row, byHand: !isCounted(row) })), p.reason);
    return { system, processor, reading, answer, rows: takenIn, ...done, toBook: linesToBook(ctx) };
  }
  for (const r of rows) book.writeRow(rowFieldsOf(r), { state: 'seen', eventId: null, eventJson: r.eventJson, reason: p.reason });
  return { system, processor, reading, answer, rows: sumOf(rows), ...NOTHING_SENT, toBook: linesToBook(ctx) };
}

// --- the verbs ------------------------------------------------------------------------------------------------------

type Verb = 'state_settlement_reading' | 'answer_settlement_rows' | 'state_settlement_numbers' | 'state_settlement_pair' | 'answer_settlement_sale' | 'book_settlement_sales';

export function act<P, T extends OkFields>(ctx: WorkspaceContext, verb: Verb, input: Input, prepare: (ctx: WorkspaceContext, input: Input) => P | Err, run: (ctx: WorkspaceContext, p: P) => T): Ok<T> | Err {
  // A replay answers before the state is read: the reading may be gone by its own answer.
  const source = readSource(input);
  const scopedKey = isErr(source) || typeof input['idempotencyKey'] !== 'string' ? null : JSON.stringify([verb, source.system, source.processor, input['idempotencyKey']]);
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable as Err;
  if (scopedKey !== null) {
    const replay = ctx.store.recallIdempotent<Result<T>>(ctx.workspaceId, scopedKey, verb);
    // Whoever answered first may have been allowed to read more about a customer.
    if (replay !== undefined) return refundAnswerForReader(ctx, replay as Result) as Ok<T> | Err;
  }
  const p = prepare(ctx, input);
  if (isErr(p)) return p;
  if (isGovernedSeat(ctx.store, ctx.actor) && !decisionReplayCovers(ctx, verb, input as Record<string, unknown>)) return refuse('person_decides');
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey as string, verb, () => ok<T>(run(ctx, p)));
  } catch (x) {
    if (x instanceof Abort) return x.refusal;
    throw x;
  }
}

/** Tries an act and takes everything back: its answer, or its refusal. */
export function attempt<P, T>(ctx: WorkspaceContext, p: P | Err, run: (ctx: WorkspaceContext, p: P) => T): T | Err {
  if (isErr(p)) return p;
  let answer: T | Err | undefined;
  class Done extends Error {}
  try {
    ctx.store.discardingChanges(() =>
      ctx.store.tx(() => {
        try {
          answer = run(ctx, p as P);
        } catch (x) {
          if (!(x instanceof Abort)) throw x;
          answer = x.refusal;
        }
        throw new Done();
      }),
    );
  } catch (x) {
    if (!(x instanceof Done)) throw x;
  }
  return answer as T | Err;
}

/** `state_settlement_reading` (module header). */
export function stateSettlementReading(ctx: WorkspaceContext, input: Input): Result<StateSettlementReadingOk> {
  return act(ctx, 'state_settlement_reading', input, prepareState, doState);
}
/** `answer_settlement_rows` (module header). */
export function answerSettlementRows(ctx: WorkspaceContext, input: Input): Result<AnswerSettlementRowsOk> {
  return act(ctx, 'answer_settlement_rows', input, prepareRows, doRows);
}

/** D158: what the act would refuse, nothing written, before a governed seat's call becomes a Vorschlag. */
const refusalOf = <P, T>(ctx: WorkspaceContext, p: P | Err, run: (ctx: WorkspaceContext, p: P) => T): Result | undefined => {
  const tried = attempt(ctx, p, run);
  return isErr(tried) ? tried : undefined;
};
export const prevalidateStateSettlementReading = (ctx: WorkspaceContext, input: Input): Result | undefined => refusalOf(ctx, prepareState(ctx, input), doState);
export const prevalidateAnswerSettlementRows = (ctx: WorkspaceContext, input: Input): Result | undefined => refusalOf(ctx, prepareRows(ctx, input), doRows);

// --- the read -------------------------------------------------------------------------------------------------------

export type SettlementReadingView = {
  reading: string;
  door: 'producer' | 'table';
  /** For a table: the columns its ids come from (null when no saved mapping says so any more). */
  idColumns: string[] | null;
  onBooks: Sum & { from: string | null; to: string | null };
  waiting: Sum & { from: string | null; to: string | null };
  /** By month, `unseen`: how many nobody has looked at. */
  outside: Sum & { unseen: number; months: (Sum & { month: string; unseen: number })[] };
  /** By month, without the payouts: what is on the books or on its way there, and of it what is answered and not booked. */
  counted: (Sum & { month: string; toBook: Sum })[];
  /** What it is today, or null when nobody has said so. */
  statement: Omit<Statement, 'seq' | 'reading' | 'base'> | null;
  /** On the first two days of its days: an event with the kind and amount of one of the two days before, from the other reading. A remark, never a decision. */
  sameAmountBefore: { eventId: string; day: string; amountMinor: number; heldEventId: string; heldDay: string }[];
};

export type SettlementSourceReadings = {
  system: string;
  processor: string;
  readings: SettlementReadingView[];
  /** The readings nobody has said anything about while they wait. */
  asks: string[];
  /** Rows a statement counts that are not taken in yet (`book: false`): `book_settlement_sales` does. Without the payouts. */
  toBook: Sum;
  /** For a source that asks: every day two readings show, with number and sum of each side. Facts: they decide nothing. */
  sharedDays: { day: string; sides: (Sum & { reading: string })[] }[];
  history: Omit<Statement, 'seq' | 'base'>[];
};

export type SettlementReadingRowView = Pick<ReadingRow, 'kind' | 'day' | 'amountMinor' | 'netMinor' | 'vatMinor' | 'documentNumber' | 'byHand'> & { id: string; state: RowState };

export type SettlementReadingsOk = {
  sources: SettlementSourceReadings[];
  /** The rows of one reading, when `reading` is given: what waits or stands outside, oldest first. */
  rows: { total: number; list: SettlementReadingRowView[] } | null;
  /** The act named in `preview`, tried and taken back: its answer, or its refusal. */
  preview: Record<string, unknown> | null;
  /** `settlement.book_with_bank_line` is not `transfer_only`: what counts is booked with its payout, not before. */
  withPayout: boolean;
};

const span = (days: readonly string[]): { from: string | null; to: string | null } => ({ from: days[0] ?? null, to: days[days.length - 1] ?? null });

function sourceView(book: ReadingBook): SettlementSourceReadings {
  const { ctx, system, processor } = book;
  const held = book.heldDays(false);
  const open = book.rows(['waiting', 'outside', 'seen']);
  const answered = new Set(open.filter((r) => isAnswered(book, r)));
  const asks = [...new Set(open.filter((r) => r.state === 'waiting' && !answered.has(r)).map((r) => r.reading))].sort();
  const readings = knownReadingsOf(book).map((reading): SettlementReadingView => {
    const mine = held.filter((d) => d.reading === reading);
    const rows = open.filter((r) => r.reading === reading);
    const waiting = rows.filter((r) => r.state === 'waiting');
    const outside = rows.filter((r) => r.state !== 'waiting');
    const months = [...new Set(outside.map((r) => r.day.slice(0, 7)))].map((month) => {
      const list = outside.filter((r) => r.day.startsWith(month));
      return { month, ...sumOf(list), unseen: list.filter((r) => r.state === 'outside').length };
    });
    const s = book.standing().get(reading);
    return {
      reading,
      ...readingLabelOf(ctx, system, processor, reading),
      onBooks: { events: mine.reduce((n, d) => n + d.events, 0), amountMinor: mine.reduce((n, d) => n + d.amountMinor, 0), ...span(mine.map((d) => d.day).sort()) },
      waiting: { ...sumOf(waiting), ...span(waiting.map((r) => r.day)) },
      outside: { ...sumOf(outside), unseen: outside.filter((r) => r.state === 'outside').length, months },
      counted: countedOf(mine, rows.filter((r) => answered.has(r) && !isPayoutKind(r.kind))),
      statement: s === undefined ? null : { id: s.id, answer: s.answer, from: s.from, to: s.to, instead: s.instead, reason: s.reason, actor: s.actor, at: s.at },
      sameAmountBefore: s?.answer === 'days' ? sameAmountBefore(book, s) : [],
    };
  });
  const byDay = new Map<string, Map<string, Sum>>();
  if (asks.length > 0) {
    const add = (day: string, reading: string, n: Sum): void => {
      const sides = byDay.get(day) ?? new Map<string, Sum>();
      const was = sides.get(reading) ?? { events: 0, amountMinor: 0 };
      sides.set(reading, { events: was.events + n.events, amountMinor: was.amountMinor + n.amountMinor });
      byDay.set(day, sides);
    };
    for (const d of held) add(d.day, d.reading, d);
    for (const r of open) if (!isPayoutKind(r.kind)) add(r.day, r.reading, { events: 1, amountMinor: r.amountMinor });
  }
  const sharedDays = [...byDay]
    .filter(([, sides]) => sides.size > 1)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .slice(0, 400)
    .map(([day, sides]) => ({ day, sides: [...sides].sort(([a], [b]) => (a < b ? -1 : 1)).map(([reading, n]) => ({ reading, ...n })) }));
  return { system, processor, readings, asks, toBook: statedRowsOf(book), sharedDays, history: book.statements().map(({ seq: _seq, base: _base, ...s }) => s) };
}

function countedOf(held: readonly { day: string; events: number; amountMinor: number }[], toBook: readonly ReadingRow[]): SettlementReadingView['counted'] {
  const months = new Map<string, SettlementReadingView['counted'][number]>();
  const add = (day: string, events: number, amountMinor: number, open: boolean): void => {
    const month = day.slice(0, 7);
    const m = months.get(month) ?? { month, events: 0, amountMinor: 0, toBook: { events: 0, amountMinor: 0 } };
    months.set(month, m);
    for (const to of open ? [m, m.toBook] : [m]) {
      to.events += events;
      to.amountMinor += amountMinor;
    }
  };
  for (const d of held) add(d.day, d.events, d.amountMinor, false);
  for (const r of toBook) add(r.day, 1, r.amountMinor, true);
  return [...months.values()].sort((a, b) => (a.month < b.month ? -1 : 1));
}

function sameAmountBefore(book: ReadingBook, s: Statement): SettlementReadingView['sameAmountBefore'] {
  const from = s.from as string;
  const near = book.liveEvents('WHERE day >= ? AND day <= ?', [shiftDay(from, -2), shiftDay(from, 1)]).filter((e) => !isPayoutKind(e.kind) && !e.eventId.endsWith(':fee'));
  const before = near.filter((e) => e.day < from && s.instead.includes(e.reading));
  return near
    .filter((e) => e.day >= from && e.reading === s.reading)
    .flatMap((e) => {
      const same = before.find((b: LiveEvent) => b.kind === e.kind && b.amountMinor === e.amountMinor);
      return same === undefined ? [] : [{ eventId: e.eventId, day: e.day, amountMinor: e.amountMinor, heldEventId: same.eventId, heldDay: same.day }];
    });
}

const PREVIEWS: Readonly<Record<string, (ctx: WorkspaceContext, input: Input) => unknown>> = {
  state_settlement_reading: (ctx, input) => attempt(ctx, prepareState(ctx, input), doState),
  answer_settlement_rows: (ctx, input) => attempt(ctx, prepareRows(ctx, input), doRows),
};

/** `settlement_readings` (module header). Needs `read_books`; a preview needs what its act needs. */
export function settlementReadings(ctx: WorkspaceContext, input: Input): Result<SettlementReadingsOk> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  let sources: { system: string; processor: string }[];
  if (input['system'] !== undefined || input['processor'] !== undefined) {
    const named = readSource(input);
    if (isErr(named)) return named;
    sources = [named];
  } else {
    sources = ctx.store.db
      .prepare(
        `SELECT source_system AS system, source_processor AS processor FROM settlement_reading_row WHERE workspace_id = ?
         UNION SELECT source_system, source_processor FROM settlement_source_statement WHERE workspace_id = ? AND topic = 'reading' ORDER BY 1, 2`,
      )
      .all(ctx.workspaceId, ctx.workspaceId) as { system: string; processor: string }[];
  }
  const only = sources.length === 1 ? sources[0] : undefined;
  const { reading, state, offset, preview } = input;
  let rows: SettlementReadingsOk['rows'] = null;
  if (reading !== undefined) {
    if (only === undefined || typeof reading !== 'string') return invalid('reading', 'a reading of the source named in system and processor');
    if (state !== undefined && !(['waiting', 'outside', 'seen'] as unknown[]).includes(state)) return invalid('state', 'waiting, outside or seen');
    if (offset !== undefined && (!Number.isSafeInteger(offset) || (offset as number) < 0)) return invalid('offset', 'a whole number from 0');
    const all = new ReadingBook(ctx, only.system, only.processor).rows(state === undefined ? ['waiting', 'outside', 'seen'] : [state as RowState], reading).filter((r) => isOpenRow(r.state));
    const at = (offset as number | undefined) ?? 0;
    rows = {
      total: all.length,
      list: all.slice(at, at + LISTED).map(({ mintedId, state: st, kind, day, amountMinor, netMinor, vatMinor, documentNumber, byHand }) => ({ id: mintedId, state: st, kind, day, amountMinor, netMinor, vatMinor, documentNumber, byHand })),
    };
  }
  let tried: Record<string, unknown> | null = null;
  if (preview !== undefined && preview !== null) {
    const p = preview as Record<string, unknown>;
    const run = typeof preview === 'object' ? PREVIEWS[String(p['act'])] : undefined;
    if (run === undefined || only === undefined) return invalid('preview', `{ act: one of ${Object.keys(PREVIEWS).join(', ')}, and its fields }, for the source named in system and processor`);
    tried = run(ctx, { idempotencyKey: 'preview', ...p, system: only.system, processor: only.processor }) as Record<string, unknown>;
  }
  return ok<SettlementReadingsOk>({ sources: sources.map((s) => sourceView(new ReadingBook(ctx, s.system, s.processor))), rows, preview: tried, withPayout: getSetting<string>(ctx, 'settlement.book_with_bank_line') !== 'transfer_only' });
}
