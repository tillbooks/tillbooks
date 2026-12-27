/**
 * D344 part 2 (US-A16.23): what customers held back, as the book knows it. One reader for the open items, the reminder
 * run, Pendenzen and the verbs.
 *
 * A leaf: it reads the workspace context only, so `./openItems.ts` and the reminder run can import it without a cycle.
 * The record says what somebody NOTED; how much of it still counts is judged against what is open on the invoice
 * (`standingMinor`), by the reader, never written by a payment. So a payment taken back brings a record back by itself.
 */

import type { WorkspaceContext } from '../context.js';

/**
 * How a note ends. `withdrawn` is the note taken back: nothing is held back (noted by mistake, or the customer holds
 * nothing back any more). It says nothing about money and claims no booking, so no reader of `accepted`, `credited` or
 * `written_off` counts it.
 */
export const HELD_BACK_OUTCOMES = ['paid', 'credited', 'written_off', 'accepted', 'withdrawn'] as const;
export type HeldBackOutcome = (typeof HELD_BACK_OUTCOMES)[number];

/** The newest state of one record. */
export interface HeldBackRow {
  readonly heldBackId: string;
  readonly seq: number;
  readonly documentId: string;
  readonly amountMinor: number;
  readonly reasonCode: string;
  readonly note: string | null;
  readonly assigneeUserId: string | null;
  readonly followUpOn: string | null;
  readonly state: 'open' | 'settled';
  readonly outcome: HeldBackOutcome | null;
  readonly settleNote: string | null;
  readonly recordedOn: string;
  readonly recordedBy: string;
  readonly recordedAt: string;
}

/**
 * The newest state of every record, oldest record first. `knownOn` bounds it to what the book knew on that day (a list
 * as of a past day never shows a note made later). §H-TENANT on the row, on the inner read and on the invoice.
 */
export function heldBackRows(ctx: WorkspaceContext, by: { knownOn?: string; documentId?: string; heldBackId?: string } = {}): HeldBackRow[] {
  const bound = by.knownOn ?? '9999-12-31';
  const clauses: string[] = [];
  const params: string[] = [];
  if (by.documentId !== undefined) {
    clauses.push('AND x.document_id = ?');
    params.push(by.documentId);
  }
  if (by.heldBackId !== undefined) {
    clauses.push('AND x.held_back_id = ?');
    params.push(by.heldBackId);
  }
  return ctx.store.db
    .prepare(
      `SELECT x.held_back_id AS heldBackId, x.seq, x.document_id AS documentId, x.amount_minor AS amountMinor,
              x.reason_code AS reasonCode, x.note, x.assignee_user_id AS assigneeUserId, x.follow_up_on AS followUpOn,
              x.state, x.outcome, x.settle_note AS settleNote, x.recorded_on AS recordedOn, x.recorded_by AS recordedBy,
              x.recorded_at AS recordedAt
         FROM invoice_held_back x
         JOIN document d ON d.id = x.document_id AND d.workspace_id = x.workspace_id
        WHERE x.workspace_id = ? AND x.recorded_on <= ?
          AND x.seq = (SELECT MAX(y.seq) FROM invoice_held_back y
                        WHERE y.workspace_id = x.workspace_id AND y.held_back_id = x.held_back_id AND y.recorded_on <= ?)
          ${clauses.join(' ')}
        ORDER BY x.recorded_at, x.rowid`,
    )
    .all(ctx.workspaceId, bound, bound, ...params) as HeldBackRow[];
}

/** The amounts noted on open records, added up by invoice. */
export function heldBackByInvoice(ctx: WorkspaceContext, knownOn?: string): Map<string, number> {
  const sums = new Map<string, number>();
  for (const r of heldBackRows(ctx, knownOn === undefined ? {} : { knownOn })) {
    if (r.state === 'open') sums.set(r.documentId, (sums.get(r.documentId) ?? 0) + r.amountMinor);
  }
  return sums;
}

