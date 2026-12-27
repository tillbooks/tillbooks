/**
 * D01's inventory / stock verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `itemActions` / `projectActions` precedent), so several agents appending to the append-only registry
 * at once collide over a line rather than a block.
 *
 * Ten D01-owned tools: six writes and four reads. The three customization verbs the spec's §5 lists
 * (`define_field`, `set_field_value`, `create_saved_view`/`list_saved_views`) are G00-owned and consumed
 * here through the OP3 kinds D01 registers (`stock_location`, `stocktake`), never re-declared.
 *
 * As with `item-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  upsertStockLocation,
  recordStockMove,
  stockOnHand,
  itemStock,
  itemCanPromise,
  lowStockList,
  runValuation,
  valuationReport,
  stocktakeOpen,
  stocktakeCount,
  stocktakeReport,
  stocktakeCommit,
  stocktakeCancel,
} from '../core/stock/index.js';
import type { ActionKind } from './actionKind.js';
import { STOCK_REASONS } from '../core/stock/enums.js';
import { reservedSource } from './movement-actions.js';

export interface StockActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The D01 verbs, in append order. */
export function stockActions(h: StockActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  return [
    ctxAction(
      'stock_location_upsert',
      'write:correctable:internal',
      'Create or edit a stock location (Lagerort). Pass locationId to edit, omit it to create. `type` is an organisational tag only (warehouse/store/...), never a valuation input.',
      ctxSchema({ locationId: STR, name: STR, type: STR, archived: BOOL, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => upsertStockLocation(ctx, as(input)),
    ),
    ctxAction(
      'stock_on_hand',
      'read',
      'On-hand per item x location (a P5 read model = the signed sum of stock movements), plus the location and stock-tracked-item pickers. Filter by itemId, locationId, or asOf (inclusive).',
      ctxSchema({ itemId: STR, locationId: STR, asOf: STR, savedViewId: STR }),
      (ctx, input) => stockOnHand(ctx, as(input)),
    ),
    ctxAction(
      'stock_move',
      'write:correctable:books',
      'Record a stock movement (Bewegung). reason is one of receipt|issue|adjust|transfer|return: receipt/return add, issue subtracts, adjust keeps the signed qty (a stocktake shrink is negative), transfer writes a paired issue+receipt across two locations (pass toLocationId). qty is a non-zero integer. An item kept by lot or serial number needs lotId or serialId (qty 1 for a serial). A move that would drive on-hand negative is refused with insufficient_stock unless allowNegative is set. Never posts to the ledger (OP2). US-J02.9, only while stock.on_projects is on (else feature_off): an issue or a return may name projectId (a phaseId of it too), so the project shows what the goods cost. A project on hold or closed asks for projectReason under time.closed_project (project_not_open); a template takes nothing (project_is_template). Goods that come back from the project name the same project and undo one issue of it, at the same location, lot and serial (project_return_unmatched answers what is still out); a cost is not stated on them.',
      ctxSchema(
        {
          itemId: STR,
          locationId: STR,
          toLocationId: STR,
          qty: INT,
          // N01: a closed code, so never free text in the idempotency identity.
          reason: { type: 'string', enum: [...STOCK_REASONS] },
          unitCostMinor: INT,
          movedAt: STR,
          refKind: STR,
          refId: STR,
          allowNegative: BOOL,
          idempotencyKey: STR,
          // D01 §12: the lot and serial number of the goods, required where the item's tracking mode asks.
          lotId: STR,
          serialId: STR,
          // D299 rule 1b: override a refusing site for an inbound move once (override_item_block, items.blocks.override).
          overrideBlock: BOOL,
          overrideReason: STR,
          projectId: STR,
          phaseId: STR,
          projectReason: STR,
        },
        ['itemId', 'locationId', 'qty', 'reason', 'idempotencyKey'],
      ),
      (ctx, input) => reservedSource('refKind', input.refKind) ?? recordStockMove(ctx, as(input)),
    ),
    ctxAction(
      'stock_low_stock',
      'read',
      'The stock-tracked items whose total on-hand is at or below their D00 reorder point. Empty is not an error.',
      ctxSchema(),
      (ctx) => lowStockList(ctx),
    ),
    ctxAction(
      'stock_run_valuation',
      'write:final:books',
      'Run the period-end inventory valuation (Bestandesbewertung): computes the full inventory value at asOf by method (fifo|weighted_avg) and records a valuation run row with the figure and the delta against D01 own last run. REPORT-ONLY (K68): it posts NO journal entry. J06 inventory_valuation_post is the sole path inventory value reaches the books (Dr 1200 / Cr 4200); running this verb never touches the ledger, so it cannot double the Vorräte asset. A locked period is refused with period_locked before the run row is written; a re-run at the same asOf supersedes the prior run row (never edits it). Idempotent on idempotencyKey.',
      ctxSchema({ method: STR, asOf: STR, idempotencyKey: STR }, ['method', 'asOf', 'idempotencyKey']),
      (ctx, input) => runValuation(ctx, as(input)),
    ),
    ctxAction(
      'stock_valuation_report',
      'read',
      'The valuation read model (P5): per-item quantity, unit cost and value at asOf, the value already posted to the ledger (what the posted inventory_valuation_post runs and the landed cost vouchers left on the stock account up to asOf, with the entries counted as stock value; before the first run the inventory control account\'s GL balance) and the unposted delta (both null, with severalStockAccounts, in a book that has or had several stock accounts), the OR 960c lower-of-cost-or-market flag, a Stetigkeit warning when a named method differs from that posted run\'s method, and the linked committed Inventur (OR 958c Abs. 2 Bestandesnachweis) when one exists at asOf. Valued by the same calculator as inventory_valuation_preview and inventory_valuation_post (J03: per-location FIFO, periodic weighted average): without method each item under its own valuation method, the figure the books get; with method (fifo|weighted_avg) a what-if under that method.',
      ctxSchema({ method: STR, asOf: STR }, ['asOf']),
      (ctx, input) => valuationReport(ctx, as(input)),
    ),
    ctxAction(
      'stock_stocktake_open',
      'write:correctable:internal',
      'Open an Inventur (physical stocktake): snapshots book qty per item x location as of frozenAt (the balance-sheet date) into a session, optionally scoped to one location. The frozen book qty is the on-hand read model captured at that instant. Archived locations are skipped. A lot or serial item is left out and listed in skippedItems (lot_required, serial_required) with the warning stocktake_items_skipped: count it in inventory_stocktake_create, which counts per lot and serial. With stock.counts_per_line above 1 it opens nothing (one_count_only): use inventory_stocktake_create, where each person counts.',
      ctxSchema({ frozenAt: STR, locationId: STR, idempotencyKey: STR }, ['frozenAt', 'idempotencyKey']),
      (ctx, input) => stocktakeOpen(ctx, as(input)),
    ),
    ctxAction(
      'stock_stocktake_count',
      'write:reversible:internal',
      'Record the counted qty on one stocktake line (item x location). Only while the session is open. Setting counted to the book qty is how a line is confirmed unchanged. countedOn (YYYY-MM-DD, never later than today) is the day it was counted: what moved between frozenAt and that day is set off. Left out, it is today when nothing moved since; when goods moved, the line is refused count_day_needed.',
      ctxSchema({ sessionId: STR, itemId: STR, locationId: STR, countedQty: INT, countedOn: STR }, [
        'sessionId',
        'itemId',
        'locationId',
        'countedQty',
      ]),
      (ctx, input) => stocktakeCount(ctx, as(input)),
    ),
    ctxAction(
      'stock_stocktake_report',
      'read',
      'The stocktake diff read model (P5): book vs counted per line with the computed difference, and the uncounted/over/under tallies.',
      ctxSchema({ sessionId: STR, savedViewId: STR }, ['sessionId']),
      (ctx, input) => stocktakeReport(ctx, as(input)),
    ),
    ctxAction(
      'stock_stocktake_commit',
      'write:final:statutory',
      'Commit an Inventur: posts every difference in one batch, each minting a stock movement through the same movement path (reason:adjust, moved_at=frozenAt, ref_kind:stocktake), and seals the session as the committed Bestandesnachweis (OR 958c Abs. 2). No ledger reach: any financial effect arrives later through stock_run_valuation. Refused with uncounted_lines if any line is not counted; idempotent, differences never post twice. A surplus on a line whose warehouse refuses the item (not_kept, or a refuse purchase block) is refused (item_not_kept_here, item_blocked_for_purchase) naming every such line in lines (lineId, itemId, locationId, warehouseId); the commit is all or nothing, so no line books. To book what was found anyway, pass overrides: [{ itemId, locationId, overrideReason }] for those lines (D299 rule 1b: items.blocks.override, the override_item_block right, a reason under by_right_reason; recorded once per line).',
      ctxSchema(
        {
          sessionId: STR,
          idempotencyKey: STR,
          // D299 rule 1b: per-line override of a refusing site for a counted surplus (override_item_block, items.blocks.override).
          overrides: { type: 'array', items: { type: 'object', properties: { itemId: STR, locationId: STR, overrideReason: STR }, required: ['itemId', 'locationId'] } },
        },
        ['sessionId', 'idempotencyKey'],
      ),
      (ctx, input) => stocktakeCommit(ctx, as(input)),
    ),
    ctxAction(
      'stock_stocktake_cancel',
      'write:correctable:internal',
      'Cancel an OPEN Inventur nobody will commit (open -> cancelled). No stock movement was minted, so nothing is taken back: the session and its counted lines stay, marked with who, when and the optional reason. A committed Inventur is final (already_committed). The way out of a count that keeps a business year from closing (close_year, year_has_drafts). Requires manage_master_data, as opening one does. Idempotent: a repeat returns the cancelled session.',
      ctxSchema({ sessionId: STR, reason: STR, idempotencyKey: STR }, ['sessionId', 'idempotencyKey']),
      (ctx, input) => stocktakeCancel(ctx, as(input)),
    ),
    ctxAction(
      'item_stock',
      'read',
      'Every quantity of one stock item in its main unit, one read for all callers: on_hand, blocked (held or expired lots, and lots whose stored last day is no day of the calendar: reason day_unreadable), usable, reserved (open confirmed orders; reservedWithoutLot is the part no lot covers, while stock.lot_reservation reserves lots), free (usable less reserved, may be BELOW ZERO: more is promised than there), on_order, in_inspection. Each figure names its kind (actual, calculated) and its parts. With on (a day, today or later) also what is free on that day; with a past day only on_hand of that evening.',
      ctxSchema({ itemId: STR, on: STR }, ['itemId']),
      (ctx, input) => itemStock(ctx, input),
    ),
    ctxAction(
      'item_can_promise',
      'read',
      'Can a quantity be promised for a day? Give quantityMilli (thousandths) with unit (default the main unit) and on (default today). answer: yes, if_inspected (only when the goods in inspection are accepted by then) or no, with free, the partQty possible that day, firstDay for all of it, what contactId has reserved already, and the days read. exceptSalesOrderId leaves out the order being changed; alsoPromisedQty (main units) takes off what was said but is in no order yet. Writes nothing and reserves nothing.',
      ctxSchema({ itemId: STR, quantityMilli: INT, unit: STR, on: STR, contactId: STR, exceptSalesOrderId: STR, alsoPromisedQty: INT }, ['itemId', 'quantityMilli']),
      (ctx, input) => itemCanPromise(ctx, input),
    ),
  ];
}
