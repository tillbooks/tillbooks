/**
 * D01 valuation: REPORT-ONLY (K68). It computes the full inventory value from the OP2 movement ledger
 * (FIFO layers or moving weighted-average) and records a `stock_valuation_run` row, but it NEVER mints
 * a journal entry. J06 (`inventory_valuation_post`, src/core/inventory/reconciliation.ts) is the SOLE
 * authoritative path inventory value reaches the General Ledger; running D01 as well would post the
 * value a second time and roughly double the Vorräte asset (the K68 double-count). The returned Result
 * still carries the computed total and the delta against D01's own last run, so the report and its
 * history are intact, but `postedEntryId` / `reversedEntryId` are always null.
 *
 * THE MONEY-PATH LAWS, enforced here and asserted in `test/stock/invariants.test.mjs`, hold over what
 * D01 STILL does (compute a figure, write a run row): D01 posts to no ledger account.
 *   - APPEND-ONLY / §H-AUDIT: a re-run at the same `as_of` supersedes the prior run row (active = 0)
 *     and writes a fresh one; the prior row is never edited or deleted. No journal entry, no reversal.
 *   - §H-IDEMPOTENT: a replay of the same `idempotencyKey` returns the cached run and writes nothing.
 *   - §H-PERIOD: an `as_of` in a soft/hard-closed period is refused with `period_locked` BEFORE the
 *     run row is written, so nothing is left half-written.
 *   - §H-TENANT: every read and write scopes by `workspace_id`.
 *
 * D01 keeps NO calculator of its own (Lager re-critic round 2, 24.11.2026): the figure is J03's
 * (`valueItemsAt` in `../inventory/valuationPolicy.ts`), the one J06 posts, so the report, the run row,
 * the Inventory screen and the stock_value tile cannot disagree with the books. Money is integer Rappen
 * (P2), rounded where J03 rounds.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isValuationMethod } from './enums.js';
import type { ValuationMethod } from './enums.js';
import { valueItemsAt } from '../inventory/valuationPolicy.js';
import type { ValuationMethod as J03Method } from '../inventory/valuation.js';
import { normaliseMethod } from '../inventory/valuation.js';
import { postedInventoryBaseline } from '../inventory/reconciliation.js';
import { askOldWriteDowns } from '../inventory/writedownQuestion.js';

interface RunRow {
  id: string;
  method: string;
  as_of: string;
  total_value_minor: number;
  baseline_value_minor: number;
  delta_minor: number;
  posted_entry_id: string | null;
  reversed_entry_id: string | null;
  active: number;
  idempotency_key: string;
}

export interface ItemValue {
  itemId: string;
  itemName: string;
  qty: number;
  unitCostMinor: number;
  valueMinor: number;
  lowerOfCostOrMarket: boolean;
  /** The J03 method this item was valued under: its resolved policy, or the method the caller named. */
  method: string;
}

/** D01's method vocabulary in J03's: `weighted_avg` is J03's periodic `weighted_average`. */
function j03Method(method: ValuationMethod): J03Method {
  return method === 'fifo' ? 'fifo' : 'weighted_average';
}

/**
 * The full inventory value at `asOf`, in integer Rappen, from THE ONE CALCULATOR (Lager re-critic round
 * 2, 24.11.2026): J03's `valueItemsAt`, the same stream, snapshot and calculator J06 posts and
 * `inventory_valuation_preview` shows. D01 used to run its own item-wide FIFO and running moving average,
 * and every disagreement with J06 was a reader asking it (a sale at one location consumed another
 * location's layers; a transfer leg was valued at today's cost price). With no `method`, each item is
 * valued under its resolved J03 method, the figure J06 posts; a named `method` is a what-if under that
 * method through the same calculator. Per-location FIFO, transfer pairing (both engines' rows), landed
 * cost, the OR 960c floor and the rounding are all J03's.
 */
