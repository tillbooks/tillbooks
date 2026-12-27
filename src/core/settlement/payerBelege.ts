/**
 * WHO READS A BELEG OF A SETTLEMENT BOOKING. The invoice the import attaches names its buyer, in its bytes and often
 * in its file name. `settlement.agent_sees_belege` = `withheld` keeps both from a seat that may not see payers
 * (`shown`, the default, is the owner's answer, D319). A person always reads them.
 *
 * Decided by the LINK, never by the bytes: a file is such a Beleg when it, or any stored file with the same content
 * (a copy keeps the hash), is linked to a settlement booking or to the bank line of a payout. A check of the content
 * would miss a compressed PDF and tell a guesser which words the name holds.
 */
import type { WorkspaceContext } from '../context.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import { seesPayers } from './entryText.js';
import { PAYOUT_MATCH_DAYS } from './revenueAccounts.js';

export const AGENT_BELEGE_SETTING = 'settlement.agent_sees_belege';

function belegeShown(ctx: WorkspaceContext): boolean {
  try {
    return getSetting<string>(ctx, AGENT_BELEGE_SETTING) === 'shown';
  } catch {
    return false;
  }
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The content hashes (`stored_file.storage_ref`) this reader may not open or see the name of. Take it once per answer.
 *
 * `payout_line`: the bank lines that are an observed payout, by the match that books them (`payoutsMatching`: money in,
 * the workspace currency, the amount, `PAYOUT_MATCH_DAYS`), booked or not. Never by the events of their entry: a payout
 * whose sales were earned in an earlier quarter, or booked through the clearing account, holds none itself. A line that
 * settles an invoice (`payment_id`) is a customer's transfer of the same amount, not the payout.
 * `settled`: the entry of an event the import booked, the entry that booked events with their payout
 * (`settlement_event_override`), every entry a payout line was ever booked by, and every storno of these.
 */
export function hiddenBelege(ctx: WorkspaceContext): ReadonlySet<string> {
  if (seesPayers(ctx) || belegeShown(ctx)) return NONE;
  const rows = ctx.store.db
    .prepare(
      `WITH RECURSIVE line(id, amount, day) AS (
         SELECT id, amount_minor, COALESCE(booking_date, value_date, substr(created_at, 1, 10)) FROM bank_txn b
          WHERE workspace_id = @ws AND credit_debit = 'CRDT' AND currency = @base AND amount_minor > 0
            AND NOT EXISTS (SELECT 1 FROM bank_line_decision d
                             WHERE d.workspace_id = @ws AND d.bank_txn_id = b.id AND d.payment_id IS NOT NULL AND d.superseded_at IS NULL)
       ), payout_line(id) AS MATERIALIZED (
         SELECT DISTINCT line.id FROM line CROSS JOIN settlement_feed_event p
          WHERE p.workspace_id = @ws AND p.kind = 'bank_payout' AND p.amount_minor = 0 - line.amount
            AND p.day BETWEEN date(line.day, '-' || @days || ' days') AND date(line.day, '+' || @days || ' days')
       ), settled(id) AS (
         SELECT entry_id FROM settlement_event WHERE workspace_id = @ws AND entry_id IS NOT NULL
         UNION
         SELECT entry_id FROM settlement_event_override WHERE workspace_id = @ws AND entry_id IS NOT NULL
         UNION
         SELECT d.entry_id FROM payout_line CROSS JOIN bank_line_decision d
          WHERE d.workspace_id = @ws AND d.bank_txn_id = payout_line.id AND d.entry_id IS NOT NULL AND d.payment_id IS NULL
         UNION
         SELECT e.id FROM settled CROSS JOIN journal_entry e WHERE e.reverses_entry_id = settled.id AND e.workspace_id = @ws
       )
       SELECT f.storage_ref AS ref FROM settled JOIN stored_file f
           ON f.workspace_id = @ws AND f.entity_kind = 'journal_entry' AND f.entity_id = settled.id
       UNION
       SELECT f.storage_ref FROM settled JOIN bank_line_decision d ON d.workspace_id = @ws AND d.entry_id = settled.id
         JOIN stored_file f ON f.workspace_id = @ws AND f.entity_kind = 'bank_txn' AND f.entity_id = d.bank_txn_id
       UNION
       SELECT f.storage_ref FROM payout_line JOIN stored_file f
           ON f.workspace_id = @ws AND f.entity_kind = 'bank_txn' AND f.entity_id = payout_line.id`,
    )
    .all({ ws: ctx.workspaceId, base: baseCurrencyOf(ctx), days: PAYOUT_MATCH_DAYS }) as { ref: string }[];
  return new Set(rows.map((r) => r.ref));
}

/** A file's name as this reader may see it: the stored one, or null with `nameHidden` where it is withheld. */
export function fileNameFor(hidden: ReadonlySet<string>, storageRef: string, filename: string): { filename: string | null; nameHidden?: true } {
  return hidden.has(storageRef) ? { filename: null, nameHidden: true } : { filename };
}
