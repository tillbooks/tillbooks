/**
 * What a customer still has with us, per currency, as of a date: the one read behind the reminder's mark (US-A15.20)
 * and the refund warning (US-A14.25).
 * Built from A16's own rows, so it can never disagree with the OP-Liste.
 *
 * WHAT COUNTS, per customer over merged contacts and per currency (francs and euros never add, P11):
 *   + money that came in and is not allocated (a Guthaben, and a paid reminder fee that was reversed later);
 *   + the part of a credit note that is more than what is still open on its OWN invoice. The other part is already
 *     taken off that invoice (D68), and counting it again would double it;
 *   - money handed back to the customer that was not allocated, whatever it was for.
 *
 * A PREPAYMENT IS NAMED APART. It may be meant for another order and the book does not say which. The book only knows a
 * prepayment by the VAT it booked on receipt (`bank.anzahlung_vat`); one booked without it is a Guthaben here, because
 * nothing on record tells the two apart, and this read never guesses.
 */

import type { WorkspaceContext } from '../context.js';
import { refundableVatGuthabenOf } from '../banking/anzahlungVat.js';
import type { OpenItem } from './openItems.js';

export interface CustomerCredit {
  customerId: string;
  currency: string;
  /** Free to set off: what is there, less the known prepayments. Never negative. */
  creditMinor: number;
  /** Known prepayments still held (VAT booked on receipt). */
  prepaidMinor: number;
}

export function creditKey(customerId: string, currency: string): string {
  return JSON.stringify([customerId, currency]);
}

/** An invoice as a credit meets it: what is still open once its own credit notes have used up their part. */
export interface OpenInvoice {
  documentId: string;
  number: string | null;
  dueDate: string | null;
  /** Its own open amount and the booked reminder fees riding it. */
  openMinor: number;
}

/** One customer in one currency. `heldMinor` is negative when more was handed back than was there. */
export interface CustomerPosition {
  customerId: string;
  currency: string;
  heldMinor: number;
  parked: { paymentId: string; minor: number }[];
  invoices: OpenInvoice[];
}

/** The positions of every customer, from the open items as of a date (`listOpenItems(...).items`, unfiltered). */
export function customerPositionsOf(items: readonly OpenItem[]): Map<string, CustomerPosition> {
  const out = new Map<string, CustomerPosition>();
  const of = (customerId: string, currency: string): CustomerPosition => {
    const key = creditKey(customerId, currency);
    const position = out.get(key) ?? { customerId, currency, heldMinor: 0, parked: [], invoices: [] };
    out.set(key, position);
    return position;
  };

  // What is still open on an invoice itself; the reminder fees riding it are no credit note's business.
  const invoices = new Map<string, { row: OpenItem; own: number; fees: number }>();
  for (const i of items) {
    if (i.kind !== 'document' || i.direction !== 'incoming' || i.documentId === null) continue;
    const seen = invoices.get(i.documentId) ?? { row: i, own: 0, fees: 0 };
    seen.own += i.openMinor - i.dunningFeeMinor;
    seen.fees += i.dunningFeeMinor;
    invoices.set(i.documentId, seen);
  }
  for (const i of items) {
    if (i.customerId === null) continue;
    if (i.kind === 'on_account') {
      // A16's sign: money in is negative (we owe it), money handed back is positive.
      const position = of(i.customerId, i.currency);
      position.heldMinor -= i.openMinor;
      if (i.direction === 'incoming' && i.paymentId !== null) position.parked.push({ paymentId: i.paymentId, minor: -i.openMinor });
    } else if (i.direction === 'outgoing') {
      // Several credit notes may stand against one invoice: each first uses up what is still open there.
      const offset = -i.openMinor;
      const invoice = i.creditedDocumentId === null ? undefined : invoices.get(i.creditedDocumentId);
      const used = Math.min(Math.max(0, invoice?.own ?? 0), offset);
      if (invoice !== undefined) invoice.own -= used;
      of(i.customerId, i.currency).heldMinor += offset - used;
    }
  }
  for (const { row, own, fees } of invoices.values()) {
    if (row.customerId === null || own + fees <= 0) continue;
    of(row.customerId, row.currency).invoices.push({ documentId: row.documentId as string, number: row.number, dueDate: row.dueDate, openMinor: own + fees });
  }
  return out;
}

/** Every customer who has something with us. What they owe on other invoices is not taken off here. */
export function customerCreditsOf(ctx: WorkspaceContext, items: readonly OpenItem[]): Map<string, CustomerCredit> {
  const out = new Map<string, CustomerCredit>();
  for (const [key, p] of customerPositionsOf(items)) {
    if (p.heldMinor <= 0) continue;
    const known = p.parked.length === 0 ? [] : refundableVatGuthabenOf(ctx, p.customerId);
    const open = new Map(known.map((g) => [g.paymentId, g.openMinor] as const));
    const prepaid = p.parked.reduce((n, m) => n + Math.min(m.minor, open.get(m.paymentId) ?? 0), 0);
    const prepaidMinor = Math.min(prepaid, p.heldMinor);
    out.set(key, { customerId: p.customerId, currency: p.currency, creditMinor: p.heldMinor - prepaidMinor, prepaidMinor });
  }
  return out;
}
