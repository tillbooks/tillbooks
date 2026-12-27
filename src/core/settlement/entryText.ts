/**
 * WHO READS THE TEXT OF A SETTLEMENT BOOKING. The import writes the producer's own words into the journal entry
 * (`importSettlement.ts`: the event's description and its counterparty, "Kauf - <name>"), and `reverse_entry` copies
 * them onto the storno. The decision on the payer (DECISIONS.md, the Umsatz review, point 6) masks email and name for
 * an agent seat unless `settlement.agent_sees_email` is `shown`, so every read that sends a journal entry's text out
 * asks here first. A person's view is never touched.
 *
 * The whole text is withheld, not a name cut out of it: the producer may write the payer into its own description
 * without naming a counterparty, and nothing in the text says which word is a person. The rule reads the FACT that a
 * settlement event booked the entry (`settlement_event.entry_id`), never the text and never the entry's `source`.
 *
 * Kept apart from `review.ts` so the ledger and report reads can use it without loading the feed.
 */
import type { Database } from 'better-sqlite3';
import type { WorkspaceContext } from '../context.js';
import { isGovernedSeat } from '../access/capability.js';
import { getSetting } from '../settings/settings.js';

/**
 * The refs of a settlement event that name a thing, never a person. The refs are the producer's free-form map, so a
 * payer may stand under any other key (`customer`, `billingAddress`): a reader who may not see payers reads and
 * searches only these. A key joins the list only when its value is minted by a system for a thing: a processor's id of a
 * payment, refund, dispute, balance movement or payout; a platform's id of an order, booking or session; a running
 * document number. `customerId` stays out (it stands for the payer), `receipt` and `subscription` do too (free text at
 * some producers).
 */
export const PAYER_FREE_REFS = [
  'chargeId', 'paymentId', 'paymentIntentId', 'refundId', 'disputeId', 'balanceTransactionId', 'stripeBalanceTransactionId', 'payoutId', 'transferId', 'feeOf',
  'orderId', 'orderNumber', 'bookingId', 'sessionId', 'liveSessionId',
  'invoiceNumber', 'selfBillNumber',
] as const;

/** `settlement.agent_sees_email`: `masked` (default and fallback) | `shown`. */
export function agentSeesEmail(ctx: WorkspaceContext): boolean {
  try {
    return getSetting<string>(ctx, 'settlement.agent_sees_email') === 'shown';
  } catch {
    return false;
  }
}

/** May this reader see who paid? A person always; a governed seat only when the company says `shown`. */
export function seesPayers(ctx: WorkspaceContext): boolean {
  return !isGovernedSeat(ctx.store, ctx.actor) || agentSeesEmail(ctx);
}

/** From this many questions on, a read is a list: the withheld ids are then loaded once instead of asked one by one. */
const LIST_FROM = 25;

/**
 * Is this entry's text withheld from this reader: the entry, or an entry it reverses at any depth, was booked by a
 * settlement event. For a reader who sees payers it asks nothing. One entry is walked up its reversal chain; a list
 * loads the withheld ids once. CROSS JOIN pins the join order in both: no ANALYZE runs here, and left to itself the
 * planner walks every settlement event per entry (seconds on 20'000 entries).
 */
export function entryTextHidden(ctx: WorkspaceContext): (entryId: string) => boolean {
  return seesPayers(ctx) ? () => false : settlementText(ctx);
}

/**
 * The same question asked of the open books AND of a backup of them: withheld when either says so. An entry that is gone
 * from one of the two files can no longer say there who paid (spec G04 §0d, a posted entry that differs).
 */
export function entryTextHiddenInEither(ctx: WorkspaceContext, snapshot: Database): (entryId: string) => boolean {
  if (seesPayers(ctx)) return () => false;
  const here = settlementText(ctx);
  const has = (table: string): boolean => snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
  const there = has('settlement_event') && has('journal_entry') ? settlementText(ctx, snapshot) : () => false;
  return (entryId) => here(entryId) || there(entryId);
}

