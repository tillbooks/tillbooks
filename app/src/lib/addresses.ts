/**
 * The address of ONE thing in the Studio. A link that knows its thing takes the address from here and opens that
 * thing; it never opens the list the person would then search. `test/style/one-address-per-thing.test.mjs` refuses
 * an address of a thing written by hand anywhere else, and a bare list where the thing is known.
 *
 * Each address is read by the page it names: the Journal (`entry`, `account`), Kontakte (`contact`), Kreditoren
 * (`bill`), Zahlungen (`payment`), Kreditorenzahlungen (`pick`), Einkauf (`po`), Mahnwesen (`runId`), Projekte (`project`),
 * Pipeline (`deal`), Aufgaben (`focus`), Bank (`line`) and Pendenzen (`open`).
 */
const of = (path: string, key: string, id: string): string => `${path}?${key}=${encodeURIComponent(id)}`;

/** One booking, opened in the Journal. */
export const entryHref = (entryId: string): string => of('/journal', 'entry', entryId);

/** The bookings of one account by its number, in a period when one is known. */
export function accountEntriesHref(accountNumber: string, period?: { from: string; to: string }): string {
  const base = of('/journal', 'account', accountNumber);
  return period === undefined ? base : `${base}&from=${period.from}&to=${period.to}`;
}

/** The bookings of a period. */
export const periodEntriesHref = (period: { from: string; to: string }): string => `/journal?from=${period.from}&to=${period.to}`;

/** The empty booking form. */
export const newEntryHref = '/journal?new=1';

/** One contact, opened over the list, on its open amounts when that is where the link leads. */
export const contactHref = (contactId: string, tab?: 'finance'): string => `${of('/contacts', 'contact', contactId)}${tab === undefined ? '' : `&tab=${tab}`}`;

/** One document of the sales side: offer, invoice, credit note, delivery note. An offer read from its own list stands under that. */
export const documentHref = (documentId: string, home = '/documents'): string => `${home}/${encodeURIComponent(documentId)}`;

/** One offer. */
export const quoteHref = (quoteId: string): string => documentHref(quoteId, '/quotes');

/** One sales order, opened in the list. */
export const salesOrderHref = (orderId: string): string => of('/sales-orders', 'open', orderId);

/** One item, on one of its tabs when that is known. */
export const itemHref = (itemId: string, tab?: string): string => `/items/${encodeURIComponent(itemId)}${tab === undefined ? '' : `?tab=${tab}`}`;

/** One supplier invoice. */
export const billHref = (billId: string): string => of('/bills', 'bill', billId);

/** One payment. */
export const paymentHref = (paymentId: string): string => of('/payments', 'payment', paymentId);

/** What is left of one payment, to be assigned. */
export const allocateHref = (paymentId: string): string => of('/payments/new', 'allocate', paymentId);

/** The list of what is to pay, with this supplier invoice already ticked. */
export const payBillHref = (billId: string): string => of('/creditor-payments', 'pick', billId);

/** One payment run to suppliers. */
export const paymentRunHref = (runId: string): string => of('/creditor-payments', 'run', runId);

/** One purchase order. */
export const purchaseOrderHref = (orderId: string): string => of('/purchasing', 'po', orderId);

/** One project, opened in the list. */
export const projectHref = (projectId: string): string => of('/projects', 'project', projectId);

/** One deal, opened over the board, whatever pipeline or state it is in. */
export const dealHref = (dealId: string): string => of('/deals', 'deal', dealId);

/** One task. */
export const taskHref = (taskId: string): string => of('/tasks', 'focus', taskId);

/** One asset, opened in the register. */
export const assetHref = (assetId: string): string => of('/assets', 'asset', assetId);

/** One bank line. */
export const bankLineHref = (lineId: string): string => of('/bank', 'line', lineId);

/** One proposal, opened in Pendenzen. */
export const proposalHref = (actionId: string): string => of('/attention', 'open', actionId);

/** The turnover of one day. */
export const turnoverDayHref = (day: string): string => `/umsatz?from=${day}&to=${day}`;

/** The prices of the suppliers, where a new one is entered. */
export const supplierPricesHref = '/purchasing?show=prices';

/** One dunning run. */
export const dunningRunHref = (runId: string): string => of('/dunning', 'runId', runId);

/** The income statement of a period. */
export const incomeHref = (period: { from: string; to: string }): string => `/reports?report=income&from=${period.from}&to=${period.to}`;

/** One VAT period by its name («2026-Q4»). */
export const vatPeriodHref = (label: string): string => of('/mwst', 'period', label);

/** The forecast of the money at hand, on all accounts, over so many days. */
export const forecastHref = (days: number): string => `/creditor-payments?view=plan&days=${days}&account=all`;
