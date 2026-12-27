/**
 * A46 K2 (US-A46.78): the group rate for VAT, maintained once for the group (`group_rate`, versioned).
 *
 * No row is written into any company. A company reads the rate in its OWN seat through `groupFactsOf` only when its
 * method is `group` (MWSTV Art. 45 Abs. 4) and `group.fx_shared_rates` is `on` (`resolveFxRate`). Each rate carries
 * its `period`: a `month` rate is stored on the first of its month and prices that calendar month only; a `day` rate
 * prices up to `maxRateAgeDays` of the company forward, as a company's daily row does today.
 */
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { parseRate, formatRate } from '../fx/rateMath.js';
import type { GroupCtx } from './groupCtx.js';
import type { GroupRateRow } from './port.js';
import { isDate } from './structure.js';
import { needDepth } from './settings.js';

const CURRENCY = /^[A-Z]{3}$/;

/** The group rates in force (the highest seq per base, quote and as-of), canonical: no seq, set_by or at. */
export function ratesAnswer(rows: readonly GroupRateRow[]): { baseCurrency: string; quoteCurrency: string; asOf: string; period: string; rate: string }[] {
  const latest = new Map<string, GroupRateRow>();
  for (const r of rows) latest.set(`${r.baseCurrency}|${r.quoteCurrency}|${r.asOf}`, r);
  return [...latest.values()].map((r) => ({ baseCurrency: r.baseCurrency, quoteCurrency: r.quoteCurrency, asOf: r.asOf, period: r.period, rate: r.rate }));
}

/** `group_rate_set`: one rate for a pair, a day and its period. Equal content to the version in force writes no row. */
export function groupRateSet(gctx: GroupCtx, input: Record<string, unknown>): Result {
  const depth = needDepth(gctx, 'view');
  if (depth !== undefined) return depth;
  const group = gctx.port.groupById(gctx.groupId);
  const base = input.baseCurrency;
  if (typeof base !== 'string' || !CURRENCY.test(base)) return err('invalid_input', { field: 'baseCurrency' });
  const quote = input.quoteCurrency ?? group?.currency ?? 'CHF';
  if (typeof quote !== 'string' || !CURRENCY.test(quote) || quote === base) return err('invalid_input', { field: 'quoteCurrency' });
  const asOf = input.asOf;
  if (!isDate(asOf)) return err('invalid_input', { field: 'asOf' });
  const period = input.period ?? 'day';
  if (period !== 'day' && period !== 'month') return err('invalid_input', { field: 'period', allowed: ['day', 'month'] });
  if (period === 'month' && !asOf.endsWith('-01')) return err('invalid_input', { field: 'asOf', reason: 'a month rate is stored on the first of its month' });
  const scaled = parseRate(input.rate);
  if (scaled === null) return err('invalid_input', { field: 'rate' });
  const rate = formatRate(scaled);
  const rateScaled = Number(scaled);
  if (!Number.isSafeInteger(rateScaled)) return err('invalid_input', { field: 'rate' });
  const answer = { baseCurrency: base, quoteCurrency: quote, asOf, period, rate };
  const inForce = gctx.port
    .rates(gctx.groupId)
    .filter((r) => r.baseCurrency === base && r.quoteCurrency === quote && r.asOf === asOf)
    .at(-1);
  if (inForce !== undefined && inForce.period === period && inForce.rateScaled === rateScaled) return ok({ rate: answer, unchanged: true });
  gctx.port.insertRate(gctx.groupId, { baseCurrency: base, quoteCurrency: quote, asOf, period, rate, rateScaled, setBy: gctx.actor, at: gctx.clock.now() });
  return ok({ rate: answer, unchanged: false });
}
