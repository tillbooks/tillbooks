/**
 * J04's nine cycle-count / stocktake verbs (6 writes + 3 reads), defined here and spread into
 * `ACTIONS` as ONE line (the `movementActions` / `trackingActions` precedent), so several agents
 * appending to the append-only registry at once collide over a line rather than a block.
 *
 * As with `movement-actions.ts`, the engine helpers arrive as an import and the registry helpers as a
 * parameter, so the module graph stays acyclic. Every field is camelCase and maps straight through to
 * the engine verb. The six writes carry `idempotencyKey` (§H-IDEMPOTENT); the three reads advertise
 * `readOnlyHint`. Commit mints every non-zero variance EXCLUSIVELY through J02 `inventory_move`.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  inventoryStocktakeCreate,
  inventoryStocktakeCount,
  inventoryStocktakeReport,
  inventoryStocktakeApproveLines,
  inventoryStocktakeRequestRecount,
  inventoryStocktakeCommit,
  inventoryStocktakeCancel,
  inventoryStocktakeGet,
  inventoryStocktakeList,
} from '../core/inventory/index.js';
import type { ActionKind } from './actionKind.js';

export interface StocktakeActionHelpers {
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

/** The J04 verbs, in append order (create, count, report, approve, recount, commit, cancel, get, list). */
export function stocktakeActions(h: StocktakeActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const STR_ARRAY = { type: 'array', items: STR } as const;
  const LINE = {
    type: 'object',
    properties: {
      itemId: STR,
      locationId: STR,
      lotId: STR,
      serialId: STR,
      countedQty: INT,
      countedOn: STR,
    },
    required: ['itemId', 'locationId', 'countedQty'],
  } as const;

  return [
    ctxAction(
      'inventory_stocktake_create',
      'write:correctable:internal',
      "Open a cycle-count / stocktake session that FREEZES a book-quantity snapshot from the J02 movement ledger. type is 'full' (an OR 958c Abs. 2 Inventur frozen at a balance-sheet date) or 'cycle' (an ongoing scope count without a full freeze; default 'full'). freezeAt is the ISO date the book quantities are snapshotted as-of (default today); book_qty per line is SUM(stock_movement.qty) WHERE moved_at <= freezeAt, bit-identical to inventory_balance asOf. Scope with any of warehouseId, locationIds[], itemIds[] (a foreign id is not_found, §H-TENANT); includeZeroQty forces net-zero groups into the count. blindCount hides book_qty until review. varianceQtyThreshold / variancePctThreshold (integer, default 0) classify a counted line as material: a non-zero variance exceeding either enters review_required and blocks commit until approved. countsPerLine (1 to 5, default the setting stock.counts_per_line, which is 1) is how many people count each line: with 2 or more a line has a figure only once that many people counted the same. Fewer than the setting asks for is an exception for this session: a person with the right override_item_block says why in overrideReason (kept in the audit log); an agent is refused fewer_counts_than_company. Idempotent under idempotencyKey.",
      ctxSchema(
        {
          type: STR,
          freezeAt: STR,
          warehouseId: STR,
          locationIds: STR_ARRAY,
          itemIds: STR_ARRAY,
          abcClasses: STR_ARRAY,
          includeZeroQty: BOOL,
          blindCount: BOOL,
          varianceQtyThreshold: INT,
          variancePctThreshold: INT,
          notes: STR,
          countsPerLine: INT,
          overrideReason: STR,
          idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => inventoryStocktakeCreate(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_count',
      'write:reversible:internal',
      'Record counted quantities for one or more lines of an open session. Each line names itemId + locationId (+ optional lotId / serialId) and countedQty (integer whole units, the J02 ledger unit, may be 0 for an explicit empty bin). Last write wins while the session is open. A line with zero variance auto-approves; a material variance (over threshold) becomes review_required; else counted. A blind session still hides book_qty in the response until review. countedOn (YYYY-MM-DD, for the call or per line, never later than today) is the day the figures were counted: what moved between freezeAt and that day is set off, so goods that left after the freeze are not booked out twice. Left out, it is today when nothing moved since the freeze; when goods moved, the line is refused count_day_needed (ask whether the figure is from today or from an earlier sheet). A line not in the session is not_found; a non-open session is stocktake_not_open. In a session with countsPerLine of 2 or more each person has one count per line: countedBy names them as on their sheet, left out it is the signed-in person, and a person\'s later count replaces their own (upper or lower case and spaces in the name make no difference). The line stays pending until enough people have the same figure; its answer says countsTaken, and once enough have counted also counts [{ countedBy, qty, countedOn }] and countsDiffer, when one more count decides. People may count on different days: each figure is compared after what moved between the freeze and that person\'s day is taken out, so 10 on the freeze day and 7 two days later, after 3 left, are the same count. The commit judges the counts again and refuses count_book_changed (countsAgree false) when movements entered since undo the agreement.',
      ctxSchema(
        {
          sessionId: STR,
          lines: { type: 'array', items: LINE },
          countedBy: STR,
          countedOn: STR,
          idempotencyKey: STR,
        },
        ['sessionId', 'lines', 'idempotencyKey'],
      ),
      (ctx, input) => inventoryStocktakeCount(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_report',
      'read',
      'The variance report for a session (pure read, writes nothing). Returns per-line book_qty, counted_qty, variance_qty and variance_pct plus aggregate over / under / absolute variance and the count of lines exceeding threshold. book_qty is hidden on a blind session until it reaches review. A foreign or unknown session id is not_found.',
      ctxSchema({ sessionId: STR }, ['sessionId']),
      (ctx, input) => inventoryStocktakeReport(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_approve_lines',
      'write:reversible:statutory',
      "Approve review-required (or counted) lines so they may be committed. lineIds is an explicit array of line ids or the string 'all_review_required'. An uncounted line cannot be approved (uncounted_or_unapproved_lines). seen is optional: [{ lineId, countedQty }], the figures the person looked at; a line counted anew since then is refused (count_changed) and nothing is approved. A non-open session is stocktake_not_open. A person approves a difference: an agent seat is refused person_only (D284); each approved line is on the audit trail with who and when. Idempotent under idempotencyKey.",
      ctxSchema(
        {
          sessionId: STR,
          lineIds: { anyOf: [STR_ARRAY, STR] },
          seen: { type: 'array', items: { type: 'object', properties: { lineId: STR, countedQty: { type: ['integer', 'null'] } }, required: ['lineId', 'countedQty'] } },
          idempotencyKey: STR,
        },
        ['sessionId', 'lineIds', 'idempotencyKey'],
      ),
      (ctx, input) => inventoryStocktakeApproveLines(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_request_recount',
      'write:reversible:internal',
      'Send lines back to pending, clearing their counted quantity so they must be recounted. lineIds is the array of line ids. A non-open session is stocktake_not_open. Idempotent under idempotencyKey.',
      ctxSchema(
        {
          sessionId: STR,
          lineIds: STR_ARRAY,
          reason: STR,
          idempotencyKey: STR,
        },
        ['sessionId', 'lineIds', 'idempotencyKey'],
      ),
      (ctx, input) => inventoryStocktakeRequestRecount(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_commit',
      'write:final:statutory',
      "Commit a reviewed session: for every line with a non-zero variance (counted less the book on the day of the count) mint ONE J02 inventory_move (movement_type adjustment, signed qty, dated at freezeAt, ref_kind stocktake_session) and record it on the line, then mark the session committed, all atomically. No quantity is written directly; on-hand is the SUM over the minted movements. Blocked while any line is pending or review_required (uncounted_or_unapproved_lines). Refused if the freeze date falls in a locked or sealed period (period_locked). Idempotent under idempotencyKey (a replay returns the original movement ids, posting nothing); a committed session re-committed under a NEW key is already_committed. A committed session is corrected by a compensating inventory_move, never an edit. A surplus on a line whose warehouse refuses the item (not_kept, or a refuse purchase block) is refused (item_not_kept_here, item_blocked_for_purchase) naming every such line in lines (lineId, itemId, locationId, warehouseId), and no line books; pass overrides: [{ lineId, overrideReason }] to book those lines anyway (D299 rule 1b: items.blocks.override, the override_item_block right, a reason under by_right_reason; recorded once per line).",
      ctxSchema(
        {
          sessionId: STR,
          idempotencyKey: STR,
          // D299 rule 1b: per-line override of a refusing site for a counted surplus (override_item_block, items.blocks.override).
          overrides: { type: 'array', items: { type: 'object', properties: { lineId: STR, overrideReason: STR }, required: ['lineId'] } },
        },
        ['sessionId', 'idempotencyKey'],
      ),
      (ctx, input) => inventoryStocktakeCommit(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_cancel',
      'write:correctable:internal',
      'Cancel an open or review session. No movements are written; the frozen snapshot is retained for audit but never re-used. A committed session cannot be cancelled (already_committed). Idempotent under idempotencyKey.',
      ctxSchema({ sessionId: STR, reason: STR, idempotencyKey: STR }, ['sessionId', 'idempotencyKey']),
      (ctx, input) => inventoryStocktakeCancel(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_get',
      'read',
      'Read one session with its header (type, status, freeze date, progress, variance summary, Inventar link) and its lines. A blind session hides book_qty until review. A legacy D01 stocktake id resolves read-only (legacy:true). A foreign or unknown id is not_found.',
      ctxSchema({ sessionId: STR }, ['sessionId']),
      (ctx, input) => inventoryStocktakeGet(ctx, as(input)),
    ),
    ctxAction(
      'inventory_stocktake_list',
      'read',
      "List sessions (newest freeze date first), filterable by type, status (one or an array), a freeze-date from/to range and warehouseId. Set includeLegacy to also surface legacy D01 stocktakes read-only. Each row carries progress and the counted / review / total line counts.",
      ctxSchema({
        type: STR,
        status: { anyOf: [STR_ARRAY, STR] },
        from: STR,
        to: STR,
        warehouseId: STR,
        includeLegacy: BOOL,
      }),
      (ctx, input) => inventoryStocktakeList(ctx, as(input)),
    ),
  ];
}
