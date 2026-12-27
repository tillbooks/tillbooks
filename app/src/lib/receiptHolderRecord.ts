/**
 * The record that already holds a receipt, read for the dialog «Beleg schon gebucht» (`components/BookAgain.tsx`): its
 * number, day, text and amount, and its place in the Studio. Each kind is read with its OWN read verb, so the engine
 * decides per seat what may be said; a refused, failed or unknown read answers null and the dialog says the kind alone.
 */
import { isErr, type TillClient } from './client';
import { billHref, documentHref, entryHref, paymentHref } from './addresses';

export interface HolderFacts {
  number: string | null;
  /** ISO day. */
  date: string | null;
  /** The entry's text, or whom the record is with. */
  text: string | null;
  amountMinor: number | null;
  currency: string | null;
  href: string;
}

type Row = Record<string, unknown>;
const row = (v: unknown): Row => (typeof v === 'object' && v !== null ? (v as Row) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
const day = (v: unknown): string | null => str(v)?.slice(0, 10) ?? null;

interface Reader {
  verb: string;
  input: (id: string) => Row;
  facts: (body: Row) => Omit<HolderFacts, 'href'>;
  href: (id: string) => string;
}

const READERS: Readonly<Record<string, Reader>> = {
  journal_entry: {
    verb: 'get_entry',
    input: (entryId) => ({ entryId }),
    facts: (body) => {
      const entry = row(body.entry);
      const lines = Array.isArray(body.lines) ? body.lines.map(row) : [];
      return {
        number: str(entry.number),
        date: day(entry.date),
        text: str(entry.description),
        amountMinor: lines.length === 0 ? null : lines.reduce((sum, l) => sum + (num(l.baseDebit) ?? 0), 0),
        currency: str(lines[0]?.baseCurrency),
      };
    },
    href: entryHref,
  },
  vendor_bill: {
    verb: 'get_vendor_bill',
    input: (vendorBillId) => ({ vendorBillId }),
    facts: (body) => {
      const bill = row(body.vendorBill);
      return { number: str(bill.vendorReference), date: day(bill.billDate), text: str(bill.vendorName), amountMinor: num(bill.grossMinor), currency: str(bill.currency) };
    },
    href: billHref,
  },
  document: {
    verb: 'get_document',
    input: (documentId) => ({ documentId }),
    facts: (body) => {
      const doc = row(body.document);
      return { number: str(doc.number), date: day(doc.issueDate), text: null, amountMinor: num(doc.totalMinor), currency: str(doc.currency) };
    },
    href: documentHref,
  },
  payment: {
    verb: 'get_payment',
    input: (paymentId) => ({ paymentId }),
    facts: (body) => {
      const payment = row(body.payment);
      return { number: null, date: day(payment.date), text: str(row(payment.counterparty).name), amountMinor: num(payment.amountMinor), currency: str(payment.currency) };
    },
    href: paymentHref,
  },
  // Its amount is in the book's currency, which the claim's own `currency` need not be: left out, not guessed.
  expense_claim: {
    verb: 'expense_claim_get',
    input: (claimId) => ({ claimId }),
    facts: (body) => {
      const claim = row(body.claim);
      return { number: str(claim.number), date: null, text: str(claim.title), amountMinor: null, currency: null };
    },
    href: () => '/personal',
  },
  bank_txn: {
    verb: 'list_bank_inbox',
    input: (bankTxnId) => ({ bankTxnId, status: 'all', limit: 1 }),
    facts: (body) => {
      const line = row(Array.isArray(body.lines) ? body.lines[0] : null);
      return { number: null, date: day(line.bookingDate), text: str(row(line.counterparty).name), amountMinor: num(line.amountMinor), currency: str(line.currency) };
    },
    href: (id) => `/bank?line=${encodeURIComponent(id)}`,
  },
};

export async function readHolderRecord(client: TillClient, workspaceId: string, kind: string, id: string): Promise<HolderFacts | null> {
  const reader = Object.hasOwn(READERS, kind) ? READERS[kind] : undefined;
  if (reader === undefined) return null;
  try {
    const { body } = await client.call(reader.verb, { workspaceId, ...reader.input(id) });
    if (isErr(body)) return null;
    const facts = reader.facts(row(body));
    // An answer without the record (an empty list) says nothing about it, not even that it can be opened.
    return Object.values(facts).every((v) => v === null) ? null : { ...facts, href: reader.href(id) };
  } catch {
    return null;
  }
}
