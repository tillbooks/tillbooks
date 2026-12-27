/**
 * What two sources of one company leave for the check before filing (A43 §2c), read from the books as they stand; nothing here
 * is stored:
 *
 *  - `waits`: sales nobody has said it of: a payment of the other source, or a sale of its own.
 *  - `unstated`: two sources with turnover on the books, one of them in the period, and nobody said what they show of each other.
 *    Only a statement ends it: words on single sales say nothing about the sales nobody spoke of.
 *  - `booked_beside`, `booked_unplaced`, `own_as_payment`, `payment_unplaced`, `payment_elsewhere`: booked otherwise than today's
 *    answers say, by the one table in `saleJudge.ts`. Nothing moves a booking.
 *  - `no_sale`, `no_refund`: payments for the other source, or money given back, that the other source has not booked
 *    (`soldThere.ts`). Not for a sale a person called a payment after it was booked as one.
 *
 * WHAT IS BOOKED is judged from the bookings that stand through the period (`bookings.ts`) and from today's answers. The
 * template, the setting and the way an import would take it today say nothing about an entry that stands. A sale is named once;
 * one that is about an invoice of the company is named by `saleFindings.ts`.
 *
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import type { SaleBooking } from './bookings.js';
import { latestFigures } from './restated.js';
import { InvoiceQuestions } from './saleInvoice.js';
import { openSalesNow } from './openNow.js';
import { judgeSale, sourcesWithSales } from './saleJudge.js';
import type { BookedName } from './saleJudge.js';
import { SourcePairs } from './salePair.js';
import { SoldThere } from './soldThere.js';
import type { NotThere } from './soldThere.js';
import type { SourceName } from './salePair.js';

const LISTED = 500;

export interface PairFinding extends SourceName {
  what: 'waits' | 'unstated' | NotThere | Exclude<BookedName, 'payment_numbered'>;
  /** The other source, or the others while a sale waits for one of several. */
  others: SourceName[];
  from: string;
  to: string;
  events: number;
  amountMinor: number;
  vatMinor: number;
  /** The first of them (at most 500, as many as one answer takes); none for `unstated`. */
  list: { eventId: string; day: string; amountMinor: number }[];
}

export interface PairSale {
  eventId: string;
  day: string;
  /** The figures it was booked from; for one not booked yet the last stated ones. */
  amountMinor: number;
  vatMinor: number;
  /** `payment`: booked, or to be booked, as a payment of another source. `own` (asked for with `all`): turnover, booked or to be booked. */
  is: 'waits' | 'payment' | 'own';
  /** Booked otherwise than today's answers say (`saleJudge.ts`); null: rightly, or named by the invoice it carries. */
  name: PairFinding['what'] | null;
  kind: string;
  booked: boolean;
  /** What somebody said of this one sale. */
  said: 'own' | 'payment_of' | null;
  /** Somebody called it a payment after it was booked as one: that word knew what is on the books (`settledBy`). */
  settled: boolean;
  /** The source it is a payment of; for a name, the sources concerned. */
  others: SourceName[];
}

const saidOne = (q: InvoiceQuestions, eventId: string): PairSale['said'] => {
  const said = q.saidOf(eventId)?.answer;
  return said === 'own' || said === 'payment_of' ? said : null;
};

/**
 * Was `payment_of` said of a booking that stood already? The word that booked it was said when nobody could see yet whether the
 * other source books the sale, so it ends no name; the same word said again does. Both of one moment: `answer` is the one that booked.
 */
const settledBy = (q: InvoiceQuestions, b: SaleBooking): boolean => {
  const said = q.saidOf(b.eventId);
  return said?.answer === 'payment_of' && (said.at > b.bookedAt || (said.at === b.bookedAt && b.word !== 'answer'));
};

/**
 * The sales and refunds of one source in a range of days that concern another source, or `all` of them but those that pay an
 * invoice. With `through` a booking counts when it stood through that day, else when it stands today, and a sale from before
 * the range is there too when its booking came to stand in it (`enteredIn`).
 */
