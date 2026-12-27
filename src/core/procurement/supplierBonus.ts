/**
 * D354 (A55, US-A55.7 and US-A55.9): what a supplier's yearly bonus is worth and how far we are.
 *
 * The terms: a rate from a volume on (0: from the first Rappen), and steps above it. `whole` pays the rate of the step
 * reached on the whole volume, `above` pays each rate on its own part. The request (`supplier_return_create`) and the
 * progress read the SAME volume and the SAME split, so the figure shown is the figure claimed. Nothing is booked here.
 */

import type { WorkspaceContext } from '../context.js';
import { notPrepaymentInvoice, setOffCosts } from '../purchase/setOffCosts.js';
import { err, ok, type Result } from '../result.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { bookToday } from '../time/day.js';
import { contactExists } from '../purchase/poShared.js';
import { bringsGoodsSql } from '../purchase/openOrders.js';
import { poLineValueSql } from '../purchase/poLineMath.js';
import { ARRIVAL_DAY_SQL } from '../stock/itemStock.js';

export const BONUS_STEP_BASES = ['whole', 'above'] as const;
export type BonusStepBasis = (typeof BONUS_STEP_BASES)[number];

/** `thresholdRappen` and `rateBp` are the first step; `steps_json` holds the ones above it, ascending. */
export interface BonusTerms {
  rate_bp: number;
  threshold_rappen: number;
  steps_json?: string | null;
  step_basis?: string | null;
}

export interface BonusStep {
  fromRappen: number;
  rateBp: number;
}

export interface BonusAgreementRow extends BonusTerms {
  id: string;
  supplier_contact_id: string;
  year: number;
}

const MAX_STEPS = 20;

/** The steps above the first one, as stored. */
export function furtherSteps(a: BonusTerms): BonusStep[] {
  return a.steps_json ? (JSON.parse(a.steps_json) as BonusStep[]) : [];
}

/** Without steps there is one rate for the whole volume, whatever was stored. */
export function basisOf(a: BonusTerms): BonusStepBasis {
  return a.step_basis === 'above' && furtherSteps(a).length > 0 ? 'above' : 'whole';
}

/** Every step, the agreement's own rate first. */
export function allSteps(a: BonusTerms): BonusStep[] {
  return [{ fromRappen: a.threshold_rappen, rateBp: a.rate_bp }, ...furtherSteps(a)];
}

/** The steps of a write: each starts above the one before it, whole numbers only. */
export function readSteps(value: unknown, thresholdRappen: number): BonusStep[] | Result {
  if (!Array.isArray(value) || value.length > MAX_STEPS) return err('invalid_input', { field: 'steps' });
  const out: BonusStep[] = [];
  let before = thresholdRappen;
  for (const [i, raw] of value.entries()) {
    const s = raw as { fromRappen?: unknown; rateBp?: unknown } | null;
    const from = s?.fromRappen;
    const rate = s?.rateBp;
    if (typeof from !== 'number' || !Number.isSafeInteger(from) || from <= before) return err('invalid_input', { field: `steps[${i}].fromRappen` });
    if (typeof rate !== 'number' || !Number.isInteger(rate) || rate <= 0 || rate > 10_000) return err('invalid_input', { field: `steps[${i}].rateBp` });
    out.push({ fromRappen: from, rateBp: rate });
    before = from;
  }
  return out;
}

/** The last step the volume has reached; undefined below the first. */
export function reachedStep(a: BonusTerms, volume: number): BonusStep | undefined {
  return allSteps(a).filter((s) => volume >= s.fromRappen).at(-1);
}

/**
 * The bonus on `part` of the year's `volume` (the volume of one VAT code), rounded once, half up. Exact in between: under
 * `above` a part carries its share of what every step earns, so no code is favoured.
 */
export function bonusOn(a: BonusTerms, volume: number, part: number): number {
  const reached = reachedStep(a, volume);
  if (reached === undefined || volume <= 0 || part <= 0) return 0;
  const half = (n: bigint, d: bigint): number => Number((2n * n + d) / (2n * d));
  if (basisOf(a) === 'whole') return half(BigInt(part) * BigInt(reached.rateBp), 10_000n);
  const steps = allSteps(a);
  const earned = steps.reduce((sum, s, i) => {
    const top = Math.min(volume, steps[i + 1]?.fromRappen ?? volume);
    return top > s.fromRappen ? sum + BigInt(top - s.fromRappen) * BigInt(s.rateBp) : sum;
  }, 0n);
  return half(BigInt(part) * earned, BigInt(volume) * 10_000n);
}

