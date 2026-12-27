/**
 * D00 G1 (R1, critic 19.12.2026 F1/F2): THE STAMPS A LINE COPY CARRIES.
 *
 * R1: every value an issued line keeps is stamped on the line, and every later boundary reads the stamp. A line
 * copied into another document (a credit note, a quote converted or revised, a duplicate, an order raised from a
 * quote, an invoice raised from an order) is such a boundary: before this module each copier built its line field
 * by field and dropped the G1 unit stamp, so 2 boxes at 12.00 came back as "2 pieces" at 12.00.
 *
 * One register, read by every copier:
 *  - `DOCUMENT_LINE_STAMPS`: the stamped `document_line` columns every copy carries, and the line key of each (the
 *    G0 fill stamps are deliberately not among them, see `DOCUMENT_LINE_NOT_COPIED`);
 *  - `documentLineStamps(row)`: those stamps off a stored `document_line` row, as line keys;
 *  - `soLineStamps(row)`: the same stamps off a stored `so_line` row (its unit is `stamp_unit`);
 *  - `SO_LINE_STAMPS`: the stamped `so_line` columns a copy from an order line carries.
 * `test/masterdata/line-copy-stamps.test.mjs` reads `PRAGMA table_info(document_line)` and fails when a column is
 * neither a copied value, a stamp here (`DOCUMENT_LINE_CREDIT_STAMPS` for the credit copy), nor named in
 * `DOCUMENT_LINE_NOT_COPIED` with its reason, and it runs every
 * copier against a line that carries every stamp.
 */

/** A stamp's line key and its `document_line` column. */
export const DOCUMENT_LINE_STAMPS = [
  ['unit', 'unit'],
  ['unit_num', 'unitNum'],
  ['unit_den', 'unitDen'],
  ['price_row_id', 'priceRowId'],
] as const;

/** The values every copy carries as they stand (the copier may restate one for its purpose, see below). */
export const DOCUMENT_LINE_VALUES = [
  ['item_id', 'itemId'],
  ['description', 'description'],
  ['quantity_milli', 'quantityMilli'],
  ['unit_price_minor', 'unitPriceMinor'],
  ['tax_code', 'taxCode'],
  ['supply_date', 'supplyDate'],
  ['supply_period_end', 'supplyPeriodEnd'],
  ['cost_center_id', 'costCenterId'],
] as const;

/**
 * A stamp one purpose carries: the cost the invoice line was issued at (US-D00.56), by the credit copy only. Every
 * other copy is a new supply whose cost its own issue stamps.
 */
export const DOCUMENT_LINE_CREDIT_STAMPS = [
  ['cost_price_minor', 'costPriceMinor'],
  ['cost_source', 'costSource'],
] as const;

/**
 * The `document_line` columns a copy does not carry, each with its reason. A new column must be added to one of the
 * three lists, or the guard test fails: a stamp nobody classified is a stamp some copier drops.
 */
