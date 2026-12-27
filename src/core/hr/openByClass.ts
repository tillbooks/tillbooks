/**
 * What the person is still owed from approved claims, by class of the Lohnausweis (Ziffer 13), for the hand-off to the
 * payroll (US-E02.8 «Area 12 reads them», US-Q04.19). E02 owns the claims and says what a line is; the payroll writes
 * the figures out.
 *
 * The class stands on the claim line. Left out are the lines nobody owes the person (the company's card, a private part on it) and the ones
 * that are pay (`salary`), exactly as in what the claim pays out (`payableTotal`).
 *
 * A read only. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { NEVER_TRAVEL_KINDS, resolveCategory } from './categories.js';
import { payableTotal } from './claims.js';
import { isPrivatePart } from './reads.js';
import type { LineRow } from './reads.js';

export type ExpenseClass = '13.1.1' | '13.1.2' | '13.2';
const isExpenseClass = (cls: string): cls is ExpenseClass => cls === '13.1.1' || cls === '13.1.2' || cls === '13.2';

/**
 * The class a line counts under. It is the one written on the line. A line from before D240 has none and takes its
 * kind's. Office material, IT and «other» of the five old kinds were written as 13.1.1 (travel, meals, nights), which
 * they never are: they count as 13.1.2, also where an edited list stored them that way.
 */
export function expenseClassOf(ctx: WorkspaceContext, line: Pick<LineRow, 'category' | 'lohnausweis_class'>): string {
  const cls = line.lohnausweis_class ?? resolveCategory(ctx, line.category)?.lohnausweisClass ?? '13.1.2';
  return cls === '13.1.1' && NEVER_TRAVEL_KINDS.has(line.category) ? '13.1.2' : cls;
}

/** Per person, the open sum of each class in base minor. A person without an open claim does not stand here. */
export function openExpensesByClass(ctx: WorkspaceContext): Map<string, Partial<Record<ExpenseClass, number>>> {
  const lines = ctx.store.db
    .prepare(
      `SELECT c.employee_id AS employee_id, l.* FROM expense_claim c JOIN expense_line l ON l.claim_id = c.id AND l.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.status = 'approved' ORDER BY c.employee_id, l.expense_date, l.id`,
    )
    .all(ctx.workspaceId) as (LineRow & { employee_id: string })[];
  const out = new Map<string, Partial<Record<ExpenseClass, number>>>();
  for (const line of lines) {
    if (payableTotal([line]) === 0 || isPrivatePart(line)) continue;
    const cls = expenseClassOf(ctx, line);
    if (!isExpenseClass(cls)) continue; // an old line without a class, of a kind that is pay by now
    const own = out.get(line.employee_id) ?? {};
    own[cls] = (own[cls] ?? 0) + line.amount_base_minor;
    out.set(line.employee_id, own);
  }
  return out;
}

/** The approved regulation (canton and day) for Ziffer 15, as the company wrote it; null when there is none. */
export function approvedExpenseRegulation(ctx: WorkspaceContext): string | null {
  const text = getSetting<string>(ctx, 'spesen.reglement').trim();
  return text === '' ? null : text;
}