export function pairSalesOf(ctx: WorkspaceContext, pairs: SourcePairs, source: SourceName, from: string, to: string, all = false, through?: string): PairSale[] {
  const { system, processor } = source;
  const q = new InvoiceQuestions(ctx, system, processor);
  const open = new Set(openSalesNow(ctx, source, pairs).map((e) => e.eventId));
  const standing = pairs.bookings.standing(source, through);
  const entered = through === undefined ? new Set<string>() : pairs.bookings.enteredIn(source, from, through);
  const rows = ctx.store.db
    .prepare(
      `SELECT f.event_id AS eventId, f.kind, f.day, f.amount_minor AS amountMinor, f.net_minor AS netMinor, f.vat_minor AS vatMinor FROM settlement_feed_event f
        WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.kind IN ('sale', 'refund') AND f.day >= ? AND f.day <= ?
        ORDER BY f.day, f.rowid`,
    )
    .all(ctx.workspaceId, system, processor, entered.size > 0 ? '0000-01-01' : from, to) as { eventId: string; kind: string; day: string; amountMinor: number; netMinor: number; vatMinor: number | null }[];
  return rows.flatMap((row): PairSale[] => {
    if (row.day < from && !entered.has(row.eventId)) return [];
    const e = latestFigures(ctx, system, processor, row);
    const sale = { eventId: row.eventId, kind: row.kind, day: row.day, amountMinor: e.amountMinor, vatMinor: e.vatMinor ?? 0, booked: false, name: null, said: saidOne(q, row.eventId), settled: false };
    const bookings = (standing.get(row.eventId) ?? []).filter((b) => b.as === 'turnover' || b.as === 'payment_of');
    const judged = judgeSale(pairs, q, { ...row, amountMinor: e.amountMinor }, bookings);
    if (judged !== null) {
      const { booking: b, cell } = judged;
      const name = cell.name === null || cell.about === 'invoice' ? null : (cell.name as PairFinding['what']);
      const is = b.as === 'turnover' ? 'own' : 'payment';
      if (is === 'own' && name === null && !all) return [];
      const others = cell.name !== null && cell.about === 'pair' ? cell.others : is === 'payment' ? [b.of as SourceName] : [];
      return [{ ...sale, is, name, others, booked: true, settled: is === 'payment' && settledBy(q, b), amountMinor: b.amountMinor ?? e.amountMinor, vatMinor: b.vatMinor ?? sale.vatMinor }];
    }
    // On the books as neither of the two: the payment of an invoice, or on a balance account.
    if (standing.has(row.eventId)) return [];
    if (!open.has(row.eventId)) return [];
    const route = pairs.route(q, e);
    if (route.to === 'payment') return [{ ...sale, is: 'payment', others: [route.of] }];
    if (route.to === 'waits') return [{ ...sale, is: 'waits', others: route.others }];
    return all && route.to === 'own' ? [{ ...sale, is: 'own', others: [] }] : [];
  });
}

export function pairFindingsOf(ctx: WorkspaceContext, periodStart: string, periodEnd: string): { findings: PairFinding[]; waiting: (system: string, processor: string, eventId: string) => boolean } {
  const pairs = new SourcePairs(ctx);
  const found = new Map<string, PairFinding>();
  const waiting = new Set<string>();
  const add = (what: PairFinding['what'], source: SourceName, e: PairSale, month = ''): void => {
    const key = JSON.stringify([source.system, source.processor, what, e.others, month]);
    const f = found.get(key) ?? { system: source.system, processor: source.processor, what, others: e.others, from: e.day, to: e.day, events: 0, amountMinor: 0, vatMinor: 0, list: [] };
    f.to = e.day;
    f.events += 1;
    f.amountMinor += e.amountMinor;
    f.vatMinor += e.vatMinor;
    if (f.list.length < LISTED) f.list.push({ eventId: e.eventId, day: e.day, amountMinor: e.amountMinor });
    found.set(key, f);
  };
  const there = new SoldThere(ctx, pairs, periodEnd);
  const sources = sourcesWithSales(ctx);
  /** The turnover of each source in the period. */
  const open = new Map<string, PairSale[]>();
  const keyOf = (s: SourceName): string => JSON.stringify([s.system, s.processor]);
  for (const source of sources) {
    const list = pairSalesOf(ctx, pairs, source, periodStart, periodEnd, true, periodEnd);
    open.set(keyOf(source), list.filter((e) => e.booked && e.is === 'own'));
    for (const e of list) {
      if (e.is === 'waits') waiting.add(JSON.stringify([source.system, source.processor, e.eventId]));
      const what = e.is === 'waits' ? 'waits' : e.name;
      if (what !== null) add(what, source, e);
      else if (e.is === 'payment' && !e.settled) {
        const missing = there.missing(source, e.others[0] as SourceName, e);
        if (missing !== null) add(missing, source, e, e.day.slice(0, 7));
      }
    }
  }
  // A pair is open while both have turnover on the books up to the end of the period, and it is named in every period in which one
  // of the two has some. Only its statement ends that: not the template, not the setting, and not a word on single sales, which
  // leaves the others as open as they were.
  const sold = new Map<string, boolean>();
  const hasTurnover = (s: SourceName): boolean => {
    const known = sold.get(keyOf(s)) ?? pairSalesOf(ctx, pairs, s, '0000-01-01', periodEnd, true, periodEnd).some((e) => e.booked && e.is === 'own');
    sold.set(keyOf(s), known);
    return known;
  };
  sources.forEach((first, i) => {
    for (const second of sources.slice(i + 1)) {
      if (pairs.statementOf(first, second) !== null) continue;
      const [theirs, mine] = [open.get(keyOf(first)) as PairSale[], open.get(keyOf(second)) as PairSale[]];
      if ((mine.length === 0 && theirs.length === 0) || !hasTurnover(first) || !hasTurnover(second)) continue;
      const [source, other, list] = mine.length > 0 ? [second, first, mine] : [first, second, theirs];
      const sum = (of: (e: PairSale) => number): number => list.reduce((n, e) => n + of(e), 0);
      found.set(JSON.stringify(['unstated', keyOf(first), keyOf(second)]), {
        ...source, what: 'unstated', others: [other],
        from: list[0]!.day, to: list[list.length - 1]!.day, events: list.length, amountMinor: sum((e) => e.amountMinor), vatMinor: sum((e) => e.vatMinor), list: [],
      });
    }
  });
  return { findings: [...found.values()], waiting: (system, processor, eventId) => waiting.has(JSON.stringify([system, processor, eventId])) };
}
