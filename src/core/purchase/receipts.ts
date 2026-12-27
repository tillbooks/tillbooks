/**
 * D02 US-D02.2, `receipt_record`: record a goods receipt (full or partial) against a sent PO in ONE call.
 *
 * D236 (row ek-use-two-receipts, decision e1): THIS IS A FACADE OVER I02. Until D236 it was a second receipt
 * engine with its own rules (today's date, no period lock, every over-receipt refused, no `goods_receipt_doc`,
 * so I02 could not reverse it and I03 could not target it). Two truths for one receipt are never a choice, so
 * the verb now creates, fills and posts an I02 goods-receipt document (I02 §0 already named it the one-call
 * receive) inside ONE transaction, and every rule is I02's:
 *
 *  - the receipt date is `receivedAt` (default today), and the period lock is asserted against it;
 *  - the over-receipt posture is `goods_receipts.over_receipt` (default: accept and flag, D100);
 *  - the unit cost follows `goods_receipts.fx_rate_at` and the order line (§H-FX);
 *  - the stock path is J02 `inventoryMove` (`sourceDocumentType: goods_receipt`), the one I02 uses;
 *  - the shared received-quantity trail (`goods_receipt` / `goods_receipt_line`) is appended by I02, so
 *    existing D02 receipt rows stay readable beside the new ones and B03's dated derivation keeps working.
 *
 * MONEY-PATH DISCIPLINE (asserted in `test/procurement/d236-receipt-facade.test.mjs`):
 *  - ATOMIC: a refusal anywhere (create, a line, the post) throws through `runTx` and rolls the WHOLE call back,
 *    so a refused receipt writes zero rows and moves zero stock.
 *  - IDEMPOTENT: a retry under the same `idempotencyKey` replays the stored answer and writes nothing. The I02
 *    document it made is `posted`, so an I02 `goods_receipt_post` of the same delivery is `invalid_transition`:
 *    one delivery counts once whichever path touched it.
 *  - The legacy answer shape (`receipt`, `movements`, `poStatus`, `receivedPoId`) is kept, plus the I02
 *    `goodsReceipt` detail.
 */

import type { WorkspaceContext } from '../context.js';
import { placeOf } from './linePlaces.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { runTx, readPo, readPoLines, poNotFound } from './poShared.js';
import { goodsReceiptCreateAt, goodsReceiptUpsertLines, goodsReceiptPost } from '../procurement/receipt.js';
import { bookToday } from '../time/day.js';

export interface ReceiptLineInput {
  poLineId?: string;
  qty?: number;
  /** D354 buy-places: where the goods of this line are, when not at the receipt's place. */
  locationId?: string | null;
}

export interface ReceiptRecordInput {
  poId?: string;
  locationId?: string;
  lines?: ReceiptLineInput[];
  note?: string | null;
  /** D236: the receipt date (ISO). Default: today. The period lock is asserted against it. */
  receivedAt?: string;
  /** D236 (ek-gr-dn-ref): the supplier's delivery-note number. */
  supplierDeliveryNote?: string | null;
  idempotencyKey?: string;
  /** D299 rule 1b: override a refusing site (not kept, purchase block refuse) for this receipt once, with a reason. */
  overrideBlock?: boolean | null;
  overrideReason?: string | null;
}

interface PostedLine {
  poLineId: string;
  qty: number;
  movementId: string | null;
  trailLineId: string | null;
}

