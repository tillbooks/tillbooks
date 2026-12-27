/**
 * TAKING A BOOKING BACK ASKS FOR THE RIGHTS OF MAKING IT.
 *
 * Some entries are made by an act that asks for more than `post`: paying wages out, setting a prepayment off, settling what an
 * employee owes. Reversing such an entry moves the same record back, so the raw `reverse_entry` asks for the same rights on top
 * of `post`. Asked by ROW, as the ownership of a reversal is (`./reverseEntry.ts`): the record that names the entry says what it was.
 * A verb that owns a reversal asks for its own rights. The table reads belong here and nowhere else.
 */
import type { Capability } from '../access/capabilities.js';
import type { WorkspaceContext } from '../context.js';
import type { Err } from '../result.js';

const WAGES_PAID: readonly Capability[] = ['hr.payroll', 'pay'];

/** Which record names the entry, and what making it asked for besides `post`. */
const MADE_WITH: readonly { readonly table: string; readonly where?: string; readonly rights: readonly Capability[] }[] = [
  { table: 'payroll_net_pay_runs', rights: WAGES_PAID },
  { table: 'payroll_net_claim_runs', rights: WAGES_PAID },
  { table: 'payroll_advances', rights: WAGES_PAID },
  // What an employee owed the company, written off. Money paid in is booked with `post` alone.
  { table: 'payroll_net_claim_moves', where: "kind = 'written_off'", rights: ['hr.payroll'] },
  { table: 'supplier_prepayment_application', rights: ['pay'] },
  { table: 'expense_debt_settlement', rights: ['spesen.approve'] },
];

/** The chain of mirrors is short by construction (A, B; C, D; release, undo); the bound is a guard, not a limit. */
export const MAX_MIRROR_HOPS = 8;

/** What making `entryId` asked for besides `post`. */
function rightsOfMaking(ctx: WorkspaceContext, entryId: string): Capability[] {
  const asked = new Set<Capability>();
  for (const { table, where, rights } of MADE_WITH) {
    const named = ctx.store.db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id = ? AND entry_id = ?${where === undefined ? '' : ` AND ${where}`} LIMIT 1`).get(ctx.workspaceId, entryId);
    if (named !== undefined) rights.forEach((right) => asked.add(right));
  }
  return [...asked];
}

/** The first right that making `entryId` asked for and the caller lacks, as the refusal; null when none is missing. */
export function undoRightMissing(ctx: WorkspaceContext, entryId: string): Err | null {
  for (const right of rightsOfMaking(ctx, entryId)) {
    const held = ctx.capabilities.assert(right);
    if (!held.ok) return held;
  }
  return null;
}

/**
 * Whether reversing `entryId` (or a mirror of it) takes a payment back: paying it asked for `pay`, so the agent's dial for
 * paying governs the way back as well (`agent/dialMap.ts`). False for an entry this company does not hold.
 */
export function takesPaymentBack(ctx: WorkspaceContext, entryId: string): boolean {
  let id = entryId;
  for (let hops = 0; hops < MAX_MIRROR_HOPS; hops += 1) {
    const row = ctx.store.db.prepare("SELECT reverses_entry_id AS parent FROM journal_entry WHERE workspace_id = ? AND id = ? AND source = 'reversal'").get(ctx.workspaceId, id) as { parent: string | null } | undefined;
    if (row === undefined || row.parent === null) break;
    id = row.parent;
  }
  return rightsOfMaking(ctx, id).includes('pay');
}
