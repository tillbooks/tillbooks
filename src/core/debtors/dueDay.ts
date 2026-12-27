/**
 * D344 part 2 (US-A16.22): THE DAY AN INVOICE COUNTS FROM. One source of truth.
 *
 * An issued invoice keeps the day it printed (`document.due_date`). A customer who was given more time owes it on the
 * agreed day (`invoice_due_extension`, append-only, newest counts). Every reader that asks "is it late, and since
 * when" goes through this file; a reader that restates the printed document reads the column and says so in the sweep
 * guard (`test/debtors/due-date-readers.test.mjs`).
 *
 * A leaf: it reads the workspace context only, so the open items, the interest note, the payment habits, the portal and
 * the content pin can all import it without a cycle.
 */

import type { WorkspaceContext } from '../context.js';

/** Whose day the interest note counts from after an extension (`dunning.interest_after_extension`). */
export const INTEREST_AFTER_EXTENSION = ['new_day', 'original_day'] as const;
export type InterestAfterExtension = (typeof INTEREST_AFTER_EXTENSION)[number];

/** The agreement in force on one invoice. */
export interface DueExtension {
  readonly documentId: string;
  /** The day the invoice prints. */
  readonly originalDay: string;
  /** The day agreed with the customer, never before the printed one. */
  readonly newDay: string;
  /** This agreement's own choice for the interest note, or null for the setting. */
  readonly interestDay: InterestAfterExtension | null;
  /** When it was recorded (an instant) and on which day of the book. */
  readonly recordedAt: string;
  readonly grantedOn: string;
}

/**
 * The agreements in force, by invoice. `knownOn` bounds them to what the book knew on that day (a list as of a past
 * day never uses an agreement made later); without it, everything recorded counts. An invoice whose newest row takes
 * the time back is absent, and so is one that no longer prints the day the agreement was made against. §H-TENANT on
 * both sides of the join.
 */
export function dueExtensions(ctx: WorkspaceContext, knownOn?: string): Map<string, DueExtension> {
  const bound = knownOn ?? '9999-12-31';
  const rows = ctx.store.db
    .prepare(
      `SELECT x.document_id AS documentId, x.original_due_date AS originalDay, x.new_due_date AS newDay,
              x.interest_day AS interestDay, x.created_at AS recordedAt, x.granted_on AS grantedOn
         FROM invoice_due_extension x
         JOIN document d ON d.id = x.document_id AND d.workspace_id = x.workspace_id
                        AND d.due_date = x.original_due_date
        WHERE x.workspace_id = ? AND x.granted_on <= ? AND x.new_due_date IS NOT NULL
          AND x.seq = (SELECT MAX(y.seq) FROM invoice_due_extension y
                        WHERE y.workspace_id = x.workspace_id AND y.document_id = x.document_id AND y.granted_on <= ?)`,
    )
    .all(ctx.workspaceId, bound, bound) as DueExtension[];
  return new Map(rows.map((r) => [r.documentId, r]));
}

/** The day an invoice counts from: the agreed one, else the printed one. */
export function effectiveDueDay(
  extensions: ReadonlyMap<string, DueExtension>,
  documentId: string,
  printedDay: string | null,
): string | null {
  return extensions.get(documentId)?.newDay ?? printedDay;
}

/** Whole calendar days a date lies past the due day, never below zero (UTC calendar arithmetic). */
export function daysPastDue(dueDay: string | null, asOf: string): number {
  if (dueDay === null) return 0;
  const at = (iso: string): number => Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`);
  return Math.max(0, Math.floor((at(asOf) - at(dueDay)) / 86400000));
}

/** The open item fields a due day decides. */
interface DatedItem {
  readonly kind: string;
  readonly documentId: string | null;
  readonly creditedDocumentId: string | null;
  readonly dueDate: string | null;
  readonly originalDueDate: string | null;
  readonly daysOverdue: number;
  readonly overdue: boolean;
}

/**
 * A REMINDER IS ABOUT TODAY. A run may be dated in the past (`propose_dunning_run.asOf`), and its open amounts are then
 * those of that day, but the letter goes out now: an invoice the customer has been given time on since must not be
 * reminded because the run looks back to a day before the agreement. So the reminder run restates the due day of its
 * items from every agreement recorded, and judges the lateness on the letter's day.
 */
export function withDueDayAgreedNow<T extends DatedItem>(ctx: WorkspaceContext, items: readonly T[], letterDay: string): T[] {
  const now = dueExtensions(ctx);
  return items.map((item) => {
    if (item.kind !== 'document' || item.documentId === null || item.creditedDocumentId !== null) return item;
    const dueDate = effectiveDueDay(now, item.documentId, item.originalDueDate);
    if (dueDate === item.dueDate) return item;
    const daysOverdue = daysPastDue(dueDate, letterDay);
    return { ...item, dueDate, daysOverdue, overdue: daysOverdue > 0 };
  });
}

/**
 * Whether the customer has more time than a letter says: the agreed day is later than the one the letter names. It stays
 * so after the agreed day has passed: the letter still names the old day, and its interest and its deadline count from it.
 */
export function agreedLaterThan(extensions: ReadonlyMap<string, DueExtension>, documentId: string, letterDueDay: string | null): boolean {
  const e = extensions.get(documentId);
  return e !== undefined && (letterDueDay === null || e.newDay > letterDueDay);
}
