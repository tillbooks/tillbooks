/**
 * What the three views of Offene Posten draw (US-A16.21), out of the one answer of `list_open_items`: an invoice is a row,
 * a customer is a row, a week is a bar. Pure; every amount is the engine's, a sum here is a sum of whole Rappen.
 *
 * WHAT COUNTS AS OPEN HERE is what the invoices still ask for. A credit that waits is named beside them and never netted
 * away, so the figure in the head is the sum of the rows under it. The OP-Liste keeps the net figure the ledger ties to.
 */
import type { ExpectedPay, OpenItem, OpenItemsView, PaidAhead, ReminderState, WorklistClaim, WorklistCustomer, WorklistStep } from './model';

/** Amounts per currency, the engine's: a customer's credits, or of them what is received and not assigned. */
export type Credits = readonly { currency: string; amountMinor: number }[];

/** One invoice with something still to pay. */
export interface InvoiceRow {
  key: string;
  documentId: string;
  number: string;
  customerId: string | null;
  customerName: string | null;
  issueDate: string | null;
  dueDate: string | null;
  days: number;
  currency: string;
  dueMinor: number;
  baseMinor: number;
  reminder: ReminderState | null;
  expected: ExpectedPay | null;
  /** Paid already, with a day that has not come yet. */
  ahead: PaidAhead | null;
  /** A customer who only has credit, as a row of the Zeitachse: their key and the credit in the book's currency. */
  credit: { customerKey: string; baseMinor: number; credits: Credits } | null;
}

export interface CustomerRow {
  key: string;
  step: WorklistStep;
  runId: string | null;
  customerId: string | null;
  customerName: string | null;
  invoices: InvoiceRow[];
  dueDate: string | null;
  days: number;
  /** What the invoices ask for: in the book's currency, and per currency. */
  baseMinor: number;
  dueByCurrency: { currency: string; minor: number }[];
  /**
   * Money of theirs that waits, in the book's currency. The invoices less this is the ledger's figure to the Rappen: what
   * rounding leaves of an invoice in another currency that its credit notes cover is counted here.
   */
  creditBaseMinor: number;
  credits: Credits;
  unassigned: Credits;
  /** Its credit notes by number; money that arrived without an invoice has none. */
  creditNumbers: string[];
  reminder: ReminderState | null;
  /** The run whose letter the customer has, or null. */
  letterRunId: string | null;
}

const sum = (rows: readonly { baseMinor: number }[]): number => rows.reduce((n, r) => n + r.baseMinor, 0);
export const sumBase = sum;

function invoiceOf(customer: WorklistCustomer, claim: WorklistClaim, item: OpenItem | undefined): InvoiceRow {
  return {
    key: claim.documentId as string,
    documentId: claim.documentId as string,
    number: claim.number ?? '',
    customerId: customer.customerId,
    customerName: customer.customerName,
    issueDate: item?.issueDate ?? null,
    dueDate: claim.dueDate,
    days: claim.daysOverdue,
    currency: claim.currency,
    dueMinor: claim.dueMinor,
    baseMinor: claim.baseDueMinor,
    reminder: claim.reminder,
    // Paid ahead in full: its day is known, and nothing is calculated.
    expected: item?.paidAhead !== undefined && item.paidAhead.minor >= claim.dueMinor ? { date: item.paidAhead.date, delayDays: null, source: 'booked', samples: 0 } : (item?.expectedPay ?? null),
    ahead: item?.paidAhead ?? null,
    credit: null,
  };
}

/** The customers in the engine's order: by group, the most urgent first. */
export function customerRows(view: OpenItemsView): CustomerRow[] {
  const items = new Map(view.items.map((i) => [i.documentId, i]));
  return (view.worklist ?? []).flatMap((group) =>
    group.customers.map((c): CustomerRow => {
      const invoices = c.claims.filter((k) => k.documentId !== null && k.paymentId === null && k.dueMinor > 0).map((k) => invoiceOf(c, k, items.get(k.documentId)));
      const dueByCurrency: { currency: string; minor: number }[] = [];
      for (const i of invoices) {
        const held = dueByCurrency.find((d) => d.currency === i.currency);
        if (held === undefined) dueByCurrency.push({ currency: i.currency, minor: i.dueMinor });
        else held.minor += i.dueMinor;
      }
      const credits = c.claims.filter((k) => k.paymentId !== null || k.documentId === null || k.dueMinor <= 0);
      return {
        key: c.customerId ?? c.claims[0]?.documentId ?? c.claims[0]?.paymentId ?? '',
        step: group.step,
        runId: group.runId,
        customerId: c.customerId,
        customerName: c.customerName,
        invoices,
        dueDate: invoices.reduce<string | null>((day, i) => (i.dueDate !== null && (day === null || i.dueDate < day) ? i.dueDate : day), null),
        // Only an invoice is late, never the credit beside it.
        days: invoices.reduce((n, i) => Math.max(n, i.days), 0),
        baseMinor: sum(invoices),
        dueByCurrency,
        creditNumbers: credits.flatMap((k) => (k.number === null || k.dueMinor === 0 ? [] : [k.number])),
        creditBaseMinor: 0 - credits.reduce((n, k) => n + k.baseDueMinor, 0),
        credits: c.credits,
        unassigned: c.unassigned,
        reminder: c.reminder,
        letterRunId: c.letterRunId,
      };
    }),
  );
}

