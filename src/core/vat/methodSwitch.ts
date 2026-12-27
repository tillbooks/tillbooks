/**
 * From which day a change of the VAT method counts, once VAT is booked (A05 US-A05.9; V3 and V4 of the error list of 24.12.2026).
 *
 * The workspace row answers for every day no closed era covers, so a change without a day moves every period that is not filed
 * yet, and «not registered» takes them away. The law (Fedlex, MWSTG as of 31.03.2025, MWSTV as of 28.10.2026):
 *  - method: «Wechsel sind jeweils auf Beginn einer Steuerperiode möglich» (MWSTG Art. 37 Abs. 4), the calendar year (Art. 34
 *    Abs. 2), told to the ESTV within 60 days of its start (MWSTV Art. 79 Abs. 1, Art. 81 Abs. 1; the exception is Abs. 2);
 *  - Abrechnungsart: kept for at least one Steuerperiode (MWSTG Art. 39 Abs. 3);
 *  - leaving below the turnover limit: at the earliest «auf das Ende der Steuerperiode» (Art. 14 Abs. 5). A business that stops is
 *    liable until that day (Art. 14 Abs. 2) and still files up to it, within 60 days (Art. 71 Abs. 2).
 * So the periods before the day keep their method. What is left is a method that was recorded wrongly: that is said with its
 * reason (`methodCorrection`), from one of the recorded starts on, and the reason and what it replaced are kept. Before VAT is booked the method is set freely, as during the set-up.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { OPEN_FROM_THE_START, allMethodEras, methodOn } from './saldoGenerations.js';

export { VAT_METHOD_CORRECTION_SCHEMA_SQL } from './methodCorrectionSchema.js';

export const UNDATED_METHOD_CHANGE_KEY = 'vat.undated_method_change';

const LAST_DAY = '9999-12-31';
/** The first day of the method that stands on the workspace row. */
export const openSince = (ctx: WorkspaceContext): string => methodOn(ctx, LAST_DAY).validFrom;

/** The first and the last day with VAT booked under the open method, or null. A box entry counts on the first day of its period. */
function vatBooked(ctx: WorkspaceContext, from: string): { first: string; last: string } | null {
  const row = ctx.store.db
    .prepare(
      `SELECT MIN(day) AS first, MAX(day) AS last FROM (
         SELECT e.date AS day FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date >= ? AND l.tax_code IS NOT NULL AND l.tax_code <> 'none'
         UNION ALL
         SELECT b.period_start FROM vat_box_entry b
          WHERE b.workspace_id = ? AND b.action = 'add' AND b.period_start >= ?
            AND NOT EXISTS (SELECT 1 FROM vat_box_entry r WHERE r.workspace_id = b.workspace_id AND r.removes_id = b.id))`,
    )
    .get(ctx.workspaceId, from, ctx.workspaceId, from) as { first: string | null; last: string | null };
  return row.first === null || row.last === null ? null : { first: row.first, last: row.last };
}

/** How a correction names the beginning of the book. */
export const FROM_THE_START = 'start';

/** The days a correction can count from: the starts of the recorded methods after every filed day, oldest first. */
export function correctionStarts(ctx: WorkspaceContext, filedThrough: string | null): string[] {
  return allMethodEras(ctx)
    .map((era) => era.validFrom)
    .filter((day) => filedThrough === null || day > filedThrough)
    .map((day) => (day === OPEN_FROM_THE_START ? FROM_THE_START : day));
}

/**
 * The days a dated change can start on, oldest first: every 01.01 from the first year with VAT booked under the open method (at the
 * latest last year) to next year that lies after its start and after every filed day (`earliest`), and at least one.
 */
export function methodChangeStarts(ctx: WorkspaceContext, earliest: string | null): string[] {
  const thisYear = Number(bookToday(ctx).slice(0, 4));
  const since = openSince(ctx);
  const possible = (day: string) => day > since && (earliest === null || day >= earliest);
  const firstYear = Math.min(thisYear - 1, Number((vatBooked(ctx, since)?.first ?? `${thisYear}`).slice(0, 4)));
  const days = Array.from({ length: thisYear + 2 - firstYear }, (_, i) => `${firstYear + i}-01-01`).filter(possible);
  if (days.length > 0) return days;
  const next = Math.max(Number(since.slice(0, 4)), Number((earliest ?? since).slice(0, 4))) + 1;
  return [earliest !== null && possible(earliest) ? earliest : `${next}-01-01`];
}

