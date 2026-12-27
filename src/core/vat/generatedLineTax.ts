/**
 * D234 slice W0 (A12 US-A12.5, B04 US-B04.6): THE ONE CHOKEPOINT for the VAT code of a GENERATED line.
 *
 * Two generators write invoice lines nobody types again: a Serie (A12, `recurring.ts`) copies its stored
 * template lines every period, and a Mandat (B04, `draws.ts`) builds its fee and overage lines from the
 * Mandat row. A line that reaches A11 without a code is priced at 0% without a refusal
 * (`resolveTax.ts`, the `taxCode === null` short-circuit), so an empty code repeats unattended every
 * period. Both generators call the functions below, at save and at generation, so the rule lives once:
 *
 *  - In a VAT-REGISTERED workspace every generated line carries a code. The not-taxable code `none`
 *    and any zero-rated or exempt code (`EXPORT0`) satisfy "required": a client abroad is a decision,
 *    not a gap (MWSTG Art. 8 Abs. 1). A missing code refuses `invalid_input` naming the field.
 *  - A line with an `itemId` and no code takes the item's `default_tax_code` at save, as quotes do.
 *  - A workspace that is NOT VAT-registered keeps today's behaviour: nothing is filled, nothing refused.
 *  - A book that enters or leaves the MWST is judged by the day: what is SAVED is asked for its code when the book is
 *    registered today or later (`isVatRegisteredFrom`), what is BILLED by the day of each line (`linesOfTheirDay`).
 *
 * READS only (workspace, item), each scoped to `ctx.workspaceId` (§H-TENANT). Computes no VAT amount:
 * A11 prices the code at issue through A05's one authority (P6).
 */

import type { WorkspaceContext } from '../context.js';
import { bookToday } from '../time/day.js';
import { methodOn, methodsGoverning, outsideVatDuty } from './saldoGenerations.js';
import type { MethodEra } from './saldoGenerations.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

/**
 * Is this book registered for VAT (A05) on `day`, today when none is said? The one question the chokepoint branches on. By the day,
 * because a change recorded in December for the 1 January already stands on the workspace row while December is still billed.
 */
export function isVatRegisteredBook(ctx: WorkspaceContext, day: string = bookToday(ctx)): boolean {
  return isRegisteredEra(methodOn(ctx, day));
}

function isRegisteredEra(era: MethodEra): boolean {
  return era.registered ?? era.method !== 'none';
}

/**
 * Is this book registered on `from` (today when none is said) or on any later day a recorded change already names? What is saved now and
 * billed later asks this: a Serie saved in December also bills January.
 */
export function isVatRegisteredFrom(ctx: WorkspaceContext, from: string = bookToday(ctx)): boolean {
  return methodsGoverning(ctx, from, '9999-12-31').some(isRegisteredEra);
}

/**
 * The code a GENERATED line bears on its own day. A book that has a VAT method at some time and `none` on that day bills it without VAT, so the
 * code a Serie holds for January does not put VAT on its December invoice (MWSTG Art. 27 Abs. 2: VAT shown is owed). It says so with
 * `none`, never with an empty code: the invoice can be issued on a day the book IS registered, and that asks every line (D270). A book
 * that never had a method keeps today's behaviour: the code stands. The METHOD decides, not the registration flag: `set_vat_method` writes
 * a method and leaves the flag at 0, which says that nobody was asked, and such a book files returns.
 */
export function vatCodeOfTheDay(ctx: WorkspaceContext, code: string | null, day: string): string | null {
  return code !== NOT_TAXABLE_CODE && outsideVatDuty(ctx, day) ? NOT_TAXABLE_CODE : code;
}

/** Does this book enter or leave the MWST between these two days? A supply over such a change has no one right VAT code. */
export function entersOrLeavesVat(ctx: WorkspaceContext, from: string, to: string): boolean {
  const eras = methodsGoverning(ctx, from, to);
  return eras.some((era) => era.method === 'none') && eras.some((era) => era.method !== 'none');
}

/** Generated lines about to be billed, each with the code of its own Leistungsdatum. */
export function linesOfTheirDay<T extends { taxCode?: string | null; supplyDate: string }>(ctx: WorkspaceContext, lines: readonly T[]): T[] {
  return lines.map((line) => {
    const code = line.taxCode ?? null;
    const own = vatCodeOfTheDay(ctx, code, line.supplyDate);
    return own === code ? line : { ...line, taxCode: own };
  });
}

/** A code is present when it is a non-empty string; `none` counts (it is the not-taxable choice). */
export function hasTaxCode(code: unknown): code is string {
  return typeof code === 'string' && code.trim().length > 0;
}

/** The item's default VAT code in THIS workspace, or null (§H-TENANT: a foreign item reads as none). */
export function itemDefaultTaxCode(ctx: WorkspaceContext, itemId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT default_tax_code FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as { default_tax_code: string | null } | undefined;
  return hasTaxCode(row?.default_tax_code) ? (row?.default_tax_code as string) : null;
}

/**
 * At save, in a book registered today or later: a line with an item and no code takes the item's default code. Returns
 * new line objects; a line that already has a code, or has no item, is returned unchanged. In a book that
 * is not registered the lines come back untouched (today's behaviour).
 */
