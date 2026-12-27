/**
 * An invoice that takes no money, and why, in the words of its row and of the page's message.
 *
 * Two ways to know it. AHEAD: a payment is booked with a day that has not come yet; the ledger holds the invoice until
 * then, so the list still shows it, and `list_payments { from }` says the day. MEANWHILE: somebody else recorded it after
 * this list was read, and the engine names it when it is asked for money (`documents_not_payable`).
 *
 * MOVED is the invoice that still takes money, but another amount than the row showed (`open_amount_changed`): the engine
 * compares what the page sent as `seenOpen` in the transaction that posts, so the page never judges its own figures.
 */
import { formatDate, useT } from '../../i18n';
import { bookToday } from '../../lib/bookDay';
import { isErr, type TillClient } from '../../lib/client';
import type { OpenItem, OpenItemsView, PaidAhead } from './model';
import { amountText } from './paySelection';
import { addDays } from './views';

type T = ReturnType<typeof useT>;

/** One named document of the engine's `documents_not_payable`. */
export interface Closed {
  documentId: string;
  reason: string;
  number?: string | null;
  paidOn?: string;
  paymentId?: string;
  currency?: string;
}

/** The refusal's documents, or null when the answer is another one. */
export function closedOf(error: { error: string; [key: string]: unknown } | null): Closed[] | null {
  return error !== null && error.error === 'documents_not_payable' && Array.isArray(error.documents) ? (error.documents as Closed[]) : null;
}

/** One named document of `open_amount_changed`: what the screen said, and what is so. */
export interface Moved {
  documentId: string;
  number: string | null;
  seenOpenMinor: number;
  openMinor: number;
  /** Received and not assigned for this customer: said and so, when the page said it. */
  seenUnassignedMinor?: number;
  unassignedMinor?: number;
}

export function movedOf(error: { error: string; [key: string]: unknown } | null): Moved[] | null {
  return error !== null && error.error === 'open_amount_changed' && Array.isArray(error.documents) ? (error.documents as Moved[]) : null;
}

/** «R-2026-0001: inzwischen 400.00 beglichen, offen 600.00»; money that came in without an invoice is said once. */
export const movedWords = (t: T, all: readonly Moved[]): string => {
  const parked = all.find((m) => m.unassignedMinor !== undefined && m.unassignedMinor !== m.seenUnassignedMinor);
  return all
    .filter((m) => m.openMinor !== m.seenOpenMinor)
    .map((m) => `${m.number === null ? '' : `${m.number}: `}${m.openMinor === 0 ? t('openItems.moved.settled') : m.openMinor < m.seenOpenMinor ? t('openItems.moved.less', { amount: amountText(m.seenOpenMinor - m.openMinor), open: amountText(m.openMinor) }) : t('openItems.moved.more', { open: amountText(m.openMinor) })}`)
    .concat(parked === undefined ? [] : [t('openItems.moved.unassigned', { amount: amountText(parked.unassignedMinor ?? 0) })])
    .join(', ');
};

/** A day of this season without its year, in the person's own format («02.01.»). */
export function dayMonth(day: string): string {
  const full = formatDate(day);
  const year = day.slice(0, 4);
  return full.startsWith(year) ? full.slice(5) : full.endsWith(`/${year}`) ? full.slice(0, -5) : full.slice(0, -4);
}

/** «bezahlt am 28.12.» */
export function closedText(t: T, c: Closed): string {
  if (c.reason === 'paid' && c.paidOn !== undefined) return t('openItems.closed.paid', { date: dayMonth(c.paidOn) });
  if (c.reason === 'written_off' && c.paidOn !== undefined) return t('openItems.closed.writtenOff', { date: dayMonth(c.paidOn) });
  if (c.reason === 'reversed' || c.reason === 'credited') return t(`openItems.closed.${c.reason}`);
  if (c.reason === 'currency') return t('openItems.closed.currency', { currency: c.currency ?? '' });
  return t('openItems.closed.other');
}

/** «R-2026-0001: bezahlt am 22.12.», one after the other. */
export const closedWords = (t: T, all: readonly Closed[]): string => all.map((c) => `${c.number == null ? '' : `${c.number}: `}${closedText(t, c)}`).join(', ');

/** What a payment dated ahead already pays of this invoice: all of it («bezahlt am 28.12.») or a part. */
export function aheadText(t: T, ahead: PaidAhead, dueMinor: number): string {
  const date = dayMonth(ahead.date);
  return ahead.minor >= dueMinor ? t('openItems.closed.paid', { date }) : t('openItems.closed.part', { amount: amountText(ahead.minor), date });
}

export type Ahead = ReadonlyMap<string, PaidAhead>;

/**
 * What is paid ahead of the book's day, per invoice. It never holds the list up, and a read that fails answers null: the
 * engine still refuses the second payment and names the day.
 */
export async function readAhead(client: TillClient, workspaceId: string): Promise<Ahead | null> {
  const today = bookToday();
  const answer = await client.call('list_payments', { workspaceId, direction: 'incoming', status: 'posted', from: addDays(today, 1) });
  if (isErr(answer.body) || !Array.isArray(answer.body.payments)) return null;
  const ahead = new Map<string, PaidAhead>();
  for (const p of answer.body.payments as { id: string; date: string; status: string; allocations?: Record<string, unknown>[] }[]) {
    if (p.status !== 'posted' || p.date <= today) continue;
    for (const a of p.allocations ?? []) {
      if (a.targetKind !== 'document' || a.released === true) continue;
      const minor = ['amountMinor', 'skontoMinor', 'skontoVatMinor', 'writeoffMinor', 'feeMinor'].reduce((n, k) => n + (Number(a[k]) || 0), 0);
      const held = ahead.get(a.targetId as string);
      ahead.set(a.targetId as string, { minor: minor + (held?.minor ?? 0), date: held !== undefined && held.date > p.date ? held.date : p.date, paymentId: p.id });
    }
  }
  return ahead;
}

/** The list with what is paid ahead beside its invoices. A past cut-off has no «ahead». */
export function withAhead(view: OpenItemsView | null, ahead: Ahead | null): OpenItemsView | null {
  if (view === null || ahead === null || ahead.size === 0) return view;
  return { ...view, items: view.items.map((i): OpenItem => (i.documentId !== null && ahead.has(i.documentId) ? { ...i, paidAhead: ahead.get(i.documentId)! } : i)) };
}
