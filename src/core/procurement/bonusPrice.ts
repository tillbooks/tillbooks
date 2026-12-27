/**
 * The bonus lines of a request as `supplier_return_create` writes them, worked out today. A draft claims nothing yet, so
 * every place that shows it, the approval that names it and the send read these: what a person sees is what goes out.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { computeLineTax } from '../vat/applyVat.js';
import { bonusOn, bonusVolume, type BonusAgreementRow } from './supplierBonus.js';

/**
 * The VAT the expected credit carries: A06's own rate for the code at the supply date, rounded once on the line (P2).
 * Only an ordinary input-tax code (kind `input`) is reduced by a supplier credit: a Bezugsteuer code nets to zero on
 * both sides and an Einfuhrsteuer was assessed by the BAZG, not invoiced by the supplier, so neither carries a VAT
 * figure on the credit request.
 */
export function expectedTax(ctx: WorkspaceContext, netMinor: number, taxCode: string | null, supplyDate: string): Result | { tax: number } {
  if (taxCode === null || taxCode === 'none' || netMinor === 0) return { tax: 0 };
  const computed = computeLineTax(ctx, { amountMinor: netMinor, amountIsGross: false, taxCode, supplyDate });
  if (!computed.ok) return computed;
  const c = computed as unknown as { kind: string; taxMinor: number };
  return { tax: c.kind === 'input' ? c.taxMinor : 0 };
}

export function isResult(v: unknown): v is Result {
  return typeof (v as { ok?: unknown }).ok === 'boolean';
}

export interface BonusLine {
  taxCode: string | null;
  volume: number;
  netMinor: number;
  taxMinor: number;
}

/**
 * The bonus of an agreement, split by the VAT codes the year's volume was booked under: the supplier's POSTED A17
 * bills whose bill date falls in the year (CHF base net, the merge identity of the supplier included). One round per
 * line on the bonus net and one on its VAT (P2). An Entgeltsminderung reduces the Vorsteuer that was deducted
 * (MWSTG Art. 41 Abs. 2), so the credit request carries the codes of the purchases it reduces.
 */
export function priceBonus(ctx: WorkspaceContext, a: BonusAgreementRow): Result | BonusLine[] {
  const rows = bonusVolume(ctx, a);
  const total = rows.reduce((n, r) => n + r.volume, 0);
  if (total <= 0) return err('nothing_returnable', { agreementId: a.id, year: a.year });
  if (total < a.threshold_rappen) return err('bonus_threshold_not_met', { agreementId: a.id, volumeRappen: total, thresholdRappen: a.threshold_rappen });
  const out: BonusLine[] = [];
  for (const r of rows) {
    if (r.volume <= 0) continue;
    const netMinor = bonusOn(a, total, r.volume);
    const taxCode = r.taxCode;
    const tax = expectedTax(ctx, netMinor, taxCode, `${a.year}-12-31`);
    if (isResult(tax)) return tax;
    out.push({ taxCode, volume: r.volume, netMinor, taxMinor: tax.tax });
  }
  return out;
}

/** The lines of a drafted bonus as they stand today, a refusal when it could not be drafted any more; null for every other return. */
export function bonusDraftNow(ctx: WorkspaceContext, returnId: string): Result | BonusLine[] | null {
  const a = ctx.store.db
    .prepare(
      `SELECT a.* FROM supplier_return r JOIN supplier_bonus_agreement a ON a.workspace_id = r.workspace_id AND a.id = r.agreement_id
        WHERE r.workspace_id = ? AND r.id = ? AND r.kind = 'bonus' AND r.status = 'draft'`,
    )
    .get(ctx.workspaceId, returnId) as BonusAgreementRow | undefined;
  return a === undefined ? null : priceBonus(ctx, a);
}
