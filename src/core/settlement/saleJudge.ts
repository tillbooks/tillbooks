/**
 * ONE TABLE (A43 §2c, «One rule»): what a sale was booked as (`bookings.ts`) against what today's answers make of it
 * (`SourcePairs.saysOf`). It holds for every booking, whenever and under whichever answer it was made, and nothing moves one:
 *
 *  | booked as     | own              | payment of X          | open               | invoice                      |
 *  |---------------|------------------|-----------------------|--------------------|------------------------------|
 *  | turnover      | right            | `booked_beside`       | `booked_unplaced`  | `booked_beside`, §2b         |
 *  | payment of X  | `own_as_payment` | right                 | `payment_unplaced` | `payment_numbered`, §2b      |
 *  | payment of Y  | `own_as_payment` | `payment_elsewhere`   | `payment_unplaced` | `payment_numbered`, §2b      |
 *  | an invoice    | `own_as_payment` | `payment_elsewhere`   | `payment_unplaced` | right (all three named §2b)  |
 *  | other         | right            | right                 | right              | right                        |
 *
 * The pair NOT STATED, no word on the sale and no statement over its day: a payment booked by the template or by hand is right,
 * one booked on a word that no longer stands is `payment_unplaced`. Turnover there is the finding of the pair (`unstated`).
 * An invoice's payment a person linked by hand is their word on that one sale; only `own` said of it since says otherwise.
 * Two sources on one clearing account are one place for the money.
 *
 * Its callers: the check before filing (`pairFindings.ts`, `saleFindings.ts`), the acts that change an answer (`bookedOtherwise`)
 * and the marking of a booked sale (`saleAnswer.ts`, `resolution.ts`). No default: a new kind of either side does not compile
 * until its cell is filled.
 *
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import type { SaleBooking } from './bookings.js';
import { latestFigures } from './restated.js';
import { InvoiceQuestions } from './saleInvoice.js';
import type { AskedEvent } from './saleInvoice.js';
import { sameSource } from './salePair.js';
import type { Says, SourceName, SourcePairs } from './salePair.js';
import { filingPeriodLabelOf } from '../vat/abrechnung.js';

export const BOOKED_NAMES = ['booked_beside', 'booked_unplaced', 'own_as_payment', 'payment_unplaced', 'payment_elsewhere', 'payment_numbered'] as const;
export type BookedName = (typeof BOOKED_NAMES)[number];

/** `about`: the section that names it, two sources (§2c) or an invoice (§2b). `others`: the sources concerned, for an invoice none. */
export type Cell = { name: null } | { name: BookedName; about: 'pair' | 'invoice'; others: SourceName[] };

const RIGHT: Cell = { name: null };
const pair = (name: BookedName, others: SourceName[]): Cell => ({ name, about: 'pair', others });
const invoice = (name: BookedName): Cell => ({ name, about: 'invoice', others: [] });

export function judge(pairs: SourcePairs, source: SourceName, b: Pick<SaleBooking, 'as' | 'of' | 'word' | 'madeBy'> & { entryDay?: string }, says: Says): Cell {
  switch (b.as) {
    case 'other':
      return RIGHT;
    case 'turnover':
      switch (says.is) {
        case 'own':
          return RIGHT;
        case 'payment':
          return pair('booked_beside', [says.of]);
        case 'open':
          return pair('booked_unplaced', says.others);
        case 'invoice':
          return invoice('booked_beside');
      }
    // eslint-disable-next-line no-fallthrough -- every case above returns
    case 'payment_of': {
      const of = b.of as SourceName;
      // No word on the sale, and no statement over its day: what `saysOf` found lies before a first day, or is nothing.
      const uncovered = (says.is === 'own' && says.by === 'statement') || (says.is === 'open' && says.why === 'before_day' && says.otherwise.is === 'own');
      if (uncovered && pairs.statementOf(source, of) === null) return b.word === 'template' || b.word === 'hand' ? RIGHT : pair('payment_unplaced', [of]);
      switch (says.is) {
        case 'own':
          return pair('own_as_payment', [of]);
        case 'payment':
          return sameSource(says.of, of) || pairs.sameClearing(says.of, of, b.entryDay) ? RIGHT : pair('payment_elsewhere', [of]);
        case 'open':
          return pair('payment_unplaced', [of]);
        case 'invoice':
          return invoice('payment_numbered');
      }
    }
    // eslint-disable-next-line no-fallthrough -- every case above returns
    case 'pays_invoice':
      if (b.madeBy === 'hand' && !(says.is === 'own' && says.by === 'answer') && !(says.is === 'payment' && says.by === 'answer')) return RIGHT;
      switch (says.is) {
        case 'own':
          return invoice('own_as_payment');
        case 'payment':
          return invoice('payment_elsewhere');
        case 'open':
          return invoice('payment_unplaced');
        case 'invoice':
          return RIGHT;
      }
  }
}

export interface JudgedSale {
  booking: SaleBooking;
  says: Says;
  cell: Cell;
}

