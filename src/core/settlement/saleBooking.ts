/**
 * `book_settlement_sales` (A43 §2d): what a person answered and nobody booked yet, booked. The answers of §2a to §2c book in
 * their own act unless they are given with `book: false`; then this is the second step. It is also the one way for a sale that
 * something else freed (the order it pays came with the other source's file) and for what a locked month refused: a word said
 * again books neither, and names both in its `toBook` (`linesToBook`).
 *
 *  - `what: rows`: the rows of a second reading its statement counts (§2a). They go through the import.
 *  - `what: sales`: the source's sales and refunds that wait for nothing any more and are its turnover or payments of another
 *    source's sales, or only those named in `eventIds`.
 *  - `what: invoices`: those that pay an invoice of TILL. They are apart, because they are no part of what a pair of sources
 *    shows and a person sees them as payments.
 *  - `what: fees`: the fees, and whatever else is no sale and no payout, that the books refused (a locked month). Nobody has to
 *    answer them, so they are apart too: a click on sales never books an amount it did not show.
 *
 * `expect` is what the caller saw, number and sum: something else is refused (`sales_changed`), so a click books what stood
 * beside it. Under `settlement.book_with_bank_line` = `breakdown` or `members_via_clearing` a sale is booked with its payout:
 * rows are taken in by this act and booked there, and only the payment of an invoice is booked here.
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err, Result } from '../result.js';
import { booksDirect, isSale, openNow } from './openNow.js';
import type { OpenEvent } from './openNow.js';
import { act, statedRowsOf, takeInStated } from './readingAnswer.js';
import type { Sum } from './readingAnswer.js';
import { sourceOf } from './saleAnswer.js';
import type { Source } from './saleAnswer.js';
import { ReadingBook } from './readings.js';
import { SourcePairs } from './salePair.js';
import { Abort, send } from './send.js';
import type { Sent } from './send.js';

const IDS_MAX = 10_000;

type Input = Readonly<Record<string, unknown>>;

/** `rows` of a second reading, `sales` (turnover, or payments of another source's sales), `invoices` (sales that pay an invoice), `fees` (what else the books refused). */
export type BookedWhat = 'rows' | 'sales' | 'invoices' | 'fees';

export type BookSettlementSalesOk = {
  system: string;
  processor: string;
  what: BookedWhat;
  /** What the caller expected: the events, for `rows` without the payouts of a reading. */
  sales: Sum;
} & Sent;

interface BookPrepared extends Source {
  what: BookedWhat;
  ids: ReadonlySet<string> | null;
  expect: Sum;
}

const invalid = (field: string, reason: string): Err => err('invalid_input', { field, reason }) as Err;
const isErr = (x: unknown): x is Err => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false;
const sum = (list: readonly { amountMinor: number }[]): Sum => ({ events: list.length, amountMinor: list.reduce((n, e) => n + e.amountMinor, 0) });

/** Is an open event one of what the step books as `what`? Where payouts book their members, only a payment and what the books refuse stand by themselves. */
function isOf(e: OpenEvent, what: Exclude<BookedWhat, 'rows'>, direct: boolean): boolean {
  if (what === 'invoices') return e.state === 'pays';
  return (e.state === 'refused' || (e.state === 'free' && direct)) && isSale(e) === (what === 'sales');
}

export type SalesLine = { system: string; processor: string; what: Exclude<BookedWhat, 'rows'> } & Sum;
/** One line of what is free and not booked: what `book_settlement_sales` takes as `what` and `expect`. */
export type LineToBook = { system: string; processor: string; what: BookedWhat } & Sum;

/** The sales, the payments of invoices and the rest of one source, each with number and sum; nothing for what is empty. `open`: `openNow` of the source, or of more. */
export function salesLinesOf(ctx: WorkspaceContext, { system, processor }: { system: string; processor: string }, open: readonly OpenEvent[]): SalesLine[] {
  const direct = booksDirect(ctx);
  const mine = open.filter((e) => e.system === system && e.processor === processor);
  return (['sales', 'invoices', 'fees'] as const).flatMap((what) => {
    const free = mine.filter((e) => isOf(e, what, direct));
    return free.length === 0 ? [] : [{ system, processor, what, ...sum(free) }];
  });
}

/**
 * What every word says stands open afterwards, of EVERY source: a word on one may free what another shows. Read after the act.
 * The rows of a second reading are those its statement counts and nobody has taken in.
 */
export function linesToBook(ctx: WorkspaceContext, pairs = new SourcePairs(ctx), open: readonly OpenEvent[] = openNow(ctx, null, pairs)): LineToBook[] {
  return [...pairs.sources().values()].flatMap((s) => {
    const rows = statedRowsOf(new ReadingBook(ctx, s.system, s.processor));
    return [...(rows.events === 0 ? [] : [{ system: s.system, processor: s.processor, what: 'rows' as const, ...rows }]), ...salesLinesOf(ctx, s, open)];
  });
}

function prepareBook(_ctx: WorkspaceContext, input: Input): BookPrepared | Err {
  const s = sourceOf(input);
  if (isErr(s)) return s;
  const { what, eventIds, expect } = input;
  if (what !== 'rows' && what !== 'sales' && what !== 'invoices' && what !== 'fees') return invalid('what', 'rows (of a second reading), sales, invoices (sales that pay an invoice), or fees (what else a locked month refused)');
  if (eventIds !== undefined && eventIds !== null && (what === 'rows' || !Array.isArray(eventIds) || eventIds.length === 0 || eventIds.length > IDS_MAX || eventIds.some((x) => typeof x !== 'string')))
    return invalid('eventIds', `not for rows: 1 to ${IDS_MAX} event ids`);
  const seen = expect as { events?: unknown; amountMinor?: unknown } | null | undefined;
  if (typeof seen !== 'object' || seen === null || !Number.isSafeInteger(seen.events) || !Number.isSafeInteger(seen.amountMinor)) return invalid('expect', 'what you saw: { events, amountMinor }');
  return { ...s, what, ids: Array.isArray(eventIds) ? new Set(eventIds as string[]) : null, expect: { events: seen.events as number, amountMinor: seen.amountMinor as number } };
}

function doBook(ctx: WorkspaceContext, p: BookPrepared): BookSettlementSalesOk {
  const at = { system: p.system, processor: p.processor, what: p.what };
  const agree = (now: Sum): void => {
    if (now.events !== p.expect.events || now.amountMinor !== p.expect.amountMinor)
      throw new Abort(err('sales_changed', { ...at, now, reason: 'something changed since you looked: this is what would be booked now, so look again' }) as Err);
  };
  if (p.what === 'rows') {
    const done = takeInStated(ctx, p.system, p.processor, p.reason);
    agree(done.sales);
    return { ...at, ...done };
  }
  const what = p.what;
  const direct = booksDirect(ctx);
  const sales = openNow(ctx, [p]).filter((e) => isOf(e, what, direct) && (p.ids === null || p.ids.has(e.eventId)));
  agree(sum(sales));
  return { ...at, sales: sum(sales), ...send(ctx, sales, [], p.reason).answer };
}

export function bookSettlementSales(ctx: WorkspaceContext, input: Input): Result<BookSettlementSalesOk> {
  return act(ctx, 'book_settlement_sales', input, prepareBook, doBook);
}

/** The validation alone, for the seam that drafts an agent's call. */
export function prevalidateBookSettlementSales(ctx: WorkspaceContext, input: Input): Result | undefined {
  const p = prepareBook(ctx, input);
  return isErr(p) ? p : undefined;
}

