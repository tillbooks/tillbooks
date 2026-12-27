/**
 * D344 part 2 (US-A16.22): give a customer more time on an invoice already sent, and take it back.
 *
 * The issued invoice is frozen and stays as it is; this writes one append-only row beside it (`invoice_due_extension`,
 * `./caseSchema.ts`) and nothing else: no posting, no change of the document, no letter. What the new day means for
 * lateness, reminders, interest and forecasts is read through `./dueDay.ts`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalText, requireDate, requireString } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/settings.js';
import { workDayOf } from '../time/day.js';
import { listOpenItems } from './openItems.js';
import type { OpenItem } from './openItems.js';
import { issuedInvoice } from './caseCalls.js';
import type { InvoiceRow } from './caseCalls.js';
import { caseWords } from './caseWords.js';
import { writeCase } from './caseWrite.js';
import { dueExtensions, INTEREST_AFTER_EXTENSION } from './dueDay.js';
import type { InterestAfterExtension } from './dueDay.js';

/** The longest reason a row keeps. */
const REASON_MAX = 500;

/** What is open today on the invoice itself: without booked reminder fees, net of its open credit notes. */
export function invoiceOpenMinor(ctx: WorkspaceContext, documentId: string): number | Result {
  const open = listOpenItems(ctx, {});
  if (!open.ok) return open;
  const item = (open.items as OpenItem[]).find(
    (i) => i.kind === 'document' && i.direction === 'incoming' && i.documentId === documentId,
  );
  return item === undefined ? 0 : Math.max(0, item.openMinor - item.dunningFeeMinor - item.creditedOpenMinor);
}

interface HistoryRow {
  id: string;
  original_due_date: string;
  new_due_date: string | null;
  interest_day: InterestAfterExtension | null;
  reason: string | null;
  granted_on: string;
  created_by: string;
  created_at: string;
}

function dueView(ctx: WorkspaceContext, invoice: InvoiceRow): Record<string, unknown> {
  const inForce = dueExtensions(ctx).get(invoice.id);
  const words = caseWords(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT id, original_due_date, new_due_date, interest_day, reason, granted_on, created_by, created_at
         FROM invoice_due_extension WHERE workspace_id = ? AND document_id = ? ORDER BY seq`,
    )
    .all(ctx.workspaceId, invoice.id) as HistoryRow[];
  return {
    documentId: invoice.id,
    number: invoice.number,
    originalDueDate: invoice.due_date,
    dueDate: inForce?.newDay ?? invoice.due_date,
    extended: inForce !== undefined,
    // Each invoice's agreements, oldest first; `newDueDate` null is one taken back.
    extensions: rows.map((r) => ({
      id: r.id,
      originalDueDate: r.original_due_date,
      newDueDate: r.new_due_date,
      interestDay: r.interest_day,
      reason: words(invoice.id, r.reason),
      grantedOn: r.granted_on,
      createdBy: r.created_by,
      createdAt: r.created_at,
    })),
  };
}

export interface ExtendInvoiceDueDateInput {
  documentId?: string;
  newDueDate?: string;
  takeBack?: boolean;
  reason?: string;
  interestDay?: string;
  idempotencyKey?: string;
}

export function extendInvoiceDueDate(ctx: WorkspaceContext, input: ExtendInvoiceDueDateInput): Result {
  const capable = ctx.capabilities.assert('dun');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.documentId, 'documentId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (input.takeBack !== undefined && typeof input.takeBack !== 'boolean') return err('invalid_input', { field: 'takeBack' });
  const takeBack = input.takeBack === true;
  if (takeBack && (input.newDueDate !== undefined || input.interestDay !== undefined)) {
    return err('invalid_input', { field: 'takeBack', reason: 'taking the time back names no new day' });
  }
  if (!takeBack) {
    const badDay = requireDate(input.newDueDate, 'newDueDate');
    if (badDay) return badDay;
  }
  if (input.interestDay !== undefined && !(INTEREST_AFTER_EXTENSION as readonly string[]).includes(input.interestDay)) {
    return err('invalid_input', { field: 'interestDay', allowed: [...INTEREST_AFTER_EXTENSION] });
  }
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  if (reason !== null && reason.length > REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });

  const documentId = input.documentId as string;
  const key = JSON.stringify([documentId, input.idempotencyKey as string]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'extend_invoice_due_date');
  if (replayed !== undefined) return replayed;

  return writeCase(ctx, key, 'extend_invoice_due_date', () => {
    const invoice = issuedInvoice(ctx, documentId);
    if ('ok' in invoice) return invoice;
    const printed = invoice.due_date;
    if (printed === null) return err('no_due_date', { documentId });
    const openMinor = invoiceOpenMinor(ctx, documentId);
    if (typeof openMinor !== 'number') return openMinor;
    if (openMinor <= 0) return err('nothing_open', { documentId, status: invoice.status });

    const inForce = dueExtensions(ctx).get(documentId);
    const newDay = takeBack ? null : (input.newDueDate as string);
    if (newDay === null) {
      if (inForce === undefined) return err('nothing_to_take_back', { documentId, dueDate: printed });
    } else {
      if (newDay < printed) return err('before_original_due_date', { documentId, originalDueDate: printed, newDueDate: newDay });
      if (newDay === (inForce?.newDay ?? printed)) return err('already_due_then', { documentId, dueDate: newDay });
      const maxDays = getSetting<number>(ctx, 'invoices.extension_max_days');
      const days = Math.round((Date.parse(`${newDay}T00:00:00.000Z`) - Date.parse(`${printed}T00:00:00.000Z`)) / 86400000);
      if (maxDays > 0 && days > maxDays) {
        return err('extension_too_long', { documentId, days, maxDays, setting: 'invoices.extension_max_days' });
      }
    }

    const now = ctx.clock.now();
    const id = ctx.ids.next('due');
    ctx.store.db
      .prepare(
        `INSERT INTO invoice_due_extension
           (id, workspace_id, document_id, seq, original_due_date, new_due_date, interest_day, reason, granted_on, created_by, created_at)
         VALUES (?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM invoice_due_extension WHERE workspace_id = ? AND document_id = ?),
                 ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, ctx.workspaceId, documentId, ctx.workspaceId, documentId,
        printed, newDay, input.interestDay ?? null, reason, workDayOf(ctx, now), ctx.actor, now,
      );
    ctx.audit.record({
      entityKind: 'document',
      entityId: documentId,
      action: takeBack ? 'due_extension_taken_back' : 'due_extended',
      actor: ctx.actor,
      at: now,
    });
    return ok({ extensionId: id, ...dueView(ctx, invoice) });
  });
}

export function listInvoiceDueExtensions(ctx: WorkspaceContext, input: { documentId?: string }): Result {
  const guard = requireString(input.documentId, 'documentId');
  if (guard) return guard;
  const invoice = issuedInvoice(ctx, input.documentId as string);
  if ('ok' in invoice) return invoice;
  return ok(dueView(ctx, invoice));
}