export function computeInventoryValue(
  ctx: WorkspaceContext,
  method: ValuationMethod | undefined,
  asOf: string,
): { totalMinor: number; perItem: ItemValue[] } {
  const perItem: ItemValue[] = [];
  let totalMinor = 0;
  for (const r of valueItemsAt(ctx, asOf, method === undefined ? undefined : j03Method(method))) {
    perItem.push({
      itemId: r.itemId,
      itemName: r.itemName,
      qty: r.qtyOnHand,
      unitCostMinor: r.unitCostMinor ?? 0,
      valueMinor: r.totalValueMinor,
      // OR 960c: true when a recorded write-down (`inventory_writedown`) lowers this figure, as it lowers J06's.
      lowerOfCostOrMarket: r.lcmApplied,
      method: r.method,
    });
    totalMinor += r.totalValueMinor;
  }
  return { totalMinor, perItem };
}

/** The active run the ledger currently reflects, or undefined before the first run. */
function activeRun(ctx: WorkspaceContext): RunRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, method, as_of, total_value_minor, baseline_value_minor, delta_minor,
              posted_entry_id, reversed_entry_id, active, idempotency_key
         FROM stock_valuation_run
        WHERE workspace_id = ? AND active = 1
        ORDER BY as_of DESC, created_at DESC
        LIMIT 1`,
    )
    .get(ctx.workspaceId) as RunRow | undefined;
}

function runResult(row: RunRow, methodChanged: boolean): Result {
  return ok({
    runId: row.id,
    method: row.method,
    asOf: row.as_of,
    totalValueMinor: row.total_value_minor,
    baselineValueMinor: row.baseline_value_minor,
    deltaMinor: row.delta_minor,
    postedEntryId: row.posted_entry_id,
    reversedEntryId: row.reversed_entry_id,
    methodChanged,
  });
}

export interface RunValuationInput {
  method?: string;
  asOf?: string;
  idempotencyKey?: string;
}

export function runValuation(ctx: WorkspaceContext, input: RunValuationInput): Result {
  // REPORT-ONLY (K68): this computes the figure and records a run row, but posts NO journal entry.
  // J06 (`inventory_valuation_post`) is the sole path inventory value reaches the ledger.
  if (!isValuationMethod(input.method)) return err('invalid_input', { field: 'method' });
  const method = input.method;
  if (typeof input.asOf !== 'string' || input.asOf.length < 10) return err('invalid_input', { field: 'asOf' });
  const asOf = input.asOf.slice(0, 10);
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }

  // §H-IDEMPOTENT: a replay returns the cached run and writes nothing.
  const cached = ctx.store.db
    .prepare(
      `SELECT id, method, as_of, total_value_minor, baseline_value_minor, delta_minor,
              posted_entry_id, reversed_entry_id, active, idempotency_key
         FROM stock_valuation_run WHERE workspace_id = ? AND idempotency_key = ?`,
    )
    .get(ctx.workspaceId, input.idempotencyKey) as RunRow | undefined;
  if (cached !== undefined) return runResult(cached, false);

  // §H-PERIOD, checked BEFORE the run row is written so a locked target leaves nothing half-written.
  const periodOpen = ctx.periods.assertOpen(asOf);
  if (!periodOpen.ok) return periodOpen;
  // The figure kept here is the one the reports show, so an old book is asked before it is kept (J06 §11.12).
  const open = askOldWriteDowns(ctx, asOf);
  if (open !== null) return open;

  const current = computeInventoryValue(ctx, method, asOf);
  const latest = activeRun(ctx);
  const methodChanged = latest !== undefined && latest.method !== method;

  let baseline: number;
  let supersedeRunId: string | null = null;
  if (latest !== undefined && latest.as_of === asOf) {
    // Reverse-and-replace of the RUN ROW: this run supersedes the prior run for the SAME balance-sheet
    // date. No journal reversal, because D01 posted nothing to reverse (J06 owns the ledger).
    baseline = latest.baseline_value_minor;
    supersedeRunId = latest.id;
  } else if (latest !== undefined && asOf < latest.as_of) {
    return err('valuation_out_of_order', { asOf, latestAsOf: latest.as_of });
  } else {
    baseline = latest?.total_value_minor ?? 0;
  }

  const delta = current.totalMinor - baseline;

  // The supersede and the fresh run row commit together or not at all. `posted_entry_id` and
  // `reversed_entry_id` are always null: D01 is report-only and mints no journal.
  return ctx.store.tx(() => {
    if (supersedeRunId !== null) {
      ctx.store.db
        .prepare('UPDATE stock_valuation_run SET active = 0 WHERE workspace_id = ? AND id = ?')
        .run(ctx.workspaceId, supersedeRunId);
    }

    const runId = ctx.ids.next('stockval');
    ctx.store.db
      .prepare(
        `INSERT INTO stock_valuation_run
           (id, workspace_id, method, as_of, total_value_minor, baseline_value_minor, delta_minor,
            posted_entry_id, reversed_entry_id, active, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?)`,
      )
      .run(
        runId,
        ctx.workspaceId,
        method,
        asOf,
        current.totalMinor,
        baseline,
        delta,
        input.idempotencyKey,
        ctx.clock.now(),
      );

    return ok({
      runId,
      method,
      asOf,
      totalValueMinor: current.totalMinor,
      baselineValueMinor: baseline,
      deltaMinor: delta,
      postedEntryId: null,
      reversedEntryId: null,
      methodChanged,
    });
  });
}

export interface ValuationReportInput {
  method?: string;
  asOf?: string;
}

/** The valuation read model (P5): per-item values, the OR 960c flag, and the Stetigkeit warning. */
export function valuationReport(ctx: WorkspaceContext, input: ValuationReportInput): Result {
  // Re-critic round 2 (24.11.2026): `method` is optional. Omitted, every item is valued under its
  // resolved J03 method, the figure J06 posts (the stock_value tile asks this way); named, it is a
  // what-if under that method through the same calculator, and the Stetigkeit warning compares it.
  if (input.method !== undefined && !isValuationMethod(input.method)) return err('invalid_input', { field: 'method' });
  const method = input.method;
  if (typeof input.asOf !== 'string' || input.asOf.length < 10) return err('invalid_input', { field: 'asOf' });
  const asOf = input.asOf.slice(0, 10);

  const value = computeInventoryValue(ctx, method, asOf);
  // Round 3 MAJOR 2 and round 4: the POSTED figure is J06's, never D01's `stock_valuation_run` (report-only, it
  // posts nothing): the last posted J06 run with a cut-off on or before `asOf`, else J06's first-run baseline, the
  // control account's GL balance (`postedInventoryBaseline`, shared with J06, never copied). The prior method is
  // that run's; a what-if (D01 `weighted_avg` read as J03's `weighted_average`) differs from it or not.
  const posted = postedInventoryBaseline(ctx, asOf);
  const postedValue = posted.valueRappen;
  const whatIf = normaliseMethod(method);
  const methodChanged = whatIf !== undefined && posted.method !== null && (normaliseMethod(posted.method) ?? posted.method) !== whatIf;

  // The Bestandesnachweis (OR 958c Abs. 2): the committed Inventur at this balance-sheet date, when one
  // exists, is what backs these quantities before they are valued.
  const stocktake = ctx.store.db
    .prepare(
      `SELECT id, inventar_document_id FROM stocktake_session
        WHERE workspace_id = ? AND status = 'committed' AND frozen_at = ?
        ORDER BY committed_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, asOf) as { id: string; inventar_document_id: string | null } | undefined;

  return ok({
    method: method ?? null,
    asOf,
    totalValueMinor: value.totalMinor,
    perItem: value.perItem,
    postedValueMinor: postedValue,
    unpostedDeltaMinor: postedValue === null ? null : value.totalMinor - postedValue,
    ...(posted.several === null ? {} : { severalStockAccounts: posted.several }),
    methodChanged,
    priorMethod: posted.method,
    bestandesnachweis: stocktake === undefined ? null : { sessionId: stocktake.id, inventarDocumentId: stocktake.inventar_document_id },
  });
}
