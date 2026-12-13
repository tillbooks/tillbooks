/**
 * D00 S1 (US-D00.7, US-D00.8): THE ONE LINE FILLER. Every sales line that takes a price, a VAT code or a
 * text from an item takes it here, and nowhere else: A10's line writer (`document.ts`, `create_document` /
 * `update_document`), C02's quote path (`quotes.ts`, it replaced `resolveLines`) and D03's sales-order lines
 * (`salesOrders.ts`, it replaced the order filler). A guard (`test/sales/line-fill-single-filler.test.mjs`)
 * fails any other module that calls `resolvePrice` on a line path, so a fourth filler cannot appear.
 *
 * TWO MODES, and the meaning of a line's fields never changes between them (R8-B1).
 *
 *  - LEGACY (no `fillFromItem`, or `false`): today's code, moved in unchanged. `create_document` and
 *    `update_document` fill nothing (an omitted code is null, no VAT). `quotes_create`, `quotes_update` and
 *    `sales_order_create` fill an omitted price and an omitted code, at today, with the contact the call
 *    passes (null on a `quotes_update` that does not change the contact). The one recorded difference: a
 *    resolved price whose currency is not the document's is refused (`currency_mismatch`), where it used to
 *    land as the document's currency (a EUR price booked as CHF).
 *
 *  - FILL (`fillFromItem: true`): the explicit act the Studio picker and an agent use. The line's date (else
 *    the document's, else today) is `at`, the document's contact prices it, `items.line.fill` decides what is
 *    filled and `items.line.text_source` which text. Refusals: `item_archived`, `item_draft`, `item_not_sold`,
 *    `tax_code_required` (only while VAT-registered), `price_required` (under `name_only`),
 *    `tax_code_wrong_direction` (any code, explicit or filled, whose kind is not a sale kind),
 *    `archived_tax_code` (an inactive code, explicit or filled) and `currency_mismatch`. The line is stamped `filledFromItemAt`.
 *
 *  - PREVIEW: the fill without a write and without a stamp, for the A12 template preview, so that a preview
 *    never becomes a second `resolvePrice` caller on a line path.
 *
 * A COPY IS NEVER A FILL. Every copier (convert, revise, quote to order, order to invoice, credit note, the
 * A12 tick and snapshot, time billing, draws, G21, demo) builds its lines field by field, passes no flag and
 * no `filledFromItemAt`, so the stamp is dropped and the source line's values are kept.
 *
 * The filler READS only (item, tax code, workspace, settings, price lists), all scoped to `ctx.workspaceId`
 * (§H-TENANT), and returns its refusals (P9). It computes no VAT amount: A11 prices the code at issue through
 * A05's one authority. Prices stay integer Rappen, net, as stored.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { resolvePrice } from './priceLists.js';
import { getSetting } from '../settings/settings.js';
import { NATURAL_IN_KINDS } from '../vat/applyVat.js';
import { isValidRateDate, toIsoDay } from '../vat/rateEras.js';
import { isSetItem } from './itemComponents.js';

/** Which verb family a line belongs to: it selects the legacy behaviour and the verb's own refusal names. */
export type LineFillVerb = 'document' | 'quote' | 'sales_order';

/** `items.line.fill`: what a pick fills (US-D00.7 V1). */
export const LINE_FILL_VALUES = ['all', 'price_and_vat', 'name_only'] as const;
export type LineFillSetting = (typeof LINE_FILL_VALUES)[number];

/** `items.line.text_source`: which item text becomes the line's description (US-D00.7 V1). */
export const LINE_TEXT_SOURCE_VALUES = ['description', 'name', 'name_and_description'] as const;
export type LineTextSource = (typeof LINE_TEXT_SOURCE_VALUES)[number];

/** The kinds a SALES line may carry: the natural-in kinds of A05 plus `none` (US-D00.7). */
export const SALE_TAX_KINDS: ReadonlySet<string> = new Set([...NATURAL_IN_KINDS, 'none']);

