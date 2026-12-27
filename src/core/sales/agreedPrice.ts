/**
 * A10 US-A10.32: THE PRICE A LINE WAS AGREED AT, beside the price it carries. A line that comes from an order, a
 * quote or a copy of one keeps the price and the unit it was agreed in (`document_line.agreed_*`), and so does a price
 * of the list that is carried into another unit under `documents.reprice_lines = keep`. Converting a rounded price again
 * would drift (100.00 a gross, 0.69 a piece, 99.36 a gross), so every conversion starts here and only here: there and
 * back is the first price, and what a rounding costs is measured against what was agreed.
 *
 *  - A price somebody types replaces it for calculating only. Whether an invoice departs from what was agreed is
 *    judged at the issue (`orderIssueGuard`): against the order line, the line of the quote, else these columns.
 *  - A price the price list gives (asked again, a re-stamp, the draft hint's take) is agreed with nobody: it clears them.
 *  - A line stored before the columns reads its agreed price where it came from: the order line it bills
 *    (`so_line_invoice`), else the line of its source document (`source_line_position`).
 */
import type { WorkspaceContext } from '../context.js';
import { stockUnitOf } from './itemUnits.js';
import { factorsOf, namedUnit, samePriceAcrossUnits, stockUnitNamed, type NamedUnit } from './unitMath.js';

/** A price per one of its unit, as it was agreed. */
export type AgreedPrice = NamedUnit & { priceMinor: number };

/** The agreed price a line carries through one write. A symbol, so no JSON input states it. */
export const AGREED: unique symbol = Symbol('till.sales.agreed');

export interface AgreedColumns {
  agreed_price_minor?: number | null;
  agreed_unit?: string | null;
  agreed_unit_num?: number | null;
  agreed_unit_den?: number | null;
}

/** What a line's own price and unit are read from. */
export interface PricedRow extends AgreedColumns {
  id?: string;
  item_id: string | null;
  unit_price_minor: number;
  unit?: string | null;
  unit_num?: number | null;
  unit_den?: number | null;
  price_open?: number | null;
  price_origin?: string | null;
}

export function storedAgreed(row: AgreedColumns): AgreedPrice | null {
  if (typeof row.agreed_price_minor !== 'number') return null;
  return { priceMinor: row.agreed_price_minor, ...namedUnit(row.agreed_unit, factorsOf({ unit_num: row.agreed_unit_num, unit_den: row.agreed_unit_den })) };
}

/** The price a line carries, in its own unit; the stock unit by its name. */
export function ownPrice(ctx: WorkspaceContext, row: PricedRow): AgreedPrice {
  const factors = factorsOf(row);
  const unit = row.unit ?? (row.item_id === null ? null : stockUnitOf(ctx, row.item_id));
  return { priceMinor: row.unit_price_minor, ...(factors.unitNum === null || factors.unitDen === null ? stockUnitNamed(unit) : namedUnit(unit, factors)) };
}

/** A conversion rounded this price away: 0.50 a gross is 0.00 a piece. Nobody stated the 0.00. */
const roundedAway = (row: PricedRow): boolean => row.unit_price_minor === 0 && row.price_origin !== 'typed' && (row.agreed_price_minor ?? 0) !== 0;

/** What a line that is billed or ordered from `row` was agreed at: the price of `row`, or what a conversion lost of it. */
function agreedFrom(ctx: WorkspaceContext, row: PricedRow): AgreedPrice | null {
  if (row.price_open === 1) return null;
  return roundedAway(row) ? storedAgreed(row) : ownPrice(ctx, row);
}

/** The line of the source document (a quote, an order of A10) a converted line names, while it is the same article. */
export function sourceAgreed(ctx: WorkspaceContext, lineId: string): AgreedPrice | null {
  const row = ctx.store.db
    .prepare(
      `SELECT s.* FROM document_line l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
         JOIN document_line s ON s.workspace_id = l.workspace_id AND s.document_id = d.source_document_id AND s.position = l.source_line_position
        WHERE l.workspace_id = ? AND l.id = ? AND s.item_id IS l.item_id LIMIT 1`,
    )
    .get(ctx.workspaceId, lineId) as PricedRow | undefined;
  return row === undefined ? null : agreedFrom(ctx, row);
}

