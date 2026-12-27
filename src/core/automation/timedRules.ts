/**
 * THE CLOCK'S RIGHT, AND WHAT BECOMES OF A TICK THAT IS REFUSED (M01 US-M01.7).
 *
 * The scheduler asks for the due rules as `system`, and `system` is no member of anything. In a book nobody was invited to
 * every local actor passes, so rules ran; with the first invitation the gate said no, the answer was dropped, and every
 * timed rule stood still while the page showed it as on.
 *
 * ONE GATE AND NOTHING ELSE. `clockMayAsk` answers yes to a single question: `manage_automations`, for the verb
 * `run_due_automations`, asked by `system` under the origin the scheduler's own step minted (`scheduledOrigin('timed_rules')`,
 * retired when the step ends). It is no seat, no role and no member: every other verb, and every other right, is refused
 * to `system` exactly as before, and no transport can mint that origin. It adds nothing to a rule either: a firing runs as
 * its author with the rights they hold at that moment, past the denylist (`fire.ts`). The agent's approval
 * settings are asked when its rule is switched on, not at each firing (G01, reconcile note of 30.09.2026).
 *
 * `automations.scheduler_role` = `none` keeps timed rules from running by themselves; a person still runs them by hand, and
 * the agent through the verb, under its own right and the approval settings.
 *
 * A REFUSED TICK IS WRITTEN DOWN: one row of `automation_tick_refusal` from the first refusal until the clock gets through
 * again (`ended_at`), never one a minute. The Automations page and the Pendenzen read it from here.
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { isMintedOrigin, isRetiredOrigin } from '../origin.js';
import type { Result } from '../result.js';
import { settingInForce } from '../settings/settings.js';
import { AUTOMATION_SCHEDULER_SETTING, schedulerRunsIn } from './schedulerSwitch.js';
import { TICK_SOURCES } from './tick.js';

export const TIMED_RULES_SETTING = 'automations.scheduler_role';
export const TIMED_RULES_VERB = 'run_due_automations';
/** Who asks: the scheduler, which is no member of any book. */
export const CLOCK_ACTOR = 'system';

/**
 * May the clock start the due rules of this book? A stored value that cannot be read THROWS, like the scheduler's own
 * switch: the default is «yes», and a book somebody stopped must not start because its row is damaged.
 */
export function timedRulesRunIn(ctx: WorkspaceContext): boolean {
  const { value, stale } = settingInForce<string>(ctx, TIMED_RULES_SETTING);
  if (stale) throw new Error(`${TIMED_RULES_SETTING}: the stored value cannot be read`);
  return value !== 'none';
}

/** The one gate the clock opens (see the header). Everything it does not name stays as the member list decides. */
export function clockMayAsk(ctx: WorkspaceContext, verb: string, capability: string): boolean {
  if (verb !== TIMED_RULES_VERB || capability !== 'manage_automations' || ctx.actor !== CLOCK_ACTOR) return false;
  const origin = ctx.origin;
  if (!isMintedOrigin(origin) || isRetiredOrigin(origin) || origin.kind !== 'scheduled' || origin.step !== 'timed_rules') return false;
  return timedRulesRunIn(ctx);
}

/** Answers that say «not now»: nothing is wrong with the book's rules, and the next minute asks again. */
const PASSING_REFUSALS: ReadonlySet<string> = new Set(['store_busy', 'book_held', 'schema_newer_than_runtime', 'workspace_archived']);

/**
 * Write down how a tick ended. Returns true when this tick opened a new refusal, so the caller logs it once.
 * One open row per book: the same code again changes nothing, another code closes the row and opens the next.
 */