export function receiptRecord(ctx: WorkspaceContext, input: ReceiptRecordInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  // I02's verbs each need a key; without a caller key every call is its own receipt (D02's behaviour), so a
  // fresh key is minted, and the derived keys below stay unique to this call.
  const callKey =
    typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : ctx.ids.next('rrkey');

  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    // D02's own early refusals keep their order and codes: a non-sent order, an unknown location, no lines.
    if (po.status !== 'sent' && po.status !== 'received') return err('invalid_transition', { poId: po.id, status: po.status });
    if (typeof input.locationId !== 'string' || input.locationId.length === 0) {
      return err('invalid_reference', { locationId: input.locationId ?? null });
    }
    const requested = Array.isArray(input.lines) ? input.lines : [];
    if (requested.length === 0) return err('invalid_input', { field: 'lines' });
    // D354 buy-places: one place for the whole call never quietly moves a line ordered for another branch.
    const statedAt = (l: ReceiptLineInput): string | null => (typeof l.locationId === 'string' && l.locationId.length > 0 ? l.locationId : null);
    const orderedFor = new Map(readPoLines(ctx, po.id).map((l) => [l.id, placeOf(l)]));
    for (const l of requested) {
      const place = orderedFor.get(l.poLineId ?? '') ?? null;
      if (place !== null && statedAt(l) === null && place !== input.locationId) {
        return err('line_place_differs', { poLineId: l.poLineId, orderedLocationId: place, locationId: input.locationId });
      }
    }

    // One clock read for the act (engine-book-day): the default receipt day and the GR number year come from it.
    const at = ctx.clock.now();
    const receivedAt = typeof input.receivedAt === 'string' && input.receivedAt.length > 0 ? input.receivedAt : bookToday(ctx, at);
    // K1: the I02 steps run under receipt_record's own inner scope, so a caller who spends a derived key
    // (`<key>#create`, `#lines`, `#post`) on the public verb first is never replayed in their place.
    const created = ctx.store.innerWrite('receipt_record', () => goodsReceiptCreateAt(ctx, {
      poId: po.id,
      receivedAt,
      defaultLocationId: input.locationId as string,
      note: input.note ?? null,
      supplierDeliveryNote: input.supplierDeliveryNote ?? null,
      idempotencyKey: `${callKey}#create`,
    }, at));
    if (!created.ok) return created;
    const grId = (created as unknown as { goodsReceipt: { id: string } }).goodsReceipt.id;

    const filled = ctx.store.innerWrite('receipt_record', () => goodsReceiptUpsertLines(ctx, {
      grId,
      ops: requested.map((l) => ({
        op: 'add',
        ...(l.poLineId !== undefined ? { poLineId: l.poLineId } : {}),
        ...(l.qty !== undefined ? { qty: l.qty } : {}),
        locationId: statedAt(l) ?? (input.locationId as string),
      })),
      idempotencyKey: `${callKey}#lines`,
    }));
    if (!filled.ok) return filled;

    const posted = ctx.store.innerWrite('receipt_record', () => goodsReceiptPost(ctx, { grId, idempotencyKey: `${callKey}#post`, overrideBlock: input.overrideBlock ?? null, overrideReason: input.overrideReason ?? null }));
    if (!posted.ok) return posted;
    const p = posted as unknown as {
      goodsReceipt: { id: string; number: string; receivedAt: string; lines: PostedLine[] };
      postedGrId: string;
      overReceiptGrId: string | null;
      receivedPoId: string | null;
    };

    const after = readPo(ctx, po.id);
    const movements = p.goodsReceipt.lines.map((l) => l.movementId).filter((m): m is string => m !== null);
    return ok({
      receipt: {
        id: grId,
        number: p.goodsReceipt.number,
        poId: po.id,
        locationId: input.locationId,
        receivedAt: p.goodsReceipt.receivedAt,
        lines: p.goodsReceipt.lines.map((l) => ({ poLineId: l.poLineId, qty: l.qty, stockMovementId: l.movementId })),
      },
      goodsReceipt: p.goodsReceipt,
      movements,
      poStatus: after?.status ?? po.status,
      postedGrId: p.postedGrId,
      overReceiptGrId: p.overReceiptGrId,
      ...(p.receivedPoId !== null ? { receivedPoId: p.receivedPoId } : {}),
    });
  };

  return runTx(ctx, 'receipt_record', input.idempotencyKey, run);
}