/** The order line a document line bills, in the order's unit. */
function orderAgreed(ctx: WorkspaceContext, lineId: string): AgreedPrice | null {
  const row = ctx.store.db
    .prepare(
      `SELECT sl.item_id, sl.unit_price_rappen AS unit_price_minor, sl.stamp_unit AS unit, sl.unit_num, sl.unit_den FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.invoice_line_id = ? AND sl.item_id IS dl.item_id ORDER BY l.rowid LIMIT 1`,
    )
    .get(ctx.workspaceId, lineId) as PricedRow | undefined;
  return row === undefined ? null : ownPrice(ctx, row);
}

/**
 * What a stored line was agreed at while it still costs exactly that, across units: its columns, else the order line,
 * else the line of its source document. Null: its own price is all there is.
 */
export function agreedOf(ctx: WorkspaceContext, row: PricedRow): AgreedPrice | null {
  const line = { itemId: row.item_id, ...factorsOf(row), priceMinor: row.unit_price_minor };
  const costs = (a: AgreedPrice | null): a is AgreedPrice => a !== null && samePriceAcrossUnits(line, { itemId: row.item_id, ...a });
  const stored = storedAgreed(row);
  if (costs(stored)) return stored;
  if (row.id === undefined) return null;
  const order = orderAgreed(ctx, row.id);
  if (costs(order)) return order;
  const source = sourceAgreed(ctx, row.id);
  return costs(source) ? source : null;
}

/**
 * US-D00.37 («gilt ab»): whether a stored line stands for a line of another record: the order line it bills, the line of the
 * offer or order it was made from, or the invoice line it credits, while it is the same article. Asked by the LINK, never
 * by the price: what was agreed is the size of the box, and it stays when only the price is typed over.
 */
export function standsForAnother(ctx: WorkspaceContext, row: { id: string; item_id: string | null; credited_line_position?: number | null }): boolean {
  if (typeof row.credited_line_position === 'number') return true;
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 FROM so_line_invoice l JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
          WHERE l.workspace_id = ? AND l.invoice_line_id = ? AND sl.item_id IS ?
         UNION ALL
         SELECT 1 FROM document_line l
           JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
           JOIN document_line s ON s.workspace_id = l.workspace_id AND s.document_id = d.source_document_id AND s.position = l.source_line_position
          WHERE l.workspace_id = ? AND l.id = ? AND s.item_id IS l.item_id
         LIMIT 1`,
      )
      .get(ctx.workspaceId, row.id, row.item_id, ctx.workspaceId, row.id) !== undefined
  );
}

/**
 * What a copy of `row` was agreed at. A conversion bills what the source says. A duplicate and a revision keep what the
 * line knows; a line of the source's price from before the columns states its own. A credit is never priced again.
 */
export function agreedOfCopy(ctx: WorkspaceContext, row: PricedRow, purpose: string, origin: string): AgreedPrice | null {
  if (row.price_open === 1 || purpose === 'credit') return null;
  if (purpose === 'convert') return agreedFrom(ctx, row);
  return storedAgreed(row) ?? (origin === 'source' ? (agreedOf(ctx, row) ?? ownPrice(ctx, row)) : null);
}

/**
 * What an invoice line made from an order line was agreed at: the order's price in the order's unit. An order made from a
 * quote whose price a conversion had rounded away keeps what was lost.
 */
export function agreedOfOrderLine(ctx: WorkspaceContext, line: { id: string; item_id: string | null; unit_price_rappen: number; stamp_unit?: string | null; unit_num?: number | null; unit_den?: number | null }): AgreedPrice {
  const own = ownPrice(ctx, { item_id: line.item_id, unit_price_minor: line.unit_price_rappen, unit: line.stamp_unit ?? null, unit_num: line.unit_num ?? null, unit_den: line.unit_den ?? null });
  if (own.priceMinor !== 0) return own;
  const quoted = ctx.store.db
    .prepare(
      `SELECT q.* FROM so_line l JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
         JOIN document_line q ON q.workspace_id = l.workspace_id AND q.document_id = o.quote_id AND q.position = l.source_line_position
        WHERE l.workspace_id = ? AND l.id = ? AND q.item_id IS l.item_id LIMIT 1`,
    )
    .get(ctx.workspaceId, line.id) as PricedRow | undefined;
  return (quoted === undefined ? null : roundedAway(quoted) ? storedAgreed(quoted) : null) ?? own;
}