export function noteTick(ctx: WorkspaceContext, result: Result): boolean {
  const code = result.ok ? null : result.error;
  if (code !== null && PASSING_REFUSALS.has(code)) return false;
  const db = ctx.store.db;
  const open = openRefusal(ctx);
  if ((open?.code ?? null) === code) return false;
  const now = ctx.clock.now();
  return ctx.store.tx(() => {
    db.prepare('UPDATE automation_tick_refusal SET ended_at = ? WHERE workspace_id = ? AND ended_at IS NULL').run(now, ctx.workspaceId);
    if (code === null) return false;
    db.prepare('INSERT INTO automation_tick_refusal (id, workspace_id, error_code, started_at, ended_at) VALUES (?, ?, ?, ?, NULL)').run(
      ctx.ids.next('atr'),
      ctx.workspaceId,
      code,
      now,
    );
    return true;
  });
}

function openRefusal(ctx: WorkspaceContext): { id: string; code: string; since: string } | undefined {
  return ctx.store.db
    .prepare('SELECT id, error_code AS code, started_at AS since FROM automation_tick_refusal WHERE workspace_id = ? AND ended_at IS NULL')
    .get(ctx.workspaceId) as { id: string; code: string; since: string } | undefined;
}

/** The events only the clock brings about. */
const timedEvents = (): string[] => TICK_SOURCES.flatMap((s) => [...s.events]);

/** The rules that are on and wait for the clock: a cadence, or an event that acts some days later (US-G01.6). */
function waitingRules(ctx: WorkspaceContext): number {
  const events = timedEvents();
  const marks = events.map(() => '?').join(', ');
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM automation_rule WHERE workspace_id = ? AND enabled = 1 AND archived = 0 AND (trigger_event IN (${marks}) OR trigger_at LIKE '%"afterDays"%')`)
    .get(ctx.workspaceId, ...events) as { n: number };
  return row.n;
}

export interface TimedRulesState {
  /** `on`: the clock may start them. `off`: a setting of this book stops it (`setting`). `refused`: it tried and was refused. */
  readonly state: 'on' | 'off' | 'refused';
  /** Rules that are on and wait for the clock. */
  readonly rules: number;
  readonly setting?: string;
  readonly error?: string;
  readonly since?: string;
}

/** What `list_automation_rules` says about the clock, so a rule that is on and cannot run never looks as if it did. */
export function timedRulesState(ctx: WorkspaceContext): TimedRulesState {
  const rules = waitingRules(ctx);
  const off = settingThatStops(ctx);
  if (off !== null) return { state: 'off', rules, setting: off };
  const open = openRefusal(ctx);
  return open === undefined ? { state: 'on', rules } : { state: 'refused', rules, error: open.code, since: open.since };
}

/** The switch that keeps the clock out of this book, or null. A switch that cannot be read counts as off, as for the scheduler. */
function settingThatStops(ctx: WorkspaceContext): string | null {
  const runs = (asks: (c: WorkspaceContext) => boolean): boolean => {
    try {
      return asks(ctx);
    } catch {
      return false;
    }
  };
  if (!runs(schedulerRunsIn)) return AUTOMATION_SCHEDULER_SETTING;
  return runs(timedRulesRunIn) ? null : TIMED_RULES_SETTING;
}

/** The one item: timed rules that are on and were refused. A setting that stops them is somebody's choice, not a task. */
function refusedItems(ctx: WorkspaceContext): AttentionItem[] {
  const state = timedRulesState(ctx);
  const open = state.state === 'refused' && state.rules > 0 ? openRefusal(ctx) : undefined;
  if (open === undefined) return [];
  return [
    {
      queueId: 'automation_clock',
      entityKind: 'automation_tick_refusal',
      entityId: open.id,
      titleKey: 'attention.item.automationClock.title',
      titleParams: { count: state.rules },
      since: open.since,
      urgency: 'open',
      deepLink: { route: '/automations', params: {} },
      reasonCode: open.code,
    },
  ];
}

export const automationClockProvider: QueueProvider = {
  queueId: 'automation_clock',
  labelKey: 'attention.queue.automationClock',
  area: 'system',
  kind: 'do',
  readCapability: 'read_automations',
  rank: 32,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/automations',
  count: (ctx) => refusedItems(ctx).length,
  list: (ctx, { limit }) => refusedItems(ctx).slice(0, limit),
};
