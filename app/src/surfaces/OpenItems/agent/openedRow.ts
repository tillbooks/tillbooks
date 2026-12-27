/** Which row of Offene Posten stands open, told to the page that offers the agent's questions about it. */
import { useEffect } from 'react';

import type { OpenItem } from '../model';
import type { CustomerRow, InvoiceRow } from '../views';
import type { OpenedRow } from './answers';

/** An invoice's row, or a customer's (the work list, a customer who only has credit on the Zeitachse). */
export function openedAt(key: string | null, invoices: readonly InvoiceRow[], customers: readonly CustomerRow[]): OpenedRow | null {
  if (key === null) return null;
  const invoice = invoices.find((r) => r.key === key);
  if (invoice !== undefined) return { documentId: invoice.documentId, number: invoice.number === '' ? null : invoice.number, customerId: invoice.customerId };
  // The Zeitachse keys a customer who only has credit by `credit:` and their key (`views.ts`).
  const own = key.startsWith('credit:') ? key.slice('credit:'.length) : key;
  const customer = customers.find((c) => c.key === own);
  return customer === undefined || customer.customerId === null ? null : { documentId: null, number: null, customerId: customer.customerId };
}

/** A row of the OP-Liste: an invoice, or a credit of its customer. */
export function openedItem(key: string | null, items: readonly OpenItem[]): OpenedRow | null {
  const item = key === null ? undefined : items.find((i) => (i.documentId ?? i.paymentId) === key);
  if (item === undefined) return null;
  if (item.kind === 'document' && item.direction === 'incoming') return { documentId: item.documentId, number: item.number, customerId: item.customerId };
  return item.customerId === null ? null : { documentId: null, number: null, customerId: item.customerId };
}

export function useOpenedRow(tell: ((row: OpenedRow | null) => void) | undefined, row: OpenedRow | null): void {
  const documentId = row?.documentId ?? null;
  const number = row?.number ?? null;
  const customerId = row?.customerId ?? null;
  useEffect(() => {
    tell?.(documentId === null && customerId === null ? null : { documentId, number, customerId });
  }, [tell, documentId, number, customerId]);
  // The page is left: no row of it stands open any more.
  useEffect(() => () => tell?.(null), [tell]);
}
