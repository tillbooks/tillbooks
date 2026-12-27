/**
 * What the numbers of sales leave for the check before filing (A43 §2b), read from the books as they stand; nothing here is
 * stored:
 *
 *  - `waits`: a sale or refund with the number of an issued invoice, and nobody said what it is.
 *  - `booked_beside`: such a sale is on the books as turnover (`bookings.ts`), and nobody said that it is one of its own: the
 *    invoice and the sale may be the same money (a book from before, or `settlement.same_event_again` = `book`). Also one
 *    somebody said pays an invoice whose turnover stands.
 *  - `own_as_payment`, `payment_elsewhere`, `payment_unplaced`: it was booked as the payment of an invoice, and by today's
 *    answers it is a sale of its own, a payment of another source, or open.
 *  - `payment_numbered`: booked as a payment of another source (§2c), and its number is that of an invoice too: no turnover is
 *    doubled, but the money may belong to the invoice.
 *  - `unknown_number`: an open sale read before TILL kept the numbers. Its own file or pull tells it.
 *  - `rest`: a sale paid an invoice and brought more than was open: the rest stands on the clearing account.
 *  - `left_out`: a sale a person kept off the books because of its number: its money stands on the clearing account once
 *    the payout is booked.
 *
 * §H-TENANT: every query names the workspace, the system and the processor.
 */

import type { WorkspaceContext } from '../context.js';
import { activeOverridesOf } from './overrides.js';
import { latestFigures } from './restated.js';
import { InvoiceQuestions } from './saleInvoice.js';
import { openSalesNow } from './openNow.js';
import { judgeSale } from './saleJudge.js';
import type { BookedName } from './saleJudge.js';
import { SourcePairs } from './salePair.js';

const LISTED = 50;

export interface SaleFinding {
  system: string;
  processor: string;
  what: 'waits' | 'unknown_number' | 'rest' | 'left_out' | Exclude<BookedName, 'booked_unplaced'>;
  from: string;
  to: string;
  events: number;
  /** For `rest` the rests alone, else the sales and refunds. */
  amountMinor: number;
  /** The first of them (at most 50). */
  list: { eventId: string; day: string; amountMinor: number; documentId: string | null; number: string | null }[];
}

interface Row {
  eventId: string;
  kind: string;
  day: string;
  amountMinor: number;
  netMinor: number;
  vatMinor: number | null;
  numbered: number;
}

