/**
 * The VAT code and the money of a purchase from an order, by the day of the delivery (`docs/planning/vat-day-design.md`, part 2).
 *
 * An order can lie on one side of a change of the VAT method and its delivery on the other. On a day without a method the book deducts no
 * Vorsteuer (MWSTG Art. 28), so the code goes (`vatCodeOfTheDay`), and the money changes with it: a Swiss supplier charges the VAT all the
 * same, and what cannot be deducted is cost. Code and money therefore move together, here, for the draft from an order
 * (`billFromPo.ts`) and for what the three-way match expects of it.
 *
 * A book with one method throughout, or one that never had one, gets its own code and its own net back. READS only, §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { computeLineTax } from '../vat/applyVat.js';
import { vatCodeOfTheDay } from '../vat/generatedLineTax.js';

/** Does the supplier charge Swiss VAT under this code? Bezugsteuer, Einfuhrsteuer, exempt and `none` are not on the supplier's bill. */
function onTheSuppliersBill(ctx: WorkspaceContext, code: string | null): code is string {
  if (code === null || code === 'none') return false;
  const row = ctx.store.db.prepare('SELECT kind FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, code) as { kind: string } | undefined;
  return row?.kind === 'input';
}

/** Is the VAT of this code cost on that day, because the book has no VAT method then and has one at another time? */
export function vatIsCostOn(ctx: WorkspaceContext, code: string | null, day: string): boolean {
  return onTheSuppliersBill(ctx, code) && vatCodeOfTheDay(ctx, code, day) !== code;
}

/** The net of a purchase with the code and the amount of its day: the net as it is, or, where the VAT is cost, the net and that VAT under `none`. */
export function purchasePartOfTheDay(ctx: WorkspaceContext, part: { taxCode: string | null; netMinor: number; day: string }): Result<{ taxCode: string | null; amountMinor: number }> {
  const taxCode = vatCodeOfTheDay(ctx, part.taxCode, part.day);
  if (!vatIsCostOn(ctx, part.taxCode, part.day)) return { ok: true, taxCode, amountMinor: part.netMinor };
  const priced = computeLineTax(ctx, { amountMinor: part.netMinor, amountIsGross: false, taxCode: part.taxCode, supplyDate: part.day });
  return priced.ok ? { ok: true, taxCode, amountMinor: priced.grossMinor as number } : priced;
}
