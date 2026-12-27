/**
 * D235 W0 (US-D03.12, rows use-supply-date and ful-date): WHEN an order line was supplied, stated on the invoice
 * line made from it (MWSTG Art. 26 Abs. 2 lit. c: the date or period of the supply where it differs from the
 * invoice date; the supply date decides the rate). The one planner `salesOrderInvoice` asks, choice 4:
 *  - the quote's stated date wins (D164): a line date carried from the quote, or a service line's typed date or
 *    period, travels as today; an order with only the quote's document date leaves the line to it;
 *  - a stock line: the ship day of its Lieferschein (`delivery_note.shipped_on`, the issue day unless the person
 *    set another), or the period from the first to the last ship day when it was delivered in parts. The portion
 *    an invoice bills is taken from the earliest deliveries no live invoice bills (first in, first billed): what a
 *    credit note or a cancelled invoice frees is billed again with its own day, rate and Lieferschein (US-D03.54);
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
  /** The Lieferscheine this line rests on (`so_line_invoice.deliveries`): of its goods, or of the day a charge states. */
  shipped: [id: string, qtyMilli: number][];
}

export interface Portion {
  id: string;
  qty: number;
  day: string;
  note: string;
}

/** The issued deliveries of an order line, earliest ship day first; a note that names it on several lines (lots) counts once. */
export function deliveriesOf(ctx: WorkspaceContext, soLineId: string): Portion[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT dn.id, SUM(dl.qty) AS qty, dn.number AS note, COALESCE(dn.shipped_on, substr(dn.issued_at, 1, 10)) AS day
           FROM dn_line dl JOIN delivery_note dn ON dn.workspace_id = dl.workspace_id AND dn.id = dl.delivery_note_id
          WHERE dl.workspace_id = ? AND dl.so_line_id = ? AND dn.status = 'issued' AND dl.return_movement_id IS NULL
          GROUP BY dn.id
          ORDER BY day, dn.created_at, dn.rowid`,
      )
      .all(ctx.workspaceId, soLineId) as { id: string; qty: number; day: string | null; note: string }[]
  )
    .filter((r): r is Portion => typeof r.day === 'string' && r.day.length > 0)
    .map((r) => ({ id: r.id, qty: r.qty, day: r.day, note: r.note }));
}

/** The VAT era a day belongs to: the statutory rate era and the workspace's method on that day. */
export function eraOf(ctx: WorkspaceContext, day: string): string {
  return `${vatRatesOn(day)?.effectiveFrom ?? 'none'}|${methodOn(ctx, day).method}`;
}

/** Take `qty` from the free deliveries, earliest first. */
function slice(free: readonly Portion[], qty: number): { taken: Portion[]; rest: number } {
  const taken: Portion[] = [];
  let want = qty;
  for (const p of free) {
    if (want <= 0) break;
    const take = Math.min(p.qty, want);
    if (take <= 0) continue;
    taken.push({ ...p, qty: take });
    want -= take;
  }
  return { taken, rest: want };
}

/** One invoice line that bills an order line and still holds a part of it. */
interface Held {
  qty: number;
  released: number;
  deliveries: string | null;
  day: string | null;
  end: string | null;
}

/**
 * The links of an order line in the order they were made, over `l` (the link), `d` (its invoice) and `dl` (its line):
 * by the time the link itself states, then by its invoice (when it was made, its number) and the position of its line.
 * Never by the place of the row (26.12.2026): a company restored by 1.0.0-beta.7 to beta.11 holds the links of one order
 * line sorted by a random id. A link from before the Lieferscheine were stored with it takes its goods in this order,
 * so there the next invoice stated another supply date than in the original.
 */
const LINKS_IN_TIME = "l.created_at, d.created_at, COALESCE(d.number, ''), dl.position";

/** What issued credit notes freed of one link: their links name the position they credit. SQL over `l` and `dl`. */
const released = (and = ''): string => `COALESCE((SELECT SUM(-cl.qty) FROM so_line_invoice cl
    JOIN document cn ON cn.workspace_id = cl.workspace_id AND cn.id = cl.invoice_id
    JOIN document_line cdl ON cdl.workspace_id = cl.workspace_id AND cdl.document_id = cn.id AND cdl.id = cl.invoice_line_id
   WHERE cl.workspace_id = l.workspace_id AND cl.so_line_id = l.so_line_id AND cn.type = 'credit_note' AND cn.status NOT IN ('draft', 'cancelled')
     AND cn.credited_document_id = l.invoice_id AND cdl.credited_line_position = dl.position ${and}), 0)`;

/**
 * The deliveries of an order line that no live invoice bills, earliest first. Each invoice line holds what it was made
 * from: the Lieferscheine stored with it; without them (an invoice from before) the ones shipped on the days it states;
 * else the earliest left. One that was billed before the goods left holds the latest. A partly credited line keeps its
 * earliest goods. Together they hold exactly what the order says is billed (`invoiced_qty`).
 */
function freeDeliveries(ctx: WorkspaceContext, line: SoLineRow, deliveries: readonly Portion[]): { free: Portion[]; crumbs: Portion[]; dust: number; overhang: number; freedFrom: string | undefined } {
  const free = deliveries.map((p) => ({ ...p }));
  const links = ctx.store.db
    .prepare(
      `SELECT l.qty, l.deliveries, substr(dl.supply_date, 1, 10) AS day, substr(COALESCE(dl.supply_period_end, dl.supply_date), 1, 10) AS end, ${released()} AS released
         FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.type = 'invoice' AND d.status <> 'cancelled' ORDER BY ${LINKS_IN_TIME}`,
    )
    .all(ctx.workspaceId, line.id) as Held[];
  // `invoiced_qty` is rounded down and each link to the nearest thousandth: that much more they may hold.
  const dust = dustOf(line, links.length);
  // What the links say together after their credit notes, as the issue guard counts them (`heldByNote`): on a pallet of 2400 a
  // thousandth is more than a piece, so their rounding (at most one each, credit notes too) is above `invoiced_qty` without being dust.
  const { linked, count } = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.qty), 0) AS linked, COUNT(*) AS count FROM so_line_invoice l JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.status <> 'cancelled' AND (d.type = 'invoice' OR d.status <> 'draft')`,
    )
    .get(ctx.workspaceId, line.id) as { linked: number; count: number };
  const overhang = (line.unit_num ?? 1) === (line.unit_den ?? 1) ? 0 : Math.min(count, Math.max(0, linked - line.invoiced_qty));
  let budget = line.invoiced_qty + Math.max(dust, overhang);
  const held = links.map((l) => {
    const open = Math.min(budget, Math.max(0, l.qty - l.released));
    budget -= open;
    return { ...l, open };
  });
  const take = (h: { open: number }, p: Portion | undefined, atMost = Number.POSITIVE_INFINITY): void => {
    if (p === undefined) return;
    const n = Math.min(h.open, p.qty, atMost);
    h.open -= n;
    p.qty -= n;
  };
  const stored = held.map((h) => (h.deliveries === null ? [] : (JSON.parse(h.deliveries) as [string, number][])));
  // The Lieferschein of the goods a credit note freed last: thousandths too small to find their own went with them.
  const freedFrom = stored[held.map((h) => h.released > 0).lastIndexOf(true)]?.[0]?.[0];
  held.forEach((h, i) => stored[i]?.forEach(([id, qty]) => take(h, free.find((p) => p.id === id), qty)));
  for (const h of held) if (h.day !== null) for (const p of free) if (p.day >= h.day && p.day <= (h.end ?? h.day)) take(h, p);
  for (const h of held) if (h.day !== null) for (const p of free) take(h, p);
  for (const h of [...held].reverse()) for (const p of [...free].reverse()) take(h, p);
  // What the order counts as billed beyond the links (a rounding of another unit) is the earliest of the rest.
  const rounding = { open: Math.max(0, budget - Math.max(dust, overhang)) };
  for (const p of free) take(rounding, p);
  return { free: free.filter((p) => p.qty > dust), crumbs: free.filter((p) => p.qty > 0 && p.qty <= dust), dust, overhang, freedFrom };
}