/** What is received and not assigned for one customer, in the engine's answer; without a contact, by one of their documents. */
export function unassignedOf(view: OpenItemsView, customerId: string | null, id: string | null): Credits {
  return (view.worklist ?? []).flatMap((g) => g.customers).find((c) => (customerId !== null ? c.customerId === customerId : c.customerId === null && c.claims.some((k) => (k.documentId ?? k.paymentId) === id)))?.unassigned ?? [];
}

/** Every invoice, oldest due first. */
export function invoiceRows(customers: readonly CustomerRow[]): InvoiceRow[] {
  return customers.flatMap((c) => c.invoices).sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.number.localeCompare(b.number));
}

/** The customers with nothing to pay and money with us, for the last group of the Zeitachse. They add nothing to its sum. */
export function creditRows(customers: readonly CustomerRow[]): InvoiceRow[] {
  return customers
    .filter((c) => c.invoices.length === 0 && (c.creditBaseMinor > 0 || c.credits.length > 0))
    .map((c) => ({
      key: `credit:${c.key}`, documentId: '', number: c.creditNumbers.join(', '), customerId: c.customerId, customerName: c.customerName, issueDate: null, dueDate: null, days: 0, currency: '', dueMinor: 0, baseMinor: 0,
      reminder: null, expected: null, ahead: null, credit: { customerKey: c.key, baseMinor: c.creditBaseMinor, credits: c.credits },
    }));
}

export interface Scope {
  search: string;
  customerId: string | null;
  currency: string | null;
}

const said = (scope: Scope, words: string): boolean => scope.search.trim() === '' || words.toLowerCase().includes(scope.search.trim().toLowerCase());

export function invoiceInScope(row: InvoiceRow, scope: Scope): boolean {
  if (scope.customerId !== null && row.customerId !== scope.customerId) return false;
  if (scope.currency !== null && row.currency !== scope.currency) return false;
  return said(scope, `${row.customerName ?? ''} ${row.number}`);
}

/** A customer stays when their name or one of their invoices is meant. */
export function customerInScope(row: CustomerRow, scope: Scope): boolean {
  if (scope.customerId !== null && row.customerId !== scope.customerId) return false;
  if (scope.currency !== null && !row.dueByCurrency.some((d) => d.currency === scope.currency)) return false;
  return said(scope, `${row.customerName ?? ''} ${row.invoices.map((i) => i.number).join(' ')}`);
}

// --- the weeks ---------------------------------------------------------------------------------------------------------

const DAY = 86_400_000;
const at = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);
export const addDays = (day: string, n: number): string => new Date(at(day) + n * DAY).toISOString().slice(0, 10);
/** The Monday of a day's week. */
export const mondayOf = (day: string): string => addDays(day, -((new Date(at(day)).getUTCDay() + 6) % 7));
/** The ISO week number of the week that begins on `monday`: the week of the year its Thursday is in. */
export function weekNumber(monday: string): number {
  const thursday = addDays(monday, 3);
  const first = mondayOf(`${thursday.slice(0, 4)}-01-04`);
  return 1 + Math.round((at(monday) - at(first)) / (7 * DAY));
}

/** A week by its Monday, `none` for what cannot be foreseen, `later` for what lies past the last bar. */
export type WeekKey = string;

export interface Weeks {
  now: string;
  last: string;
  weeks: readonly string[];
  keyOf: (row: InvoiceRow) => WeekKey;
}

/** At least eight weeks; with the short span at most twelve, and what comes later stands together. */
export function weeksOf(rows: readonly InvoiceRow[], today: string, span: string): Weeks {
  const now = mondayOf(today);
  const cap = addDays(now, 77);
  // Calculated from the past, so it may lie before today: it is this week's.
  const weekOf = (day: string): string => (mondayOf(day) < now ? now : mondayOf(day));
  const furthest = rows.reduce((max, r) => (r.expected?.date != null && weekOf(r.expected.date) > max ? weekOf(r.expected.date) : max), addDays(now, 49));
  const last = span === 'all' || furthest <= cap ? furthest : cap;
  const weeks: string[] = [];
  for (let w = now; w <= last; w = addDays(w, 7)) weeks.push(w);
  return {
    now,
    last,
    weeks,
    keyOf: (row) => {
      if (row.expected?.date == null) return 'none';
      const week = weekOf(row.expected.date);
      return week > last ? 'later' : week;
    },
  };
}

/** By the expected day, then the longest late first; what cannot be foreseen stands before. */
export const byExpected = (a: InvoiceRow, b: InvoiceRow): number => (a.expected?.date ?? '').localeCompare(b.expected?.date ?? '') || b.days - a.days || a.number.localeCompare(b.number);

// --- the age groups ----------------------------------------------------------------------------------------------------

/** 0 is not due yet, then one group per boundary, the last without an end. */
export function ageOf(days: number, boundaries: readonly number[]): number {
  if (days <= 0) return 0;
  const at_ = boundaries.findIndex((b) => days <= b);
  return at_ < 0 ? boundaries.length + 1 : at_ + 1;
}

// --- the customer file -------------------------------------------------------------------------------------------------

/** Longest overdue first, then the most money. */
export const queueOf = (rows: readonly CustomerRow[]): CustomerRow[] => [...rows].sort((a, b) => b.days - a.days || b.baseMinor - a.baseMinor || (a.customerName ?? '').localeCompare(b.customerName ?? '', 'de-CH'));

/** The one `step` away, around the ends. */
export function neighbour(rows: readonly CustomerRow[], key: string, step: 1 | -1): CustomerRow | undefined {
  const i = rows.findIndex((r) => r.key === key);
  return i < 0 ? rows[0] : rows[(i + step + rows.length) % rows.length];
}