/** A booked sale in the table. Booked more than once is a finding of its own (`booked_twice`); here the turnover among them speaks, then what is named. */
export function judgeSale(pairs: SourcePairs, q: InvoiceQuestions, e: AskedEvent & { day: string }, bookings: readonly SaleBooking[]): JudgedSale | null {
  if (bookings.length === 0) return null;
  const says = pairs.saysOf(q, e);
  const source = { system: q.system, processor: q.processor };
  const all = bookings.map((booking) => ({ booking, says, cell: judge(pairs, source, booking, says) }));
  return all.find((x) => x.booking.as === 'turnover') ?? all.find((x) => x.cell.name !== null) ?? (all[0] as JudgedSale);
}

type Sum = { events: number; amountMinor: number; vatMinor: number };

/** Sales and refunds booked differently from what today's answers say, by what they are named: nothing moves them. */
export type BookedOtherwise = SourceName &
  Sum & {
    what: BookedName;
    about: 'pair' | 'invoice';
    others: SourceName[];
    /** By MWST period of their own day. */
    periods: (Sum & { period: string; from: string; to: string })[];
    /** The first of them (at most 500), as many as one answer takes. */
    eventIds: string[];
  };

const IDS_LISTED = 500;

/** Every sale and refund of the company that stands on the books today and is booked otherwise, over all sources. */
export function bookedOtherwise(ctx: WorkspaceContext, pairs: SourcePairs): BookedOtherwise[] {
  const out = new Map<string, BookedOtherwise>();
  for (const source of sourcesWithSales(ctx)) {
    const standing = pairs.bookings.standing(source);
    if (standing.size === 0) continue;
    const q = new InvoiceQuestions(ctx, source.system, source.processor);
    for (const row of salesOf(ctx, source)) {
      const j = judgeSale(pairs, q, row, standing.get(row.eventId) ?? []);
      if (j === null || j.cell.name === null) continue;
      const { name, about, others } = j.cell;
      const sum = { events: 1, amountMinor: j.booking.amountMinor ?? row.amountMinor, vatMinor: j.booking.vatMinor ?? row.vatMinor ?? 0 };
      const key = JSON.stringify([source.system, source.processor, about, name, others]);
      const found = out.get(key) ?? { ...source, what: name, about, others, events: 0, amountMinor: 0, vatMinor: 0, periods: [], eventIds: [] };
      add(found, sum);
      const label = filingPeriodLabelOf(ctx, row.day);
      let p = found.periods.find((x) => x.period === label);
      if (p === undefined) found.periods.push((p = { period: label, from: row.day, to: row.day, events: 0, amountMinor: 0, vatMinor: 0 }));
      p.to = row.day;
      add(p, sum);
      if (found.eventIds.length < IDS_LISTED) found.eventIds.push(row.eventId);
      out.set(key, found);
    }
  }
  return [...out.values()];
}

const add = (to: Sum, s: Sum): void => {
  to.events += s.events;
  to.amountMinor += s.amountMinor;
  to.vatMinor += s.vatMinor;
};

/** The sales of a source whose own word (`own`, `payment_of`) differs from what the statements make of them: a word on one sale outlives every later statement. */
export function wordsBesideStatement(ctx: WorkspaceContext, pairs: SourcePairs, source: SourceName): { events: number; amountMinor: number } {
  const q = new InvoiceQuestions(ctx, source.system, source.processor);
  const out = { events: 0, amountMinor: 0 };
  if (q.lastAnswers().size === 0) return out;
  for (const e of salesOf(ctx, source)) {
    const said = q.saidOf(e.eventId);
    if (said?.answer !== 'own' && said?.answer !== 'payment_of') continue;
    const stated = pairs.pairSays(q, e);
    if (stated.is === 'open') continue;
    if (said.answer === 'own' ? stated.is === 'own' : stated.is === 'payment' && said.of !== null && sameSource(stated.of, said.of)) continue;
    out.events += 1;
    out.amountMinor += e.amountMinor;
  }
  return out;
}

type SaleRow = { eventId: string; kind: string; day: string; amountMinor: number; netMinor: number; vatMinor: number | null };

function salesOf(ctx: WorkspaceContext, { system, processor }: SourceName): SaleRow[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT f.event_id AS eventId, f.kind, f.day, f.amount_minor AS amountMinor, f.net_minor AS netMinor, f.vat_minor AS vatMinor FROM settlement_feed_event f
        WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.kind IN ('sale', 'refund') ORDER BY f.day, f.rowid`,
    )
    .all(ctx.workspaceId, system, processor) as SaleRow[];
  return rows.map((r) => ({ ...r, ...latestFigures(ctx, system, processor, r), day: r.day }));
}

/** Every source that ever showed a sale or a refund, whether or not it has a template today, in the order they came. */
export function sourcesWithSales(ctx: WorkspaceContext): SourceName[] {
  return ctx.store.db
    .prepare("SELECT source_system AS system, source_processor AS processor, MIN(rowid) AS first FROM settlement_feed_event WHERE workspace_id = ? AND kind IN ('sale', 'refund') GROUP BY 1, 2 ORDER BY 3")
    .all(ctx.workspaceId)
    .map((r) => ({ system: (r as SourceName).system, processor: (r as SourceName).processor }));
}
