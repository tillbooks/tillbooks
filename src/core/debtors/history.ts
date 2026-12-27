/**
 * What happened with a customer's open invoices («Verlauf» of the Kundenakte, US-A16.21): the reminder letters, the
 * payments and the credits that still wait, newest first. `customer_balance { history: true }` answers it.
 *
 * It begins on the day of the oldest item still open: older payments belong to a story that is closed. An invoice paid in
 * full since then stays in it, so the payment just booked is there. A reversed payment is not, and neither is one taken off
 * the invoice (US-A14.28): they settle nothing.
 *
 * Nothing is stored for it: the letters are the issued dunning items, the payments the allocations of the ledger's own
 * payments (one on an invoice cancelled since is a waiting credit instead, US-A14.26), with the same as-of rule as the open amounts (`allocationsAsOf` in `./openItems.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { liveAllocation } from '../payments/allocationLive.js';
import { releasedDaySql } from '../payments/releasedAllocation.js';
import { dayInZone, workZone } from '../time/day.js';
import type { OpenItem } from './openItems.js';

export interface HistoryEntry {
  kind: 'reminder' | 'payment' | 'credit';
  date: string;
  documentId: string | null;
  number: string | null;
  /** Only a reminder: its level, and the run whose letter it is (`get_dunning_pdf`). */
  level: number | null;
  runId: string | null;
  /** Only a payment and a credit. */
  paymentId: string | null;
  amountMinor: number | null;
  currency: string | null;
}

export function historyOf(ctx: WorkspaceContext, asOf: string, items: readonly OpenItem[], isCustomer: (contactId: string | null) => boolean): HistoryEntry[] {
  const since = items.reduce<string | null>((day, i) => (i.issueDate !== null && (day === null || i.issueDate < day) ? i.issueDate : day), null);
  if (since === null) return [];
  const zone = workZone(ctx);
  const out: HistoryEntry[] = [];

  // §H-TENANT on every table of both joins.
  const letters = ctx.store.db
    .prepare(
      `SELECT i.document_id, i.number, i.level, i.debtor_id, r.id AS run_id, r.run_date, r.issued_at
         FROM dunning_item i
         JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND r.status IN ('issued', 'sent') AND r.run_date BETWEEN ? AND ?
          AND (i.taken_back_on IS NULL OR i.taken_back_on > ?)`,
    )
    .all(ctx.workspaceId, since, asOf, asOf) as { document_id: string; number: string | null; level: number; debtor_id: string; run_id: string; run_date: string; issued_at: string | null }[];
  for (const l of letters) {
    if (!isCustomer(l.debtor_id)) continue;
    out.push({ kind: 'reminder', date: l.issued_at === null ? l.run_date : dayInZone(zone, l.issued_at), documentId: l.document_id, number: l.number, level: l.level, runId: l.run_id, paymentId: null, amountMinor: null, currency: null });
  }

  const payments = ctx.store.db
    .prepare(
      `SELECT p.id AS payment_id, p.date, SUM(a.amount_minor) AS amount_minor, d.id AS document_id, d.number, d.currency, d.contact_id
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
         JOIN document d ON d.id = a.target_id AND d.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'document' AND d.type = 'invoice' AND ${liveAllocation('a')} AND p.date BETWEEN ? AND ?
          AND (p.reversal_entry_id IS NULL
               OR (SELECT e.date FROM journal_entry e WHERE e.id = p.reversal_entry_id AND e.workspace_id = p.workspace_id) > ?)
          AND COALESCE(${releasedDaySql('a')}, '9999-99-99') > ?
        GROUP BY p.id, d.id`,
    )
    .all(ctx.workspaceId, since, asOf, asOf, asOf) as { payment_id: string; date: string; amount_minor: number; document_id: string; number: string | null; currency: string; contact_id: string | null }[];
  for (const p of payments) {
    if (!isCustomer(p.contact_id)) continue;
    out.push({ kind: 'payment', date: p.date, documentId: p.document_id, number: p.number, level: null, runId: null, paymentId: p.payment_id, amountMinor: p.amount_minor, currency: p.currency });
  }

  for (const i of items) {
    if (i.kind !== 'on_account' || i.direction !== 'incoming' || i.issueDate === null) continue;
    out.push({ kind: 'credit', date: i.issueDate, documentId: null, number: null, level: null, runId: null, paymentId: i.paymentId, amountMinor: -i.openMinor, currency: i.currency });
  }

  return out.sort((a, b) => b.date.localeCompare(a.date) || (a.number ?? '').localeCompare(b.number ?? '') || a.kind.localeCompare(b.kind));
}
