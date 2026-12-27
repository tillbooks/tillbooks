/**
 * THE STATE OF A PERSON'S SALARY ADVANCES (lo-pay-advance): what is still open, and what the wages kept beyond an advance
 * (Lohn L4, R-L90).
 *
 * An advance is open by its amount less the offsets of the runs that STAND. "Stands" is `isLiveNow` for the advance's own
 * entry and for each offset's run entry (R-L23, r7 critic LOW c): after a double storno a run's offsets revive with it.
 *
 * Two standing runs can keep the same advance (the first run was reversed, the second took its place, the reversal of the
 * first was reversed), or an advance is reversed after a run kept it. The person was then docked too much and the advance
 * account shows it as a credit. That credit is not lost: it covers the person's other open advances on the same account,
 * oldest first, so no run docks them for it again; what is left is `overMinor` on the advance, and a person decides
 * (reverse one of the runs, or pay it back as an advance, which it then covers). So per account
 *
 *     open advances - over = the advances' balance in the ledger, always.
 *
 * Read only. §H-TENANT: every statement is scoped by `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import { isLiveNow } from '../ledger/reversalChain.js';

export interface AdvanceState {
  id: string;
  /** The account the advance itself was booked on: an offset credits this one, whatever the setting says since (R-L89). */
  accountId: string;
  openMinor: number;
  /** What the standing runs kept beyond the person's advances. */
  overMinor: number;
  /** The standing runs that kept it, in the order they were made. */
  runIds: string[];
}

/** The person's advances, oldest first, reversed ones included. */
export function advanceStates(ctx: WorkspaceContext, employeeId: string): AdvanceState[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT a.id, a.amount_minor, a.entry_id,
              (SELECT l.account_id FROM journal_line l WHERE l.entry_id = a.entry_id AND l.debit_minor > 0 LIMIT 1) AS account_id
         FROM payroll_advances a
        WHERE a.workspace_id = ? AND a.employee_id = ? ORDER BY a.paid_on, a.created_at, a.id`,
    )
    .all(ctx.workspaceId, employeeId) as { id: string; amount_minor: number; entry_id: string; account_id: string }[];
  const offsetsOf = ctx.store.db.prepare(
    `SELECT o.amount_minor, o.run_id, r.entry_id FROM payroll_advance_offsets o
       JOIN payroll_net_pay_runs r ON r.id = o.run_id AND r.workspace_id = o.workspace_id
      WHERE o.workspace_id = ? AND o.advance_id = ? ORDER BY o.created_at, o.id`,
  );
  const states = rows.map((r) => {
    const kept = (offsetsOf.all(ctx.workspaceId, r.id) as { amount_minor: number; run_id: string; entry_id: string }[]).filter((o) => isLiveNow(ctx, o.entry_id));
    const left = (isLiveNow(ctx, r.entry_id) ? r.amount_minor : 0) - kept.reduce((n, o) => n + o.amount_minor, 0);
    return { id: r.id, accountId: r.account_id, openMinor: Math.max(0, left), overMinor: Math.max(0, -left), runIds: kept.map((o) => o.run_id) };
  });
  for (const over of states) {
    for (const open of states) {
      if (open.accountId !== over.accountId) continue;
      const covered = Math.min(over.overMinor, open.openMinor);
      over.overMinor -= covered;
      open.openMinor -= covered;
    }
  }
  return states;
}

/** What names an advance the wages kept too much for (`advance_offset_twice`). */
export function overKept(states: readonly AdvanceState[]): { advanceId: string; overOffsetMinor: number; runIds: string[] }[] {
  return states.filter((s) => s.overMinor > 0).map((s) => ({ advanceId: s.id, overOffsetMinor: s.overMinor, runIds: s.runIds }));
}

export function overKeptWarning(advances: readonly ({ employeeId: string } & ReturnType<typeof overKept>[number])[]): Record<string, unknown>[] {
  if (advances.length === 0) return [];
  return [{
    code: 'advance_offset_twice',
    advances,
    hint: 'the wages kept more than the advance was, and the person is owed the difference: reverse one of the runs with reverse_entry, or pay the difference back as an advance (payroll_advance_post), which no run then deducts',
  }];
}
