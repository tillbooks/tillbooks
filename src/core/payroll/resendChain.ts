/**
 * US-Q02.21 (lohn-8): what a returned wage that was paid again rests on, and the hold that keeps it so.
 *
 * A standing run that pays returned transfers again (a "repeat") always has all of this under it:
 *  - the run of the transfer it repeats stands,
 *  - it is the only standing repeat of that transfer,
 *  - the entry its money came back with stands, and covers every standing repeat that names it.
 * `resendRun` (`payout.ts`) checks it when the repeat is written; `resendHoldRefusal` keeps it afterwards, asked by A02's
 * `postEntry` for EVERY reversal, whoever posts it, and once more under the write lock. So a wage is undone from its newest link backwards, and every reader
 * may rely on it: a repeat settles nothing of its own (`settledWages.ts`), one step down the chain is enough to know
 * whether a transfer was paid again (`resentBy`), and what the first run kept for an advance or a claim stays kept.
 *
 * A leaf module beside `reversalChain.js`, so the ledger's browser-pure closure stays browser-pure. READS ONLY.
 * §H-TENANT: every table is read with the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { err, type Err } from '../result.js';
import { isLiveNow } from '../ledger/reversalChain.js';

/** The standing run that already paid this returned transfer again, if any. */
export function resentBy(ctx: WorkspaceContext, itemId: string): string | undefined {
  const rows = ctx.store.db
    .prepare('SELECT r.id, r.entry_id FROM payroll_net_pay_items i JOIN payroll_net_pay_runs r ON r.id = i.run_id AND r.workspace_id = i.workspace_id WHERE i.workspace_id = ? AND i.resends_item_id = ?')
    .all(ctx.workspaceId, itemId) as { id: string; entry_id: string }[];
  return rows.find((r) => isLiveNow(ctx, r.entry_id))?.id;
}

/**
 * What of the money an entry brought back is not used yet, in the book's own currency: its credit on the net-pay account
 * less the standing repeats that name it. Never the amount in the currency of the line: the wage was paid in francs.
 */
export function returnedLeft(ctx: WorkspaceContext, entryId: string, clearing: string): number {
  const credit = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS n
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.entry_id = ? AND l.account_id = ?`,
    )
    .get(ctx.workspaceId, entryId, clearing) as { n: number };
  const used = ctx.store.db
    .prepare('SELECT i.amount_minor, r.entry_id FROM payroll_net_pay_items i JOIN payroll_net_pay_runs r ON r.id = i.run_id AND r.workspace_id = i.workspace_id WHERE i.workspace_id = ? AND i.returned_entry_id = ?')
    .all(ctx.workspaceId, entryId) as { amount_minor: number; entry_id: string }[];
  return used.reduce((n, u) => (isLiveNow(ctx, u.entry_id) ? n - u.amount_minor : n), credit.n);
}

/** The first entry of a chain of reversals that ends at `entryId`: the one a run or a returned amount was booked with. */
function rootOf(ctx: WorkspaceContext, entryId: string): string {
  const row = ctx.store.db
    .prepare(
      `WITH RECURSIVE back(id, target, depth) AS (
         SELECT id, reverses_entry_id, 0 FROM journal_entry WHERE workspace_id = @ws AND id = @id
         UNION ALL SELECT e.id, e.reverses_entry_id, b.depth + 1 FROM journal_entry e JOIN back b ON e.id = b.target WHERE e.workspace_id = @ws AND b.depth < 64)
       SELECT id FROM back ORDER BY depth DESC LIMIT 1`,
    )
    .get({ ws: ctx.workspaceId, id: entryId }) as { id: string } | undefined;
  return row?.id ?? entryId;
}

interface RepeatRow {
  item_id: string;
  run_id: string;
  entry_id: string;
  amount_minor: number;
  resends_item_id: string;
  returned_entry_id: string;
  first_entry_id: string;
}

/**
 * Why the entry `entryId` cannot be reversed now, or undefined. Two cases:
 *  - its reversal would take away what a standing repeat rests on (`resend_stands`, with the runs to reverse first), or
 *  - its reversal would let a repeat stand again whose ground is gone (`resend_basis_gone`).
 */
export function resendHoldRefusal(ctx: WorkspaceContext, entryId: string): Err | undefined {
  const root = rootOf(ctx, entryId);
  const repeats = ctx.store.db
    .prepare(
      `SELECT i.id AS item_id, i.run_id, r.entry_id, i.amount_minor, i.resends_item_id, i.returned_entry_id, fr.entry_id AS first_entry_id
         FROM payroll_net_pay_items i
         JOIN payroll_net_pay_runs r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
         JOIN payroll_net_pay_items f ON f.id = i.resends_item_id AND f.workspace_id = i.workspace_id
         JOIN payroll_net_pay_runs fr ON fr.id = f.run_id AND fr.workspace_id = f.workspace_id
        WHERE i.workspace_id = @ws AND i.resends_item_id IS NOT NULL AND (fr.entry_id = @root OR i.returned_entry_id = @root OR r.entry_id = @root)
        ORDER BY i.id`,
    )
    .all({ ws: ctx.workspaceId, root }) as RepeatRow[];
  if (repeats.length === 0) return undefined;

  if (isLiveNow(ctx, root)) {
    const on = repeats.filter((r) => r.entry_id !== root && isLiveNow(ctx, r.entry_id));
    if (on.length === 0) return undefined;
    return err('resend_stands', {
      entryId,
      // Entries only: who may post but not see wages learns nothing about a run here.
      reverseFirst: [...new Set(on.map((r) => r.entry_id))],
      hint: 'a wage the bank sent back was paid again on this entry: reverse the entry of that payment first (reverseFirst), then this one. Its payment file is then void: do not upload it, and if the bank has it already, leave the payment as it is',
    }) as Err;
  }

  const own = repeats.filter((r) => r.entry_id === root);
  const wanted = new Map<string, number>();
  for (const r of own) wanted.set(r.returned_entry_id, (wanted.get(r.returned_entry_id) ?? 0) + r.amount_minor);
  const clearing = own.length === 0 ? undefined : (ctx.store.db.prepare('SELECT account_id FROM journal_line WHERE entry_id = ? AND debit_minor > 0 LIMIT 1').get(root) as { account_id: string }).account_id;
  for (const r of own) {
    const reason = !isLiveNow(ctx, r.first_entry_id)
      ? 'the run of the returned transfer does not stand any more'
      : resentBy(ctx, r.resends_item_id) !== undefined
        ? 'the returned transfer was paid again by another run'
        : !isLiveNow(ctx, r.returned_entry_id)
          ? 'the entry the money came back with does not stand any more'
          : (wanted.get(r.returned_entry_id) as number) > returnedLeft(ctx, r.returned_entry_id, clearing as string)
            ? 'the money that came back is used by another payment'
            : undefined;
    if (reason !== undefined) {
      return err('resend_basis_gone', { entryId, reason, hint: 'this payment of a returned wage cannot stand again: pay what is still open with payroll_net_pay' }) as Err;
    }
  }
  return undefined;
}