/** The supplier as it stands today, with every contact merged into it; the first is the one that remains. */
function supplierIdentity(ctx: WorkspaceContext, supplierContactId: string): string[] {
  return mergeIdentityRows(ctx, resolveContactRef(ctx, supplierContactId)?.id ?? supplierContactId);
}

const marks = (list: readonly unknown[]): string => list.map(() => '?').join(', ');

/** Every agreement the supplier has for the year. Two contacts that each had one are one supplier after a merge. */
export function agreementsOf(ctx: WorkspaceContext, supplierContactId: string, year: number): { all: BonusAgreementRow[]; counting: BonusAgreementRow | undefined; supplierId: string } {
  const identity = supplierIdentity(ctx, supplierContactId);
  const supplierId = identity[0] as string;
  const all = ctx.store.db
    .prepare(`SELECT * FROM supplier_bonus_agreement WHERE workspace_id = ? AND year = ? AND supplier_contact_id IN (${marks(identity)}) ORDER BY id`)
    .all(ctx.workspaceId, year, ...identity) as unknown as BonusAgreementRow[];
  // One volume, one bonus: the agreement of the contact that remains counts. Two that are both of merged contacts: nobody
  // can say which, until one is set for the supplier.
  return { all, counting: all.length === 1 ? all[0] : all.find((a) => a.supplier_contact_id === supplierId), supplierId };
}

