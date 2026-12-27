/**
 * Which decision on a bank line an entry belongs to. A decision may book more than the entry it claims: a foreign card
 * line posts its conversion entry too (the decision names it, no claim does), and a payout posts the parts of an earlier
 * MWST period under its own minted key. `agent_booked` counts all of them as one booking, and `undo_bookings`
 * finds the one line from any of them. Read only, tenant-bound, nothing inferred from texts or amounts.
 */
import type { WorkspaceContext } from '../context.js';

export interface BankDecision {
  link: string;
  line: string;
}

const PAYOUT_SIDE = 'payout-side-';

/** `live`: only a decision that stands. Else the newest one, superseded or not. The one that BOOKED wins over a match. */
export function bankDecisionOf(ctx: WorkspaceContext, entryId: string, live: boolean): BankDecision | undefined {
  const db = ctx.store.db;
  const own = db
    .prepare(
      `SELECT d.link_id AS link, d.bank_txn_id AS line FROM bank_line_decision d
        WHERE d.workspace_id = ? ${live ? 'AND d.superseded_at IS NULL' : ''}
          AND d.link_id IN (SELECT c.link_id FROM bank_line_claim c WHERE c.workspace_id = ? AND c.entry_id = ? ${live ? 'AND c.released_at IS NULL' : ''}
                            UNION SELECT x.link_id FROM bank_line_decision x WHERE x.workspace_id = ? AND x.entry_id = ?)
        ORDER BY (d.state = 'booked') DESC, d.rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, ctx.workspaceId, entryId, ctx.workspaceId, entryId) as BankDecision | undefined;
  if (own !== undefined) return own;
  const entry = db.prepare("SELECT idempotency_key AS k FROM journal_entry WHERE workspace_id = ? AND id = ? AND source = 'camt'").get(ctx.workspaceId, entryId) as { k: string | null } | undefined;
  const key = entry?.k ?? '';
  if (!key.startsWith(PAYOUT_SIDE)) return undefined;
  return db
    .prepare(
      `SELECT d.link_id AS link, d.bank_txn_id AS line FROM bank_line_decision d
        WHERE d.workspace_id = ? ${live ? 'AND d.superseded_at IS NULL' : ''}
          AND substr(?, 1, length('${PAYOUT_SIDE}' || d.bank_txn_id || '-')) = '${PAYOUT_SIDE}' || d.bank_txn_id || '-'
        ORDER BY d.rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, key) as BankDecision | undefined;
}
