/**
 * J06's sixteen inventory valuation-run / reconciliation / write-down verbs (8 writes + 8 reads), defined here and
 * spread into `ACTIONS` as ONE line (the `valuationActions` / `landedCostActions` precedent), so
 * several agents appending to the append-only registry at once collide over a line rather than a block.
 *
 * As with `valuation-actions.ts`, the engine helpers arrive as an import and the registry helpers as a
 * parameter, so the module graph stays acyclic. Every field is camelCase and maps straight through to
 * the engine verb.
 *
 * THE MONEY PATH IS THE WRITES. `inventory_valuation_create` computes and stores a DRAFT (no
 * journal); `_post` books the delta to the GL through A02, `_reverse` mirrors it, `_opening` posts a
 * migration baseline; `_discard` drops a draft and books nothing. There is no second posting path: the figure reaches the books here and nowhere
 * else. The five reads (get, list, report, reconciliation_report, reconciliation_check) write nothing;
 * `reconciliation_check` is the hard gate a period close calls and returns a structured drift or
 * valuation_missing error when the sub-ledger and the GL disagree.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  inventoryValuationCreate,
  inventoryValuationPost,
  inventoryValuationReverse,
  inventoryValuationDiscard,
  inventoryValuationOpening,
  inventoryValuationGet,
  inventoryValuationList,
  inventoryValuationReport,
  inventoryReconciliationReport,
  inventoryReconciliationCheck,
  inventoryWriteDownSet,
  inventoryWriteDownRelease,
  inventoryWriteDownList,
  inventoryValuationBookedCheck,
  inventoryWriteDownTakeover,
  inventoryWriteDownTakeoverPreview,
} from '../core/inventory/index.js';
import type { ActionKind } from './actionKind.js';

export interface ValuationRunActionHelpers {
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

/** The J06 verbs, in append order (the writes, then five reads). */
export function valuationRunActions(h: ValuationRunActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const STR_ARRAY = { type: 'array', items: STR } as const;
  const NRV_MAP = { type: 'object', additionalProperties: INT } as const;
  const TAKEOVER_LINE: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['itemId'],
    properties: { itemId: STR, netRealisableValueMinor: INT, atCost: BOOL },
  };
  /** What a person says about an entry made by hand on a stock account (J06 §12). */
  const STOCK_ENTRIES = {
    type: 'array',
    items: { type: 'object', properties: { entryId: STR, counts: { type: 'boolean' } }, required: ['entryId', 'counts'] },
  } as const;
  const OPENING_LINE = {
    type: 'object',
    properties: {
      itemId: STR,
      locationId: STR,
      qty: INT,
      valueRappen: INT,
    },
    required: ['itemId', 'qty', 'valueRappen'],
  } as const;

  return [
    ctxAction(
      'inventory_valuation_create',
      'write:correctable:derived',
      'Create a DRAFT inventory valuation run for a cut-off (asOf ISO date, or period YYYY-MM for the period end) and return it with its proposed adjusting journal for review. Computes the FULL inventory valuation through the J03 engine (each item under the method in force on that date), writes one immutable line per (item, location) that carries a quantity or a value, and stores the run total. run.deltaRappen is the difference between the draft and the books as they stand, worked out on every read by the arithmetic of the post and not stored; it can move while the draft waits (another run posted), and once a stock movement changed the ledger behind the draft it is null with run.stale true, because the post then refuses stale_draft. The change is the stock value less what TILL\'s own entries (runs, landed cost, their reversals) and the entries counted as stock value left on the stock account; what anyone else booked there stays, and the reconciliation names it. run.changeParts names every amount in the change that is not the goods themselves (run.goodsChangeRappen), each with its reason in German and English, for example freight an earlier version booked twice or a run taken back out of order; booked false means it is not booked: an earlier fault that is only named (setting inventory.run_correction), or kind kept_beside, an entry by hand that this run was told to leave beside the stock value. TELL the person each part before the post. run.runsToReverse: the posted runs of later days, for which the post is refused later_run_booked, whatever its amount, until they are reversed in that order, newest first; TELL the person which. One with periodLocked true cannot be reversed while its month is locked: say so BEFORE anything is reversed. The way out is to open that month (not possible once its year is sealed) or to value the next open day, which books the difference. run.laterRunAsOf: the latest day among them, else null. With the setting inventory.earlier_day_run on name the list is empty and the post goes through; that later day can then be wrong until it is run again. A book has ONE stock account for this: when it has or had several (a run, a landed cost voucher or the setting inventory.control_account on another account, taken back or not) the call is refused several_stock_accounts, which names the accounts, why TILL cannot tell, and the way out: TELL the person to book the stock change by hand. A draft that waited shows run.severalStockAccounts and no amount, and its post is refused. An entry made by hand on the stock account that nobody said a word about is refused stock_entries_open before anything is written (what stands there at the first run with goods is taken over unasked, a first run with nothing in stock books nothing, takes nothing over and asks nothing, and a reversal follows the entry it reverses): entries lists them, deltaIfCountedRappen and deltaIfBesideRappen say what each answer books. ASK the person, never answer yourself, and call again with stockEntries [{entryId, counts}]: counts true when the entry belongs to the stock value (a late opening balance, a purchase or a balance moved over by hand, a fault someone already corrected), false when it stays beside it. The answer is recorded with the post and asked once, and again when that run and every run posted on top of it are taken back; stockEntries can also name an entry unasked. It does not promise that the post goes through: a period locked since the draft was made still refuses with period_locked. Posts NO journal: that is inventory_valuation_post. netRealisableValues maps itemId to the OR 960c per-unit Veraeusserungswert less costs to come; a value below cost is recorded as a write-down for all of the item when the run is posted (inventory_writedown_list) and later runs keep it without being told again; one that would lift the stock on this or a later day is refused with write_down_stands (risesOn). givenValues answers for every value given: recorded, or the reason it changed nothing (value_not_below_cost, narrower_write_down_stands, already_stands, nothing_to_write_down), with what it replaced, the narrower statements it now binds (nowBinds) and those it does not reach (notReached). An item an older version had written down is asked first: old_write_downs_open names the items and what each old run said, and inventory_writedown_takeover records a person\'s answer. writeDownHints lists what to look at again and blocks nothing: review (on the last day of a financial year, statements made for the balance day before or earlier) and goods_elsewhere (on every run, a place or lot where fewer units are left, leftQty, than the statement covered, coveredQty). inventoryAccountId / changeAccountId override the default 1200 / 4200 control accounts. A run always values the complete position (a filtered run cannot hold the sub-ledger = GL identity; use inventory_valuation_report for a filtered view). A cut-off in a soft- or hard-closed period is refused with period_locked before anything is written. replacesRunId names the draft the caller calculated last for the same day: it is discarded in the same transaction, as inventory_valuation_discard does, once the new one is written. replaced answers with discarded, or the reason it stays: not_found, not_draft, other_day, other_person, agent (made by an agent), waiting_for_approval (a pending proposal names it), setting (inventory.recalculated_draft is keep), repeat. Nothing is discarded unasked or when the call is refused. Idempotent: a replay of the key returns the same draft, its lines unchanged.',
      ctxSchema(
        {
          asOf: STR,
          period: STR,
          method: STR,
          netRealisableValues: NRV_MAP,
          writeDownReason: STR,
          inventoryAccountId: STR,
          changeAccountId: STR,
          notes: STR,
          stockEntries: STOCK_ENTRIES,
          replacesRunId: STR,
          idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => inventoryValuationCreate(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_post',
      'write:correctable:books',
      'Post a reviewed DRAFT run so the balance-sheet inventory figure is updated in one atomic, auditable step. In one transaction it re-checks the cut-off period is open and the draft is not stale (neither the movement ledger nor a write-down has changed since it was calculated, else stale_draft), computes the difference between the stock value and what TILL\'s own entries, and the entries counted as stock value, left on the stock account (the first run takes over what stands on the account), posts ONE balanced A02 entry (source inventory_valuation, Dr/Cr inventory control vs the change account) for it, names every part of it beside the goods in the entry text, and marks the run posted with its journal reference. After the post the GL balance equals the stock value at the cut-off plus what someone booked on the account by hand. An entry made by hand while the draft waited can be refused stock_entries_open, and a book that got a second stock account several_stock_accounts, as at the create. Runs are posted in the order of their days: while a run of a later day stands the call is refused later_run_booked, whatever the amount, also 0, and books and records nothing. runsToReverse names those runs [{runId, asOf, periodLocked?}] in the order to reverse them, newest first (periodLocked: its month has to be opened first); afterwards calculate and post each day again, earliest first. Only the setting inventory.earlier_day_run on name (a person sets it) posts it all the same, and the later day can then be wrong until its next run. All posting is through A02 postEntry and no second path exists. Idempotent on rows: a replay returns the posted run and mints no second journal. A zero delta posts nothing yet records the baseline.',
      ctxSchema({ runId: STR, changeAccountId: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => inventoryValuationPost(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_reverse',
      'write:correctable:books',
      'Reverse a posted valuation run. Posts the exact A02 mirror of the run journal via reverseEntry (which moves the GL back by the delta; the next run books the whole difference again), marks the original run reversed and records the reversing journal. The original run and its journal are never mutated: a correction is a reverse plus a fresh run. A reason is optional (D204). The write-downs the run recorded stay until inventory_writedown_release takes them back; standingWriteDowns names what still stands on its items. Newest first: while a run posted after this one stands for the same or a later day, the call is refused later_run_booked and books nothing, and runsToReverse names the runs to reverse before it, in that order (setting inventory.earlier_day_run on name reverses it all the same). Idempotent: a replay returns the already-reversed run and posts no second compensation. A run that posted no journal (zero delta) is marked reversed with nothing to reverse.',
      ctxSchema({ runId: STR, reason: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => inventoryValuationReverse(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_discard',
      'write:correctable:internal',
      'Discard a DRAFT valuation run nobody will post (draft -> discarded). Nothing was booked, so nothing is reversed: the run and its lines stay, marked with who, when and the optional reason, and can no longer be posted (run_discarded). A posted run is reversed with inventory_valuation_reverse, never discarded (run_not_draft). The way out of a draft that keeps a business year from closing (close_year, year_has_drafts). Requires inventory.setup, as creating one does. Idempotent: a repeat returns the discarded run.',
      ctxSchema({ runId: STR, reason: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => inventoryValuationDiscard(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_opening',
      'write:correctable:books',
      'Record an OPENING inventory valuation for a migration or a new workspace so the sub-ledger = GL identity holds from day one. The caller states the known item values directly (lines of itemId, optional locationId, qty and valueRappen), and the verb posts the opening delta against the current GL through A02 exactly as an ordinary run does, writing a posted run in one step (no draft review: an opening baseline is a stated figure, not a computed one). inventoryAccountId / changeAccountId override the default 1200 / 4200. A cut-off in a locked period is refused before any write; several_stock_accounts, stock_entries_open and stockEntries work as at inventory_valuation_create. An opening before the day of a standing run is refused later_run_booked like a post, with runsToReverse. Because nobody sees a draft, what earlier runs left wrong is only named here (run.changeParts, booked false) and the next run books it. Idempotent on the key.',
      ctxSchema(
        {
          asOf: STR,
          lines: { type: 'array', items: OPENING_LINE },
          inventoryAccountId: STR,
          changeAccountId: STR,
          notes: STR,
          stockEntries: STOCK_ENTRIES,
          idempotencyKey: STR,
        },
        ['asOf', 'lines', 'idempotencyKey'],
      ),
      (ctx, input) => inventoryValuationOpening(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_get',
      'read',
      'One valuation run by id, with its header (as_of, method, status, total value, delta posted or on a draft its difference to the books as they stand (null with stale true once the ledger behind it moved, null with severalStockAccounts in a book with several stock accounts; a period locked meanwhile still refuses the post), journal link, posted-by) and its frozen lines (item, location, qty, unit cost, value, control account, any OR 960c write-down). A foreign or unknown run id is not_found (H-TENANT), never cross-tenant data.',
      ctxSchema({ runId: STR }, ['runId']),
      (ctx, input) => inventoryValuationGet(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_list',
      'read',
      'The valuation runs for this workspace, newest cut-off first: id, as_of, method, status, total value, delta (booked, or on a draft its difference to the books as they stand, null once stale or with several stock accounts), line count and journal link. Filter by status (draft, posted, reversed, discarded), and by an as_of from/to date range. Tenant-scoped; returns headers only (use inventory_valuation_get for the lines).',
      ctxSchema({ status: STR_ARRAY, from: STR, to: STR, limit: INT }),
      (ctx, input) => inventoryValuationList(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_report',
      'read',
      'The authoritative detailed valuation report: the single source of truth for what inventory is worth at a cut-off. With runId it returns the FROZEN lines of that posted run; otherwise it computes the LIVE valuation at asOf (or period end) through the J03 engine, grouped by control account, with each line item, location, quantity, unit cost and value plus any OR 960c write-down. Optional accountIds narrows the account grouping; method projects a what-if under another method; netRealisableValues applies the lower-of-cost-or-market clamp. Writes nothing.',
      ctxSchema(
        {
          asOf: STR,
          period: STR,
          runId: STR,
          method: STR,
          groupBy: STR_ARRAY,
          accountIds: STR_ARRAY,
          netRealisableValues: NRV_MAP,
        },
      ),
      (ctx, input) => inventoryValuationReport(ctx, as(input)),
    ),
    ctxAction(
      'inventory_reconciliation_report',
      'read',
      'The OP11 reconciliation of the inventory control account: the live sub-ledger valuation at the cut-off (period YYYY-MM or asOf date), the GL balance of the same account at the same cut-off, the delta between them, and a status of balanced (delta 0, no open entry, and a run would book nothing), drift (one of the three fails though a run was posted at the cut-off, e.g. an external GL-only posting) or unposted (one of the three fails and no run was posted at the cut-off). Delta 0 alone is not balanced: an entry a person left beside the stock can hide a change of the goods of the same size. What a new run would book is next_run_rappen of inventory_valuation_status, not the delta. openEntries counts the entries made by hand nobody said a word about: until the next run asked, the account is never balanced. byHandRappen is the part of the balance someone booked by hand, which no run books away; changeParts names what the next run would put right, with its reason. A book that has or had several stock accounts gets several_stock_accounts and no status: TILL cannot tell. Returns balanced/drift/unposted counts and the total unposted delta. Optional accountIds narrows the accounts. Writes nothing.',
      ctxSchema({ period: STR, asOf: STR, accountIds: STR_ARRAY }),
      (ctx, input) => inventoryReconciliationReport(ctx, as(input)),
    ),
    ctxAction(
      'inventory_reconciliation_check',
      'read',
      'The hard reconciliation check a period close calls before it hard-locks a period (YYYY-MM). Returns { status: balanced } when a valuation has been posted at the period end and the account is balanced: delta 0, no entry by hand left open (openEntries), and a run would book nothing. Returns a structured valuation_missing error when a non-zero inventory value exists at the period end but no run was ever posted, or a reconciliation_drift error listing the offending accounts and amounts when a delta, an open entry or an amount a run would still book remains, or several_stock_accounts when the book has or had more than one stock account: TILL cannot tell then, and never says balanced. The period cannot be hard-locked until the difference is explained or a corrective valuation is posted and re-checked. Writes nothing.',
      ctxSchema({ period: STR }, ['period']),
      (ctx, input) => inventoryReconciliationCheck(ctx, as(input)),
    ),
    ctxAction(
      'inventory_writedown_set',
      'write:correctable:books',
      'State that an item is worth less than it cost from asOf on (OR 960c): netRealisableValueMinor is the expected selling price per main unit less the costs still to come, in Rappen. locationId and lotId narrow it to one place or one lot; qty to a number of units of that place or lot (a quantity for the item alone is refused with quantity_needs_place, which names the places); left out it holds for everything on hand at a balance day, goods bought later included. One statement stands per item, place and lot: a new one for the same scope replaces it. Where scopes overlap, a statement stops counting for a unit once a narrower one was made for it later (order: lot at a place, lot, place, item), and of those that still count the lowest value holds: 3.00 for the item, said last, holds in a place that stood at 6.00, and 6.00 for the item leaves a place at 3.00 alone. The answer names what it replaced (replaced), the narrower ones it now binds (nowBinds), those it does not reach (notReached) and those made for a later day (laterStatements): state that place or lot itself to change it. Appends an immutable act (who, when, the optional reason) and posts nothing: inventory_valuation_preview shows the lower value at once and the next inventory_valuation_create / _post books exactly that. No movement, purchase, return, reversal or run ever changes it: another statement or inventory_writedown_release does. The value per unit is checked against cost: not below cost is refused with value_not_below_cost, one that changes nothing because narrower ones are as low with narrower_write_down_stands, one that lifts the stock on its day or any later day with write_down_stands unless allowIncrease is true (risesOn is the first such day, cause says why; smaller_quantity comes with togetherQty, the number that states all units together). Pass seenWriteDownId (the id from inventory_writedown_list, or none) so that a newer statement of somebody else is never overwritten: write_down_changed answers with the newer value. An item an older version had written down is answered for first (old_write_downs_open: inventory_writedown_takeover). A reason is required only when valuation.writedown_reason_required is on. A day in a closed period is refused with period_locked. Idempotent on the key.',
      ctxSchema(
        { itemId: STR, locationId: STR, lotId: STR, qty: INT, asOf: STR, netRealisableValueMinor: INT, allowIncrease: BOOL, seenWriteDownId: STR, reason: STR, idempotencyKey: STR },
        ['itemId', 'asOf', 'netRealisableValueMinor', 'idempotencyKey'],
      ),
      (ctx, input) => inventoryWriteDownSet(ctx, as(input)),
    ),
    ctxAction(
      'inventory_writedown_release',
      'write:correctable:books',
      'Take the write-down of one item back from asOf on, for the same scope it was stated for (locationId, lotId; both left out: the statement for the whole item): the next valuation run books those units at cost again, never above, or at what another statement still says about them (stillCounts names those). Appends an immutable act (who, when, the optional reason) and posts nothing itself. Refused with no_write_down when none stands in that scope on that day (statements names those that do stand), with write_down_changed when seenWriteDownId is no longer the one that stands, with reason_required when valuation.writedown_reason_required is on and no reason is given, and with period_locked for a day in a closed period. Reversing a valuation run does not take its write-downs back: this act does. Idempotent on the key, apart from the keys of inventory_writedown_set.',
      ctxSchema({ itemId: STR, locationId: STR, lotId: STR, asOf: STR, seenWriteDownId: STR, reason: STR, idempotencyKey: STR }, ['itemId', 'asOf', 'idempotencyKey']),
      (ctx, input) => inventoryWriteDownRelease(ctx, as(input)),
    ),
    ctxAction(
      'inventory_writedown_list',
      'read',
      'The write-downs of stock: standing lists each statement in force at asOf (default: everything recorded so far) with its id, item, place, lot, quantity (null: all), value per unit, the day it was made for, how many units it counts for now, how many a wider statement made later holds lower (boundQty), and what it takes off; costRappen, writeDownRappen and valueRappen are the whole item, the same on each of its statements (cost less write-down is the value). acts is the append-only history, newest first, with who, when, the reason and the run it came with. valueFrom is the day the value is of: fromOlderRunId names the run of an older version whose value was confirmed unchanged, on the day since, by statedBy at statedAt. openWriteDowns lists the items an older version had written down and nobody has answered for: nothing counts for them, they are read at cost, until inventory_writedown_takeover. Filter by itemId.',
      ctxSchema({ itemId: STR, asOf: STR }),
      (ctx, input) => inventoryWriteDownList(ctx, as(input)),
    ),
    ctxAction(
      'inventory_valuation_booked_check',
      'read',
      'Is this book affected by a lost write-down? Compares the valuation run that speaks for each day (the one posted last for it) with what a valuation of that day shows now and lists the days that differ, per item, with the booked value, the expected value, the difference and the cause: write_down_missing (a write-down stood and the run booked above it), write_down_dropped (a run of an older version left an item at cost that the old run before it had written down: earlierRunId, earlierAsOf, earlierUnitValueRappen), write_down_taken_back (the run booked one that no longer stands), stock_changed (movements up to that day were recorded after the run) or other. A run that a later one of the same day replaced is not judged. Corrects nothing: a new run for that day does, posted by a person. limits names what cannot be found: a lower value only typed into the preview of an older version left no trace, so compare the runs with your own list. Filter by from / to (the cut-off) and limit.',
      ctxSchema({ from: STR, to: STR, limit: INT }),
      (ctx, input) => inventoryValuationBookedCheck(ctx, as(input)),
    ),
    ctxAction(
      'inventory_writedown_takeover_preview',
      'read',
      'The question an old book asks on a day: which items an older version had written down and nobody has answered for yet. That version kept a write-down only as a mark on its run lines, so TILL lays out what each old run said (rows: day, quantity, value per unit or at cost, posted or reversed) and guesses nothing. Per item also: what persons have stated (standing), proposed (the value to confirm, null where the old runs disagree or the last one was reversed), how old that value is (valueFrom, ageDays), pieces bought since (boughtSinceQty), quantity and cost now, and the value booked for it now. Give lines (itemId with netRealisableValueMinor in Rappen per unit, or atCost true) to see the value after the answer, how far that is from what is booked for the item now (effectRappen; effect income or expense: goods bought or sold since that run are in it, writeDownAfterRappen is what the answer alone takes off the cost), what it replaces and what it does not reach; nextRunDeltaRappen is what the next run would book, null while an item is unanswered or while openStockEntries counts entries by hand the run would ask about first (stock_entries_open). seen is the proof of what was shown: pass it to inventory_writedown_takeover. Writes nothing.',
      ctxSchema({ asOf: STR, lines: { type: 'array', items: TAKEOVER_LINE } }, ['asOf']),
      (ctx, input) => inventoryWriteDownTakeoverPreview(ctx, as(input)),
    ),
    ctxAction(
      'inventory_writedown_takeover',
      'write:correctable:books',
      'Answer for items an older version had written down, one line per item: netRealisableValueMinor (Rappen per unit, from asOf on) or atCost true. This is a person\'s judgement: look with inventory_writedown_takeover_preview, show it, and pass its seen; an answer to an outdated question is refused with takeover_changed. The value is recorded for the item, and under FIFO for each place with stock too. It may lie above an earlier answer (raised says so) without allowIncrease; a lower value stated for exactly one place or lot stays and is named in notReached. atCost ends every statement of the item, places and lots included. Days that were not open keep their figures: from a later day on that already had a statement for the whole item, this answer has no say, and laterStatements names it. Appends immutable acts (who, when, the optional reason) and posts nothing: the next inventory_valuation_create / _post books it. stillOpen lists the items that still stop a run on that day: one open item stops the run for all. Refused with nothing_to_take_over for an item nobody has to answer for, with reason_required when valuation.writedown_reason_required is on, and with period_locked for a day in a closed period. Idempotent on the key.',
      ctxSchema({ asOf: STR, lines: { type: 'array', items: TAKEOVER_LINE }, seen: STR, reason: STR, idempotencyKey: STR }, ['asOf', 'lines', 'seen', 'idempotencyKey']),
      (ctx, input) => inventoryWriteDownTakeover(ctx, as(input)),
    ),
  ];
}