/** The fact alone, whoever reads: a settlement event booked this entry, or an entry it reverses at any depth. */
export function settlementText(ctx: WorkspaceContext, db: Database = ctx.store.db): (entryId: string) => boolean {
  const ws = ctx.workspaceId;
  const one = db.prepare(
    `WITH RECURSIVE chain(id) AS (
       SELECT id FROM journal_entry WHERE workspace_id = @ws AND id = @id
       UNION
       SELECT e.reverses_entry_id FROM chain CROSS JOIN journal_entry e
        WHERE e.id = chain.id AND e.workspace_id = @ws AND e.reverses_entry_id IS NOT NULL
     )
     SELECT 1 AS hit FROM chain CROSS JOIN settlement_event s WHERE s.workspace_id = @ws AND s.entry_id = chain.id LIMIT 1`,
  );
  const allOf = (): Set<string> =>
    new Set(
      (
        db
          .prepare(
            `WITH RECURSIVE settled(id) AS (
               SELECT entry_id FROM settlement_event WHERE workspace_id = @ws
               UNION
               SELECT e.id FROM settled CROSS JOIN journal_entry e
                WHERE e.reverses_entry_id = settled.id AND e.workspace_id = @ws
             )
             SELECT id FROM settled`,
          )
          .all({ ws }) as { id: string }[]
      ).map((r) => r.id),
    );
  let asked = 0;
  let all: Set<string> | undefined;
  return (entryId) => {
    asked += 1;
    if (asked <= LIST_FROM) return one.get({ ws, id: entryId }) !== undefined;
    all ??= allOf();
    return all.has(entryId);
  };
}

/**
 * The producer's own words for ONE event of its feed, as this reader may see them (`settlement_payout_for_bank_line`,
 * `settlement_open_payouts`): an entry's text is built from them, so the same reader reads both or neither. A text
 * that is withheld says so (`descriptionHidden`); an event the feed gave no words stays plain null.
 */
export function producerTextFor(ctx: WorkspaceContext): (text: string | null | undefined) => { description: string | null; descriptionHidden?: true } {
  const shown = seesPayers(ctx);
  return (text) => {
    if (text === null || text === undefined || text.length === 0) return { description: null };
    return shown ? { description: text } : { description: null, descriptionHidden: true };
  };
}

/**
 * Is a kept file withheld from this reader: a report (F01) drew it for someone who sees payers, and it carries the text
 * of a settlement booking. The mark stands on the CONTENT (`stored_file_blob.names_payers`), decided when the file was
 * drawn: a second filing of the same bytes, another record it hangs on, or a deleted report changes nothing about it.
 */
export function fileContentNamesPayers(ctx: WorkspaceContext, sha256: string): boolean {
  if (seesPayers(ctx)) return false;
  return ctx.store.db.prepare('SELECT 1 AS hit FROM stored_file_blob WHERE workspace_id = ? AND sha256 = ? AND names_payers = 1').get(ctx.workspaceId, sha256) !== undefined;
}

/**
 * Is the file of this report run withheld from this reader, for the repeated run that hands the first one's file back.
 * A run that is gone no longer says what its file holds, so it reads as withheld.
 */
export function reportRunWithheld(ctx: WorkspaceContext, runId: string): boolean {
  if (seesPayers(ctx)) return false;
  const run = ctx.store.db.prepare('SELECT names_payers AS named FROM report_runs WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId) as { named: number } | undefined;
  return run === undefined || run.named !== 0;
}

/** The entry's text as this reader may see it: null where it is withheld. */
export function entryTextFor(ctx: WorkspaceContext): (entryId: string, text: string | null) => string | null {
  const hidden = entryTextHidden(ctx);
  return (entryId, text) => (text === null || hidden(entryId) ? null : text);
}
