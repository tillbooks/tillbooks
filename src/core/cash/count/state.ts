/**
 * D243 R02: the shared reads of the count slice. A day's state is the LATEST `cash_day_event` of that Kasse and
 * day (append-only, ordered by time and rowid); the gate for a person's act (ka-mcp-count-human); the abort that
 * keeps a refusal out of a verb's memo. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import type { Err } from '../../result.js';
import { isGovernedSeat } from '../../access/index.js';
import { decisionReplayCovers } from '../../agent/decisionGrant.js';
import { cashSetting } from '../settings.js';

export interface DayEventRow {
  id: string;
  register_id: string;
  business_day: string;
  action: 'close' | 'reopen';
  reason: string | null;
  count_id: string | null;
  z_series: string | null;
  z_number: number | null;
  z_json: string | null;
  reopen_of: string | null;
  at: string;
  actor: string;
}

export const DAY_EVENT_COLUMNS = 'id, register_id, business_day, action, reason, count_id, z_series, z_number, z_json, reopen_of, at, actor';

/** Every event of one Kasse and day, oldest first. */
export function dayEvents(ctx: WorkspaceContext, registerId: string, day: string): DayEventRow[] {
  return ctx.store.db
    .prepare(
      `SELECT ${DAY_EVENT_COLUMNS} FROM cash_day_event
        WHERE workspace_id = ? AND register_id = ? AND business_day = ? ORDER BY at, rowid`,
    )
    .all(ctx.workspaceId, registerId, day) as DayEventRow[];
}

/** The latest event of one Kasse and day, or undefined. */
export function latestDayEvent(ctx: WorkspaceContext, registerId: string, day: string): DayEventRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT ${DAY_EVENT_COLUMNS} FROM cash_day_event
        WHERE workspace_id = ? AND register_id = ? AND business_day = ? ORDER BY at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, registerId, day) as DayEventRow | undefined;
}

export function isDayClosed(ctx: WorkspaceContext, registerId: string, day: string): boolean {
  return latestDayEvent(ctx, registerId, day)?.action === 'close';
}

/**
 * D248: the closed business days of one Kasse ON OR AFTER `day`, oldest first. A posting dated on or before a closed
 * day is refused by the day-close guard, so a count's reversal on its own day needs each of them reopened first.
 */
export function closedDaysFrom(ctx: WorkspaceContext, registerId: string, day: string): string[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT business_day AS d FROM (
           SELECT business_day, action, ROW_NUMBER() OVER (PARTITION BY business_day ORDER BY at DESC, rowid DESC) AS rn
             FROM cash_day_event WHERE workspace_id = ? AND register_id = ? AND business_day >= ?
         ) WHERE rn = 1 AND action = 'close' ORDER BY business_day`,
      )
      .all(ctx.workspaceId, registerId, day) as { d: string }[]
  ).map((r) => r.d);
}

/** Thrown inside a verb's memo so a refusal is never memoised (the key works again once fixed). */
export class CountAbort extends Error {
  constructor(readonly refusal: Err) {
    super(refusal.error);
  }
}

/** The one-line answers of the human-only gate. */
export const HUMAN_ONLY_REFUSAL = 'counting and closing the Kasse is a person\'s act: an agent\'s call becomes a Vorschlag a person approves (setting cash.agent_counts)';

/**
 * ka-mcp-count-human (k14, n33): a governed seat (the agent, a served agent member, a plugin call) never counts,
 * confirms, closes or reopens on its own call while `cash.agent_counts` is `human_only` (default). The dial drafts
 * its call as a Vorschlag first (`post` family); the person's approval runs as that person, or the owner's decision
 * on that very Vorschlag runs (`decisionReplayCovers`).
 */
export function humanOnlyRefusal(ctx: WorkspaceContext, verb: string, input: Record<string, unknown>): Err | undefined {
  if (!isGovernedSeat(ctx.store, ctx.actor)) return undefined;
  if (String(cashSetting<string>(ctx, 'cash.agent_counts')) === 'granted') return undefined;
  if (decisionReplayCovers(ctx, verb, input)) return undefined;
  return err('human_only', { verb, reason: HUMAN_ONLY_REFUSAL }) as Err;
}

export function optionalReason(v: unknown): string | null | 'invalid' {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return 'invalid';
  const t = v.trim();
  if (t.length === 0) return null;
  return t.length > 500 ? 'invalid' : t;
}