/** The request that already claims this supplier's bonus of the year, by whichever agreement; `sent`: only one that went out. */
export function bonusRequestOf(ctx: WorkspaceContext, agreements: readonly { id: string }[], sent = false): string | null {
  const row = ctx.store.db
    .prepare(`SELECT id FROM supplier_return WHERE workspace_id = ? AND agreement_id IN (${marks(agreements)}) AND status NOT IN ('cancelled', 'reversed'${sent ? ", 'draft'" : ''}) ORDER BY id LIMIT 1`)
    .get(ctx.workspaceId, ...agreements.map((a) => a.id)) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The year's net purchase volume in CHF per VAT code: posted bills by bill date, over the merged party. */
export function bonusVolume(ctx: WorkspaceContext, a: BonusAgreementRow): { taxCode: string | null; volume: number }[] {
  const identity = supplierIdentity(ctx, a.supplier_contact_id);
  const rows = ctx.store.db
    .prepare(
      `SELECT tax_code, COALESCE(SUM(COALESCE(base_net_minor, net_minor)), 0) AS volume
         FROM vendor_bill
        WHERE workspace_id = ? AND status = 'posted' AND without_bill = 0 AND ${notPrepaymentInvoice('vendor_bill')} AND bill_date >= ? AND bill_date <= ?
          AND contact_id IN (${identity.map(() => '?').join(', ')})
        GROUP BY tax_code ORDER BY tax_code`,
    )
    .all(ctx.workspaceId, `${a.year}-01-01`, `${a.year}-12-31`, ...identity) as { tax_code: string | null; volume: number }[];
  const volumes = new Map(rows.map((r) => [r.tax_code === 'none' ? null : r.tax_code, r.volume]));
  // A47 (N10): what a bill does not show because it was paid in advance is billed volume all the same, on the codes of the Anzahlung.
  for (const r of setOffCosts(ctx)) {
    if (!r.billDate.startsWith(`${a.year}-`) || !identity.includes(r.contactId)) continue;
    for (const p of r.notShown) volumes.set(p.taxCode, (volumes.get(p.taxCode) ?? 0) + p.netBaseMinor);
  }
  return [...volumes].map(([taxCode, volume]) => ({ taxCode, volume }));
}

/**
 * What is ordered and not billed yet, in CHF net, for the bills we expect in the agreement's year: a bill comes on the day
 * the goods do (`ARRIVAL_DAY_SQL`: the confirmed day before the wished one), or today when that day is past or open. A closed order still owes the bill for what it brought.
 */
export function orderedNotBilled(ctx: WorkspaceContext, a: BonusAgreementRow): number {
  const today = bookToday(ctx);
  if (a.year < Number(today.slice(0, 4))) return 0;
  const identity = supplierIdentity(ctx, a.supplier_contact_id);
  // `qty` is the quantity rounded up to whole units: 0.1 of a unit is one tenth of its price, not one unit.
  const ordered = 'COALESCE(pl.qty_milli, pl.qty * 1000) / 1000.0';
  const open = `CASE WHEN po.status = 'closed' THEN MAX(pl.received_qty - pl.billed_qty, 0) ELSE MAX(MAX(${ordered}, pl.received_qty) - pl.billed_qty, 0) END`;
  return (
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(${poLineValueSql('pl', `(${open})`, 'base')}), 0) AS n
           FROM purchase_order po
           JOIN po_line pl ON pl.workspace_id = po.workspace_id AND pl.po_id = po.id
          WHERE po.workspace_id = ? AND po.status IN ('sent', 'received', 'closed') AND ${bringsGoodsSql('po')}
            AND SUBSTR(MAX(COALESCE(${ARRIVAL_DAY_SQL}, ?), ?), 1, 4) = ?
            AND po.supplier_contact_id IN (${identity.map(() => '?').join(', ')})`,
      )
      .get(ctx.workspaceId, today, today, String(a.year), ...identity) as { n: number }
  ).n;
}

/** supplier_bonus_progress (read): per agreement what is billed, the step reached and what the next one still needs. */
export function supplierBonusProgress(ctx: WorkspaceContext, input: { supplierContactId?: string; year?: number } = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const year = input.year ?? Number(bookToday(ctx).slice(0, 4));
  if (!Number.isInteger(year)) return err('invalid_input', { field: 'year' });
  let ids: string[];
  if (input.supplierContactId !== undefined) {
    const id = typeof input.supplierContactId === 'string' ? input.supplierContactId : '';
    if (!contactExists(ctx, resolveContactRef(ctx, id)?.id ?? id)) return err('not_found', { supplierContactId: input.supplierContactId });
    ids = [id];
  } else {
    ids = (ctx.store.db.prepare('SELECT DISTINCT supplier_contact_id AS id FROM supplier_bonus_agreement WHERE workspace_id = ? AND year = ?').all(ctx.workspaceId, year) as { id: string }[]).map((r) => r.id);
  }
  const found = new Map(ids.map((id) => agreementsOf(ctx, id, year)).map((g) => [g.supplierId, g]));
  const nameOf = (id: string): string => resolveContactRef(ctx, id)?.name ?? '';
  const progress = [...found.values()].flatMap(({ all, counting: a, supplierId }) => {
    if (a === undefined) return [];
    const parts = bonusVolume(ctx, a);
    const billed = parts.reduce((n, p) => n + p.volume, 0);
    const ordered = orderedNotBilled(ctx, a);
    const next = allSteps(a).find((s) => s.fromRappen > billed);
    return [
      {
        agreementId: a.id,
        supplierContactId: supplierId,
        supplierName: nameOf(supplierId),
        year: a.year,
        stepBasis: basisOf(a),
        steps: allSteps(a),
        billedRappen: billed,
        orderedRappen: ordered,
        reached: reachedStep(a, billed) ?? null,
        next: next === undefined ? null : { ...next, missingRappen: next.fromRappen - billed, missingWithOrdersRappen: Math.max(0, next.fromRappen - billed - ordered) },
        bonusNetRappen: parts.reduce((n, p) => n + bonusOn(a, billed, p.volume), 0),
        returnId: bonusRequestOf(ctx, all),
      },
    ];
  });
  progress.sort((x, y) => x.supplierName.localeCompare(y.supplierName, 'de-CH') || x.agreementId.localeCompare(y.agreementId));
  // Two agreements of merged contacts, none of the one that remains: a person says which terms count by setting them.
  const unsettled = [...found.values()].filter((g) => g.counting === undefined && g.all.length > 0).map((g) => ({ supplierContactId: g.supplierId, supplierName: nameOf(g.supplierId), agreementIds: g.all.map((x) => x.id) }));
  return ok({ year, progress, unsettled });
}
