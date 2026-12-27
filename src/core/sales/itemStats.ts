/**
 * D00 US-D00.9: turnover, quantity and margin per item, the "Zahlen" block of the item page and the
 * figure columns of the Artikel list. A pure read model over `document_line` (P5: posts nothing,
 * writes nothing, owns no table).
 *
 * WHAT COUNTS. The lines of every invoice and credit note that left draft and was not cancelled, dated
 * by the document's issue date inside the period. A credit note subtracts (its quantity and its net
 * amount), so a returned item reads as returned. A credit of an AMOUNT gives money back and no goods
 * (`creditsQuantity`): it lowers the turnover and the margin, never the quantity or the cost. Quotes and
 * orders never count: nothing was invoiced.
 * A deposit charged for a container (J02 US-J02.10) is a debt and no sale, so its line counts nowhere here; what
 * customers still have is `container_balance`.
 *
 * MONEY. `line_total_minor` is the line's NET amount in integer Rappen (P2); the figures are summed per
 * document currency and never converted, so a EUR invoice is never added to a CHF one at a guessed
 * rate. A currency that was never invoiced is absent, not zero.
 *
 * MARGIN USES THE COST ON THE LINE, never today's cost (the reference freezes cost at order time). The
 * snapshot column `document_line.cost_price_minor` belongs to the document-line spec (A10, slice S1 of
 * D228 point 5). Until a book carries it, or for a line written before it, the line counts as
 * UNCOSTED: its turnover is in the figures, its margin is unknown, and the margin is computed only
 * over the costed lines and reported with how many lines it leaves out. A margin over no costed line
 * is null, never a 100 % made up from a missing cost. A credited amount counts where the line it was given
 * for has a cost. A share of a turnover of zero or below (more credited than sold in the period) says
 * nothing, so `marginBp` is null there; the margin itself stands.
 *
 * WHO SEES WHAT (A24). The verb needs `read_master_data` AND `read_sales` (the registry rule). The cost and margin
 * fields need the item-cost right of US-D00.27 too; until `read_item_costs` exists the engine asks for
 * `read_books` (the domain that already shows what the business spends), and without it every cost and margin
 * figure is null and `costsVisible` is false: quantity and turnover still read.
 *
 * THE PERIOD is the person's choice (`items.stats_period`, a pref): the business year `asOf` falls in
 * (the workspace's fiscal year start), the twelve months up to `asOf`, or everything.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { ITEM_COSTS_CAPABILITY } from '../access/itemCosts.js';
import { fiscalYearOf } from '../ledger/periods.js';
import { RATE_ONE, parseRate } from '../fx/rateMath.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { creditsQuantity, givenBackSql } from './creditLine.js';
import { stampedStockMilli } from './itemUnits.js';
import { costOfLine } from './lineStamp.js';
import { fiscalYearBounds, fiscalYearStartOf, todayOf } from '../checklists/periods.js';

/** The periods a summary covers (§H-ENUM, mirrored by the `items.stats_period` pref). */
export const ITEM_STATS_PERIODS = ['business_year', 'last_12_months', 'all'] as const;
export type ItemStatsPeriod = (typeof ITEM_STATS_PERIODS)[number];

/** The statuses a sales document has once it was issued and still stands. */
const COUNTED_EXCLUDED_STATUSES = ['draft', 'cancelled'] as const;

export interface ItemSalesCurrencyFigure {
  currency: string;
  /** Σ net line amount, credit notes subtracted. Integer Rappen. */
  netMinor: number;
  /** Σ net over the lines that carry a cost snapshot, the base the margin is computed on. */
  costedNetMinor: number;
  /** Σ cost of the costed lines, or null when no line carries a cost. */
  costMinor: number | null;
  /** costedNetMinor minus costMinor, or null when unknown. */
  marginMinor: number | null;
  /** The margin as basis points of the costed net (2500 = 25 %), or null when unknown or when that net is not above zero. */
  marginBp: number | null;
  /** How many lines in this currency carry no cost snapshot, or no posted rate to put it into this currency (their margin is unknown). */
  uncostedLines: number;
}

export interface ItemSalesFigure {
  itemId: string;
  /** Σ quantity in thousandths of the item's stock unit, credit notes subtracted. */
  quantityMilli: number;
  /** How many invoice and credit-note lines are counted. */
  lines: number;
  byCurrency: ItemSalesCurrencyFigure[];
}

