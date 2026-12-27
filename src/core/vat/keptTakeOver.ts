/**
 * A07 US-A07.33: periods sealed before `vat_return_kept` existed get their row when the book is opened.
 *
 * TILL cannot know what such a period showed on the day it was filed: nobody kept it. So the row says what is true, that
 * this version computed these figures on this day (`origin = 'upgrade'`, the version and the revision beside it), and from
 * then on they stay. It runs in the full context `vat_return` runs in, once per open, before any verb is served
 * (`makeApiDeps`), and writes only where a sealed month lies in no kept row: a second open writes nothing.
 *
 * It never stops a book from opening. A period whose return THROWS gets no row and is tried again at the next open.
 */

import { makeContext } from '../context.js';
import type { WorkspaceContext } from '../context.js';
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { outcomeToKeep } from './abrechnung.js';
import { filingPeriodsOfYear, labelSpan, monthsOfVatPeriod } from './filingCalendar.js';
import { makeAuditPort } from '../ledger/auditLog.js';
import { appendKeptReturn } from './keptReturn.js';
import type { KeptFigures } from './keptReturn.js';
import { keptReductionsLine } from './reductionsLine.js';
import type { VatReductionsLine } from './reductionsLine.js';

export const TAKE_OVER_ENTITY = 'vat_return_kept';
export const TAKE_OVER_ACTION = 'take_over';

/** Why a sealed label or month has no row: its return threw, or no filing period of its year covers it whole. */
type LeftWord = 'takeover_failed' | 'no_whole_label';

/** The sealed months no kept row covers. */
function monthsWithoutRow(ctx: WorkspaceContext): string[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT l.period AS month FROM period_lock l
          WHERE l.workspace_id = ? AND l.kind = 'hard' AND l.reason = 'vat_filed' AND length(l.period) = 7
            AND NOT EXISTS (SELECT 1 FROM vat_return_kept k
                             WHERE k.workspace_id = l.workspace_id AND l.period || '-01' BETWEEN k.period_start AND k.period_end)
          ORDER BY l.period`,
      )
      .all(ctx.workspaceId) as { month: string }[]
  ).map((r) => r.month);
}

/** The way the sealed months keep their reductions, null where they differ. A month without one was filed `in_200`. */
function keptWay(ctx: WorkspaceContext, months: readonly string[]): VatReductionsLine | null {
  const read = ctx.store.db.prepare('SELECT vat_reductions_line AS line FROM period_lock WHERE workspace_id = ? AND period = ?');
  const ways = new Set(months.map((m) => keptReductionsLine((read.get(ctx.workspaceId, m) as { line: string | null }).line)));
  return ways.size === 1 ? [...ways][0]! : null;
}

function labelsOf(ctx: WorkspaceContext, year: string): string[] {
  const filing = filingPeriodsOfYear(ctx, year);
  return 'needsConfig' in filing ? [] : filing.periods.map((p) => p.label);
}

/** `2 kept; 2025-Q1:takeover_failed`. The words after the semicolon are what the next run compares itself with. */
const lineOf = (written: number, left: string): string => `${written} kept; ${left}`;
const leftOf = (line: string | undefined): string => (line === undefined ? '' : line.slice(line.indexOf('; ') + 2));

function takeOver(ctx: WorkspaceContext): number {
  const open = new Set(monthsWithoutRow(ctx));
  if (open.size === 0) return 0;
  const left: [string, LeftWord][] = [];
  let written = 0;
  for (const year of new Set([...open].map((m) => m.slice(0, 4)))) {
    let labels: string[];
    try {
      labels = labelsOf(ctx, year);
    } catch {
      for (const month of [...open].filter((m) => m.startsWith(year))) {
        left.push([month, 'takeover_failed']);
        open.delete(month);
      }
      continue;
    }
    for (const label of labels) {
      const months = monthsOfVatPeriod(label) ?? [];
      // A label with a month that is kept already is no filing from before the table: its months were filed one by one.
      if (months.length === 0 || !months.every((m) => open.has(m))) continue;
      const { start, end } = labelSpan(label);
      let figures: KeptFigures;
      try {
        figures = outcomeToKeep(ctx, start, end);
      } catch {
        left.push([label, 'takeover_failed']);
        for (const m of months) open.delete(m);
        continue;
      }
      appendKeptReturn(ctx, {
        period: label,
        periodStart: start,
        periodEnd: end,
        origin: 'upgrade',
        outcome: figures.outcome,
        reductionsLine: keptWay(ctx, months),
        reductionsBaseMinor: figures.baseMinor,
        idempotencyKey: null,
      });
      for (const m of months) open.delete(m);
      written += 1;
    }
  }
  for (const month of open) left.push([month, 'no_whole_label']);

  // One audit line per change, not per open: a book with a label that never computes would otherwise get one at every start.
  const words = left.map(([what, why]) => `${what}:${why}`).sort().join(', ');
  const last = ctx.store.db
    .prepare('SELECT entity_id AS line FROM audit_log WHERE workspace_id = ? AND entity_kind = ? AND action = ? ORDER BY rowid DESC LIMIT 1')
    .get(ctx.workspaceId, TAKE_OVER_ENTITY, TAKE_OVER_ACTION) as { line: string } | undefined;
  if (written > 0 || words !== leftOf(last?.line)) {
    ctx.audit.record({ entityKind: TAKE_OVER_ENTITY, entityId: lineOf(written, words), action: TAKE_OVER_ACTION, actor: ctx.actor, at: ctx.clock.now() });
  }
  return written;
}

/** Every workspace of the book, each in a transaction of its own. Answers how many rows it wrote. */
export function takeOverSealedPeriods(store: SqliteStore, opts: { clock: Clock; ids: IdGen }): number {
  let written = 0;
  try {
    for (const { id } of store.db.prepare('SELECT id FROM workspace ORDER BY id').all() as { id: string }[]) {
      try {
        const ctx = makeContext(store, { workspaceId: id, actor: 'system', clock: opts.clock, ids: opts.ids, audit: makeAuditPort({ store, workspaceId: id, ids: opts.ids }) });
        if (monthsWithoutRow(ctx).length > 0) written += store.tx(() => takeOver(ctx));
      } catch {
        // This workspace is rolled back whole and tried again at the next open. The book opens either way.
      }
    }
  } catch {
    // A file whose workspaces cannot be listed is the opener's to report.
  }
  return written;
}
