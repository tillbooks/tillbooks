/**
 * THE NEXT NUMBER OF A PREFIXED SERIES, BY THE NUMBER (K0 fix-number-max, configuration benchmark finding F2).
 *
 * Goods receipts (GR-YYYY-NNNN), requisitions (REQ-), supplier returns (RS-) and landed-cost vouchers (LC-) took
 * their last number with `ORDER BY number DESC`, a TEXT order: `GR-2026-9999` sorts after `GR-2026-10000`, so the
 * 10'001st document of a year was handed `GR-2026-10000` again (refused by the unique index, or a duplicate where
 * there is none). The maximum is now the NUMERIC maximum of the sequence part, read over the rows whose part after
 * the prefix is digits only, so a stray non-numeric number in the series is not counted.
 *
 * The padding stays four digits, so every number below the boundary reads exactly as before (D278).
 * §H-TENANT: the read is scoped by `ctx.workspaceId`.
 */
import type { WorkspaceContext } from '../context.js';

/** The tables whose rows carry a prefixed series in `number` (a closed list: the name is interpolated). */
export type SeriesTable = 'goods_receipt_doc' | 'requisition' | 'supplier_return' | 'landed_cost_voucher';

const SERIES_TABLES: readonly SeriesTable[] = ['goods_receipt_doc', 'requisition', 'supplier_return', 'landed_cost_voucher'];

/** The highest sequence number stored under `prefix` in `table`, read as a number (0 when there is none). */
export function highestInSeries(ctx: WorkspaceContext, table: SeriesTable, prefix: string): number {
  if (!SERIES_TABLES.includes(table)) throw new Error(`highestInSeries: unknown table ${JSON.stringify(table)}`);
  const row = ctx.store.db
    .prepare(
      `SELECT MAX(CAST(substr(number, ?) AS INTEGER)) AS n FROM ${table}
        WHERE workspace_id = ? AND substr(number, 1, ?) = ?
          AND length(number) > ? AND substr(number, ?) NOT GLOB '*[^0-9]*'`,
    )
    .get(prefix.length + 1, ctx.workspaceId, prefix.length, prefix, prefix.length, prefix.length + 1) as { n: number | null } | undefined;
  return row?.n ?? 0;
}

/** The next number of the series: the numeric maximum plus one, padded to four digits (`GR-2026-0001`). */
export function nextInSeries(ctx: WorkspaceContext, table: SeriesTable, prefix: string): string {
  return `${prefix}${String(highestInSeries(ctx, table, prefix) + 1).padStart(4, '0')}`;
}
