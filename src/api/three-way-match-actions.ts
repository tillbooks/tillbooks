/**
 * I04's eight three-way-match verbs (3 writes + 5 reads), defined here and spread into `ACTIONS` as
 * ONE line (the `receiptActions` / `requisitionActions` / `movementActions` precedent), so several
 * agents appending to the append-only registry at once collide over a line rather than a block.
 *
 * As with `receipt-actions.ts`, the registry helpers arrive as a parameter rather than an import, so
 * the module graph stays acyclic: `registry.ts` imports this file and this file must not import it
 * back. Every field is camelCase and maps straight through to the engine verb. The three writes carry
 * `idempotencyKey` (§H-IDEMPOTENT); the five reads advertise `readOnlyHint`.
 *
 * I04 posts NOTHING: these verbs gate payment and increment `po_line.billed_qty`, but the bill's own
 * expense/Vorsteuer posting stays A17 -> A02.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  matchThreeWayEvaluate,
  matchThreeWayCreate,
  matchThreeWayOverride,
  matchThreeWayReverse,
  matchThreeWayGet,
  matchThreeWayList,
  matchThreeWayExceptions,
  matchStatusForBill,
  poBillLinks,
} from '../core/procurement/index.js';
import { poBillDraft } from '../core/purchase/billFromPo.js';
import type { ActionKind } from './actionKind.js';

export interface ThreeWayMatchActionHelpers {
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

const OBJ = { type: 'object' } as const;

/** The I04 verbs, in append order (the three writes, then the five reads). */
export function threeWayMatchActions(h: ThreeWayMatchActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const STR_ARRAY = { type: 'array', items: STR } as const;
  const STR_OR_LIST = { anyOf: [{ type: 'string' }, { type: 'array', items: STR }] } as const;

  return [
    ctxAction(
      'match_three_way_create',
      'write:correctable:books',
      'AGENT-FIRST. Persist a three-way match for a vendor bill (A17) against its purchase order(s) (I01) and goods receipts (I02) when the evaluation is inside the workspace tolerance (purchasing.match_tolerance_bp and purchasing.match_tolerance_floor_rappen, the larger applies). This is the ONE match engine: D02 match_bill is its facade. Pass poId (or poIds for one bill over several orders of the same supplier: the bill net is split ONCE over them, never counted twice); otherwise the orders the bill is linked to, else the supplier oldest open order, are chosen. The engine RE-COMPUTES the evaluation (a passed snapshot is never trusted), writes an immutable match header, one line per order line and one share per order, and links the bill to its orders. A POSTED bill consumes at once (billed_qty rises exactly once, receipt lines are marked, an order billed in full closes); a DRAFT bill previews: it consumes when the bill posts and gives everything back when it is voided. A foreign order and its bill in the same currency are compared in that currency (purchasing.match_currency = document). chargesNetRappen sets freight apart when purchasing.bill_charges is split or landed_cost. It POSTS NOTHING. Refused, writing nothing, when there is no candidate order (no_candidate_po), nothing is open to bill (nothing_received), the bill has no comparable figure (bill_not_convertible), the evaluation is out of tolerance (out_of_tolerance: use match_three_way_override), the bill is void (bill_not_matchable) or the bill already has an active match in either table (match_already_exists). Idempotent under idempotencyKey. Needs purchasing.match.',
      ctxSchema({ billId: STR, poId: STR, poIds: STR_ARRAY, evaluation: OBJ, allowPartial: BOOL, chargesNetRappen: INT, idempotencyKey: STR }, ['billId', 'idempotencyKey']),
      (ctx, input) => matchThreeWayCreate(ctx, as(input)),
    ),
    ctxAction(
      'match_three_way_override',
      'write:correctable:books',
      'Force a match on an out-of-tolerance evaluation; reason is optional (D204), the record keeps who and when. Pass poId or poIds as for create. Writes a permanent match header with status overridden, the reason and the overriding actor, and consumes like create (at once for a posted bill, on post for a draft). The override is permanent: it can only ever be undone by match_three_way_reverse. Refused with no_candidate_po / nothing_received / bill_not_convertible / bill_not_matchable / match_already_exists exactly as create. Not available to automation rules. Idempotent under idempotencyKey. Needs BOTH purchasing.match AND purchasing.match_override.',
      ctxSchema({ billId: STR, poId: STR, poIds: STR_ARRAY, evaluation: OBJ, reason: STR, chargesNetRappen: INT, idempotencyKey: STR }, ['billId', 'idempotencyKey']),
      (ctx, input) => matchThreeWayOverride(ctx, as(input)),
    ),
    ctxAction(
      'match_three_way_reverse',
      'write:correctable:books',
      'Reverse a matched / partial / overridden match when a material error is found. Writes a compensating record (status reversed) linked to the original, gives back exactly what the match consumed (billed_qty and the receipt marks it set; nothing for a draft preview) and reopens an order the match closed. It never mutates the original header or its lines (§H-AUDIT) beyond stamping the one-way reverse link. The bill stays linked to its order. The reason is optional (D204); a match already reversed is refused (match_not_reversible). Not available to automation rules. Idempotent under idempotencyKey. Needs purchasing.match_override.',
      ctxSchema({ matchId: STR, reason: STR, idempotencyKey: STR }, ['matchId', 'idempotencyKey']),
      (ctx, input) => matchThreeWayReverse(ctx, as(input)),
    ),
    ctxAction(
      'match_three_way_evaluate',
      'read',
      'PURE. Evaluate (never write) a three-way match for a vendor bill against its order(s) and goods receipts. Returns a MatchEvaluation: per order line the ordered / received / already-billed / open-for-billing quantities (open per purchasing.bill_control: received or ordered), the price and value (per purchasing.match_price_basis: order or receipt), the quantity variance and a line status; at the header the match currency and its expected, billed and variance figures with the tolerance applied, the same in CHF, the VAT check of the bill code against the line codes (purchasing.match_vat_check: ok | mismatch | mixed | off, never a hold), any freight set apart, whether the match would consume now or on post, and an overall status (matched | partial | variance | nothing_received | no_candidate_po | already_matched). Pass poId or poIds to pin the orders. Writes no rows.',
      ctxSchema({ billId: STR, poId: STR, poIds: STR_ARRAY, receiptIds: STR_ARRAY, chargesNetRappen: INT, asOf: STR }, ['billId']),
      (ctx, input) => matchThreeWayEvaluate(ctx, as(input)),
    ),
    ctxAction(
      'match_three_way_get',
      'read',
      'Fetch one persisted three-way match: the header (its status, consumption, match currency and figures plus CHF, the orders it covers), its per-order-line rows, and the stored evaluation snapshot (the exact numbers shown when the match was accepted).',
      ctxSchema({ matchId: STR }, ['matchId']),
      (ctx, input) => matchThreeWayGet(ctx, as(input)),
    ),
    ctxAction(
      'match_three_way_list',
      'read',
      'List persisted three-way matches, newest first, filtered by billId, poId (a match over several orders lists under each), status (one value or a list) and a created-at from / to window. Each row carries its own status and its amounts in the match currency plus CHF.',
      ctxSchema({ billId: STR, poId: STR, status: STR_OR_LIST, from: STR, to: STR }, []),
      (ctx, input) => matchThreeWayList(ctx, as(input)),
    ),
    ctxAction(
      'match_three_way_exceptions',
      'read',
      'The open exception list for prioritisation or human hand-off: draft and posted vendor bills without an active match (in either match table) whose live evaluation is variance or nothing_received, with the bill number, the order number(s), the amount at risk (the CHF value variance), the variance in the match currency, the supplier, and the age in days. Filter by supplierId and olderThanDays. Computed live.',
      ctxSchema({ supplierId: STR, olderThanDays: INT }, []),
      (ctx, input) => matchThreeWayExceptions(ctx, as(input)),
    ),
    ctxAction(
      'match_status_for_bill',
      'read',
      'The read-only payment gate the bill detail and the A18 payment run consult. Returns the match status (unmatched | matched | partial | overridden | reversed), the active matchId, the total still-open quantity on the order, canPay (true only for an active match) and payGate: the mode of purchasing.match_pay_gate (show | hold), the mark (matched | partial | overridden | variance | nothing_received | in_tolerance | none) and hold, true only under hold for a bill linked to an order with an unresolved price variance (the quantity leg never holds). Writes nothing.',
      ctxSchema({ billId: STR }, ['billId']),
      (ctx, input) => matchStatusForBill(ctx, as(input)),
    ),
    // D236 Einkauf (ek-use-bill-link, ek-match-capture): the bill knows its order, the order its bills.
    ctxAction(
      'po_bill_links',
      'read',
      'Die Lieferantenrechnungen einer Bestellung, oder die Bestellungen einer Rechnung: pass poId for the bills of an order, or billId for the orders of a bill. Each link names the bill (number, status, currency, net), the order (number, status), the receipts the bill was drafted from and how the link arose (draft_from_po, draft_from_receipt, match, po_match). With billId, no link yet and purchasing.capture_proposes_po on, it also returns a proposal: the supplier open order the bill most likely belongs to (by reference, then amount, then age). A proposal is never a match. Writes nothing.',
      ctxSchema({ poId: STR, billId: STR }, []),
      (ctx, input) => poBillLinks(ctx, as(input)),
    ),
    // D236 Einkauf (ek-use-bill-from-po, ek-use-bill-supply-date, ek-use-bill-from-receipt).
    ctxAction(
      'po_bill_draft',
      // Drafts only, the capture_commit kind: the booking is post_vendor_bill, governed under post.
      'write:correctable:internal',
      'Rechnung erfassen aus der Bestellung: DRAFT the A17 supplier bill(s) for a sent or received order, or for one or several of its posted receipts (receiptIds). Prefilled from the order: the supplier, the currency (and its rate), the project when every billed line has the same one, the supplier payment terms (A17 due-date default), and the latest delivery date of the receipts as the supply date. The net is the open quantity at the order price (purchasing.bill_control: received and not yet billed, or ordered and not yet billed; from receipts, what they still hold unbilled). An A17 bill has one VAT code, so an order with mixed codes drafts ONE BILL PER CODE. Every draft is linked to the order. It NEVER POSTS and consumes nothing: a person checks the draft and posts it in A17, and the match consumes then. expenseAccountId names the account of the whole draft; without it each line books to the account its order line carries, else to its item\'s expense account (items.purchase_line.fill), else to 4000, and lines of several accounts become one bill with one line per account; an account that cannot be used is skipped and named in warnings (line_expense_account_skipped, item_expense_account_skipped). Refused, writing nothing, when the order is not sent or received (invalid_transition), nothing is open (nothing_received), a receipt is not posted or belongs to another order. Idempotent under idempotencyKey. Needs manage_master_data and post.',
      ctxSchema({ poId: STR, receiptIds: STR_ARRAY, billDate: STR, expenseAccountId: STR, vendorReference: STR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => poBillDraft(ctx, as(input)),
    ),
  ];
}
