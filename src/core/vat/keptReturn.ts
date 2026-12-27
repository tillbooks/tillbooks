/**
 * A07 US-A07.33: the one writer of `vat_return_kept`, and its reads (the table and its words: `./keptReturnSchema.ts`).
 *
 * It takes the computation as an argument instead of importing it: `abrechnung.ts` calls this file from inside the mark. What
 * a reader is shown of a row is decided in `./returnReaders.ts`.
 */

import type { WorkspaceContext } from '../context.js';
import { TILL_PACKAGE_VERSION } from '../version.js';
import { SCHEMA_GENERATION } from '../store/schema.js';
import { VAT_RETURN_REVISION } from './keptReturnSchema.js';
import type { Result } from '../result.js';
import type { VatReductionsLine } from './reductionsLine.js';

/** The shape of the stored answer. A build that adds or drops a key of the return's answer raises it. */
export const KEPT_ANSWER_SHAPE = 1;

/** The code of a record whose return threw instead of answering. */
export const COMPUTE_FAILED = 'compute_failed';

/** The origins a seal can have: a person or an agent marked the period, or a move to TILL sealed what the old system filed. */
export type SealOrigin = 'filed' | 'cutover';

const RHYTHMS = { M: 'monthly', Q: 'quarterly', H: 'half_yearly', Y: 'annual' } as const;

export type KeptOutcome =
  | { outcome: 'figures'; answer: Record<string, unknown> }
  | { outcome: 'no_figures'; code: string; message: string | null };

/** What the return answers, as the row keeps it. A refusal is a record with its code; an exception is the caller's. */
export function keptOutcomeOf(answer: Result): KeptOutcome {
  if (answer.ok) return { outcome: 'figures', answer: answer as unknown as Record<string, unknown> };
  return { outcome: 'no_figures', code: answer.error, message: null };
}

/** What a row holds of a span: the outcome, and what Ziffer 235 would show (null without figures). */
export interface KeptFigures {
  outcome: KeptOutcome;
  baseMinor: number | null;
}

/** An exception is kept as `compute_failed`: a filing never fails because its return cannot be computed. */
export function outcomeOrFailed(read: () => KeptFigures): KeptFigures {
  try {
    return read();
  } catch (e) {
    return { outcome: { outcome: 'no_figures', code: COMPUTE_FAILED, message: e instanceof Error ? e.message : String(e) }, baseMinor: null };
  }
}

export interface KeptRowInput {
  /** The filing period's label, `2026-Q2`. */
  period: string;
  periodStart: string;
  periodEnd: string;
  origin: SealOrigin | 'upgrade';
  outcome: KeptOutcome;
  reductionsLine: VatReductionsLine | null;
  reductionsBaseMinor: number | null;
  /** Null on a take-over at the upgrade: nobody asked for it. */
  idempotencyKey: string | null;
}

/**
 * Append the row of one span: seq is the highest of these days plus one, and it follows that row. Runs INSIDE the
 * transaction of the act it belongs to, and refuses to run without one: a seal and its row commit together or not at all.
 */
export function appendKeptReturn(ctx: WorkspaceContext, input: KeptRowInput): string {
  const { db } = ctx.store;
  if (!db.inTransaction) throw new Error('appendKeptReturn runs inside the transaction of the filing it keeps');
  const before = db
    .prepare('SELECT id, seq FROM vat_return_kept WHERE workspace_id = ? AND period_start = ? AND period_end = ? ORDER BY seq DESC LIMIT 1')
    .get(ctx.workspaceId, input.periodStart, input.periodEnd) as { id: string; seq: number } | undefined;
  const kept = input.outcome;
  const id = ctx.ids.next('vat_kept');
  db.prepare(
    `INSERT INTO vat_return_kept (id, workspace_id, period, period_start, period_end, rhythm, seq, origin, follows_id,
       outcome, refusal_code, refusal_message, answer_json, answer_shape, reductions_line, reductions_base_minor,
       till_version, return_revision, store_generation, idempotency_key, actor, taken_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    ctx.workspaceId,
    input.period,
    input.periodStart,
    input.periodEnd,
    RHYTHMS[input.period.charAt(5) as keyof typeof RHYTHMS],
    (before?.seq ?? 0) + 1,
    input.origin,
    before?.id ?? null,
    kept.outcome,
    kept.outcome === 'no_figures' ? kept.code : null,
    kept.outcome === 'no_figures' ? kept.message : null,
    kept.outcome === 'figures' ? JSON.stringify(kept.answer) : null,
    KEPT_ANSWER_SHAPE,
    input.reductionsLine,
    input.reductionsBaseMinor,
    TILL_PACKAGE_VERSION,
    VAT_RETURN_REVISION,
    SCHEMA_GENERATION,
    input.idempotencyKey,
    ctx.actor,
    ctx.clock.now(),
  );
  return id;
}

/** A row as stored. */
export interface KeptRow {
  id: string;
  period: string;
  period_start: string;
  period_end: string;
  seq: number;
  origin: SealOrigin | 'upgrade' | 'correction' | 'taken_over';
  outcome: 'figures' | 'no_figures';
  refusal_code: string | null;
  answer_json: string | null;
  answer_shape: number;
  reductions_line: VatReductionsLine | null;
  reductions_base_minor: number | null;
  till_version: string;
  return_revision: number;
  taken_at: string;
}

/** The rows of exactly these days, oldest first. */
export function keptRowsOf(ctx: WorkspaceContext, periodStart: string, periodEnd: string): KeptRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM vat_return_kept WHERE workspace_id = ? AND period_start = ? AND period_end = ? ORDER BY seq')
    .all(ctx.workspaceId, periodStart, periodEnd) as KeptRow[];
}

/** The newest row of every span that touches the days, by its first day. */
export function overlappingKeptRows(ctx: WorkspaceContext, periodStart: string, periodEnd: string): KeptRow[] {
  return ctx.store.db
    .prepare(
      `SELECT k.* FROM vat_return_kept k
        WHERE k.workspace_id = ? AND k.period_start <= ? AND k.period_end >= ?
          AND NOT EXISTS (SELECT 1 FROM vat_return_kept n
                           WHERE n.workspace_id = k.workspace_id AND n.period_start = k.period_start AND n.period_end = k.period_end AND n.seq > k.seq)
        ORDER BY k.period_start, k.period_end`,
    )
    .all(ctx.workspaceId, periodEnd, periodStart) as KeptRow[];
}

/** The months a filing sealed among those the days touch, in order. */
export function sealedMonthsIn(ctx: WorkspaceContext, periodStart: string, periodEnd: string): string[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT period FROM period_lock
          WHERE workspace_id = ? AND kind = 'hard' AND reason = 'vat_filed' AND length(period) = 7 AND period BETWEEN ? AND ? ORDER BY period`,
      )
      .all(ctx.workspaceId, periodStart.slice(0, 7), periodEnd.slice(0, 7)) as { period: string }[]
  ).map((r) => r.period);
}
