/**
 * D236 Einkauf (rows ek-use-vat-direction, ek-use-vat-required, ek-use-amd-vat, ek-ch-bezugsteuer,
 * ek-ch-import-goods, ek-use-item-fill): THE ONE CHOKEPOINT for the expected VAT code of a purchase-order line.
 * `po_upsert`, `po_amendment_update_lines` / `po_amendment_apply` and any bill drafted from an order call
 * `resolvePoLineTaxCode`, so the rule lives once:
 *
 *  - DIRECTION. A PO line carries a PURCHASE code: an input code (`VST-*`), Bezugsteuer (`reverse_charge`),
 *    Einfuhrsteuer (`import`), an exempt code, or the explicit `none`. An output or zero-rated (sales) code is
 *    refused `tax_code_wrong_direction` (D228's name): it would put sales VAT on a purchase.
 *  - REQUIRED. In a VAT-registered book every line carries a code chosen on purpose. The explicit `none` is a
 *    choice (a supplier without VAT, goods from abroad, N13) and is STORED as `none`, never as NULL, so an absent
 *    code and a deliberate "keine MWST" stay apart. A line that ends with no code is refused `tax_code_required`.
 *    A book that is not registered keeps today's behaviour: nothing is filled, nothing is refused.
 *  - FILL (`items.purchase_line.fill`, `all` default): an item line with no code takes the item's own input VAT code
 *    (`itemPurchaseFill.ts`, US-D00.14a), else the purchase twin of its sales code by rate class
 *    (8.1 % -> `VST-M`, 2.6 % -> `VST-M26`, 3.8 % -> `VST-M38`, exempt stays exempt, `none` stays `none`). The sales
 *    code itself is NEVER copied (the ek-use-vat-direction defect). `none` fills nothing.
 *  - FROM ABROAD (decision e13: no Swiss MWST number first, then the country). A supplier with a Swiss MWST number
 *    is domestic. Without one and with a country other than CH: goods take `none` (the Einfuhrsteuer arrives on
 *    its own document, ek-ch-import-goods), services take `BEZUG` while `purchasing.reverse_charge_default` is
 *    `foreign_services` (ek-ch-bezugsteuer). A supplier with no number and no foreign country keeps the ordinary
 *    input code: the person sees it on the line and may change it.
 *
 * READS only (workspace, item, contact, tax_code), each scoped to `ctx.workspaceId` (§H-TENANT). Computes no VAT
 * amount: A05's `resolveTax` stays the one authority for what a code means (P6).
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { isVatRegisteredFrom } from '../vat/generatedLineTax.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { itemCarriesPurchaseCode, itemPurchaseCode } from './itemPurchaseFill.js';
import type { PurchaseFillWarning } from './itemPurchaseFill.js';
import { matchStoredValues, namedLineKey, storedLineKey } from './orderLineMatch.js';
import type { PoLineRow } from './poShared.js';

/** The code kinds a purchase line may carry. `zero` and `output` are sales kinds and are refused. */
export const PURCHASE_LINE_TAX_KINDS: ReadonlySet<string> = new Set(['input', 'reverse_charge', 'import', 'exempt', 'none']);

export type PurchaseLineFill = 'all' | 'account_and_vat' | 'none';
export type ReverseChargeDefault = 'foreign_services' | 'off';

interface TaxCodeRow {
  code: string;
  kind: string;
  rate_bp: number;
  active: number;
}