export type ItemSalesSummaryOk = {
  period: { kind: ItemStatsPeriod; from: string | null; to: string };
  /** One entry per item with at least one counted line; an item never invoiced is absent. */
  items: ItemSalesFigure[];
  /** False while the book has no line cost snapshot at all: every margin is then unknown. */
  lineCostTracked: boolean;
  /** False when the caller may not see cost and margin (A24): those fields are then null. */
  costsVisible: boolean;
};

/** The right the cost and margin fields need, until US-D00.27's `read_item_costs` exists. */
export { ITEM_COSTS_CAPABILITY };

function addMonths(isoDay: string, months: number): string {
  const [y, m, d] = isoDay.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

function addDay(isoDay: string): string {
  const t = Date.parse(`${isoDay}T00:00:00Z`) + 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** The inclusive day range of a period ending at `asOf` (`from` null for `all`). */
export function itemStatsRange(ctx: WorkspaceContext, kind: ItemStatsPeriod, asOf: string): { from: string | null; to: string } {
  if (kind === 'all') return { from: null, to: asOf };
  if (kind === 'last_12_months') return { from: addDay(addMonths(asOf, -12)), to: asOf };
  const start = fiscalYearStartOf(ctx);
  const bounds = fiscalYearBounds(fiscalYearOf(asOf, start), start);
  return { from: bounds.periodStart, to: bounds.periodEnd };
}

function hasColumn(ctx: WorkspaceContext, table: string, column: string): boolean {
  const cols = ctx.store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function itemSalesSummary(
  ctx: WorkspaceContext,
  input: { itemId?: unknown; period?: unknown; asOf?: unknown } = {},
): Result<ItemSalesSummaryOk> {
  const kind = (input.period === undefined || input.period === null ? 'business_year' : input.period) as ItemStatsPeriod;
  if (!(ITEM_STATS_PERIODS as readonly unknown[]).includes(kind)) {
    return err('invalid_input', { field: 'period', allowed: ITEM_STATS_PERIODS });
  }
  if (input.asOf !== undefined && input.asOf !== null && (typeof input.asOf !== 'string' || !ISO_DAY.test(input.asOf))) {
    return err('invalid_input', { field: 'asOf', reason: 'an ISO day YYYY-MM-DD' });
  }
  if (input.itemId !== undefined && input.itemId !== null && (typeof input.itemId !== 'string' || input.itemId.length === 0)) {
    return err('invalid_input', { field: 'itemId' });
  }
  const itemId = typeof input.itemId === 'string' ? input.itemId : null;
  if (itemId !== null) {
    const exists = ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId);
    if (exists === undefined) return err('not_found', { itemId });
  }
  const asOf = typeof input.asOf === 'string' ? input.asOf : todayOf(ctx);
  const range = itemStatsRange(ctx, kind, asOf);
  const lineCostTracked = hasColumn(ctx, 'document_line', 'cost_price_minor');

  const where = [
    'l.workspace_id = ?',
    'd.workspace_id = ?',
    'l.item_id IS NOT NULL',
    "d.type IN ('invoice', 'credit_note')",
    `d.status NOT IN (${COUNTED_EXCLUDED_STATUSES.map(() => '?').join(', ')})`,
    'd.issue_date IS NOT NULL',
    'd.issue_date <= ?',
    'NOT EXISTS (SELECT 1 FROM container_deposit cd WHERE cd.workspace_id = l.workspace_id AND cd.document_id = COALESCE(d.credited_document_id, d.id) AND cd.position = COALESCE(l.credited_line_position, l.position))',
  ];
  const params: (string | number)[] = [ctx.workspaceId, ctx.workspaceId, ...COUNTED_EXCLUDED_STATUSES, range.to];
  if (range.from !== null) {
    where.push('d.issue_date >= ?');
    params.push(range.from);
  }
  if (itemId !== null) {
    where.push('l.item_id = ?');
    params.push(itemId);
  }
  const cost = lineCostTracked ? 'l.cost_price_minor' : 'NULL';
  const rows = ctx.store.db
    .prepare(
      `SELECT l.item_id AS itemId, d.currency AS currency, d.type AS type,
              l.quantity_milli AS qty, CASE WHEN l.skonto_minor IS NULL THEN l.line_total_minor ELSE ${givenBackSql('l')} END AS net, ${cost} AS cost, l.unit_num, l.unit_den,
              l.unit_price_minor AS price, l.price_origin AS priceOrigin,
              sold.quantity_milli AS soldQty, sold.unit_price_minor AS soldPrice, ${lineCostTracked ? 'sold.cost_price_minor' : 'NULL'} AS soldCost,
              (SELECT jl.fx_rate FROM journal_line jl
                WHERE jl.entry_id = d.posted_entry_id AND jl.fx_rate IS NOT NULL LIMIT 1) AS rate
         FROM document_line l JOIN document d ON d.id = l.document_id
         LEFT JOIN document_line sold ON d.type = 'credit_note' AND sold.workspace_id = l.workspace_id
               AND sold.document_id = d.credited_document_id AND sold.position = l.credited_line_position
        WHERE ${where.join(' AND ')}
        ORDER BY l.item_id, d.currency`,
    )
    .all(...params) as { itemId: string; currency: string; type: string; qty: number; net: number; cost: number | null; unit_num: number | null; unit_den: number | null; rate: string | null; price: number; priceOrigin: string | null; soldQty: number | null; soldPrice: number | null; soldCost: number | null }[];

  const base = baseCurrencyOf(ctx);
  const byItem = new Map<string, { quantityMilli: number; lines: number; cur: Map<string, { net: number; costedNet: number; cost: number; costed: number; uncosted: number }> }>();
  for (const r of rows) {
    const sign = r.type === 'credit_note' ? -1 : 1;
    let it = byItem.get(r.itemId);
    if (it === undefined) {
      it = { quantityMilli: 0, lines: 0, cur: new Map() };
      byItem.set(r.itemId, it);
    }
    // Money given back without goods: written as one unit at the amount, which is no quantity and has no cost of its own.
    const moneyOnly = r.soldQty !== null && r.soldPrice !== null && !creditsQuantity({ quantityMilli: r.qty, unitPriceMinor: r.price, priceOrigin: r.priceOrigin }, { quantityMilli: r.soldQty, unitPriceMinor: r.soldPrice });
    const unitCost = moneyOnly ? r.soldCost : r.cost;
    // Bund and metres of one item add up in its stock unit.
    if (!moneyOnly) it.quantityMilli += sign * (stampedStockMilli(r, r.qty) ?? Math.round((r.qty * (r.unit_num as number)) / (r.unit_den as number)));
    it.lines += 1;
    let c = it.cur.get(r.currency);
    if (c === undefined) {
      c = { net: 0, costedNet: 0, cost: 0, costed: 0, uncosted: 0 };
      it.cur.set(r.currency, c);
    }
    c.net += sign * r.net;
    const rate = r.currency === base ? RATE_ONE : parseRate(r.rate);
    if (unitCost === null || unitCost === undefined || rate === null) c.uncosted += 1;
    else {
      // The item's Einstandspreis at the time, per stock unit and in the company's currency, put into the unit and, at the
      // rate the document was posted with, into the money of the line. Rounded once per line (P2).
      const lineCost = moneyOnly ? 0 : costOfLine(unitCost, r.qty, r, rate);
      c.costedNet += sign * r.net;
      c.cost += sign * lineCost;
      c.costed += 1;
    }
  }
  const costsVisible = ctx.capabilities.assert(ITEM_COSTS_CAPABILITY).ok;
  const items: ItemSalesFigure[] = [...byItem.entries()].map(([id, it]) => ({
    itemId: id,
    quantityMilli: it.quantityMilli,
    lines: it.lines,
    byCurrency: [...it.cur.entries()].map(([currency, c]) => {
      const known = costsVisible && c.costed > 0;
      const margin = known ? c.costedNet - c.cost : null;
      return {
        currency,
        netMinor: c.net,
        costedNetMinor: costsVisible ? c.costedNet : 0,
        costMinor: known ? c.cost : null,
        marginMinor: margin,
        marginBp: margin !== null && c.costedNet > 0 ? Math.round((margin * 10000) / c.costedNet) : null,
        uncostedLines: c.uncosted,
      };
    }),
  }));
  return ok<ItemSalesSummaryOk>({ period: { kind, from: range.from, to: range.to }, items, lineCostTracked, costsVisible });
}
