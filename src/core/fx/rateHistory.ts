/**
 * `exchange_rate_history` (A22 US-A22.6, row ku-en-hist): who changed or took back a typed rate, when, and what it said
 * before. `correctExchangeRate` keeps each change in `exchange_rate_change` (append-only); this is the read of it, newest
 * change first. A stored rate that was never touched has no row here: `list_exchange_rates` names who recorded it.
 * §H-TENANT: the rows of this workspace only.
 */

import type { WorkspaceContext } from '../context.js';
import { describeActor } from '../checklists/actor.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, optionalId } from '../ledger/inputGuards.js';

export const RATE_HISTORY_MAX = 200;

export interface ExchangeRateHistoryInput {
  rateId?: string;
  baseCurrency?: string;
  /** The day the rate counts for, not the day somebody changed it. */
  from?: string;
  to?: string;
  /** How many changes, 1 to 200, 50 when not named. `total` always counts them all. */
  limit?: number;
}

interface ChangeRow {
  id: string;
  rate_id: string;
  base_currency: string;
  quote_currency: string;
  as_of: string;
  old_rate: string;
  new_rate: string | null;
  changed_at: string;
  changed_by: string;
}

export function exchangeRateHistory(ctx: WorkspaceContext, input: ExchangeRateHistoryInput = {}): Result {
  const guard = optionalId(input.rateId, 'rateId') ?? optionalId(input.baseCurrency, 'baseCurrency') ?? optionalDate(input.from, 'from') ?? optionalDate(input.to, 'to');
  if (guard) return guard;
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > RATE_HISTORY_MAX) return err('invalid_input', { field: 'limit', reason: `1 to ${RATE_HISTORY_MAX}` });

  const where = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  for (const [sql, value] of [
    ['rate_id = ?', input.rateId],
    ['base_currency = ?', input.baseCurrency],
    ['as_of >= ?', input.from],
    ['as_of <= ?', input.to],
  ] as const) {
    if (value === undefined) continue;
    where.push(sql);
    params.push(value);
  }
  const { n: total } = ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM exchange_rate_change WHERE ${where.join(' AND ')}`).get(...params) as { n: number };
  const rows = ctx.store.db
    .prepare(`SELECT * FROM exchange_rate_change WHERE ${where.join(' AND ')} ORDER BY changed_at DESC, rowid DESC LIMIT ?`)
    .all(...params, limit) as ChangeRow[];
  return ok({
    total,
    changes: rows.map((r) => ({
      id: r.id,
      rateId: r.rate_id,
      baseCurrency: r.base_currency,
      quoteCurrency: r.quote_currency,
      asOf: r.as_of,
      kind: r.new_rate === null ? 'withdrawn' : 'corrected',
      oldRate: r.old_rate,
      newRate: r.new_rate,
      changedAt: r.changed_at,
      changedBy: describeActor(ctx, r.changed_by),
    })),
  });
}
