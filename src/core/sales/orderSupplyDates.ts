/**
 * D235 W0 (US-D03.12, rows use-supply-date and ful-date): WHEN an order line was supplied, stated on the invoice
 * line made from it (MWSTG Art. 26 Abs. 2 lit. c: the date or period of the supply where it differs from the
 * invoice date; the supply date decides the rate). The one planner `salesOrderInvoice` asks, choice 4:
 *  - the quote's stated date wins (D164): a line date carried from the quote, or a service line's typed date or
 *    period, travels as today; an order with only the quote's document date leaves the line to it;
 *  - a stock line: the ship day of its Lieferschein (`delivery_note.shipped_on`, the issue day unless the person
 *    set another), or the period from the first to the last ship day when it was delivered in parts. The portion
 *    an invoice bills is taken from the earliest deliveries the line has not billed yet (first in, first billed);
 *  - deliveries that straddle a VAT rate or method change split into one invoice line per era (no setting,
 *    04 §3); inside one era `sales_orders.supply_date_lines` picks `period` (default, one line) or `per_delivery`
 *    (one line per Lieferschein);
 *  - a service line with no date gets none: the invoice date stands, never the confirm day.
 * A pure read. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/index.js';
import { vatRatesOn } from '../vat/rateEras.js';
import { methodOn } from '../vat/saldoGenerations.js';
import type { SoLineRow } from './salesOrders.js';

/** The workspace setting that picks one line per era (`period`) or one per Lieferschein (`per_delivery`). */
export const SUPPLY_DATE_LINES_SETTING = 'sales_orders.supply_date_lines';

/** One invoice line the order line becomes: a quantity and its Leistungsdatum (and the end of its period). */
export interface PlannedLine {
  line: SoLineRow;
  qty: number;
  supplyDate: string | null;
  supplyPeriodEnd: string | null;
  /** D235 W0 (US-D03.13): the Lieferscheine this portion was shipped on, which the invoice note names. */
  notes: { number: string; day: string }[];
}

interface Portion {
  qty: number;
  day: string;
  note: string;
}

/** The issued deliveries of an order line, earliest ship day first. */
function deliveriesOf(ctx: WorkspaceContext, soLineId: string): Portion[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT dl.qty AS qty, dn.number AS note, COALESCE(dn.shipped_on, substr(dn.issued_at, 1, 10)) AS day
           FROM dn_line dl JOIN delivery_note dn ON dn.workspace_id = dl.workspace_id AND dn.id = dl.delivery_note_id
          WHERE dl.workspace_id = ? AND dl.so_line_id = ? AND dn.status = 'issued'
          ORDER BY day, dn.created_at, dn.rowid, dl.rowid`,
      )
      .all(ctx.workspaceId, soLineId) as { qty: number; day: string | null; note: string }[]
  )
    .filter((r): r is Portion => typeof r.day === 'string' && r.day.length > 0)
    .map((r) => ({ qty: r.qty, day: r.day, note: r.note }));
}

/** The VAT era a day belongs to: the statutory rate era and the workspace's method on that day. */
function eraOf(ctx: WorkspaceContext, day: string): string {
  return `${vatRatesOn(day)?.effectiveFrom ?? 'none'}|${methodOn(ctx, day).method}`;
}

/** Take `qty` from the deliveries after skipping `skip` already billed, earliest first. */
function slice(portions: readonly Portion[], skip: number, qty: number): { taken: Portion[]; rest: number } {
  const taken: Portion[] = [];
  let toSkip = skip;
  let want = qty;
  for (const p of portions) {
    if (want <= 0) break;
    let left = p.qty;
    if (toSkip > 0) {
      const s = Math.min(toSkip, left);
      toSkip -= s;
      left -= s;
    }
    if (left <= 0) continue;
    const take = Math.min(left, want);
    taken.push({ qty: take, day: p.day, note: p.note });
    want -= take;
  }
  return { taken, rest: want };
}

/** The invoice lines a billable order line becomes, in order. */
export function planSupplyDates(ctx: WorkspaceContext, billable: readonly { line: SoLineRow; qty: number }[]): PlannedLine[] {
  const mode = getSetting<string>(ctx, SUPPLY_DATE_LINES_SETTING) === 'per_delivery' ? 'per_delivery' : 'period';
  const out: PlannedLine[] = [];
  for (const b of billable) {
    const stated = b.line.supply_date ?? null;
    const deliveries = deliveriesOf(ctx, b.line.id);
    if (stated !== null) {
      // The quote's date wins (D164); the Lieferscheine the portion shipped on are still named.
      const shippedOn = slice(deliveries, b.line.invoiced_qty, b.qty).taken.map((p) => ({ number: p.note, day: p.day }));
      out.push({ line: b.line, qty: b.qty, supplyDate: stated, supplyPeriodEnd: b.line.supply_period_end ?? null, notes: shippedOn });
      continue;
    }
    if (deliveries.length === 0) {
      out.push({ line: b.line, qty: b.qty, supplyDate: null, supplyPeriodEnd: null, notes: [] });
      continue;
    }
    const { taken, rest } = slice(deliveries, b.line.invoiced_qty, b.qty);
    // Group consecutive portions by era; inside an era, one line (period) or one per delivery.
    const groups: Portion[][] = [];
    for (const p of taken) {
      const last = groups[groups.length - 1];
      const lastDay = last?.[last.length - 1]?.day;
      if (mode === 'period' && last !== undefined && lastDay !== undefined && eraOf(ctx, lastDay) === eraOf(ctx, p.day)) last.push(p);
      else groups.push([p]);
    }
    for (const g of groups) {
      const first = g[0] as Portion;
      const end = (g[g.length - 1] as Portion).day;
      out.push({
        line: b.line,
        qty: g.reduce((n, p) => n + p.qty, 0),
        supplyDate: first.day,
        supplyPeriodEnd: end !== first.day ? end : null,
        notes: g.map((p) => ({ number: p.note, day: p.day })),
      });
    }
    // A delivered quantity no Lieferschein explains (a line delivered before this build) keeps no date.
    if (rest > 0) out.push({ line: b.line, qty: rest, supplyDate: null, supplyPeriodEnd: null, notes: [] });
  }
  return out;
}
