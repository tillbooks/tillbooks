/**
 * What the three views of Offene Posten share: the words for a reminder and a short day, the head of a group, the phone,
 * and what an opened row can do.
 */
import { useCallback, useEffect, useState } from 'react';

import { useT } from '../../i18n';
import type { DataTableGroup } from '../../components/DataTable';
import { foldingGroup as listGroup, type FoldingGroup } from '../../components/TableList';
import type { AssignedCredit } from './PayBlock';
import type { BookedPayment } from './PayLine';
import { dayMonth } from './closed';
import type { OpenItemsView, ReminderState } from './model';
import type { Credits, CustomerRow, InvoiceRow, Scope } from './views';
import { sumBase } from './views';
import { amountText } from './paySelection';

type T = ReturnType<typeof useT>;

export interface ViewProps {
  workspaceId: string;
  view: OpenItemsView;
  customers: readonly CustomerRow[];
  scope: Scope;
  phone: boolean;
  /** The open row (`?expand=`). */
  open: string | null;
  onOpen: (key: string | null) => void;
  /** The invoices on screen, for the figure in the head. */
  onShown: (rows: readonly InvoiceRow[]) => void;
  /** The customer's own letter; null when they have none. */
  letterOf: (customerId: string | null) => (() => void) | null;
  onBooked: (payment: BookedPayment) => void;
  onAssigned: (credit: AssignedCredit) => void;
  /** Read the list again; `why` is said on the page. */
  onStale: (why?: string) => void;
}

/** «Stufe 1 bereit» in a drafted run, «Stufe 2 am 12.12.» once it went out, else the first day a letter may go. */
export function reminderText(t: T, r: ReminderState | null): string | null {
  if (r === null) return null;
  if (r.drafted !== null) return t('openItems.reminder.ready', { level: r.drafted });
  if (r.level > 0) return r.on === null ? t('openItems.pay.level', { level: r.level }) : t('openItems.reminder.sent', { level: r.level, date: dayMonth(r.on) });
  return r.next === null ? null : t('openItems.reminder.from', { date: dayMonth(r.next.from) });
}

export { useFolded } from '../../components/TableList';
export { dayMonth };

export const invoicesText = (t: T, n: number): string => t(n === 1 ? 'openItems.view.invoice' : 'openItems.view.invoices', { n });

/** «Guthaben 250.00»: what stands against the open amount, in full. Money paid out and not matched yet is called that. */
export function creditText(t: T, c: { credits: Credits }, base: string): string {
  const waits = c.credits.filter((x) => x.amountMinor > 0);
  const amounts = (waits.length > 0 ? waits : c.credits).map((x) => `${x.currency === base ? '' : `${x.currency} `}${amountText(Math.abs(x.amountMinor))}`).join(' + ');
  return waits.length > 0 ? t('openItems.pay.credit', { amount: amounts }) : `${t('openItems.kind.onAccount.refund')} ${amounts}`.trim();
}

/** What an amount reads in the book's currency, the minus with it. */
export const baseText = (minor: number): string => `${minor < 0 ? '-' : ''}${amountText(Math.abs(minor))}`;

const PHONE = '(max-width: 767px)';
/** Two columns that cut nothing need this much: below it the Kundenakte is the list, then the file. */
const SINGLE = '(max-width: 1399px)';
const media = (of: string) => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(of) : null);

export const usePhone = (): boolean => useMedia(PHONE);
export const useShortHead = (): boolean => useMedia('(max-width: 1099px)');
export const useSingle = (): boolean => useMedia(SINGLE);
/** What a view leaves out as the window gets smaller, so that «Offen» always stands in it, with the customer and the days. */
const LEAVES_BELOW_1120 = new Set(['dueDate']);
const LEAVES_BELOW_1024 = new Set(['expected', 'reminder', 'foreign']);
const LEAVES_BELOW_900 = new Set(['number', 'document']);
export function useRoomFor(): (key: string) => boolean {
  const wide = !useMedia('(max-width: 1119px)');
  const middle = !useMedia('(max-width: 1023px)');
  const small = !useMedia('(max-width: 899px)');
  return useCallback((key: string) => (wide || !LEAVES_BELOW_1120.has(key)) && (middle || !LEAVES_BELOW_1024.has(key)) && (small || !LEAVES_BELOW_900.has(key)), [wide, middle, small]);
}

function useMedia(of: string): boolean {
  const [phone, setPhone] = useState(() => media(of)?.matches === true);
  useEffect(() => {
    const query = media(of);
    if (query === null) return undefined;
    const read = () => setPhone(query.matches);
    query.addEventListener('change', read);
    return () => query.removeEventListener('change', read);
  }, [of]);
  return phone;
}

/** A group with its sum in the «Offen» column. */
export function foldingGroup<Row extends { baseMinor: number }>(of: Omit<FoldingGroup<Row>, 'sum'>): DataTableGroup<Row> {
  return listGroup({ ...of, sum: { key: 'open', content: baseText(sumBase(of.rows)) } });
}

/** Why no day can be named: nobody ever paid yet, or these wait longer than anyone did. */
export const unknownWhy = (rows: readonly InvoiceRow[]): 'openItems.expected.unknownNew' | 'openItems.expected.unknownWhy' =>
  rows.length > 0 && rows.every((r) => r.expected?.source === 'no_history') ? 'openItems.expected.unknownNew' : 'openItems.expected.unknownWhy';