function taxCodeRow(ctx: WorkspaceContext, code: string): TaxCodeRow | undefined {
  return ctx.store.db
    .prepare('SELECT code, kind, rate_bp, active FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, code) as TaxCodeRow | undefined;
}

/** Whether a code exists and is active in this book (the posting gate's own reading). */
function activeCode(ctx: WorkspaceContext, code: string): boolean {
  const row = taxCodeRow(ctx, code);
  return row !== undefined && row.active === 1;
}

/** A Swiss MWST number (`CHE-123.456.789 MWST`, also TVA / IVA, spacing and dots loose). */
export function isSwissVatNumber(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return /^CHE[-\s]?\d{3}\.?\d{3}\.?\d{3}/i.test(value.trim());
}

export interface SupplierVatProfile {
  /** `domestic`: Swiss MWST number, or no foreign country. `foreign`: no Swiss number and a country other than CH. */
  origin: 'domestic' | 'foreign';
  vatNumber: string | null;
  country: string | null;
}

/** Decision e13: the Swiss MWST number first, then the country. */
export function supplierVatProfile(ctx: WorkspaceContext, supplierContactId: string): SupplierVatProfile {
  const row = ctx.store.db
    .prepare('SELECT vat_number, address_country FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, supplierContactId) as { vat_number: string | null; address_country: string | null } | undefined;
  const vatNumber = row?.vat_number ?? null;
  const country = row?.address_country ?? null;
  if (isSwissVatNumber(vatNumber)) return { origin: 'domestic', vatNumber, country };
  const c = (country ?? '').trim().toUpperCase();
  const foreign = c.length > 0 && c !== 'CH' && c !== 'CHE' && c !== 'SCHWEIZ' && c !== 'SWITZERLAND' && c !== 'LI';
  return { origin: foreign ? 'foreign' : 'domestic', vatNumber, country };
}

/**
 * The purchase twin of an item's sales code, by rate class: what an item WITHOUT an input VAT code of its own answers,
 * and the one place that turns "the item is sold at 2.6 %" into "it is bought with 2.6 % Vorsteuer". Never the sales code.
 */
function purchaseTwinOf(ctx: WorkspaceContext, salesCode: string | null): string | null {
  if (salesCode === null || salesCode.length === 0) return null;
  if (salesCode === 'none') return 'none';
  const row = taxCodeRow(ctx, salesCode);
  if (row === undefined) return null;
  if (row.kind === 'exempt') return row.code;
  if (row.kind === 'none') return 'none';
  if (PURCHASE_LINE_TAX_KINDS.has(row.kind)) return row.code; // a legacy item that carries an input code already
  // output or zero: the Vorsteuer twin of the rate class.
  const candidate = row.rate_bp === 260 ? 'VST-M26' : row.rate_bp === 380 ? 'VST-M38' : 'VST-M';
  return activeCode(ctx, candidate) ? candidate : null;
}

export interface PoLineTaxInput {
  /** What the caller stated: a code, `none`, or absent (undefined / null / ''). */
  taxCode?: string | null | undefined;
  itemId: string | null;
  /** The item's kind (`product` | `service`), or null for a free-text line. */
  itemKind: string | null;
  itemSalesCode: string | null;
  supplierContactId: string;
  /** Position for the refusal details (1-based). */
  position: number;
  /** The day the item's own code must be valid on (the order date, a bill's supply date). Absent: today. */
  day?: string;
}

export interface PoLineTaxResolution {
  /** The code to store: a code, the literal `none`, or null (only in a book that is not registered). */
  taxCode: string | null;
  /** Whether the chokepoint filled it (the caller stated nothing). */
  filled: boolean;
  /** Where a filled code came from. */
  source: 'explicit' | 'item_code' | 'item' | 'supplier_foreign_goods' | 'supplier_foreign_services' | 'margin_scheme' | null;
  /** The item's own code that was skipped, and why. Absent when none was. */
  warnings?: PurchaseFillWarning[];
}

/** Absent means undefined, null or blank; `none` is a code (the deliberate "keine MWST"). */
function stated(code: unknown): code is string {
  return typeof code === 'string' && code.trim().length > 0;
}

// --- D236 Einkauf (slice C2, ek-ch-margin): THE ONE MARKED ADDITION of the Swiss-forms builder -------------------
/**
 * Whether a purchase line falls under the margin scheme (Margenbesteuerung, MWSTG Art. 24a): the setting
 * `purchasing.margin_scheme` is on, the book is VAT-registered, the item is flagged a Sammlerstück
 * (`item.margin_scheme`, MWSTV Art. 48a: Kunstgegenstände, Sammlungsstücke, Antiquitäten) and the supplier has no
 * Swiss MWST number (a private person or a seller not registered, so no Swiss VAT can be on the invoice). Such a
 * line carries NO Vorsteuer: the fiktive Vorsteuerabzug (Art. 28a) is excluded for Sammlerstücke, and a claimed
 * Vorsteuer would exclude the margin scheme on the sale. A seller with a Swiss MWST number keeps the ordinary rule
 * (an invoice with VAT shown takes the ordinary deduction, Art. 28 Abs. 1). Reads only, §H-TENANT on every query.
 */
export function marginSchemeLine(ctx: WorkspaceContext, itemId: string | null, supplierContactId: string, day?: string): boolean {
  if (itemId === null) return false;
  if (getSetting<boolean>(ctx, 'purchasing.margin_scheme') !== true) return false;
  if (!isVatRegisteredFrom(ctx, day)) return false;
  const row = ctx.store.db.prepare('SELECT margin_scheme FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as
    | { margin_scheme: number | null }
    | undefined;
  if (row?.margin_scheme !== 1) return false;
  return !isSwissVatNumber(supplierVatProfile(ctx, supplierContactId).vatNumber);
}
// --- end D236 Einkauf (slice C2) -----------------------------------------------------------------------------

/**
 * Resolve the expected VAT code of ONE purchase line (create, edit, amendment add or change). Returns an err Result
 * (`tax_code_wrong_direction`, `tax_code_required`, `invalid_reference`) or `{ ok: true, ...PoLineTaxResolution }`.
 */
export function resolvePoLineTaxCode(ctx: WorkspaceContext, input: PoLineTaxInput): Result {
  if (stated(input.taxCode)) {
    const code = input.taxCode.trim();
    if (code === 'none') return { ok: true, taxCode: 'none', filled: false, source: 'explicit' };
    const row = taxCodeRow(ctx, code);
    if (row === undefined) return err('invalid_reference', { field: 'taxCode', taxCode: code, position: input.position });
    if (!PURCHASE_LINE_TAX_KINDS.has(row.kind)) {
      return err('tax_code_wrong_direction', { position: input.position, taxCode: code, kind: row.kind, expected: [...PURCHASE_LINE_TAX_KINDS] });
    }
    // D236 (slice C2, ek-ch-margin): a Sammlerstück bought without Swiss VAT carries no Vorsteuer.
    if (row.kind === 'input' && marginSchemeLine(ctx, input.itemId, input.supplierContactId, input.day)) {
      return err('tax_code_margin_scheme', { position: input.position, taxCode: code, itemId: input.itemId, expected: 'none' });
    }
    return { ok: true, taxCode: code, filled: false, source: 'explicit' };
  }

  // Registered on the day of the order or later: the delivery may lie after a change that is recorded already (`purchaseDay.ts`).
  const registered = isVatRegisteredFrom(ctx, input.day);
  if (!registered) return { ok: true, taxCode: null, filled: false, source: null };

  // D236 (slice C2, ek-ch-margin): the margin scheme fills `none` before any other rule.
  if (marginSchemeLine(ctx, input.itemId, input.supplierContactId, input.day)) return { ok: true, taxCode: 'none', filled: true, source: 'margin_scheme' };
  const fill = getSetting<PurchaseLineFill>(ctx, 'items.purchase_line.fill');
  const profile = supplierVatProfile(ctx, input.supplierContactId);
  if (fill !== 'none' && profile.origin === 'foreign') {
    const service = input.itemKind === 'service';
    if (service) {
      const rc = getSetting<ReverseChargeDefault>(ctx, 'purchasing.reverse_charge_default');
      if (rc === 'foreign_services' && activeCode(ctx, 'BEZUG')) {
        return { ok: true, taxCode: 'BEZUG', filled: true, source: 'supplier_foreign_services' };
      }
    } else if (input.itemId !== null) {
      // ek-ch-import-goods: no Swiss VAT on the line; the Einfuhrsteuer comes on the customs document.
      return { ok: true, taxCode: 'none', filled: true, source: 'supplier_foreign_goods' };
    }
  }
  // US-D00.14a: the item's own input VAT code before the twin of its sales code; a skipped one is named.
  const own = itemPurchaseCode(ctx, { itemId: input.itemId, day: input.day ?? bookToday(ctx), supplierOrigin: profile.origin, position: input.position });
  const skipped = own.warnings.length > 0 ? { warnings: own.warnings } : {};
  if (own.value !== null) return { ok: true, taxCode: own.value, filled: true, source: 'item_code' };
  if (fill !== 'none' && input.itemId !== null) {
    const twin = purchaseTwinOf(ctx, input.itemSalesCode);
    if (twin !== null) return { ok: true, taxCode: twin, filled: true, source: 'item', ...skipped };
  }
  return err('tax_code_required', {
    ...skipped,
    position: input.position,
    itemId: input.itemId,
    reason:
      fill === 'none'
        ? 'items.purchase_line.fill is none: state the VAT code (none for keine MWST)'
        : 'no VAT code could be filled: state one on the line (none for keine MWST)',
  });
}

/**
 * US-D00.14a: an edit that names a stored order line again WITHOUT a code keeps the line's stored code when its item has
 * an input VAT code of its own, so a code set on the item later never re-codes a line that stands. Only on an
 * unambiguous match (`orderLineMatch.ts`): a line that could be another line of the same item is resolved again and
 * named in `warnings` when that changes a code. Without an own code: exactly as before.
 */
export function keepStoredPurchaseCodes<T extends Parameters<typeof namedLineKey>[0] & { taxCode?: string | null }>(
  ctx: WorkspaceContext,
  stored: readonly PoLineRow[],
  order: { supplierContactId: string; day: string },
  lines: T[],
  warnings: Record<string, unknown>[],
): T[] {
  if (stored.length === 0) return lines;
  const kept = matchStoredValues(stored.map((l) => ({ ...storedLineKey(l), value: l.tax_code })), lines.map((l) => namedLineKey(l)));
  return lines.map((line, i) => {
    const match = kept[i];
    const itemId = line.itemId ?? null;
    if (match === undefined || match.kind === 'new' || stated(line.taxCode) || !itemCarriesPurchaseCode(ctx, itemId)) return line;
    const position = i + 1;
    // The line without a code, resolved again below by the caller; named when that is not what was stored.
    const reset = (previous: (string | null)[], reason: string): T => {
      const fresh = resolvePoLineTaxCode(ctx, { taxCode: undefined, itemId, ...itemVatFacts(ctx, itemId), supplierContactId: order.supplierContactId, position, day: order.day }) as Result & Partial<PoLineTaxResolution>;
      if (fresh.ok && previous.some((code) => code !== fresh.taxCode)) {
        warnings.push({ code: 'line_tax_code_reset', position, itemId, taxCode: fresh.taxCode ?? null, previous, reason });
      }
      return line;
    };
    if (match.kind === 'ambiguous') return reset(match.previous, 'line_match_ambiguous');
    const code = match.value;
    if (code === null) return line;
    if (code !== 'none' && !activeCode(ctx, code)) return reset([code], 'stored_code_not_usable');
    const usable = resolvePoLineTaxCode(ctx, { taxCode: code, itemId, itemKind: null, itemSalesCode: null, supplierContactId: order.supplierContactId, position });
    return usable.ok ? { ...line, taxCode: code } : reset([code], 'stored_code_not_usable');
  });
}

/** What the fill reads of the item besides its own code: the kind and the sales code. */
function itemVatFacts(ctx: WorkspaceContext, itemId: string | null): { itemKind: string | null; itemSalesCode: string | null } {
  const row = ctx.store.db.prepare('SELECT kind, default_tax_code FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { kind: string | null; default_tax_code: string | null } | undefined;
  return { itemKind: row?.kind ?? null, itemSalesCode: row?.default_tax_code ?? null };
}

/**
 * The code a person would see pre-filled for a new line (the Studio's default), without refusing: the same rules
 * as the fill, falling back to `VST-M` for a domestic supplier, and the item's own code when it was skipped. Read only.
 */
export function suggestPoLineTaxCode(ctx: WorkspaceContext, input: Omit<PoLineTaxInput, 'taxCode' | 'position'>): { taxCode: string | null; warnings: PurchaseFillWarning[] } {
  const r = resolvePoLineTaxCode(ctx, { ...input, taxCode: undefined, position: 1 });
  const warnings = (r as { warnings?: PurchaseFillWarning[] }).warnings ?? [];
  if (r.ok) return { taxCode: (r as unknown as PoLineTaxResolution).taxCode, warnings };
  const profile = supplierVatProfile(ctx, input.supplierContactId);
  if (profile.origin === 'foreign') return { taxCode: input.itemKind === 'service' && activeCode(ctx, 'BEZUG') ? 'BEZUG' : 'none', warnings };
  return { taxCode: activeCode(ctx, 'VST-M') ? 'VST-M' : null, warnings };
}
