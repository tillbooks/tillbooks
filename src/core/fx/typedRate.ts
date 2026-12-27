/**
 * SA-S5 (24.12.2026): a rate typed far from the last one of its pair is probably a slip (9.32 for 0.932). It is a valid
 * rate and the engine cannot know the right one, so it stores what was typed and NAMES it: until something uses the rate,
 * `exchange_rate_correct` changes it. `fx.rate_check_percent` says how far is far; 0 looks at nothing.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { rateFarFrom } from './rateMath.js';

export interface RateWarning {
  code: 'rate_far_from_last';
  baseCurrency: string;
  rate: string;
  lastRate: string;
  lastAsOf: string;
  percent: number;
}

/**
 * The last rate is the newest one up to the typed day, or the first one after it. The typed rate itself, on file for that day
 * already, is not held against itself; another one of the same day is. §H-TENANT.
 */
export function typedRateWarnings(
  ctx: WorkspaceContext,
  typed: { baseCurrency: string; quoteCurrency: string; rate: string; asOf: string; source: string; exceptRateId?: string },
): RateWarning[] {
  if (typed.source !== 'manual') return [];
  const percent = getSetting<number>(ctx, 'fx.rate_check_percent');
  if (percent === 0) return [];
  const last = ctx.store.db
    .prepare(
      `SELECT rate, as_of FROM exchange_rate
        WHERE workspace_id = ? AND base_currency = ? AND quote_currency = ? AND id <> ? AND NOT (as_of = ? AND source = 'manual' AND rate = ?)
        ORDER BY as_of > ?, abs(julianday(as_of) - julianday(?)), created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, typed.baseCurrency, typed.quoteCurrency, typed.exceptRateId ?? '', typed.asOf, typed.rate, typed.asOf, typed.asOf) as { rate: string; as_of: string } | undefined;
  if (last === undefined || !rateFarFrom(typed.rate, last.rate, percent)) return [];
  return [{ code: 'rate_far_from_last', baseCurrency: typed.baseCurrency, rate: typed.rate, lastRate: last.rate, lastAsOf: last.as_of, percent }];
}
