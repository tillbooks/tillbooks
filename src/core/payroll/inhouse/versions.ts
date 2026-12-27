/**
 * Lohn L3: DATED, APPEND-ONLY ROWS that are corrected by a newer row, never edited. A row stands while no other row names
 * it in `replaces_id` and it is not itself a withdrawal; the row in force on a day is the standing one with the newest
 * `valid_from` on or before that day (ties to the later row, the rule of `profileDataOn`), unless it has ended.
 */

import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import type { Result } from '../../result.js';
import { isCalendarDay } from '../../time/day.js';
import type { PayrollRealm } from './realm.js';
import type { InhouseTable } from './schema.js';

export interface DatedRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly replaces_id: string | null;
  readonly withdrawn: number;
}

/** The row in force on `day` out of standing rows in write order. */
export function inForceOn<R extends DatedRow>(rows: readonly R[], day: string): R | undefined {
  let hit: R | undefined;
  for (const r of rows) if (r.valid_from <= day && (hit === undefined || r.valid_from >= hit.valid_from)) hit = r;
  return hit !== undefined && (hit.valid_to === null || hit.valid_to >= day) ? hit : undefined;
}

/** The standing rows of a list of every row, in write order. */
export function standingOf<R extends DatedRow>(all: readonly R[]): R[] {
  const replaced = new Set(all.map((r) => r.replaces_id).filter((id) => id !== null));
  return all.filter((r) => r.withdrawn === 0 && !replaced.has(r.id));
}

/** The first standing row of one series whose validity a new row from `from` to `to` would contradict. */
export function overlapIn<R extends DatedRow>(series: readonly R[], from: string, to: string | null): R | undefined {
  return series.find(
    (r) => r.valid_from === from || (r.valid_from < from && r.valid_to !== null && r.valid_to >= from) || (r.valid_from > from && to !== null && to >= r.valid_from),
  );
}

/** The row a correction names: standing, of this list; or the refusal. */
export function rowToReplace<R extends DatedRow>(all: readonly R[], id: unknown): R | Result {
  const row = all.find((r) => r.id === id);
  if (row === undefined) return err('not_found', { field: 'replaces' });
  const newer = all.find((r) => r.replaces_id === row.id);
  if (newer !== undefined) return err('row_already_replaced', { field: 'replaces', replacedBy: newer.id, reason: 'a row is corrected once; correct the newer row' });
  if (row.withdrawn === 1) return err('row_already_replaced', { field: 'replaces', replacedBy: row.id, reason: 'a withdrawal is not corrected; enter the value again' });
  return row;
}

/** The refusal of a validity that is no pair of calendar days, or null. */
export function refuseValidity(from: unknown, to: unknown): Result | null {
  if (typeof from !== 'string' || !isCalendarDay(from)) return err('invalid_input', { field: 'validFrom', reason: 'a calendar day (YYYY-MM-DD)' });
  if (to === null) return null;
  if (typeof to !== 'string' || !isCalendarDay(to)) return err('invalid_input', { field: 'validTo', reason: 'a calendar day (YYYY-MM-DD)' });
  return to < from ? err('invalid_input', { field: 'validTo', reason: 'on or after validFrom' }) : null;
}

/** Whether a value given for a text field is something else (absent and null are the field's own matter). */
export const notText = (v: unknown): boolean => v !== undefined && v !== null && typeof v !== 'string';

/** A trimmed text, or null when there is none. */
export const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);

/** Insert one row (every column of the table, absent ones null). */
export function insertRow(ctx: WorkspaceContext, realm: PayrollRealm, table: InhouseTable, row: Readonly<Record<string, unknown>>): void {
  const full: Record<string, unknown> = { ...row, workspace_id: ctx.workspaceId, created_by: ctx.actor, created_at: ctx.clock.now() };
  const cols = table.columns.map((c) => c.name).filter((c) => full[c] !== undefined);
  realm.db.prepare(`INSERT INTO ${realm.tables[table.name]} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => full[c]));
}

export const isResult = (v: unknown): v is Result => typeof v === 'object' && v !== null && typeof (v as { ok?: unknown }).ok === 'boolean';
