/**
 * What the person SAW when they pressed (`seenOpen`), and what is so after it (`after`).
 *
 * THE CLASS. A page shows an invoice with 1'000.00 open, a colleague, a bank line or another tab books 400.00 on it, and
 * the page's own 400.00 is then booked a second time: 600.00 is open, so nothing refuses it. A page cannot find out by
 * guessing whether its figures are old, because the money may move between its last read and the posting. So the caller
 * says what it showed, per named document, and the posting transaction compares it with the books under the write lock:
 * a difference is `open_amount_changed { documents: [{ documentId, number, seenOpenMinor, openMinor }] }` and nothing is
 * booked. The shape follows `expectSettledMinor` of the reversal verbs: optional, and a caller that does not state it is
 * not judged and is answered exactly as before. A replay under the same key is answered before this is asked.
 *
 * MONEY RECEIVED ONLY. A payment out keeps the rules it had: `seenOpen` with `outgoing` is an input error, never a judgement.
 *
 * A RECEIPT THAT CAME IN WITHOUT AN INVOICE (a bank line, a colleague) leaves every open amount as it was, so the open
 * amount alone cannot tell that the same money is booked already. `seenUnassignedMinor` says what the page showed as not
 * assigned for this customer in the document's currency (`unassigned` of the worklist); it is compared in the same place
 * and answered beside the open amount. Optional like the rest: without it only the open amount is judged.
 *
 * THE FIGURE is `payableMinor` of `list_open_items { worklist: true }`: what a payment can still settle on the document,
 * its booked Mahngebühr with it and its open credit notes off. Both come from `payablePosition`, so a page that sends
 * back what it was given is refused only when the books moved. §H-TENANT: a document of another workspace is `not_found`.
 */
import type { WorkspaceContext } from '../context.js';
import { payablePosition, type PayablePosition } from '../debtors/openItems.js';
import type { Result } from '../result.js';
import { err } from '../result.js';
import type { PlannedRow } from './payment.js';

export interface SeenOpen {
  documentId: string;
  /** The open amount on the caller's screen, in the document's currency. */
  seenOpenMinor: number;
  /** What the screen said is not assigned yet for this customer in that currency (`WorklistCustomer.unassigned`). */
  seenUnassignedMinor?: number;
}

/**
 * What a payment leaves behind, answered only to a caller that said what it saw; every figure in the named documents'
 * currency. Left out where one currency cannot say it: named documents in several, or a rest on account that is held in
 * another currency than theirs.
 */
export interface AfterPayment {
  /** What the named invoices still needed and this money does not bring. */
  missingMinor: number;
  /** Money beyond what they needed: a Guthaben of the customer. */
  surplusMinor: number;
  /** What the customer still owes on all their invoices. */
  owedMinor: number;
}

interface NamedDoc {
  id: string;
  number: string | null;
  currency: string;
  contact_id: string | null;
  credited_document_id: string | null;
}

