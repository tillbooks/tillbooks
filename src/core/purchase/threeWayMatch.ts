/**
 * D02 US-D02.3: the 3-way match, since D236 (decision e1, row ek-use-two-matches) a FACADE over I04's one match
 * engine (`../procurement/threeWayMatch.ts#createMatchCore`). `match_bill` keeps its schema and its answer shape;
 * the decision, the tolerance (the registry pair `purchasing.match_tolerance_bp` / `_floor_rappen`), the table
 * (`three_way_match`) and the consumption rules are I04's, so a bill matched here and one matched on the exceptions
 * screen are the same record and read the same in every report. Existing `po_match` rows stay readable (U2) and
 * still count as a match of their bill; this verb writes none any more.
 *
 * WHAT THE FACADE ADDS: the D02 guards in D02's words (a bill of another supplier is `invalid_reference`, an order
 * that is not sent or received is `invalid_transition`, the same bill on the same order is `already_matched`) and
 * the D02 refusal of an out-of-tolerance bill, `variance_exceeded`. The exception is no longer a stored row: the
 * I04 exceptions list computes it live, so a refusal writes ZERO rows (the old persist-then-err branch is gone).
 * The match closes the order when it bills it fully, as before; a DRAFT bill's match is a preview that consumes
 * when the bill posts (decision e16).
 *
 * The override needs I04's own right, `purchasing.match_override` (ek-match-override), not `post`.
 * D02 posts NOTHING: the bill's posting is A17 -> A02.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { resolveContactRef } from '../sales/contact.js';
import { readPo, readBillRow, poNotFound } from './poShared.js';
import { createMatchCore } from '../procurement/threeWayMatch.js';

export interface MatchBillInput {
  poId?: string;
  billId?: string;
  override?: boolean;
  idempotencyKey?: string;
}

/** The active match of a bill in either table, and the orders it covers. */
function activeMatchOf(ctx: WorkspaceContext, billId: string): { id: string; poIds: string[] } | undefined {
  const i04 = ctx.store.db
    .prepare(
      `SELECT id, po_id FROM three_way_match
        WHERE workspace_id = ? AND bill_id = ? AND status IN ('matched','partial','overridden') AND reversing_match_id IS NULL LIMIT 1`,
    )
    .get(ctx.workspaceId, billId) as { id: string; po_id: string } | undefined;
  if (i04 !== undefined) {
    const shares = ctx.store.db.prepare('SELECT po_id FROM three_way_match_po WHERE workspace_id = ? AND match_id = ?').all(ctx.workspaceId, i04.id) as { po_id: string }[];
    return { id: i04.id, poIds: shares.length > 0 ? shares.map((r) => r.po_id) : [i04.po_id] };
  }
  const legacy = ctx.store.db
    .prepare("SELECT id, po_id FROM po_match WHERE workspace_id = ? AND bill_id = ? AND status IN ('matched','overridden')")
    .all(ctx.workspaceId, billId) as { id: string; po_id: string }[];
  const first = legacy[0];
  return first === undefined ? undefined : { id: first.id, poIds: legacy.map((r) => r.po_id) };
}

interface CoreMatch {
  id: string;
  status: string;
  valueVarianceRappen: number;
  totalExpectedRappen: number;
  totalBilledRappen: number;
  matchCurrency: string;
  valueVarianceMinor: number;
  toleranceMinor: number;
  consumption: string;
  closedPoIds: string[];
}

export function matchBill(ctx: WorkspaceContext, input: MatchBillInput): Result {
  // Base gate: recording a match is a master-data control activity.
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  // §H-IDEMPOTENT: a stored success replays BEFORE any guard re-runs (the order may have closed since).
  const key = input.idempotencyKey;
  if (typeof key === 'string' && key.length > 0) {
    const prior = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'match_bill');
    if (prior !== undefined) return prior;
  }

  const override = input.override === true;
  // ek-match-override: forcing a match past the tolerance is I04's own right, the same one the Studio
  // button follows. `match_bill` is also denylisted from automation, so no rule reaches this branch.
  if (override) {
    const canOverride = ctx.capabilities.assert('purchasing.match_override');
    if (!canOverride.ok) return canOverride;
  }

  const po = readPo(ctx, input.poId);
  if (po === undefined) return poNotFound(input.poId);
  const bill = readBillRow(ctx, input.billId);
  if (bill === undefined) return err('invalid_reference', { billId: input.billId });
  // The bill's supplier must be the PO's supplier (spec §2 error), compared as SURVIVORS (K1 finding 4).
  const survivorOf = (id: string): string => resolveContactRef(ctx, id)?.id ?? id;
  if (survivorOf(bill.contact_id) !== survivorOf(po.supplier_contact_id)) return err('invalid_reference', { billId: bill.id, reason: 'supplier_mismatch' });
  // The one-match guard first (the I04 order): an order this bill closed would otherwise hide the real reason.
  const active = activeMatchOf(ctx, bill.id);
  if (active !== undefined) {
    // One bill, one match (ek-match-multi-po): its francs are never counted against a second order.
    if (active.poIds.includes(po.id)) return err('already_matched', { poId: po.id, billId: bill.id, matchId: active.id });
    return err('match_already_exists', { poId: po.id, billId: bill.id, matchId: active.id, poIds: active.poIds });
  }
  if (po.status !== 'sent' && po.status !== 'received') return err('invalid_transition', { poId: po.id, status: po.status });

  const shape = (r: Result): Result => {
    const body = r as unknown as { match: CoreMatch; evaluation: { lines: { receivedQty: number; orderedQty: number }[] } };
    const m = body.match;
    const qtyVariance = body.evaluation.lines.reduce((s, l) => s + (l.receivedQty - l.orderedQty), 0);
    const closed = m.closedPoIds.includes(po.id);
    const after = readPo(ctx, po.id);
    return ok({
      match: {
        id: m.id,
        poId: po.id,
        billId: bill.id,
        // D02's vocabulary (matched | overridden); I04's own status (a partial delivery reads `partial`) beside it.
        status: m.status === 'overridden' ? 'overridden' : 'matched',
        matchStatus: m.status,
        qtyVariance,
        priceVarianceRappen: m.valueVarianceRappen,
        expectedBaseRappen: m.totalExpectedRappen,
        billBaseRappen: m.totalBilledRappen,
        matchCurrency: m.matchCurrency,
        valueVarianceMinor: m.valueVarianceMinor,
        toleranceMinor: m.toleranceMinor,
        consumption: m.consumption,
      },
      matched: true,
      poStatus: after?.status ?? po.status,
      ...(closed ? { closedPoId: po.id } : {}),
    });
  };

  const res = createMatchCore(ctx, override ? 'override' : 'create', { billId: bill.id, poIds: [po.id], idempotencyKey: key }, 'match_bill', shape);
  if (res.ok) return res;
  if (res.error === 'out_of_tolerance') {
    const r = res as unknown as Record<string, unknown> & { evaluation?: { totalExpectedRappen: number; totalBilledRappen: number } };
    return err('variance_exceeded', {
      poId: po.id,
      billId: bill.id,
      expectedBaseRappen: r.evaluation?.totalExpectedRappen ?? null,
      billBaseRappen: r.evaluation?.totalBilledRappen ?? null,
      priceVarianceRappen: r.priceVarianceRappen,
      matchCurrency: r.matchCurrency,
      valueVarianceMinor: r.valueVarianceMinor,
      toleranceMinor: r.toleranceMinor,
      toleranceRappen: r.toleranceMinor,
    });
  }
  if (res.error === 'no_candidate_po') return err('invalid_reference', { billId: bill.id, poId: po.id });
  return res;
}
