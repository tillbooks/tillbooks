/**
 * THE ROWS OF THE PERIOD CHECKS (A05 §2b.4, build 1): `vat_period_checks` answers one list «checks», one file per row in this folder,
 * one entry in `PERIOD_CHECKS`. Empty today; the keys the verb had before (`difference`, `turnoverWithoutCode` and the others) stay
 * keys of their own, so no client breaks.
 */

import type { WorkspaceContext } from '../../context.js';

export interface PeriodCheckInput {
  readonly periodStart: string;
  readonly periodEnd: string;
  /** The return of today, computed with `perEntry`. */
  readonly computed: Readonly<Record<string, unknown>>;
  /** The form that stands: the kept one of a filed period, else `computed`. */
  readonly form: Readonly<Record<string, unknown>>;
  /** The text of a booking as this seat may read it. */
  readonly textFor: (entryId: string, description: string | null) => string | null;
}

/** A row names itself; what else it carries is its own. */
export type PeriodCheckRow = { readonly id: string } & Readonly<Record<string, unknown>>;

/** Null when there is nothing to say. */
export type PeriodCheck = (ctx: WorkspaceContext, input: PeriodCheckInput) => PeriodCheckRow | null;

export const PERIOD_CHECKS: PeriodCheck[] = [];

export function periodCheckRows(ctx: WorkspaceContext, input: PeriodCheckInput): PeriodCheckRow[] {
  return PERIOD_CHECKS.map((check) => check(ctx, input)).filter((row): row is PeriodCheckRow => row !== null);
}
