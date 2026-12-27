/**
 * LINES OUTSIDE THE TOTALS (A05 §2b.4, build 1): the one answer to which tagged lines of a period leave every total of its return,
 * and under which block they are shown. The return takes them out of all Ziffern AND takes their booked tax off the ledger side of
 * the comparison, so what the form leaves out is no difference to the books.
 *
 * EMPTY TODAY. The frame of the lines across a change fills it for a line a person declared outside this return; US-A07.32 adds a
 * source for lines that are not on the form of the period.
 */

import type { WorkspaceContext } from '../context.js';
import { ACROSS_STORIES } from './across/frame.js';

export interface OutsideTotals {
  /** The block of the return it is shown in. */
  readonly block: string;
  /** What the block says about it beside its booking and its figures (how it was declared, the amount, a note). */
  readonly facts?: Readonly<Record<string, unknown>>;
}

/** One rule that takes lines out, by journal line. */
export type OutsideSource = (ctx: WorkspaceContext, periodStart: string, periodEnd: string) => ReadonlyMap<string, OutsideTotals>;

export const OUTSIDE_SOURCES: OutsideSource[] = [];

export function linesOutsideTotals(ctx: WorkspaceContext, periodStart: string, periodEnd: string): Map<string, OutsideTotals> {
  const out = new Map<string, OutsideTotals>();
  const add = (found: ReadonlyMap<string, OutsideTotals>): void => {
    for (const [lineId, line] of found) if (!out.has(lineId)) out.set(lineId, line);
  };
  for (const story of ACROSS_STORIES) if (story.outside !== undefined) add(story.outside(ctx, periodStart, periodEnd));
  for (const source of OUTSIDE_SOURCES) add(source(ctx, periodStart, periodEnd));
  return out;
}