export function saleFindingsOf(ctx: WorkspaceContext, periodStart: string, periodEnd: string): { findings: SaleFinding[]; waiting: (system: string, processor: string, eventId: string) => boolean } {
  const db = ctx.store.db;
  const found = new Map<string, SaleFinding>();
  const waiting = new Set<string>();
  const sources = db
    .prepare(
      `SELECT DISTINCT source_system AS system, source_processor AS processor FROM settlement_feed_event
        WHERE workspace_id = ? AND kind IN ('sale', 'refund') AND day <= ? ORDER BY 1, 2`,
    )
    .all(ctx.workspaceId, periodEnd) as { system: string; processor: string }[];
  const paidOf = db.prepare('SELECT amount_minor AS paid FROM payment WHERE workspace_id = ? AND journal_entry_id = ?');
  const pairs = new SourcePairs(ctx);
  const { bookings } = pairs;
  let shared: InvoiceQuestions | undefined;
  for (const { system, processor } of sources) {
    const q = new InvoiceQuestions(ctx, system, processor, shared);
    shared ??= q;
    // Without an issued document no number can name one; what somebody left out, or said to pay one, is looked at all the same.
    const answers = q.lastAnswers();
    const documents = q.documents().size > 0;
    if (!documents && ![...answers.values()].some((a) => a.answer === 'left_out' || a.answer === 'pays_invoice')) continue;
    const add = (what: SaleFinding['what'], e: Row, amountMinor: number, doc: { documentId: string; number: string } | null): void => {
      const key = JSON.stringify([system, processor, what]);
      const f = found.get(key) ?? { system, processor, what, from: e.day, to: e.day, events: 0, amountMinor: 0, list: [] };
      f.to = e.day;
      f.events += 1;
      f.amountMinor += amountMinor;
      if (f.list.length < LISTED) f.list.push({ eventId: e.eventId, day: e.day, amountMinor, documentId: doc?.documentId ?? null, number: doc?.number ?? null });
      found.set(key, f);
    };
    const open = new Set(openSalesNow(ctx, { system, processor }, pairs).map((e) => e.eventId));
    const kept = activeOverridesOf(ctx, system, processor, undefined, periodEnd);
    const standing = bookings.standing({ system, processor }, periodEnd);
    // A sale from before the period whose booking came to stand in it.
    const entered = bookings.enteredIn({ system, processor }, periodStart, periodEnd);
    const rows = db
      .prepare(
        `SELECT f.event_id AS eventId, f.kind, f.day, f.amount_minor AS amountMinor, f.net_minor AS netMinor, f.vat_minor AS vatMinor,
                EXISTS (SELECT 1 FROM settlement_event_document d WHERE d.workspace_id = f.workspace_id AND d.source_system = f.source_system AND d.source_processor = f.source_processor AND d.event_id = f.event_id) AS numbered
           FROM settlement_feed_event f
          WHERE f.workspace_id = ? AND f.source_system = ? AND f.source_processor = ? AND f.kind IN ('sale', 'refund') AND f.day >= ? AND f.day <= ?
          ORDER BY f.day, f.rowid`,
      )
      .all(ctx.workspaceId, system, processor, entered.size > 0 ? '0000-01-01' : periodStart, periodEnd) as Row[];
    for (const row of rows) {
      if (row.day < periodStart && !entered.has(row.eventId)) continue;
      const last = answers.get(row.eventId);
      if (!documents && last?.answer !== 'left_out' && last?.answer !== 'pays_invoice') continue;
      const e = { ...row, ...latestFigures(ctx, system, processor, row), day: row.day };
      const booked = standing.get(e.eventId) ?? [];
      const payment = booked.find((b) => b.as === 'pays_invoice');
      if (payment !== undefined && last?.answer === 'pays_invoice') {
        const paid = (paidOf.get(ctx.workspaceId, payment.entryId) as { paid: number } | undefined)?.paid;
        const rest = paid === undefined ? 0 : Math.abs(e.amountMinor) - paid;
        const doc = last.documentId === null ? undefined : [...q.documentById(last.documentId, 'invoice'), ...q.documentById(last.documentId, 'credit_note')][0];
        if (rest !== 0) add('rest', e, e.amountMinor < 0 ? -rest : rest, doc ?? null);
      }
      const keep = kept.get(e.eventId);
      if (booked.length === 0 && row.day < periodStart) continue;
      if (last?.answer === 'left_out' && keep?.source === 'handled_outside' && keep.entryId === null) {
        add('left_out', e, e.amountMinor, null);
        continue;
      }
      // On the books: what it was booked as decides, never how it would be taken today.
      if (booked.length > 0) {
        const judged = payment === undefined && q.invoicesOf(e) === null ? null : judgeSale(pairs, q, e, booked);
        if (judged !== null && judged.cell.name !== null && judged.cell.about === 'invoice') {
          const documents = judged.says.is === 'invoice' ? judged.says.documents : [];
          add(judged.cell.name as SaleFinding['what'], e, judged.booking.amountMinor ?? e.amountMinor, documents.length === 1 ? (documents[0] ?? null) : null);
        }
        continue;
      }
      if (last?.answer === 'own' || last?.answer === 'payment_of') continue;
      const asked = open.has(e.eventId) ? q.of(e) : null;
      if (asked !== null) {
        waiting.add(JSON.stringify([system, processor, e.eventId]));
        add('waits', e, e.amountMinor, asked.candidates.length === 1 ? (asked.candidates[0] ?? null) : null);
        continue;
      }
      if (q.statement() !== 'own_numbers' && open.has(e.eventId) && row.numbered === 0 && q.hold && q.candidatesOf(e).length === 0 && q.numbersOf(e.eventId).size === 0) add('unknown_number', e, e.amountMinor, null);
    }
  }
  return { findings: [...found.values()], waiting: (system, processor, eventId) => waiting.has(JSON.stringify([system, processor, eventId])) };
}