export const DOCUMENT_LINE_NOT_COPIED: Readonly<Record<string, string>> = {
  id: 'identity of the new row',
  document_id: 'the target document',
  workspace_id: 'the tenant, the same by construction',
  position: 'the target numbers its own lines',
  line_total_minor: 'derived from quantity, price and discount when the row is written',
  credited_line_position: 'the credit attribution, written by the credit copy only (A13 §4b.1)',
  optional: 'quote content: revise and duplicate keep it, a conversion never writes it (C02 S5.3)',
  price_open: 'a draft line without a price yet: revise and duplicate keep it (`copyLineDecided`), an issued line has none (US-A10.28)',
  price_origin: 'a duplicate and a revision keep it, a conversion and a credit write `source` (`copyLineDecided`, US-A10.29)',
  agreed_price_minor: 'set by the copier, not copied as it stands: a conversion states the source line\'s own price, a duplicate and a revision keep it, a credit has none (`agreedOfCopy`, US-A10.32)',
  agreed_unit: 'goes with agreed_price_minor (US-A10.32)',
  agreed_unit_num: 'goes with agreed_price_minor (US-A10.32)',
  agreed_unit_den: 'goes with agreed_price_minor (US-A10.32)',
  price_trace_id: 'set by the copier (`copyLineDecided`, an engine-only symbol): the source line\'s, a credit has none and reads the invoice line\'s (D04.2)',
  discount_kind: 'set by the copier (`copyLineDecided`, an engine-only symbol): every copy carries the discount of its source, a credit of a part its share (D04.3a)',
  discount_value: 'goes with discount_kind (D04.3a)',
  discount_qty: 'goes with discount_kind (D04.3a)',
  agreed_deviation_reason: 'why THIS invoice departed from what was agreed, written by its issue (US-A10.32)',
  source_line_position: 'written by a conversion only, naming the source position (C02 S5.3)',
  filled_from_item_at: 'the fill act, not a value the line keeps: a copy is never a fill (G0 US-D00.8)',
  revenue_account_id: 'stamped at issue by the poster (R1 register: sales VAT code, revenue account), never at copy',
  set_basis: 'written only by the issue (D00 S4a)',
  // The fill stamps are the draft hint's input: on a copy they would let a take overwrite the copied, agreed figure
  // with today's item value (US-D00.48: accepted quotes and open orders keep theirs). A copy is never a fill (G0).
  filled_price_minor: 'a copy is never a fill: the draft hint must not offer to overwrite the copied figure (US-D00.54)',
  filled_tax_code: 'a copy is never a fill (US-D00.54)',
  filled_account_id: 'a copy is never a fill (US-D00.54)',
  written_account_id: 'set by the copier (`copyLineDecided`, an engine-only symbol): what the source booked or was written with under `invoices.draft_account_copy` = `source`, a fresh one under `own_day`; a credit has none, it books through its attribution (V7)',
  skonto_minor: 'written by the credit copy only (A13 US-A13.10)',
  account_override_id: 'B02 writes it on the hours lines it generates; a credit books through its attribution (A13)',
};

/** The stamps of one line as the line keys carry them; a missing stamp is absent, never null. */
export interface LineStamps {
  unit?: string;
  unitNum?: number;
  unitDen?: number;
  priceRowId?: string;
}

/** The stored stamp columns of a `document_line` row (all optional: a row read before G1 has none). */
export interface DocumentLineStampColumns {
  unit?: string | null;
  unit_num?: number | null;
  unit_den?: number | null;
  price_row_id?: string | null;
}

/**
 * The stamps a stored `document_line` row carries, as line keys. The unit stamp travels whole or not at all (the
 * writer keeps it the same way), so a half stamp never reaches a boundary that converts by it.
 */
export function documentLineStamps(row: DocumentLineStampColumns): LineStamps {
  const out: LineStamps = {};
  if (typeof row.unit === 'string' && Number.isSafeInteger(row.unit_num) && Number.isSafeInteger(row.unit_den)) {
    out.unit = row.unit;
    out.unitNum = row.unit_num as number;
    out.unitDen = row.unit_den as number;
  }
  if (typeof row.price_row_id === 'string') out.priceRowId = row.price_row_id;
  return out;
}

/**
 * The stamped `so_line` columns an order line carries into a copy (an invoice line, an order duplicate). The order
 * line keeps its unit as `stamp_unit`, which the G0 print stamp also sets to the stock unit: it is a G1 unit stamp
 * only together with its factor.
 */
export const SO_LINE_STAMPS = ['stamp_unit', 'unit_num', 'unit_den', 'price_row_id'] as const;

export interface SoLineStampColumns {
  stamp_unit?: string | null;
  unit_num?: number | null;
  unit_den?: number | null;
  price_row_id?: string | null;
}

/** The stamps a stored `so_line` row carries, as line keys (the unit only with its factor). */
export function soLineStamps(row: SoLineStampColumns): LineStamps {
  const out: LineStamps = {};
  if (typeof row.stamp_unit === 'string' && Number.isSafeInteger(row.unit_num) && Number.isSafeInteger(row.unit_den)) {
    out.unit = row.stamp_unit;
    out.unitNum = row.unit_num as number;
    out.unitDen = row.unit_den as number;
  }
  if (typeof row.price_row_id === 'string') out.priceRowId = row.price_row_id;
  return out;
}

/** Whether a line carries a G1 unit stamp (a unit with its factor). */
export function hasUnitStamp(s: LineStamps): s is LineStamps & { unit: string; unitNum: number; unitDen: number } {
  return typeof s.unit === 'string' && Number.isSafeInteger(s.unitNum) && Number.isSafeInteger(s.unitDen);
}
