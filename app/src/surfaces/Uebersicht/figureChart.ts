/**
 * THE FIGURES BEHIND A KEY FIGURE (`overview.figure_open = band`, the owner's words of 24.12.2026: "on the overview page
 * for the KPI elements ... I should have the same effect where the details are displayed if I click on it to deep dive").
 *
 * A key figure opens its bookings in the band of Insights, read by the same verb (`insights_drill`) with a chart that is
 * not saved. Only a figure whose chart adds up to the tile, to the Rappen, has one: the same period, the same day. The
 * engine test `test/insights/overview-figures-agree.test.mjs` holds each of them to that. Every other key figure opens its
 * page, as before.
 *
 * NOT «Debitoren offen» and NOT «MWST fällig» (second check of 26.12.2026, FAIL): the box reads open invoices on the last
 * day of its period, the drill never after the book's day, so a payment dated ahead and the stages of age differ; the MWST
 * box is ONE return for its own period (a month, a half year, Saldo), the drill adds calendar quarters. Both open their
 * page until the drill can be asked for exactly the box's day and period.
 *
 * PURE: a tile in, a chart or nothing out.
 */

export interface FigureTile {
  tile: string;
  ok: boolean;
  range?: { from: string; to: string };
}

/** The measure of Insights a key figure is, where it is one. */
const FLOW: Readonly<Record<string, string>> = { revenue: 'revenue', revenue_ltm: 'revenue', expense: 'expense', result: 'result' };

export function figureChart(tile: FigureTile): Record<string, unknown> | null {
  if (!tile.ok) return null;
  const flow = FLOW[tile.tile];
  if (flow !== undefined) {
    return tile.range === undefined ? null : { measure: flow, groupBy: 'month', period: 'custom', from: tile.range.from, to: tile.range.to };
  }
  return null;
}