/** A line as every sales verb accepts it, plus the S1 keys. */
export interface LineFillInput {
  itemId?: string | null;
  description?: string | null;
  quantityMilli?: number;
  unitPriceMinor?: number;
  taxCode?: string | null;
  supplyDate?: string | null;
  /** The explicit fill act (US-D00.7). Absent or false: legacy mode. */
  fillFromItem?: boolean;
  /** When the line was filled (US-D00.8); carried by a rewrite, dropped by every copier. */
  filledFromItemAt?: string | null;
  /** A13's attribution; only `createCreditNote` sets it, the filler passes it through untouched. */
  creditedLinePosition?: number | null;
  /** D232 S3a (A10 US-A10.14): the end of the line's service period; the filler passes it through untouched. */
  supplyPeriodEnd?: string | null;
}

/** The line the filler hands back. `unitPriceMinor` may still be absent in legacy document mode. */
export interface FilledLine {
  itemId?: string | null;
  description?: string | null;
  quantityMilli?: number;
  unitPriceMinor?: number;
  taxCode?: string | null;
  supplyDate?: string | null;
  filledFromItemAt?: string | null;
  creditedLinePosition?: number | null;
  /** D232 S3a (A10 US-A10.14): passed through from the input, never filled. */
  supplyPeriodEnd?: string | null;
}

/** The fields a fill took from the item (reported by the preview, asserted by the tests). */
export type FilledField = 'unitPriceMinor' | 'taxCode' | 'description';

export interface LineFillScope {
  verb: LineFillVerb;
  /** Legacy mode's contact: exactly the one today's filler was handed (C02 update: the patched one or null). */
  legacyContactId: string | null;
  /** Fill mode's contact: the document's own (patched, else stored). */
  contactId: string | null;
  /** The document's currency (patched, else stored, else the base currency). */
  currency: string;
  /** The document-level Leistungsdatum, the second rung of `at`. */
  supplyDate?: string | null;
  /**
   * The day of the document this fill writes into, the last rung of `at` and the legacy price day. REQUIRED: the
   * filler has no clock of its own (critic r2 on the recurring book's day, 09.12.2026). Each caller passes the value
   * its own document is dated with (an order its `order_date`, a draft its would-be issue day `documentDayOf`, the
   * A12 tick its own today), so the price day and the document day are one value, never two reads that disagree.
   */
  documentDate: string;
  /** `preview`: fill-mode semantics, no stamp (the A12 template preview). */
  mode?: 'write' | 'preview';
}

export interface LineFillOk {
  line: FilledLine;
  filled: FilledField[];
}

interface ItemFillRow {
  id: string;
  name: string;
  default_unit_price_minor: number;
  currency: string;
  default_tax_code: string | null;
  archived: number;
  track_stock: number;
  /** US-D00.10 (`active | draft`), read when the column exists. */
  status?: string | null;
  /** US-D00.14, read when the column exists. */
  is_sold?: number | null;
  /** US-D00.10's sales text, read when the column exists. */
  description?: string | null;
}

/** `SELECT *` on purpose: the US-D00.10/.14 columns are read when a later slice adds them (U4 additive). */
function readItem(ctx: WorkspaceContext, itemId: string): ItemFillRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as
    | ItemFillRow
    | undefined;
}

function vatRegistered(ctx: WorkspaceContext): boolean {
  const row = ctx.store.db.prepare('SELECT vat_registered FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { vat_registered: number }
    | undefined;
  return row?.vat_registered === 1;
}

/** A code's kind and whether it is live, in this workspace only (§H-TENANT: another book's same-named code is never read). */
function taxCodeRow(ctx: WorkspaceContext, code: string): { kind: string; active: number } | undefined {
  return ctx.store.db
    .prepare('SELECT kind, active FROM tax_code WHERE workspace_id = ? AND code = ? ORDER BY valid_from DESC LIMIT 1')
    .get(ctx.workspaceId, code) as { kind: string; active: number } | undefined;
}

/**
 * S1 follow-up (critic advisory 4): a carried `filledFromItemAt` is an ISO 8601 timestamp with a time and a zone
 * (`2026-07-16T09:00:00.000Z`, or an offset), a real calendar moment. Anything else is refused, so the column never
 * holds a free string that a later reader would have to guess at.
 */
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
export function isIsoTimestamp(value: string): boolean {
  const m = ISO_TIMESTAMP.exec(value);
  if (m === null) return false;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || se > 59) return false;
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d >= 1 && d <= daysInMonth && !Number.isNaN(Date.parse(value));
}

