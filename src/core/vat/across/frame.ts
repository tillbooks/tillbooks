/**
 * LINES ACROSS A CHANGE, THE FRAME (A07 «One list, one answer set, one refusal»; A05 §2b.4, build 1).
 *
 * A booking whose Leistung lies under another method, another approval or another statutory rate era than the day it counts on, or that
 * is dated outside the duty, stands ONCE on one list (`acrossChange` of `vat_period_checks`), is answered by one verb
 * (`state_reversal_method`) and, while it is open, stops the return with one refusal (`lines_across_change_open`).
 *
 * THE LIST IS EMPTY TODAY. Each story adds one file to this folder and one entry to `ACROSS_STORIES` (US-A07.22 to US-A07.27,
 * US-A07.45, US-A05.14); nobody opens `computeVatReturn`, `vat_period_checks`, the mark or the registry for it.
 */

import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import type { Err, Result } from '../../result.js';
import type { ReversalStatement, StateReversalMethodInput } from '../reversalDay.js';
import type { OutsideTotals } from '../outsideTotals.js';

export type AcrossKind = 'correction' | 'original' | 'input_tax_back';
/** Read from the DAYS, never from the generation tables: method before statutory before approval; duty when nothing else differs. */
export type AcrossDiffers = 'method' | 'statutory' | 'approval' | 'duty';

/** What a line comes to under one answer. */
export interface AcrossFigure {
  readonly code: string | null;
  readonly rateBp: number | null;
  readonly baseMinor: number;
  readonly taxMinor: number;
}

export interface AcrossLine {
  readonly entryId: string;
  readonly lineId: string;
  readonly kind: AcrossKind;
  readonly differs: AcrossDiffers;
  readonly bookingDay: string;
  /** The day it counts on (`countingDayOf`): the booking day, except for a booking outside the duty. */
  readonly countingDay: string;
  readonly originalDay: string;
  readonly baseMinor: number;
  /** The tax it booked. */
  readonly taxMinor: number;
  /** The figure each possible answer gives, by answer. */
  readonly figures: Readonly<Record<string, AcrossFigure>>;
  /** It needs a statement and has none. False where every answer gives one figure: such a line is information. */
  readonly open: boolean;
  readonly statement: Pick<ReversalStatement, 'by' | 'at' | 'reason'> & { readonly answer: string } | null;
}

/** One story, one file. */
export interface AcrossStory {
  readonly id: string;
  /** Its lines of a span, read from the books of today. */
  lines(ctx: WorkspaceContext, periodStart: string, periodEnd: string): readonly AcrossLine[];
  /** Answers it adds to `state_reversal_method` beside those of `REVERSAL_ANSWERS`. */
  readonly answers?: readonly string[];
  /** Inputs it adds to that verb, as JSON Schema properties. */
  readonly inputs?: Readonly<Record<string, Record<string, unknown>>>;
  /** Records a statement on a line of its own; undefined hands the call on. */
  state?(ctx: WorkspaceContext, input: StateReversalMethodInput): Result | undefined;
  /** Its lines a person declared outside this return (`outsideTotals.ts`), by journal line. */
  outside?(ctx: WorkspaceContext, periodStart: string, periodEnd: string): ReadonlyMap<string, OutsideTotals>;
}

export const ACROSS_STORIES: AcrossStory[] = [];

/** Every line across a change of a span, each once, oldest first. Where two stories name one line, an open one stands. */
export function linesAcrossChange(ctx: WorkspaceContext, periodStart: string, periodEnd: string): AcrossLine[] {
  const once = new Map<string, AcrossLine>();
  for (const story of ACROSS_STORIES) {
    for (const line of story.lines(ctx, periodStart, periodEnd)) {
      const known = once.get(line.lineId);
      if (known === undefined || (line.open && !known.open)) once.set(line.lineId, line);
    }
  }
  return [...once.values()].sort((a, b) => (a.bookingDay < b.bookingDay ? -1 : a.bookingDay > b.bookingDay ? 1 : a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
}

/**
 * The one refusal, while an open line of a month that is not filed has no statement. A filed month keeps its figures: its open lines
 * are information, and today's computation of it takes the figure of the day the line counts on.
 */
export function openLinesRefusal(ctx: WorkspaceContext, periodStart: string, periodEnd: string): Err | undefined {
  const lines = linesAcrossChange(ctx, periodStart, periodEnd);
  if (!lines.some((l) => l.open)) return undefined;
  const filed = ctx.store.db.prepare("SELECT 1 FROM period_lock WHERE workspace_id = ? AND period = ? AND kind = 'hard' AND reason = 'vat_filed'");
  const open = lines.filter((l) => l.open && filed.get(ctx.workspaceId, l.countingDay.slice(0, 7)) === undefined);
  if (open.length === 0) return undefined;
  return err('lines_across_change_open', {
    periodStart,
    periodEnd,
    lines: open,
    // Named beside them, so one answer shows every line across a change.
    information: lines.filter((l) => !open.includes(l)),
    reason: 'Bookings of this period take back or add a Leistung from before a change of the MWST method or rate, and which figure counts for them is not settled by a published rule TILL could read.',
    hint: 'State for each line which day counts with state_reversal_method; vat_period_checks lists them under acrossChange with the figure each answer gives.',
  });
}

/** The first story that knows the line records the statement; undefined: `stateReversalMethod` answers as before. */
export function stateAcrossChange(ctx: WorkspaceContext, input: StateReversalMethodInput): Result | undefined {
  for (const story of ACROSS_STORIES) {
    const answer = story.state?.(ctx, input);
    if (answer !== undefined) return answer;
  }
  return undefined;
}

/** What the stories add to the schema of `state_reversal_method`, so the registry block is written once. */
export function acrossAnswers(): string[] {
  return [...new Set(ACROSS_STORIES.flatMap((s) => s.answers ?? []))];
}
export function withAcrossInputs(base: Record<string, Record<string, unknown>>): Record<string, Record<string, unknown>> {
  return Object.assign({}, base, ...ACROSS_STORIES.map((s) => s.inputs ?? {})) as Record<string, Record<string, unknown>>;
}
