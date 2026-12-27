/**
 * US-A22.9: the MWSTV Art. 45 method a book follows on a day: the chosen one, else that of the rates on file, in the
 * newest tax year up to that day's that has any. A bank rate says nothing, it stands in for a currency nobody publishes;
 * neither does a rate typed without a method. Two methods in one year: only a person can say which.
 *
 * Asked for each day a loaded rate would be written on, not once for today: a document of the last days of December counts
 * for January, and January may follow another method already.
 */

import type { WorkspaceContext } from '../context.js';
import { electedFxMethod, taxPeriodOf } from './method.js';
import { baseCurrencyOf } from './rates.js';

export function methodFollowedOn(ctx: WorkspaceContext, day: string): { method: string | null } | { mixed: string[] } {
  const chosen = electedFxMethod(ctx, day);
  if (chosen !== null) return { method: chosen.method };
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT substr(as_of, 1, 4) AS year, method FROM exchange_rate
        WHERE workspace_id = ? AND quote_currency = ? AND method IN ('daily', 'monthly_avg', 'group') AND substr(as_of, 1, 4) <= ?
        ORDER BY year DESC, method`,
    )
    .all(ctx.workspaceId, baseCurrencyOf(ctx), taxPeriodOf(day)) as { year: string; method: string }[];
  const methods = rows.filter((r) => r.year === rows[0]?.year).map((r) => r.method);
  return methods.length > 1 ? { mixed: methods } : { method: methods[0] ?? null };
}