export function fillGeneratedLineTaxCodes<T extends { itemId?: string | null; taxCode?: string | null }>(
  ctx: WorkspaceContext,
  lines: readonly T[],
): T[] {
  if (!isVatRegisteredFrom(ctx)) return [...lines];
  return lines.map((line) => {
    if (hasTaxCode(line.taxCode) || typeof line.itemId !== 'string' || line.itemId.length === 0) return line;
    const code = itemDefaultTaxCode(ctx, line.itemId);
    return code === null ? line : { ...line, taxCode: code };
  });
}

/**
 * The refusal for the first generated line without a code in a registered book, or null. `fieldOf`
 * names the field the way the calling verb spells it (`lines[2].taxCode` for a Serie, `taxCode` for a
 * Mandat), so the Studio marks the right control. A line with a `supplyDate` is judged by that day (a run), one without by today or
 * later (a save).
 */
export function refuseMissingGeneratedTaxCode(
  ctx: WorkspaceContext,
  lines: readonly { taxCode?: string | null; supplyDate?: string }[],
  fieldOf: (position: number) => string,
): Result | null {
  for (const [index, line] of lines.entries()) {
    if (hasTaxCode(line.taxCode)) continue;
    if (!(line.supplyDate === undefined ? isVatRegisteredFrom(ctx) : isVatRegisteredBook(ctx, line.supplyDate))) continue;
    const position = index + 1;
    return err('invalid_input', {
      field: fieldOf(position),
      position,
      reason: 'tax_code_required',
      detail: 'this book is registered for VAT: every generated line needs a VAT code (choose "none" for a supply that is not taxable)',
    });
  }
  return null;
}

/**
 * D234 W3 (A12 US-A12.11, row use-tax-contact, Add now, off): how a customer is taxed, read off the contact.
 * The field `vatTreatment` is Kontakte's (C00, `contact.vat_treatment`), not built yet: while the column does
 * not exist every contact reads as `domestic`, which prefills nothing new (today's behaviour). Scoped to
 * `ctx.workspaceId` (§H-TENANT: a foreign contact reads as domestic).
 */
export type ContactVatTreatment = 'domestic' | 'foreign_business' | 'exempt';

export function contactVatTreatment(ctx: WorkspaceContext, contactId: string | null | undefined): ContactVatTreatment {
  if (typeof contactId !== 'string' || contactId.length === 0) return 'domestic';
  const columns = ctx.store.db.prepare('PRAGMA table_info(contact)').all() as { name: string }[];
  if (!columns.some((c) => c.name === 'vat_treatment')) return 'domestic';
  const row = ctx.store.db
    .prepare('SELECT vat_treatment FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { vat_treatment: string | null } | undefined;
  const value = row?.vat_treatment;
  return value === 'foreign_business' || value === 'exempt' ? value : 'domestic';
}

/** The not-taxable code, the fallback of a book that does not hold the export code. */
export const NOT_TAXABLE_CODE = 'none';

/**
 * Critic 0424 (finding 5): the code a supply to a business abroad carries. Its place of supply is abroad
 * (MWSTG Art. 8 Abs. 1), and it is declared on the Abrechnung as Ziffer 221 ("Leistungen im Ausland"), which
 * `none` never reaches: `AUSLAND0` (kind `zero`, generation 20 seeds it in every book holding tax codes).
 */
export const EXPORT_TAX_CODE = 'AUSLAND0';

/**
 * Critic 0424 round 2 (m2): the code an export of GOODS carries, `EXPORT0` (kind `zero`, Ziffer 220, MWSTG
 * Art. 23). A Serie line of a product item to a customer abroad is a delivery, not a service.
 */
export const GOODS_EXPORT_TAX_CODE = 'EXPORT0';

/**
 * The code a NEW generated line (a Serie position, a Mandat fee) is prefilled with for its customer, or null:
 * the export code `AUSLAND0` (Ziffer 221) for a `foreign_business` contact in a VAT-registered book, `none` when
 * the book does not hold it, nothing otherwise. A stated code always wins (the caller asks only for a line
 * without one); a stored code is never changed by this. Tenant-scoped.
 */
export function contactPrefillTaxCode(
  ctx: WorkspaceContext,
  contactId: string | null | undefined,
  supply: 'service' | 'goods' = 'service',
): string | null {
  if (!isVatRegisteredFrom(ctx)) return null;
  if (contactVatTreatment(ctx, contactId) !== 'foreign_business') return null;
  const holds = (code: string): boolean =>
    ctx.store.db.prepare('SELECT 1 AS one FROM tax_code WHERE workspace_id = ? AND code = ? LIMIT 1').get(ctx.workspaceId, code) !== undefined;
  // Round 2 (m2): goods export as EXPORT0 (Ziffer 220) when the book holds it, else nothing (the save asks for a
  // code); a service (a Mandat fee, a line without a product item) as AUSLAND0, else `none`.
  if (supply === 'goods') return holds(GOODS_EXPORT_TAX_CODE) ? GOODS_EXPORT_TAX_CODE : null;
  return holds(EXPORT_TAX_CODE) ? EXPORT_TAX_CODE : NOT_TAXABLE_CODE;
}

/** Round 2 (m2): a line of a `product` item is a supply of goods; every other line (no item, a service) is a service. */
export function lineSupplyKind(ctx: WorkspaceContext, itemId: string | null | undefined): 'service' | 'goods' {
  if (typeof itemId !== 'string' || itemId.length === 0) return 'service';
  const row = ctx.store.db.prepare('SELECT kind FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as
    | { kind: string | null }
    | undefined;
  return row?.kind === 'product' ? 'goods' : 'service';
}
