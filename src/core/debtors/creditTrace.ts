/**
 * US-A14.25: where a customer's credit comes from, and where money that is missing from it may be.
 *
 * THE FIGURES cover the customer's open credit notes with the invoices they credit, plus unallocated money, in one
 * currency. They add up to what the customer has with us (`CustomerPosition.heldMinor`), to the Rappen:
 *     held = credited - billed + received + deducted - refunded + stillOpen
 *
 * THE LIKELY PLACES are offered, never booked and never counted: an open bank line, or a receipt booked on another
 * customer, over EXACTLY the amount still missing on a credited invoice and not older than that invoice. TILL does not
 * know that the money belongs here; a person opens it and decides.
 */

import type { WorkspaceContext } from '../context.js';
import { LINE_STATE_EXPR, LINE_STATE_JOINS } from '../banking/bankLines.js';
import { resolveContactRef } from '../sales/contact.js';
import type { CustomerPosition } from './customerCredit.js';
import { allocationsAsOf, receivableDocuments } from './openItems.js';
import type { OpenItem } from './openItems.js';

export interface CreditFigures {
  billedMinor: number;
  creditedMinor: number;
  receivedMinor: number;
  /** Skonto, write-offs and bank fees on those invoices. */
  deductedMinor: number;
  refundedMinor: number;
  /** What those invoices still ask for beyond their credit notes. */
  stillOpenMinor: number;
}

export type LikelyPlace =
  | { kind: 'open_bank_line'; bankTxnId: string; date: string; name: string | null; amountMinor: number }
  | { kind: 'other_customer'; paymentId: string; date: string; name: string | null; amountMinor: number };

export interface CreditTrace {
  figures: CreditFigures;
  /** Still missing on the credited invoices themselves: billed, credited, never received. */
  missingMinor: number;
  likely: LikelyPlace[];
}

/** Enough to choose from, few enough to read at a glance. */
const LIKELY_MAX = 3;

/** `items` and `asOf` are the ones `position` was read from. */
export function creditTraceOf(ctx: WorkspaceContext, items: readonly OpenItem[], position: CustomerPosition, asOf: string): CreditTrace {
  const figures: CreditFigures = { billedMinor: 0, creditedMinor: 0, receivedMinor: 0, deductedMinor: 0, refundedMinor: 0, stillOpenMinor: 0 };
  const mine = items.filter((i) => i.customerId === position.customerId && i.currency === position.currency);
  const openCredits = mine.filter((i) => i.kind === 'document' && i.direction === 'outgoing');
  const openCreditIds = new Set(openCredits.map((i) => i.documentId));
  const creditedIds = new Set(openCredits.map((i) => i.creditedDocumentId).filter((id): id is string => id !== null));

  // Every credit note on those invoices counts, the ones paid back in full included: they used up a part of the invoice too.
  const documents = receivableDocuments(ctx, asOf);
  const invoices = new Map(documents.filter((d) => d.type === 'invoice' && creditedIds.has(d.id)).map((d) => [d.id, { total: d.total_minor, settled: 0, creditOpen: 0, since: d.issue_date }]));
  const credits = new Map(
    documents
      .filter((d) => d.type === 'credit_note' && (openCreditIds.has(d.id) || (d.credited_document_id !== null && invoices.has(d.credited_document_id))))
      .map((d) => [d.id, { total: d.total_minor, settled: 0, invoiceId: d.credited_document_id }]),
  );
  for (const a of allocationsAsOf(ctx, asOf)) {
    const reductions = a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor;
    const invoice = invoices.get(a.target_id);
    const credit = credits.get(a.target_id);
    if (invoice !== undefined) {
      invoice.settled += a.amount_minor + reductions;
      figures.receivedMinor += a.amount_minor;
      figures.deductedMinor += reductions;
    } else if (credit !== undefined) {
      credit.settled += a.amount_minor + reductions;
      figures.refundedMinor += a.amount_minor;
      figures.deductedMinor -= reductions;
    }
  }
  for (const c of credits.values()) {
    figures.creditedMinor += c.total;
    const invoice = c.invoiceId === null ? undefined : invoices.get(c.invoiceId);
    if (invoice !== undefined) invoice.creditOpen += c.total - c.settled;
  }
  const missing: number[] = [];
  let since: string | null = null;
  for (const i of invoices.values()) {
    figures.billedMinor += i.total;
    const own = Math.max(0, i.total - i.settled);
    const used = Math.min(own, i.creditOpen);
    figures.stillOpenMinor += own - used;
    if (used <= 0) continue;
    missing.push(used);
    if (i.since !== null && (since === null || i.since < since)) since = i.since;
  }
  for (const i of mine) {
    if (i.kind !== 'on_account') continue;
    if (i.openMinor < 0) figures.receivedMinor -= i.openMinor;
    else figures.refundedMinor += i.openMinor;
  }
  const missingMinor = missing.reduce((n, m) => n + m, 0);
  return { figures, missingMinor, likely: since === null ? [] : likelyPlaces(ctx, position, [...new Set([...missing, missingMinor])], since) };
}

function likelyPlaces(ctx: WorkspaceContext, position: CustomerPosition, amounts: readonly number[], since: string): LikelyPlace[] {
  const marks = amounts.map(() => '?').join(', ');
  const lines = ctx.store.db
    .prepare(
      `SELECT t.id, t.amount_minor, t.payer_name, COALESCE(t.booking_date, t.value_date) AS date
         FROM bank_txn t ${LINE_STATE_JOINS('t')}
        WHERE t.workspace_id = ? AND t.credit_debit = 'CRDT' AND t.reversal_ind = 0 AND t.currency = ?
          AND t.amount_minor IN (${marks}) AND COALESCE(t.booking_date, t.value_date) >= ? AND ${LINE_STATE_EXPR('t')} = 'open'
        ORDER BY date DESC, t.id LIMIT ${LIKELY_MAX}`,
    )
    .all(ctx.workspaceId, position.currency, ...amounts, since) as { id: string; amount_minor: number; payer_name: string | null; date: string }[];
  const receipts = ctx.store.db
    .prepare(
      `SELECT id, amount_minor, counterparty_id, date FROM payment
        WHERE workspace_id = ? AND direction = 'incoming' AND counterparty_kind = 'customer' AND reversal_entry_id IS NULL
          AND currency = ? AND amount_minor IN (${marks}) AND date >= ?
        ORDER BY date DESC, id`,
    )
    .all(ctx.workspaceId, position.currency, ...amounts, since) as { id: string; amount_minor: number; counterparty_id: string | null; date: string }[];
  const out: LikelyPlace[] = lines.map((l) => ({ kind: 'open_bank_line', bankTxnId: l.id, date: l.date, name: l.payer_name, amountMinor: l.amount_minor }));
  for (const r of receipts) {
    if (out.length >= LIKELY_MAX) break;
    const party = resolveContactRef(ctx, r.counterparty_id);
    if ((party?.id ?? r.counterparty_id) === position.customerId) continue;
    out.push({ kind: 'other_customer', paymentId: r.id, date: r.date, name: party?.name ?? null, amountMinor: r.amount_minor });
  }
  return out;
}