/**
 * How many thousandths of an order line in another unit (a box of 12) rounding can account for: one per invoice line that
 * bills it, and always less than one stock unit, which is the least a delivery can leave open. In the stock unit: none.
 */
export function dustOf(line: SoLineRow, links: number): number {
  const num = line.unit_num ?? 1;
  const den = line.unit_den ?? 1;
  return num <= 0 || den <= 0 || num === den ? 0 : Math.min(links, Math.ceil((1000 * den) / num) - 1);
}

/** What a delivery note still says is delivered of an order line, by note. */
export function standingByNote(ctx: WorkspaceContext, soLineId: string): Map<string, { qty: number; number: string }> {
  return new Map(deliveriesOf(ctx, soLineId).map((p) => [p.id, { qty: p.qty, number: p.note }]));
}

/**
 * What invoices hold of each delivery note for one order line: of every ISSUED invoice, or of the one named. Only what an
 * invoice line kept of its Lieferscheine; a line from before them says nothing here. `withoutCredit`: as if that credit note
 * were cancelled.
 */
export function heldByNote(ctx: WorkspaceContext, soLineId: string, invoiceId?: string, withoutCredit: string | null = null): Map<string, number> {
  const links = ctx.store.db
    .prepare(
      `SELECT l.qty, l.deliveries, ${released('AND cn.id IS NOT ?')} AS released
         FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.type = 'invoice'
          AND CASE WHEN ? IS NULL THEN d.status NOT IN ('draft', 'cancelled') ELSE l.invoice_id = ? END
        ORDER BY ${LINKS_IN_TIME}`,
    )
    .all(withoutCredit, ctx.workspaceId, soLineId, invoiceId ?? null, invoiceId ?? null) as { qty: number; deliveries: string | null; released: number }[];
  // Together never more than the issued invoices bill after their credit notes, also one that names no position.
  const { billed } = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.qty), 0) AS billed FROM so_line_invoice l JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.status NOT IN ('draft', 'cancelled') AND d.id IS NOT ?`,
    )
    .get(ctx.workspaceId, soLineId, withoutCredit) as { billed: number };
  let budget = invoiceId === undefined ? Math.max(0, billed) : Number.POSITIVE_INFINITY;
  const held = new Map<string, number>();
  for (const l of links) {
    let open = Math.min(budget, Math.max(0, l.qty - l.released));
    budget -= open;
    for (const [note, qty] of l.deliveries === null ? [] : (JSON.parse(l.deliveries) as [string, number][])) {
      const n = Math.min(qty, open);
      open -= n;
      held.set(note, (held.get(note) ?? 0) + n);
    }
  }
  return held;
}

/** The invoice lines a billable order line becomes, in order. */
export function planSupplyDates(ctx: WorkspaceContext, billable: readonly { line: SoLineRow; qty: number }[]): PlannedLine[] {
  const mode = getSetting<string>(ctx, SUPPLY_DATE_LINES_SETTING) === 'per_delivery' ? 'per_delivery' : 'period';
  const out: PlannedLine[] = [];
  for (const b of billable) {
    const stated = b.line.supply_date ?? null;
    const deliveries = deliveriesOf(ctx, b.line.id);
    const { free, crumbs, dust, overhang, freedFrom } = freeDeliveries(ctx, b.line, deliveries);
    const cut = slice(free, b.qty);
    // Less than one piece alone is no goods without a delivery: it left with the goods it was rounded off from.
    const { taken, rest } = cut.taken.length === 0 && b.qty <= dust ? slice(crumbs, b.qty) : cut;
    const shipped = (portions: readonly Portion[]): Pick<PlannedLine, 'notes' | 'shipped'> => ({
      notes: portions.map((p) => ({ number: p.note, day: p.day })),
      shipped: portions.map((p) => [p.id, p.qty]),
    });
    if (stated !== null) {
      // The quote's date wins (D164); the Lieferscheine the portion shipped on are still named.
      out.push({ line: b.line, qty: b.qty, supplyDate: stated, supplyPeriodEnd: b.line.supply_period_end ?? null, ...shipped(taken) });
      continue;
    }
    if (deliveries.length === 0) {
      out.push({ line: b.line, qty: b.qty, supplyDate: null, supplyPeriodEnd: null, ...shipped([]) });
      continue;
    }
    // Group consecutive portions by era; inside an era, one line (period) or one per delivery.
    const groups: Portion[][] = [];
    for (const p of taken) {
      const last = groups[groups.length - 1];
      const lastDay = last?.[last.length - 1]?.day;
      if (mode === 'period' && last !== undefined && lastDay !== undefined && eraOf(ctx, lastDay) === eraOf(ctx, p.day)) last.push(p);
      else groups.push([p]);
    }
    // A rest no larger than the rounding is no goods of its own: it stays with the last of them, never on a line beside.
    const rounded = groups.length > 0 && rest <= Math.max(dust, overhang) ? rest : 0;
    for (const g of groups) {
      const first = g[0] as Portion;
      const end = (g[g.length - 1] as Portion).day;
      out.push({
        line: b.line,
        qty: g.reduce((n, p) => n + p.qty, 0) + (g === groups[groups.length - 1] ? rounded : 0),
        supplyDate: first.day,
        supplyPeriodEnd: end !== first.day ? end : null,
        ...shipped(g),
      });
    }
    if (groups.length === 0 && rest <= Math.max(dust, overhang)) {
      const last = deliveries.find((p) => p.id === freedFrom) ?? (deliveries[deliveries.length - 1] as Portion);
      out.push({ line: b.line, qty: rest, supplyDate: last.day, supplyPeriodEnd: null, notes: [{ number: last.note, day: last.day }], shipped: [] });
      continue;
    }
    // A delivered quantity no Lieferschein explains (a line delivered before this build) keeps no date.
    if (rest > rounded) out.push({ line: b.line, qty: rest, supplyDate: null, supplyPeriodEnd: null, ...shipped([]) });
  }
  return out;
}
