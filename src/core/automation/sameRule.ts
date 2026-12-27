/**
 * THE SAME RULE DOES ITS WORK ONCE (G01 §2e; S4 of ERP-ERRORS-2312).
 *
 * Two rules are the same when trigger, condition, action and inputs are: the name, the author and the order of the keys in
 * the JSON make no difference. Nothing stopped a person or an agent from saving such a rule twice, and both then acted, so an
 * invoice went out twice. `automation.same_rule` = `refuse` (default) closes three doors, `allow` leaves them open:
 *  - saving a rule that stands in the book already (also as an edit of another one), switched on or not;
 *  - switching on a rule while the same one is on;
 *  - at the firing itself, for the pairs a book holds from before.
 *
 * WHAT COUNTS AT THE FIRING IS THE WORK, NOT THE RULE. The run row is claimed with a key made of what the rule does AT THAT
 * MOMENT and of the occasion (`workKeyOf`), and one partial unique index refuses a second `running` or `ok` run with it. So an
 * edit afterwards changes nothing about what was done: the corrected rule acts, and the old text saved anew does not. A run
 * that FAILED holds no key any more, so the other rule gets its turn; one that is stuck in `running` does (`schema.ts`:
 * rather missed than done twice). The occasion of a cadence is its day, ISO week or month, never the due day: each rule has
 * its own, and two weekly rules started on a Monday and a Wednesday would else both act every week.
 *
 * NO GUESSING. The inputs of a rule may be withheld from a member who may not make the call themselves. Such a caller gets
 * no «this rule exists», and a rule written by them takes no key, or saving would be a way to try out salaries.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { capabilityPort } from '../access/capability.js';
import { canonicalize } from '../checklists/hash.js';
import { err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isoWeekOf } from '../time/policy.js';
import { withheldCapability } from './disclosure.js';

export const SAME_RULE_SETTING = 'automation.same_rule';
export const SAME_RULE_EXISTS = 'same_rule_exists';
export const SUPPRESSED_SAME = 'suppressed_same';

/** Actions whose work belongs to whoever acts: a reminder or a view for each person. The same rule of two people is two there. */
const OWN_WORK: ReadonlySet<string> = new Set(['deals_log_activity', 'create_saved_view']);

/** Inputs the engine sets itself at every firing (`fire.ts`): what a template says there means nothing. */
export const SET_BY_ENGINE: readonly string[] = ['workspaceId', 'idempotencyKey'];

/** What a rule does, as its row stores it (JSON text for the condition and the inputs). */
export interface Does {
  readonly trigger_event: string;
  readonly condition: string;
  readonly action_tool: string;
  readonly action_input: string;
  readonly created_by: string;
  /** When it runs (`when.ts`). Two rules on different days are two rules. */
  readonly trigger_at?: string | null;
}

interface Row extends Does {
  readonly id: string;
  readonly name: string;
  readonly enabled: number;
}

/** One text per meaning, or null for a row nobody can read: that one equals nothing. */
function meaning(does: Does): string | null {
  try {
    const input = { ...(JSON.parse(does.action_input) as Record<string, unknown>) };
    for (const key of SET_BY_ENGINE) delete input[key];
    const whose = OWN_WORK.has(does.action_tool) ? does.created_by : null;
    // Added only where there is one, so the key of every rule without it stays what the run log holds.
    const at = does.trigger_at == null ? [] : [JSON.parse(does.trigger_at) as unknown];
    return JSON.stringify(canonicalize([does.trigger_event, JSON.parse(does.condition), does.action_tool, input, whose, ...at]));
  } catch {
    return null;
  }
}

const asksOnce = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, SAME_RULE_SETTING) !== 'allow';

/** Could this seat have made the call itself, so that it may know what the rule sends? */
function mayKnow(ctx: WorkspaceContext, does: Does): boolean {
  try {
    return withheldCapability(ctx, does.action_tool, JSON.parse(does.action_input) as Record<string, unknown>) === undefined;
  } catch {
    return false;
  }
}

/** The refusal of a save (`saved`: any same rule of the book, the archived aside) or of a switching on (`on`: one that is on). */
export function sameRuleProblem(ctx: WorkspaceContext, does: Does, exceptId: string | null, among: 'saved' | 'on'): Err | undefined {
  const wanted = meaning(does);
  if (wanted === null || !asksOnce(ctx) || !mayKnow(ctx, does)) return undefined;
  const rows = ctx.store.db
    .prepare(
      `SELECT id, name, enabled, trigger_event, condition, action_tool, action_input, created_by, trigger_at FROM automation_rule
        WHERE workspace_id = ? AND trigger_event = ? AND action_tool = ? AND archived = 0 ORDER BY created_at, id`,
    )
    .all(ctx.workspaceId, does.trigger_event, does.action_tool) as Row[];
  const same = rows.find((row) => row.id !== exceptId && (among === 'saved' || row.enabled === 1) && meaning(row) === wanted);
  if (same === undefined) return undefined;
  return err(SAME_RULE_EXISTS, { ruleId: same.id, name: same.name, enabled: same.enabled === 1, setting: SAME_RULE_SETTING });
}

/** The occasion two rules share: the cadence's own period, or for every other event the occurrence itself. */
function occasionOf(ev: { readonly event: string; readonly entityId: string; readonly eventRef: string }, named: boolean): string {
  // Two same rules with days or an hour share the very day and hour; the week would swallow the second of two weekdays.
  if (named) return ev.eventRef;
  const day = ev.entityId.slice(0, 10);
  if (ev.event === 'schedule.weekly') return `${ev.event}:${isoWeekOf(day)}`;
  if (ev.event === 'schedule.monthly') return `${ev.event}:${day.slice(0, 7)}`;
  return ev.eventRef;
}

/** What names a rule's meaning in this run's cascade and, with the occasion, its work. Null: this rule is not compared. */
export function sameRuleKeyOf(ctx: WorkspaceContext, rule: Does & { readonly written_by?: string | null }): string | null {
  const what = meaning(rule);
  if (what === null || !asksOnce(ctx)) return null;
  // Its author, and whoever wrote these inputs if the author stayed (`automation.edit_keeps_author`): see NO GUESSING.
  for (const actor of new Set([rule.created_by, rule.written_by ?? rule.created_by])) {
    if (!mayKnow({ ...ctx, actor, capabilities: capabilityPort(ctx.store, ctx.workspaceId, actor) }, rule)) return null;
  }
  return createHash('sha256').update(what).digest('hex');
}

export function workKeyOf(ruleKey: string | null, ev: { readonly event: string; readonly entityId: string; readonly eventRef: string }, named = false): string | null {
  return ruleKey === null ? null : createHash('sha256').update(`${ruleKey}|${occasionOf(ev, named)}`).digest('hex');
}

class SameRule extends Error {
  constructor(readonly refusal: Err) {
    super(SAME_RULE_EXISTS);
  }
}

/** Refuse from inside a write. It is thrown, so the memo of the caller's key does not keep an answer the next archive ends. */
export function refuseSameRule(ctx: WorkspaceContext, does: Does, exceptId: string | null): void {
  const refusal = sameRuleProblem(ctx, does, exceptId, 'saved');
  if (refusal !== undefined) throw new SameRule(refusal);
}

/** Run a write that may call `refuseSameRule`: the transaction is rolled back, and the refusal is the answer. */
export function answeringSameRule(write: () => Result): Result {
  try {
    return write();
  } catch (e) {
    if (e instanceof SameRule) return e.refusal;
    throw e;
  }
}
