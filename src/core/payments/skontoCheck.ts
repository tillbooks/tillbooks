/**
 * US-A14.27 (D344, error 8): a Skonto that takes more of an invoice than the company finds normal is named, before the click and
 * in the answer after it. It warns and holds nothing: a larger discount can be exactly what was agreed. Off at 0 percent, the default.
 *
 * One share for both sides, so the supplier lane can ask the same question of a bill (error 7) with the same setting: the
 * caller brings the item and its own discount, this file adds what earlier standing payments already took on that item.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

export interface SkontoShareItem {
  targetKind: 'document' | 'vendor_bill';
  targetId: string;
  number: string | null;
  currency: string;
  /** The gross of the invoice or bill. */
  totalMinor: number;
  /** The Skonto of the payment being looked at, with its VAT, not yet written. */
  skontoMinor: number;
}

export interface SkontoShareWarning {
  code: 'skonto_above_check';
  targetKind: 'document' | 'vendor_bill';
  targetId: string;
  number: string | null;
  currency: string;
  /** Every Skonto on this item together, with its VAT: this one and the earlier standing ones. */
  skontoMinor: number;
  totalMinor: number;
  /** The share of the total in hundredths of a percent: 4577 is 45.77 %. */
  shareBasisPoints: number;
  /** `payments.skonto_check_percent`. */
  checkPercent: number;
}

/** The Skonto, with its VAT, that standing payments already took on this item. §H-TENANT on both tables. */
function earlierSkontoMinor(ctx: WorkspaceContext, item: SkontoShareItem): number {
  return (
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(a.skonto_minor + a.skonto_vat_minor), 0) AS taken
           FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
          WHERE a.workspace_id = ? AND a.target_kind = ? AND a.target_id = ? AND p.status = 'posted'`,
      )
      .get(ctx.workspaceId, item.targetKind, item.targetId) as { taken: number }
  ).taken;
}

/**
 * The warning, or null: no check set, no Skonto on this payment, or a share at or under the percentage. Ask BEFORE the
 * payment's rows are written, or its own Skonto counts twice.
 */
export function skontoShareWarning(ctx: WorkspaceContext, item: SkontoShareItem): SkontoShareWarning | null {
  if (item.skontoMinor <= 0 || item.totalMinor <= 0) return null;
  const checkPercent = getSetting<number>(ctx, 'payments.skonto_check_percent');
  if (checkPercent === 0) return null;
  const skontoMinor = item.skontoMinor + earlierSkontoMinor(ctx, item);
  if (skontoMinor * 100 <= checkPercent * item.totalMinor) return null;
  return {
    code: 'skonto_above_check',
    targetKind: item.targetKind,
    targetId: item.targetId,
    number: item.number,
    currency: item.currency,
    skontoMinor,
    totalMinor: item.totalMinor,
    shareBasisPoints: Math.round((skontoMinor * 10_000) / item.totalMinor),
    checkPercent,
  };
}