const named = (ctx: WorkspaceContext, id: string) =>
  ctx.store.db.prepare('SELECT id, number, currency, contact_id, credited_document_id FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as NamedDoc | undefined;

/** The shape of `seenOpen`: money received, a non-empty list, one amount per document. Null when it is absent or well formed. */
export function guardSeenOpen(value: unknown, direction = 'incoming'): Result | null {
  if (value === undefined) return null;
  if (direction !== 'incoming') return err('invalid_input', { field: 'seenOpen', reason: 'only for money received' });
  if (!Array.isArray(value) || value.length === 0) return err('invalid_input', { field: 'seenOpen', reason: 'one entry per named document' });
  const ids = new Set<string>();
  for (const [i, v] of (value as (SeenOpen | null)[]).entries()) {
    if (v === null || typeof v !== 'object' || typeof v.documentId !== 'string' || v.documentId === '') return err('invalid_input', { field: `seenOpen[${i}].documentId` });
    if (!Number.isSafeInteger(v.seenOpenMinor) || v.seenOpenMinor < 0) return err('invalid_input', { field: `seenOpen[${i}].seenOpenMinor`, reason: 'a whole, non-negative amount in minor units' });
    if (v.seenUnassignedMinor !== undefined && (!Number.isSafeInteger(v.seenUnassignedMinor) || v.seenUnassignedMinor < 0)) return err('invalid_input', { field: `seenOpen[${i}].seenUnassignedMinor`, reason: 'a whole, non-negative amount in minor units' });
    if (ids.has(v.documentId)) return err('invalid_input', { field: `seenOpen[${i}].documentId`, reason: 'duplicate_document' });
    ids.add(v.documentId);
  }
  return null;
}

/** `open_amount_changed` naming every document whose open amount, or whose customer's unassigned money, is not what was shown; or null. */
export function openAmountChanged(ctx: WorkspaceContext, seen: readonly SeenOpen[] | undefined): Result | null {
  if (seen === undefined) return null;
  const now = payablePosition(ctx);
  const documents = [];
  for (const s of seen) {
    const doc = named(ctx, s.documentId);
    if (doc === undefined) return err('not_found', { documentId: s.documentId });
    const openMinor = now.payableMinor(s.documentId);
    const unassigned = s.seenUnassignedMinor === undefined ? {} : { seenUnassignedMinor: s.seenUnassignedMinor, unassignedMinor: now.unassignedMinor(now.partyOfDocument(doc), doc.currency) };
    if (openMinor !== s.seenOpenMinor || unassigned.unassignedMinor !== unassigned.seenUnassignedMinor) documents.push({ documentId: s.documentId, number: doc.number, seenOpenMinor: s.seenOpenMinor, openMinor, ...unassigned });
  }
  if (documents.length === 0) return null;
  return err('open_amount_changed', { documents, hint: 'the open amount changed since it was read: read it again and decide on the new one' });
}

/** The invoice a planned row takes from: its own, or the one a Mahngebühr rides on. */
function documentOf(ctx: WorkspaceContext, row: PlannedRow): string {
  if (row.targetKind !== 'dunning_fee') return row.targetId;
  const item = ctx.store.db.prepare('SELECT document_id FROM dunning_item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, row.targetId) as { document_id: string } | undefined;
  return item?.document_id ?? row.targetId;
}

/**
 * What a plan leaves, from the books as they are BEFORE it is written. After the write `settledAfter` puts the ledger's
 * own figures in, so the message after a booking never repeats a forecast.
 */
export function afterPayment(ctx: WorkspaceContext, plan: { rows: readonly PlannedRow[]; onAccountMinor: number; currency: string }, seen: readonly SeenOpen[]): AfterPayment | null {
  const now = payablePosition(ctx);
  const taken = new Map<string, { cash: number; all: number }>();
  for (const row of plan.rows) {
    const id = documentOf(ctx, row);
    const held = taken.get(id) ?? { cash: 0, all: 0 };
    taken.set(id, { cash: held.cash + row.allocatedMinor, all: held.all + row.settlementMinor });
  }
  const ids = new Set([...seen.map((s) => s.documentId), ...taken.keys()]);
  const currencies = new Set([...ids].map((id) => named(ctx, id)?.currency));
  if (currencies.size > 1 || (plan.onAccountMinor > 0 && !currencies.has(plan.currency))) return null;
  let missingMinor = 0;
  let surplusMinor = plan.onAccountMinor;
  let settled = 0;
  for (const id of ids) {
    const due = now.payableMinor(id);
    const got = taken.get(id) ?? { cash: 0, all: 0 };
    missingMinor += Math.max(0, due - got.cash);
    surplusMinor += Math.max(0, got.all - due);
    settled += Math.min(due, got.all);
  }
  return { missingMinor, surplusMinor, owedMinor: Math.max(0, owedOf(ctx, now, seen) - settled) };
}

export function settledAfter(ctx: WorkspaceContext, forecast: AfterPayment, seen: readonly SeenOpen[]): AfterPayment {
  return { ...forecast, owedMinor: owedOf(ctx, payablePosition(ctx), seen) };
}

/** What the customer of the named documents still owes, in those documents' currency. */
function owedOf(ctx: WorkspaceContext, now: PayablePosition, seen: readonly SeenOpen[]): number {
  const doc = named(ctx, seen[0]!.documentId);
  return doc === undefined ? 0 : now.owedMinor(now.partyOfDocument(doc), doc.currency);
}