function isAbsentText(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** The item text a fill writes, per `items.line.text_source`. An item without a sales text falls back to its name. */
export function itemLineText(item: { name: string; description?: string | null }, source: LineTextSource): string {
  const description = typeof item.description === 'string' && item.description.trim() !== '' ? item.description : null;
  switch (source) {
    case 'name':
      return item.name;
    case 'name_and_description':
      return description === null ? item.name : `${item.name}\n${description}`;
    case 'description':
    default:
      return description ?? item.name;
  }
}

/** True when any line of a call carries the explicit fill act. */
export function anyLineFills(lines: unknown): boolean {
  return Array.isArray(lines) && lines.some((l) => typeof l === 'object' && l !== null && (l as LineFillInput).fillFromItem === true);
}

/** True when any line carries a fill stamp (the currency-patch refusal reads it). */
export function anyLineFilled(lines: readonly { filledFromItemAt?: string | null }[]): boolean {
  return lines.some((l) => typeof l.filledFromItemAt === 'string' && l.filledFromItemAt.length > 0);
}

/** The shape checks of the two S1 keys, in every mode (no existing call carries either). */
function s1KeyProblem(line: LineFillInput, position: number): Result | null {
  if (line.fillFromItem !== undefined && line.fillFromItem !== null && typeof line.fillFromItem !== 'boolean') {
    return err('invalid_input', { field: 'fillFromItem', position });
  }
  if (
    line.filledFromItemAt !== undefined &&
    line.filledFromItemAt !== null &&
    (typeof line.filledFromItemAt !== 'string' || !isIsoTimestamp(line.filledFromItemAt))
  ) {
    return err('invalid_input', { field: 'filledFromItemAt', position, reason: 'an ISO 8601 timestamp with a zone, as the fill stamped it' });
  }
  return null;
}

function currencyMismatch(position: number, itemId: string, priceCurrency: string, documentCurrency: string): Result {
  return err('currency_mismatch', {
    position,
    itemId,
    priceCurrency,
    documentCurrency,
    reason: 'the resolved price is in another currency than the document; it is never converted implicitly, re-pick the item or state the price',
  });
}

/** D03's line checks that need no item: a positive integer quantity (today's order of refusals). */
function salesOrderQtyProblem(line: LineFillInput, position: number): Result | null {
  const quantityMilli = line.quantityMilli ?? 1000;
  if (!Number.isInteger(quantityMilli) || quantityMilli <= 0) return err('invalid_qty', { position, qty: line.quantityMilli });
  return null;
}

/** D03: a stock-tracked line ships in whole units (`validateShipQty`), so a sub-unit remainder is refused at create. */
function salesOrderStockProblem(item: { track_stock: number }, line: LineFillInput, position: number): Result | null {
  const quantityMilli = line.quantityMilli ?? 1000;
  if (item.track_stock === 1 && quantityMilli % 1000 !== 0) {
    return err('invalid_qty', { position, qty: quantityMilli, reason: 'a stock-tracked line ships in whole units (a multiple of 1000)' });
  }
  return null;
}

function salesOrderPriceProblem(unitPriceMinor: unknown, position: number): Result | null {
  if (typeof unitPriceMinor !== 'number' || !Number.isInteger(unitPriceMinor) || unitPriceMinor < 0) {
    return err('invalid_line', {
      position,
      field: 'unitPriceMinor',
      reason: 'a free-text line needs a non-negative integer unit price; an item line is priced from D00',
    });
  }
  return null;
}

// --- Legacy mode: today's three behaviours, moved in unchanged ---------------------------------

function legacyFill(ctx: WorkspaceContext, line: LineFillInput, position: number, scope: LineFillScope): Result {
  const carried = line.filledFromItemAt ?? null;
  if (scope.verb === 'document') {
    // A10 fills nothing (document.ts before S1): the line is written exactly as given.
    const { fillFromItem: _flag, ...rest } = line;
    void _flag;
    return ok({ line: { ...rest, filledFromItemAt: carried }, filled: [] } satisfies LineFillOk);
  }

  const filled: FilledField[] = [];
  const at = scope.documentDate;
  // The type makes the day required; a JS caller that omits it is refused here, never priced on a day the
  // resolver picks for it (its own default would be a second, possibly different day).
  if (!isValidRateDate(at)) return err('invalid_date', { field: 'documentDate', position, documentDate: String(at) });
  if (scope.verb === 'quote') {
    // C02 `resolveLines` (quotes.ts before S1).
    let unitPriceMinor = line.unitPriceMinor;
    let taxCode: string | null | undefined = line.taxCode;
    if (typeof line.itemId === 'string' && line.itemId.length > 0) {
      if (unitPriceMinor === undefined) {
        const priced = resolvePrice(ctx, { itemId: line.itemId, contactId: scope.legacyContactId, at });
        if (!priced.ok) return priced;
        const p = priced as unknown as { priceMinor: number; currency: string };
        if (p.currency !== scope.currency) return currencyMismatch(position, line.itemId, p.currency, scope.currency);
        unitPriceMinor = p.priceMinor;
        filled.push('unitPriceMinor');
      }
      if (taxCode === undefined) {
        const item = ctx.store.db
          .prepare('SELECT default_tax_code FROM item WHERE workspace_id = ? AND id = ?')
          .get(ctx.workspaceId, line.itemId) as { default_tax_code: string | null } | undefined;
        taxCode = item?.default_tax_code ?? null;
        filled.push('taxCode');
      }
    }
    if (typeof unitPriceMinor !== 'number') {
      return err('invalid_line', {
        position,
        field: 'unitPriceMinor',
        reason: 'a free-text line needs a unit price; an item line is priced from D00',
      });
    }
    const entry: FilledLine = {
      itemId: line.itemId ?? null,
      description: line.description ?? null,
      unitPriceMinor,
      taxCode: taxCode ?? null,
      supplyDate: line.supplyDate ?? null,
      filledFromItemAt: carried,
    };
    if (line.quantityMilli !== undefined) entry.quantityMilli = line.quantityMilli;
    // D232 S3a x C02 S5a: a quote line keeps its service period end, like the fill act below.
    if (line.supplyPeriodEnd !== undefined) entry.supplyPeriodEnd = line.supplyPeriodEnd;
    return ok({ line: entry, filled } satisfies LineFillOk);
  }

  // D03 order filler (salesOrders.ts before S1).
  const qtyErr = salesOrderQtyProblem(line, position);
  if (qtyErr) return qtyErr;
  const quantityMilli = line.quantityMilli ?? 1000;
  let unitPriceMinor = line.unitPriceMinor;
  let taxCode: string | null | undefined = line.taxCode;
  if (typeof line.itemId === 'string' && line.itemId.length > 0) {
    const item = ctx.store.db
      .prepare('SELECT id, default_tax_code, track_stock FROM item WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.itemId) as { id: string; default_tax_code: string | null; track_stock: number } | undefined;
    if (item === undefined) return err('unknown_item', { position, itemId: line.itemId });
    const stockErr = salesOrderStockProblem(item, line, position);
    if (stockErr) return stockErr;
    if (unitPriceMinor === undefined) {
      const priced = resolvePrice(ctx, { itemId: line.itemId, contactId: scope.legacyContactId, at });
      if (!priced.ok) return priced;
      const p = priced as unknown as { priceMinor: number; currency: string };
      if (p.currency !== scope.currency) return currencyMismatch(position, line.itemId, p.currency, scope.currency);
      unitPriceMinor = p.priceMinor;
      filled.push('unitPriceMinor');
    }
    if (taxCode === undefined) {
      taxCode = item.default_tax_code;
      filled.push('taxCode');
    }
  }
  const priceErr = salesOrderPriceProblem(unitPriceMinor, position);
  if (priceErr) return priceErr;
  return ok({
    line: {
      itemId: line.itemId ?? null,
      description: line.description ?? null,
      quantityMilli,
      unitPriceMinor: unitPriceMinor as number,
      taxCode: taxCode ?? null,
      supplyDate: line.supplyDate ?? null,
      filledFromItemAt: carried,
      // D232 S3a: an order line carried from a quote keeps its service period end.
      ...(line.supplyPeriodEnd !== undefined ? { supplyPeriodEnd: line.supplyPeriodEnd } : {}),
    },
    filled,
  } satisfies LineFillOk);
}

// --- Fill mode: the explicit act ---------------------------------------------------------------

function flagFill(ctx: WorkspaceContext, line: LineFillInput, position: number, scope: LineFillScope): Result {
  if (scope.verb === 'sales_order') {
    const qtyErr = salesOrderQtyProblem(line, position);
    if (qtyErr) return qtyErr;
  }
  if (typeof line.itemId !== 'string' || line.itemId.length === 0) {
    return err('invalid_input', { field: 'itemId', position, reason: 'fillFromItem needs the item the line is filled from' });
  }
  const itemId = line.itemId;
  const item = readItem(ctx, itemId);
  if (item === undefined) {
    // A foreign and a nonexistent id earn the same answer (§H-TENANT), in the verb's own vocabulary.
    return scope.verb === 'sales_order'
      ? err('unknown_item', { position, itemId })
      : err('invalid_reference', { field: 'itemId', itemId, line: position });
  }
  if (item.archived === 1) return err('item_archived', { position, itemId });
  if (item.status === 'draft') return err('item_draft', { position, itemId });
  if (item.is_sold === 0) return err('item_not_sold', { position, itemId });
  if (scope.verb === 'sales_order') {
    const stockErr = salesOrderStockProblem(item, line, position);
    if (stockErr) return stockErr;
  }

  const at = line.supplyDate ?? scope.supplyDate ?? scope.documentDate;
  if (!isValidRateDate(at)) return err('invalid_date', { field: 'supplyDate', position, supplyDate: String(at) });
  const fill = getSetting<LineFillSetting>(ctx, 'items.line.fill');
  const registered = vatRegistered(ctx);
  const filled: FilledField[] = [];

  // The price: an explicit one wins; otherwise the resolver at the line's date for the document's contact.
  let unitPriceMinor = line.unitPriceMinor;
  if (unitPriceMinor === undefined || unitPriceMinor === null) {
    if (fill === 'name_only') {
      return err('price_required', { position, itemId, reason: 'items.line.fill is name_only: state the unit price' });
    }
    const priced = resolvePrice(ctx, { itemId, contactId: scope.contactId, at: toIsoDay(at) });
    if (!priced.ok) return priced;
    const p = priced as unknown as { priceMinor: number; currency: string };
    if (p.currency !== scope.currency) return currencyMismatch(position, itemId, p.currency, scope.currency);
    unitPriceMinor = p.priceMinor;
    filled.push('unitPriceMinor');
  }

  // The VAT code: an explicit one wins (an export customer takes EXPORT0); null and absent mean the same.
  let taxCode: string | null = typeof line.taxCode === 'string' && line.taxCode.length > 0 ? line.taxCode : null;
  if (taxCode === null && registered) {
    if (fill === 'name_only' || item.default_tax_code === null || item.default_tax_code === '') {
      return err('tax_code_required', {
        position,
        itemId,
        reason:
          fill === 'name_only'
            ? 'items.line.fill is name_only: state the VAT code'
            : 'the item has no VAT code: state one on the line or give the item its code',
      });
    }
    taxCode = item.default_tax_code;
    filled.push('taxCode');
  }
  // Direction, for every code under the flag, explicit or filled: a sales line never carries an input,
  // reverse-charge or import code (it would put purchase VAT on revenue).
  if (taxCode !== null && taxCode !== 'none') {
    const code = taxCodeRow(ctx, taxCode);
    if (code === undefined) return err('invalid_reference', { field: 'taxCode', taxCode, line: position });
    if (!SALE_TAX_KINDS.has(code.kind)) {
      return err('tax_code_wrong_direction', { position, taxCode, kind: code.kind, expected: [...SALE_TAX_KINDS] });
    }
    // S1 follow-up (critic advisory 1): an archived code is refused at the fill, not first at issue (A02 refuses
    // it there, `postEntry.ts` `archived_tax_code`). Fail-closed: only a code whose row says active passes.
    if (code.active !== 1) return err('archived_tax_code', { position, taxCode, field: 'taxCode' });
  }

  let description = line.description ?? null;
  if (fill !== 'price_and_vat' && isAbsentText(line.description)) {
    description = itemLineText(item, getSetting<LineTextSource>(ctx, 'items.line.text_source'));
    filled.push('description');
  }

  const out: FilledLine = {
    itemId,
    description,
    unitPriceMinor,
    taxCode,
    supplyDate: line.supplyDate ?? null,
    filledFromItemAt: scope.mode === 'preview' ? null : ctx.clock.now(),
  };
  if (scope.verb === 'sales_order') {
    const priceErr = salesOrderPriceProblem(unitPriceMinor, position);
    if (priceErr) return priceErr;
    out.quantityMilli = line.quantityMilli ?? 1000;
  } else if (line.quantityMilli !== undefined) {
    out.quantityMilli = line.quantityMilli;
  }
  if (line.creditedLinePosition !== undefined) out.creditedLinePosition = line.creditedLinePosition;
  // D232 S3a: a filled line keeps its service period (the fill prices at the start, `at` above).
  if (line.supplyPeriodEnd !== undefined) out.supplyPeriodEnd = line.supplyPeriodEnd;
  return ok({ line: out, filled } satisfies LineFillOk);
}

/**
 * THE FILLER. One line, at its 1-based `position`. Legacy mode unless the line carries `fillFromItem: true`
 * or the scope is a preview.
 */
export function fillLineFromItem(ctx: WorkspaceContext, line: LineFillInput, position: number, scope: LineFillScope): Result {
  const shape = s1KeyProblem(line, position);
  if (shape) return shape;
  // D00 S4a: a D03 sales order (and so its delivery notes) refuses a SET line in every mode, until S4b moves the
  // components' stock (`set_not_deliverable`). Quotes, invoices and A10's `order` type accept it (no stock moves).
  // No existing call changes: before S4a no item was a set.
  if (scope.verb === 'sales_order' && typeof line.itemId === 'string' && line.itemId.length > 0 && isSetItem(ctx, line.itemId)) {
    return err('set_not_deliverable', { position, itemId: line.itemId, reason: 'a set moves no stock yet: quote or invoice it directly' });
  }
  if (scope.mode === 'preview' || line.fillFromItem === true) return flagFill(ctx, line, position, scope);
  return legacyFill(ctx, line, position, scope);
}

/** Every line of a call, in order; the first refusal wins and nothing is written (the filler never writes). */
export function fillLines(ctx: WorkspaceContext, lines: readonly LineFillInput[], scope: LineFillScope): Result {
  const out: FilledLine[] = [];
  for (const [index, line] of lines.entries()) {
    const res = fillLineFromItem(ctx, line, index + 1, scope);
    if (!res.ok) return res;
    out.push((res as unknown as LineFillOk).line);
  }
  return ok({ lines: out });
}

/** The A12 template preview: what a fill of this line would give today, without a stamp and without a write. */
export function previewLineFill(ctx: WorkspaceContext, line: LineFillInput, scope: Omit<LineFillScope, 'mode'>): Result {
  return fillLineFromItem(ctx, line, 1, { ...scope, mode: 'preview' });
}

/**
 * P00 (the shop module): the net price an item carries on a day, read through the one filler module so no
 * second module calls the resolver (the S1 one-filler guard). It prices a shop variant, not a document line:
 * no contact, no line, no write, and none of the line checks (`items.line.fill`, VAT direction); a refusal of
 * the resolver is returned as it is.
 */
export function itemPriceOn(ctx: WorkspaceContext, itemId: string, at: string): Result {
  return resolvePrice(ctx, { itemId, at });
}
