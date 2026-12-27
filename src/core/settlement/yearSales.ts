/**
 * WHAT A SOURCE SHOWED AND THE BOOKS DO NOT HOLD YET (G22 §11.6, D358), judged by what the books would do with each event
 * NOW (`openNow`), never by what they answered when it came.
 *
 * HOLDS the year: what waits for a person (the number of an invoice, another source, a kind the template asks about), what
 * the books refuse (also a payout's booking, when an account of the template is archived), and, where each
 * event books by itself, what they would take. HOLDS NOTHING and is said before the seal:
 * what only its payout books. Neither: a test, one ignored or left out, a day before the source's first, a kind the template
 * skips, an amount of zero, and one the import booked whose entry was reversed on purpose: the journal shows it,
 * and with VAT set up the check before filing names the event (`missing`).
 * §H-TENANT: every query names the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { booksDirect, isSale, openNow } from './openNow.js';
import { isPayoutKind } from './readings.js';

interface OpenEvent {
  readonly id: string;
  readonly day: string;
  readonly amountMinor: number;
  /** A sale or refund that is turnover; else a fee, a transfer, or the payment of another source's sale. */
  readonly turnover: boolean;
  readonly waits: 'word_or_books' | 'payout';
}

function openEvents(ctx: WorkspaceContext): OpenEvent[] {
  const direct = booksDirect(ctx);
  return openNow(ctx)
    .filter((e) => !isPayoutKind(e.kind))
    .map((e) => ({
      id: `${e.system}:${e.processor}:${e.eventId}`,
      day: e.day,
      amountMinor: e.amountMinor,
      turnover: isSale(e) && !e.payment,
      // A payout books nothing either while its template does not hold (`refused`).
      waits: e.state === 'free' && !direct ? 'payout' : 'word_or_books',
    }));
}

export function salesNotBooked(ctx: WorkspaceContext): { id: string; day: string }[] {
  return openEvents(ctx).filter((e) => e.waits === 'word_or_books');
}

export interface PayoutWaits {
  /** Sales and refunds. */
  readonly events: number;
  readonly amountMinor: number;
  /** Fees, transfers and payments of another source's sales. */
  readonly others: number;
  readonly othersAmountMinor: number;
}

/** What only a payout books, on a day of the period: said before the seal. */
export function waitingForPayout(ctx: WorkspaceContext, period: { readonly periodStart: string; readonly periodEnd: string }): PayoutWaits {
  const list = openEvents(ctx).filter((e) => e.waits === 'payout' && e.day >= period.periodStart && e.day <= period.periodEnd);
  const of = (turnover: boolean): [number, number] => [list.filter((e) => e.turnover === turnover).length, list.reduce((n, e) => (e.turnover === turnover ? n + e.amountMinor : n), 0)];
  const [[events, amountMinor], [others, othersAmountMinor]] = [of(true), of(false)];
  return { events, amountMinor, others, othersAmountMinor };
}
