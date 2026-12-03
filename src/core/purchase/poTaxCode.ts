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
 *  - FILL (`items.purchase_line.fill`, `all` default): an item line with no code takes the item's PURCHASE code.
 *    Until D228 stores a purchase code on the item, the purchase twin of its sales code by rate class stands in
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
import { isVatRegisteredBook } from '../vat/generatedLineTax.js';
import { getSetting } from '../settings/settings.js';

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
 * The purchase twin of an item's sales code, by rate class. Until D228 stores `purchaseTaxCode` on the item this is
 * the one place that turns "the item is sold at 2.6 %" into "it is bought with 2.6 % Vorsteuer". Never the sales code.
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
}

export interface PoLineTaxResolution {
  /** The code to store: a code, the literal `none`, or null (only in a book that is not registered). */
  taxCode: string | null;
  /** Whether the chokepoint filled it (the caller stated nothing). */
  filled: boolean;
  /** Where a filled code came from. */
  source: 'explicit' | 'item' | 'supplier_foreign_goods' | 'supplier_foreign_services' | 'margin_scheme' | null;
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
export function marginSchemeLine(ctx: WorkspaceContext, itemId: string | null, supplierContactId: string): boolean {
  if (itemId === null) return false;
  if (getSetting<boolean>(ctx, 'purchasing.margin_scheme') !== true) return false;
  if (!isVatRegisteredBook(ctx)) return false;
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
    if (row.kind === 'input' && marginSchemeLine(ctx, input.itemId, input.supplierContactId)) {
      return err('tax_code_margin_scheme', { position: input.position, taxCode: code, itemId: input.itemId, expected: 'none' });
    }
    return { ok: true, taxCode: code, filled: false, source: 'explicit' };
  }

  const registered = isVatRegisteredBook(ctx);
  if (!registered) return { ok: true, taxCode: null, filled: false, source: null };

  // D236 (slice C2, ek-ch-margin): the margin scheme fills `none` before any other rule.
  if (marginSchemeLine(ctx, input.itemId, input.supplierContactId)) return { ok: true, taxCode: 'none', filled: true, source: 'margin_scheme' };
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
  if (fill !== 'none' && input.itemId !== null) {
    const twin = purchaseTwinOf(ctx, input.itemSalesCode);
    if (twin !== null) return { ok: true, taxCode: twin, filled: true, source: 'item' };
  }
  return err('tax_code_required', {
    position: input.position,
    itemId: input.itemId,
    reason:
      fill === 'none'
        ? 'items.purchase_line.fill is none: state the VAT code (none for keine MWST)'
        : 'no VAT code could be filled: state one on the line (none for keine MWST)',
  });
}

/**
 * The code a person would see pre-filled for a new line (the Studio's default), without refusing: the same rules
 * as the fill, falling back to `VST-M` for a domestic supplier. Read only.
 */
export function suggestPoLineTaxCode(ctx: WorkspaceContext, input: Omit<PoLineTaxInput, 'taxCode' | 'position'>): string | null {
  const r = resolvePoLineTaxCode(ctx, { ...input, taxCode: undefined, position: 0 });
  if (r.ok) return (r as unknown as PoLineTaxResolution).taxCode;
  const profile = supplierVatProfile(ctx, input.supplierContactId);
  if (profile.origin === 'foreign') return input.itemKind === 'service' && activeCode(ctx, 'BEZUG') ? 'BEZUG' : 'none';
  return activeCode(ctx, 'VST-M') ? 'VST-M' : null;
}
