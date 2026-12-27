/**
 * anlagen-4, the Verteilschlüssel (US-H01.28, owner's pick of 26.12.2026): every asset in use beside every cost centre
 * for ONE day, read in one call. Per asset the shares in force on that day, what its depreciation of that day's month
 * comes to, and what that month charges each cost centre when the whole month goes by these shares; per cost centre the
 * sum over the assets. A read: it writes nothing and posts nothing.
 *
 * THE FIGURES ARE THE RUN'S OWN, FOR ONE MONTH. The month's amount is the projection the schedule verb answers
 * (`projectRuns`, the run settings), as if every month before it were charged: a run that catches up earlier months or
 * covers a quarter or a year books more than this one month, and its parts are divided by `partsOn`, the one division of this capability. A screen shows them as they
 * come and adds nothing up. The month a run really charges may divide by days when the shares change inside it
 * (`assets.cost_center_share_month`); this read says what a FULL month under the shares of the day costs, which is the
 * question a person asks when they move a department.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { COST_CENTER_SHARE_MONTH_SETTING, newestSetDay, partsOn, sharesInForce, sharesOn } from './costCenterShares.js';
import type { CostCenterPart } from './costCenterShares.js';
import { chargeOptions, costCenterFor, isErrResult, projectRuns } from './runCharge.js';
import type { ChargeAssetRow } from './runCharge.js';

const WHOLE = 10_000;

function isDay(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

interface KeyAssetRow extends ChargeAssetRow {
  number: string;
  name: string;
}

/** The month's charge of one asset as the runs would book it, or null when that month books nothing for it. */
function monthAmount(ctx: WorkspaceContext, a: KeyAssetRow, period: string): number | null {
  if (a.status !== 'active') return null;
  if (a.depreciation_method === 'none' || a.depreciation_method === 'units_of_production') return null;
  if (a.last_depreciation_period !== null && period <= a.last_depreciation_period) return null;
  const opts = chargeOptions(ctx, undefined);
  if (isErrResult(opts)) return null;
  // From the asset's next due month on, so a later month stands on the months before it.
  const line = projectRuns(ctx, a, opts, '0001-01', period, undefined).lines.find((l) => l.period === period);
  return line === undefined || line.amountRappen <= 0 ? null : line.amountRappen;
}

/**
 * The Verteilschlüssel of one day. `on` is that day (YYYY-MM-DD; the book's today when left out). Answers every asset
 * that is not disposed or archived, by number, and every cost centre that is not archived or that a listed asset serves.
 * With `assetId` it answers that one asset alone (whatever its status), and the sums are its own.
 */
export function assetCostCenterKey(ctx: WorkspaceContext, input: { on?: string; assetId?: string } = {}): Result {
  const on = input.on === undefined ? bookToday(ctx) : input.on;
  if (!isDay(on)) return err('invalid_input', { field: 'on' });
  const period = on.slice(0, 7);
  const used = sharesOn(ctx);
  if (input.assetId !== undefined && (typeof input.assetId !== 'string' || input.assetId.length === 0)) return err('invalid_input', { field: 'assetId' });
  const rows = (input.assetId === undefined
    ? ctx.store.db.prepare("SELECT * FROM asset WHERE workspace_id = ? AND status NOT IN ('disposed', 'archived') ORDER BY number").all(ctx.workspaceId)
    : ctx.store.db.prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?').all(ctx.workspaceId, input.assetId)) as unknown as KeyAssetRow[];
  // §H-TENANT: an asset of another company is not found.
  if (input.assetId !== undefined && rows.length === 0) return err('not_found', { assetId: input.assetId });

  const sums = new Map<string | null, number>();
  let total = 0;
  let lastCharged: string | null = null;
  let latest: string | null = null;
  const assets = rows.map((a) => {
    const own = costCenterFor(ctx, a);
    const set = sharesInForce(ctx, a.id, on);
    const newest = newestSetDay(ctx, a.id);
    if (newest !== null && (latest === null || newest > latest)) latest = newest;
    // Without a set the asset serves its one cost centre whole. A stored set is said also while the setting is off
    // (`used` false): the runs then charge the one cost centre, and `parts` says that.
    const shares = (set === null ? [{ costCenterId: own, bp: WHOLE }] : set.rows.map((r) => ({ costCenterId: r.costCenterId ?? own, bp: r.bp })))
      .map((r) => ({ costCenterId: r.costCenterId, percent: r.bp / 100 }));
    const amount = monthAmount(ctx, a, period);
    const parts: CostCenterPart[] = amount === null ? [] : used ? partsOn(ctx, a.id, on, amount, own) : [{ costCenterId: own, amountRappen: amount }];
    for (const p of parts) sums.set(p.costCenterId, (sums.get(p.costCenterId) ?? 0) + p.amountRappen);
    if (amount !== null) total += amount;
    if (a.last_depreciation_period !== null && (lastCharged === null || a.last_depreciation_period > lastCharged)) lastCharged = a.last_depreciation_period;
    return {
      assetId: a.id,
      number: a.number,
      name: a.name,
      status: a.status,
      ownCostCenterId: own,
      lastDepreciationPeriod: a.last_depreciation_period,
      validFrom: set?.validFrom ?? null,
      validUntil: set?.validUntil ?? null,
      shares,
      monthAmountRappen: amount,
      parts,
    };
  });

  const served = new Set<string>();
  // A cost centre that carries an amount has its column too (setting off: the one cost centre, also an archived one).
  for (const a of assets) for (const s of [...a.shares, ...a.parts]) if (s.costCenterId !== null) served.add(s.costCenterId);
  const centers = (ctx.store.db
    .prepare('SELECT id, code, name, archived FROM cost_center WHERE workspace_id = ? ORDER BY code, name')
    .all(ctx.workspaceId) as unknown as { id: string; code: string; name: string; archived: number }[])
    .filter((c) => c.archived === 0 || served.has(c.id))
    .map((c) => ({ costCenterId: c.id as string | null, code: c.code as string | null, name: c.name as string | null, archived: c.archived !== 0, monthAmountRappen: sums.get(c.id) ?? 0 }));
  // What no cost centre carries (an asset without one) is said too, so the columns sum to the total.
  if (sums.has(null)) centers.push({ costCenterId: null, code: null, name: null, archived: false, monthAmountRappen: sums.get(null) as number });

  return ok({
    on,
    period,
    used,
    monthRule: getSetting<string>(ctx, COST_CENTER_SHARE_MONTH_SETTING) === 'month_end' ? 'month_end' : 'by_days',
    // The newest month a run charged for any listed asset: a set of a day in or before it is refused for that asset.
    lastDepreciationPeriod: lastCharged,
    // The newest day a set of a listed asset counts from, or null: where a person who changes the shares goes on.
    latestValidFrom: latest,
    costCenters: centers,
    assets,
    monthAmountRappen: total,
  });
}