export interface MethodMove {
  changed: string[];
  from: { method: string; timing: string };
  to: { method: string; timing: string };
}

/** The question of a change without a day while VAT is booked. Null: nothing to ask, or the company does not want it. */
export function askForTheDay(ctx: WorkspaceContext, move: MethodMove, verb: 'vat_configure' | 'set_vat_method', filed: { through: string | null; earliestChangeFrom: string | null }): Result | null {
  // No method before is no period before, so nothing that stands moves.
  if (move.from.method === 'none') return null;
  if (getSetting<string>(ctx, UNDATED_METHOD_CHANGE_KEY) === 'accept') return null;
  const booked = vatBooked(ctx, openSince(ctx));
  if (booked === null) return null;
  const leaving = move.to.method === 'none';
  const route = verb === 'set_vat_method' ? 'Go through `vat_configure`. ' : '';
  return err('vat_method_change_needs_day', {
    ...move,
    vatBookedFrom: booked.first,
    vatBookedThrough: booked.last,
    changeStarts: methodChangeStarts(ctx, filed.earliestChangeFrom),
    correctionStarts: correctionStarts(ctx, filed.through),
    setting: UNDATED_METHOD_CHANGE_KEY,
    articles: leaving ? ['MWSTG Art. 14 Abs. 2 and 5', 'MWSTG Art. 71 Abs. 2'] : ['MWSTG Art. 34 Abs. 2', 'MWSTG Art. 37 Abs. 4', 'MWSTG Art. 39 Abs. 3'],
    reason: leaving
      ? 'VAT is booked, and «not registered» without a day takes away every period that is not filed yet. The company still files up to the day its liability ended (MWSTG Art. 14, Art. 71 Abs. 2).'
      : 'VAT is booked, and a change without a day computes every period that is not filed yet by the new method. A change counts from the start of a Steuerperiode, the calendar year (MWSTG Art. 37 Abs. 4, Art. 39 Abs. 3). Saldo is kept for at least one Steuerperiode, and from effektiv back to Saldo takes three years at the earliest (Art. 37 Abs. 4): TILL does not judge that.',
    hint: `${route}A real change: pass methodChange: { validFrom } with one of changeStarts, and the periods before keep their method. The method on record was wrong all along: pass methodCorrection: { reason, validFrom } with one of correctionStarts, which moves the open periods from there on and keeps the reason. Not sure: ask the person, never guess it.`,
  });
}

/** Keep what a method that took another one's place replaced, with the reason of a correction (null: it was free, no VAT was booked on those days). */
export function recordMethodCorrection(ctx: WorkspaceContext, move: MethodMove, countsFrom: string, reason: string | null, replaced: { methods: unknown[]; approvals: unknown[] }, idempotencyKey: string | null): void {
  const id = ctx.ids.next('vat_method_correction');
  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO vat_method_correction (id, workspace_id, counts_from, from_method, from_timing, to_method, to_timing, reason, replaced_json, idempotency_key, actor, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, countsFrom === OPEN_FROM_THE_START ? null : countsFrom, move.from.method, move.from.timing, move.to.method, move.to.timing, reason, JSON.stringify(replaced), idempotencyKey ?? id, ctx.actor ?? 'system', at);
  ctx.audit.record({ entityKind: 'vat_method_correction', entityId: id, action: 'create', actor: ctx.actor ?? 'system', at });
}

/** What `vat_config` adds: the day the method on record starts, when it was dated, and the corrections with their reasons. */
export function methodHistoryReport(ctx: WorkspaceContext): { methodValidFrom?: string; methodCorrections?: unknown[] } {
  const since = openSince(ctx);
  const corrections = ctx.store.db
    .prepare(
      `SELECT counts_from AS countsFrom, from_method AS fromMethod, from_timing AS fromTiming, to_method AS toMethod, to_timing AS toTiming, reason, replaced_json AS replaced, actor, recorded_at AS recordedAt
         FROM vat_method_correction WHERE workspace_id = ? ORDER BY rowid`,
    )
    .all(ctx.workspaceId) as { replaced: string }[];
  return { ...(since === OPEN_FROM_THE_START ? {} : { methodValidFrom: since }), ...(corrections.length === 0 ? {} : { methodCorrections: corrections.map((c) => ({ ...c, replaced: JSON.parse(c.replaced) as unknown })) }) };
}