/** What is open on an invoice itself: no reminder fee, net of its open credit notes. */
export function openOnInvoice(item: { readonly openMinor: number; readonly dunningFeeMinor: number; readonly creditedOpenMinor: number } | undefined): number {
  return item === undefined ? 0 : Math.max(0, item.openMinor - item.dunningFeeMinor - item.creditedOpenMinor);
}

/** How much of what was noted still counts: never more than what is open on the invoice itself. */
export function standingMinor(notedMinor: number, openMinor: number): number {
  return Math.min(notedMinor, Math.max(0, openMinor));
}

/** The invoices with a record ended `accepted`, so a book without one reads no further. */
export function invoicesWithAccepted(ctx: WorkspaceContext): Set<string> {
  return new Set(heldBackRows(ctx).filter((r) => r.outcome === 'accepted').map((r) => r.documentId));
}

/**
 * THE ONE READER of what the company accepted and has not booked yet, by invoice: what keeps the invoice out of a run
 * under `leave_out` (`dunning/heldBack.ts`) and what Pendenzen shows under either value. `openOf` is what is open on the
 * invoice itself (`openOnInvoice`); the answer is never more than that and never 0. It is: the amounts of the records ended `accepted`, less the
 * credit notes and write-offs booked on the invoice since the first of them was noted. Records ended `credited` or
 * `written_off` use up their own share of those bookings first, so one credit note never answers for two amounts.
 * §H-TENANT on every table of every read.
 */
export function acceptedNotBooked(ctx: WorkspaceContext, openOf: (documentId: string) => number, knownOn?: string): Map<string, number> {
  const byInvoice = new Map<string, HeldBackRow[]>();
  for (const r of heldBackRows(ctx, knownOn === undefined ? {} : { knownOn })) if (r.state === 'settled') byInvoice.set(r.documentId, [...(byInvoice.get(r.documentId) ?? []), r]);
  const out = new Map<string, number>();
  const sum = (rows: readonly HeldBackRow[]): number => rows.reduce((n, r) => n + r.amountMinor, 0);
  for (const [documentId, rows] of byInvoice) {
    const accepted = rows.filter((r) => r.outcome === 'accepted');
    if (accepted.length === 0) continue;
    const notedAt = (ctx.store.db
      .prepare(
        `SELECT MIN(recorded_at) AS at FROM invoice_held_back
          WHERE workspace_id = ? AND held_back_id IN (${accepted.map(() => '?').join(', ')})`,
      )
      .get(ctx.workspaceId, ...accepted.map((r) => r.heldBackId)) as { at: string }).at;
    const booked = (ctx.store.db
      .prepare(
        `SELECT COALESCE((SELECT SUM(c.total_minor)
                   FROM document c JOIN journal_entry e ON e.id = c.posted_entry_id AND e.workspace_id = c.workspace_id
                  WHERE c.workspace_id = @ws AND c.type = 'credit_note' AND c.credited_document_id = @doc AND e.status = 'posted' AND e.created_at >= @since
                    AND NOT EXISTS (SELECT 1 FROM journal_entry x WHERE x.workspace_id = c.workspace_id AND x.reverses_entry_id = e.id AND x.status = 'posted')), 0)
              + COALESCE((SELECT SUM(a.writeoff_minor)
                   FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
                  WHERE a.workspace_id = @ws AND a.target_kind = 'document' AND a.target_id = @doc AND p.reversal_entry_id IS NULL AND a.created_at >= @since), 0) AS minor`,
      )
      .get({ ws: ctx.workspaceId, doc: documentId, since: notedAt }) as { minor: number }).minor;
    const claimed = sum(rows.filter((r) => r.outcome === 'credited' || r.outcome === 'written_off'));
    const left = standingMinor(sum(accepted) - Math.max(0, booked - claimed), openOf(documentId));
    if (left > 0) out.set(documentId, left);
  }
  return out;
}
