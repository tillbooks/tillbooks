/**
 * G01 rule management: define, edit, enable, disable, archive, read.
 *
 * EVERYTHING IS VALIDATED AT SAVE TIME. The event against the registry, the action against the
 * registry's write set, the condition's shape, and the self-triggering loop. A rule that only reveals
 * it is malformed at 03:00, when its trigger finally happens, is a rule whose error message nobody
 * reads, and on this engine the alternative to an error message is a `failed` row somebody finds a
 * week later.
 *
 * A RULE WRITTEN BY THE `agent` ACTOR LANDS DISABLED, and that is G01's whole P8 answer. The authored
 * spec had a fired action forced to land as a "draft", coupled to an approval dial that does not exist
 * in this tree. Forcing seventy-six verbs to half-execute would BE the second business-logic path
 * Pattern P3 forbids: there is no generic way to make `post_entry` into a draft that is not simply
 * calling `save_draft` instead, which is a different verb with different meaning. So the DRAFT IS THE
 * RULE. An agent may compose an automation from an instruction and a human must enable it, which is
 * exactly G00's `confirm_field` shape, using a mechanism that already exists, and it puts the human
 * gate before ANY firing rather than trying to soften each one.
 *
 * DISABLE IS THE ONE CONTROL THAT IS NOT GATED, and the reasoning lives in `actionCapabilities.ts`
 * where the exemption is declared. In short: a stop button that requires a permission is not a stop
 * button, disabling only ever prevents writes, and the asymmetry (anyone may stop, only
 * `manage_automations` may start) means the low-privilege direction is always the safe one.
 */

import type { Capability } from '../access/capabilities.js';
import { isGovernedSeat } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import {
  AUTOMATION_EVENTS,
  AUTOMATION_EVENT_IDS,
  automationActionsConfigured,
  automationEventDef,
  isRegisteredWriteAction,
  isScheduleEvent,
  registeredWriteActions,
} from './events.js';
import { CONDITION_OPS, validateCondition } from './condition.js';
import { cancelWaiting, isSelfTriggering } from './fire.js';
import { namesWhen, nextNamed, readWhen, storedWhen } from './when.js';
import { NEW_RULE_TIME_DEFAULT, NEW_RULE_TIME_SETTING, isRuleTime } from './newRuleTime.js';
import type { RuleWhen } from './when.js';
import { stopOf } from './stopped.js';
import type { RuleStop } from './stopped.js';
import { neverWorks } from './neverWorks.js';
// G24 K1 (US-G24.3): the one configuration ledger every configuration writer calls.
import { configWriteTx, keyedDigest, recordConfigChange, stateJson } from '../customization/package/ledger.js';

/**
 * G24 K1: a rule's state as the configuration ledger records it. The input template is recorded as its digest,
 * never as text: `get_automation_rule` withholds a template from a caller who lacks the tool's capability, and the
 * ledger must not hand it to them by another door. The run stamp (`last_fired_at`) is not configuration.
 */
function ruleStateJson(ctx: WorkspaceContext, row: StoredRule | undefined): string | null {
  if (row === undefined) return null;
  let condition: unknown = null;
  try {
    condition = JSON.parse(row.condition) as unknown;
  } catch {
    condition = row.condition;
  }
  return stateJson({
    name: row.name,
    trigger: row.trigger_event,
    ...(row.trigger_at === null ? {} : { when: row.trigger_at }),
    condition,
    tool: row.action_tool,
    // K1C-9: keyed per book, so a reader of the ledger cannot confirm a guessed template.
    inputTemplateDigest: keyedDigest(ctx, row.action_input),
    enabled: row.enabled === 1,
    archived: row.archived === 1,
    // D321: whose rights the rule runs with is configuration, and an edit can move it.
    author: row.created_by,
  });
}

function recordRule(ctx: WorkspaceContext, op: 'create' | 'update' | 'enable' | 'disable' | 'archive', ruleId: string, before: StoredRule | undefined): void {
  const b = ruleStateJson(ctx, before);
  const a = ruleStateJson(ctx, readRule(ctx, ruleId));
  if (b === a) return;
  recordConfigChange(ctx, { area: 'automations', object: `automations.${ruleId}`, op, before: b, after: a });
}
import { authorLacks, authorMissesRight, refusedRightOf, saveTimeSinkRefusal, SINK_REFUSED, withheldCapability } from './disclosure.js';
import type { MissingRight } from './eventReads.js';
import { getSetting } from '../settings/settings.js';
import { applySavedView } from '../customization/views.js';

/**
 * D321 (critic v2-r3 F1): WHO A RULE RUNS AS. A rule is judged and executed as its author (`created_by`). An edit
 * that changes what the rule does (trigger, condition, tool or template) is a new act of authorship, so the editor
 * becomes the author: a member who rewrites the owner's rule gets a rule that runs with the member's rights, never
 * the owner's. `automation.edit_keeps_author` (default off) keeps the first author instead; only an owner turns it
 * on. A rename, a toggle or an archive is not authorship.
 */
export const EDIT_KEEPS_AUTHOR_SETTING = 'automation.edit_keeps_author';

/** The save-time answer of the sink rule (`disclosure.ts`), as the refusal both save paths give. */
function sinkProblem(ctx: WorkspaceContext, event: string, condition: unknown, tool: string, template: Record<string, unknown>): Result | undefined {
  const refused = saveTimeSinkRefusal(ctx, event, condition, tool, template);
  if (refused === undefined) return undefined;
  // The setting is named only when changing it would let the rule through (critic v3-r2 I1).
  return err(SINK_REFUSED, { event, tool, needs: refused.needs, ...(refused.settingHelps ? { setting: 'automation.personnel_flow' } : {}) });
}

/**
 * US-G01.8: a rule reads its event with its author's rights, so one whose author may not read that record is refused
 * when it is saved or switched on, with the right by name. What only the firing knows, the firing judges.
 */
function readProblem(ctx: WorkspaceContext, author: string, event: string, condition: unknown, template: unknown): Result | undefined {
  const needs = authorMissesRight(ctx, author, { event, condition, template });
  return needs === undefined ? undefined : err('template_withheld', { event, needs, author });
}

export const MAX_RULE_NAME_LENGTH = 120;
export const MAX_RULE_JSON_BYTES = 16384;

/**
 * The denylist lives in ./denylist.ts since the F5 remediation (F5-C1): this module imports it for
 * the SAVE-time check and the catalogue filter, fire.ts imports it for the FIRE-time and retry
 * checks, and store/migrations.ts imports it to disable stored rules that predate an entry. It is
 * re-exported here so existing consumers keep their import path.
 */
import { contentAuthor, stampContentChange } from '../access/contentAuthor.js';
import { settleRestoredPower } from '../data/restoredPowerSettled.js';
import { actsBeyondCompany } from './beyondCompany.js';
import { isNotAutomatable, notAutomatableInput } from './denylist.js';
import { wallReadingOf } from '../time/day.js';
import { answeringSameRule, refuseSameRule, sameRuleProblem } from './sameRule.js';
import { timedRulesState } from './timedRules.js';

export { NOT_AUTOMATABLE, isNotAutomatable } from './denylist.js';

interface StoredRule {
  id: string;
  workspace_id: string;
  name: string;
  trigger_event: string;
  condition: string;
  action_tool: string;
  action_input: string;
  enabled: number;
  archived: number;
  created_by: string;
  /** Who wrote what the rule does (`sameRule.ts`); null on a rule from before the column. */
  written_by: string | null;
  last_fired_at: string | null;
  /** When it runs (`when.ts`), and since when that counts. */
  trigger_at: string | null;
  trigger_since: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationRuleView {
  ruleId: string;
  name: string;
  /** `weekdays`, `monthDay`, `time` and `afterDays` stand here only where the rule names them (US-G01.6). */
  trigger: { event: string; entityKind: string | null; schedule: boolean } & RuleWhen;
  condition: unknown;
  /** Null when the caller could not have made this call itself. See `withheld` and `disclosure.ts`. */
  action: { tool: string; inputTemplate: Record<string, unknown> | null };
  /** The capability that would have been needed to see the template, or null when nothing was held back. */
  withheld: Capability | null;
  enabled: boolean;
  archived: boolean;
  createdBy: string;
  /** The schedule's bookmark (`tick.ts`), not a history: a rule started by an event never has one. */
  lastFiredAt: string | null;
  /** The latest run that acted (or was refused), whatever started it, read from the run log. Null before the first. */
  lastRun: { at: string; status: string } | null;
  /** US-G01.7: since when, how often and why it fails; null while it works, waits for its first run or is off. */
  stopped: RuleStop | null;
  /**
   * US-G01.8: the right the rule's author lacks for the data the rule reads, so it does not run; null when none is
   * known. Known before the first occasion where the event says it, else from the run that was refused.
   */
  missingRight: MissingRight | null;
  /**
   * The next moment a cadence with days or an hour names, as an instant; on a rule that is off, the first one if it were
   * switched on now. Null for every other rule: an event has no next time, and a plain cadence runs at the next check
   * of its day, week or month.
   */
  nextRun: string | null;
  /** How many of its runs wait for their day (`list_automation_runs` with status waiting names them). */
  waiting: number;
  createdAt: string;
  updatedAt: string;
}

function lastRunOf(ctx: WorkspaceContext, ruleId: string): { at: string; status: string } | null {
  // A false condition and a stopped loop are in the Verlauf too, but the rule did nothing then.
  const row = ctx.store.db
    .prepare(
      `SELECT started_at, status FROM automation_run
        WHERE workspace_id = ? AND rule_id = ? AND status IN ('ok', 'failed', 'running')
        ORDER BY started_at DESC, id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, ruleId) as { started_at: string; status: string } | undefined;
  return row === undefined ? null : { at: row.started_at, status: row.status };
}

function waitingOf(ctx: WorkspaceContext, ruleId: string): number {
  const row = ctx.store.db.prepare("SELECT COUNT(*) AS n FROM automation_run WHERE workspace_id = ? AND rule_id = ? AND status = 'waiting'").get(ctx.workspaceId, ruleId) as { n: number };
  return row.n;
}

/** The hour a new rule starts with; a stored value nobody can read counts as the default. */
function newRuleTime(ctx: WorkspaceContext): string {
  const time = getSetting<string>(ctx, NEW_RULE_TIME_SETTING);
  return isRuleTime(time) ? time : NEW_RULE_TIME_DEFAULT;
}

/** A stored condition or template; one that does not parse reads nothing here, and the firing says what is wrong with it. */
function storedJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The right that keeps a rule from running (`missingRight`). An archived rule is asked nothing. */
function missingRightOf(ctx: WorkspaceContext, row: StoredRule, condition: unknown, template: unknown, stopped: RuleStop | null): MissingRight | null {
  if (row.archived === 1) return null;
  const known = authorMissesRight(ctx, row.created_by, { event: row.trigger_event, condition, template });
  if (known !== undefined) return known;
  if (stopped === null || stopped.error !== 'template_withheld') return null;
  const run = ctx.store.db.prepare('SELECT needs_json FROM automation_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, stopped.runId) as { needs_json: string | null } | undefined;
  const right = refusedRightOf(run?.needs_json);
  // Of the run that was refused, but asked of today's author: a right given since then is no longer missing.
  return right !== null && authorLacks(ctx, row.created_by, row.trigger_event, right) ? right : null;
}

/**
 * THE SAME PER-ROW DISCLOSURE GATE THE RUN LOG APPLIES, and the reason it must be here too.
 *
 * The critic measured the leak on `get_automation_run`, but the run carries the RESOLVED template and
 * the rule carries the CONFIGURED one, and for the rule that produced the measurement they held the
 * identical string: a viewer denied `read_members` read `geheim.treuhaender@kanzlei.ch` out of
 * `get_automation_rule` just as readily. Closing only the run log would have closed a door and left
 * the window open one verb over, which is the shape of remediation this repo has been bitten by.
 */
function mapRule(ctx: WorkspaceContext, row: StoredRule): AutomationRuleView {
  const def = automationEventDef(row.trigger_event);
  let template: Record<string, unknown> = {};
  let parsed = true;
  try {
    template = JSON.parse(row.action_input) as Record<string, unknown>;
  } catch {
    parsed = false;
  }
  const withheld = withheldCapability(ctx, row.action_tool, template);
  const when = storedWhen(row.trigger_at);
  const condition = JSON.parse(row.condition) as unknown;
  const stopped = stopOf(ctx, row.id);
  return {
    ruleId: row.id,
    name: row.name,
    trigger: {
      event: row.trigger_event,
      entityKind: def?.entityKind ?? null,
      schedule: isScheduleEvent(row.trigger_event),
      ...(when === null || when === 'unreadable' ? {} : when),
    },
    condition,
    action: {
      tool: row.action_tool,
      inputTemplate: withheld === undefined && parsed ? template : null,
    },
    withheld: withheld ?? null,
    enabled: row.enabled === 1,
    archived: row.archived === 1,
    createdBy: row.created_by,
    lastFiredAt: row.last_fired_at,
    lastRun: lastRunOf(ctx, row.id),
    stopped,
    missingRight: missingRightOf(ctx, row, condition, template, stopped),
    nextRun: row.archived === 1 || !isScheduleEvent(row.trigger_event) || when === null || when === 'unreadable' ? null : nextNamed(ctx, when, Date.parse(ctx.clock.now())),
    waiting: waitingOf(ctx, row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function readRule(ctx: WorkspaceContext, ruleId: string): StoredRule | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM automation_rule WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, ruleId) as StoredRule | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Everything a rule's shape has to satisfy, in one place so create and update cannot drift apart.
 *
 * The order matters: the "is there an action registry at all" question comes first, because every
 * answer below it would otherwise be a confident statement made with no information.
 */
function shapeProblem(parts: {
  name?: unknown;
  event?: unknown;
  condition?: unknown;
  tool?: unknown;
  inputTemplate?: unknown;
}): Result | undefined {
  if (!automationActionsConfigured()) {
    return err('automation_unavailable', {
      reason: 'No action registry is wired into this process, so no action tool can be validated.',
    });
  }
  // THE PRESENCE TEST IS `in`, NOT `!== undefined`, and the difference is a defect the conformance
  // gate found rather than a style choice. A create passes every key with whatever the caller sent, a
  // patch passes only the keys it is changing, and `!== undefined` collapsed those two into one: a
  // create with no `name` at all was read as "not patching the name", passed validation untouched,
  // and threw on `.trim()` deep inside the INSERT. `in` makes an absent key mean absent and a present
  // undefined mean invalid, which is what each caller actually means.
  if ('name' in parts) {
    if (typeof parts.name !== 'string' || parts.name.trim().length === 0) {
      return err('invalid_name', {});
    }
    if (parts.name.length > MAX_RULE_NAME_LENGTH) {
      return err('name_too_long', { max: MAX_RULE_NAME_LENGTH });
    }
  }
  if ('event' in parts && automationEventDef(parts.event) === undefined) {
    return err('unknown_event', { event: parts.event ?? null, known: [...AUTOMATION_EVENT_IDS] });
  }
  if ('tool' in parts) {
    if (typeof parts.tool !== 'string' || parts.tool.length === 0) {
      return err('unknown_action_tool', { tool: parts.tool });
    }
    // A read verb named as an action is its own rejection code, because it is a different mistake
    // from naming a verb that does not exist and the editor says the two differently.
    if (!isRegisteredWriteAction(parts.tool)) {
      return err('action_not_writable', { tool: parts.tool });
    }
    // Its own code, because it is a different mistake again: the verb exists, it is a write, and it is
    // still not something a rule may fire. Rejected at DEFINITION time (C00 §7), so the rule never
    // reaches the run log and there is nothing to disable after the fact.
    if (isNotAutomatable(parts.tool)) {
      return err('action_not_automatable', {
        tool: parts.tool,
        reason: actsBeyondCompany(parts.tool) ? 'acts_beyond_company' : 'irreversible_or_compliance_sensitive',
      });
    }
    // G22 leg 2 (spec §10.8): the denylist keyed on the INPUT, refused at definition time like the
    // verb-level one. Both callers hand in the MERGED template, so a patch cannot smuggle it in.
    if ('inputTemplate' in parts) {
      const denied = notAutomatableInput(parts.tool, parts.inputTemplate);
      if (denied !== undefined) {
        return err('template_not_automatable', { tool: parts.tool, field: denied.field, value: denied.value, reason: 'started_deliberately' });
      }
    }
  }
  if ('inputTemplate' in parts && !isPlainObject(parts.inputTemplate)) {
    return err('invalid_action_input', {});
  }
  const badCondition = validateCondition(parts.condition);
  if (badCondition !== undefined) return badCondition;
  if (parts.inputTemplate !== undefined) {
    const json = JSON.stringify(parts.inputTemplate);
    if (json.length > MAX_RULE_JSON_BYTES) {
      return err('action_input_too_large', { max: MAX_RULE_JSON_BYTES });
    }
  }
  return undefined;
}

export interface CreateRuleInput {
  name: string;
  trigger: { event: string } & { [K in keyof RuleWhen]?: RuleWhen[K] | null };
  condition?: unknown;
  action: { tool: string; inputTemplate?: Record<string, unknown> };
  enabled?: boolean;
  idempotencyKey?: string;
}

interface JudgedRule { event: string; tool: string; template: Record<string, unknown>; when: string | null }

/** Everything that refuses a new rule but the one the book holds already: what a save asks first, and all a package's preview asks. */
function judgeRule(ctx: WorkspaceContext, input: CreateRuleInput): { refused: Result } | JudgedRule {
  const trigger: Record<string, unknown> = isPlainObject(input.trigger) ? input.trigger : {};
  const action: Record<string, unknown> = isPlainObject(input.action) ? input.action : {};
  const template = (action.inputTemplate as Record<string, unknown> | undefined) ?? {};
  const problem = shapeProblem({
    name: input.name,
    event: trigger.event,
    condition: input.condition ?? null,
    tool: action.tool,
    inputTemplate: template,
  });
  if (problem !== undefined) return { refused: problem };

  const event = trigger.event as string;
  const tool = action.tool as string;
  if (isSelfTriggering(event, tool)) return { refused: err('self_triggering', { event, tool }) };
  const when = readWhen(event, trigger);
  if ('refusal' in when) return { refused: when.refusal };
  const problemOfData = sinkProblem(ctx, event, input.condition ?? null, tool, template) ?? readProblem(ctx, ctx.actor, event, input.condition ?? null, template);
  if (problemOfData !== undefined) return { refused: problemOfData };
  const never = neverWorks(ctx, { event, condition: input.condition ?? null, tool, template });
  return never !== undefined ? { refused: never } : { event, tool, template, when: when.json };
}

/** Why this rule could not be saved here, or undefined. Writes nothing, and does not ask whether the book holds the same one. */
export function ruleProblem(ctx: WorkspaceContext, input: { name: string; trigger: Record<string, unknown>; condition: unknown; action: { tool: string; inputTemplate: Record<string, unknown> } }): Result | undefined {
  const judged = judgeRule(ctx, input as unknown as CreateRuleInput);
  return 'refused' in judged ? judged.refused : undefined;
}

export function createAutomationRule(ctx: WorkspaceContext, input: CreateRuleInput): Result {
  const run = (): Result => {
    const judged = judgeRule(ctx, input);
    if ('refused' in judged) return judged.refused;
    const { event, tool, template, when } = judged;
    refuseSameRule(ctx, { trigger_event: event, condition: JSON.stringify(input.condition ?? null), action_tool: tool, action_input: JSON.stringify(template), created_by: ctx.actor, trigger_at: when }, null);

    // P8: an agent may compose the rule, a human decides it may run. Passing `enabled: true` from the
    // agent actor does NOT override this, which is the point: a safety default a caller can turn off
    // by asking is not a safety default.
    // The ONE governed-seat rule (`isGovernedSeat`): a served agent member (`member:<id>` of kind
    // `agent`) is as much an agent as the local `agent` actor, so its rule lands disabled too.
    const humanAuthored = !isGovernedSeat(ctx.store, ctx.actor);
    const enabled = humanAuthored && input.enabled !== false;

    const now = ctx.clock.now();
    const ruleId = ctx.ids.next('arule');
    ctx.store.db
      .prepare(
        `INSERT INTO automation_rule
           (id, workspace_id, name, trigger_event, condition, action_tool, action_input,
            enabled, archived, created_by, written_by, content_by, last_fired_at, trigger_at, trigger_since, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        ruleId,
        ctx.workspaceId,
        input.name.trim(),
        event,
        JSON.stringify(input.condition ?? null),
        tool,
        JSON.stringify(template),
        enabled ? 1 : 0,
        ctx.actor,
        ctx.actor,
        contentAuthor(ctx),
        when,
        when === null ? null : wallReadingOf(ctx, now),
        now,
        now,
      );
    recordRule(ctx, 'create', ruleId, undefined);
    return ok({ rule: mapRule(ctx, readRule(ctx, ruleId) as StoredRule) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const key = input.idempotencyKey;
    return answeringSameRule(() => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'create_automation_rule', () => configWriteTx(ctx, run)));
  }
  // G24 K1: the write and its ledger row commit together, and a refusal after a write rolls the write back (K1C-6).
  return answeringSameRule(() => configWriteTx(ctx, run));
}

export interface UpdateRuleInput {
  ruleId: string;
  patch: Record<string, unknown>;
  idempotencyKey?: string;
}

/** `mine`: whoever makes this call becomes the author, whatever `automation.edit_keeps_author` says (a package a person applies). */
export function updateAutomationRule(ctx: WorkspaceContext, input: UpdateRuleInput, mine = false): Result {
  const run = (): Result => {
    const row = readRule(ctx, input.ruleId);
    if (row === undefined) return err('not_found', { ruleId: input.ruleId });
    if (row.archived === 1) return err('rule_archived', { ruleId: input.ruleId });
    if (!isPlainObject(input.patch)) return err('invalid_input', { field: 'patch' });

    const patch = input.patch;
    const trigger = isPlainObject(patch.trigger) ? patch.trigger : undefined;
    const action = isPlainObject(patch.action) ? patch.action : undefined;

    const nextEvent = (trigger?.event as string | undefined) ?? row.trigger_event;
    const nextTool = (action?.tool as string | undefined) ?? row.action_tool;
    const nextTemplate =
      action?.inputTemplate !== undefined
        ? (action.inputTemplate as Record<string, unknown>)
        : nextTool !== row.action_tool
          // Another action starts with no inputs: the stored ones were written for the action before, and a name
          // that happens to match would hand the new action a value nobody gave it.
          ? {}
          : (JSON.parse(row.action_input) as Record<string, unknown>);
    const nextCondition =
      'condition' in patch ? patch.condition : (JSON.parse(row.condition) as unknown);

    const problem = shapeProblem({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      event: nextEvent,
      condition: nextCondition,
      tool: nextTool,
      inputTemplate: nextTemplate,
    });
    if (problem !== undefined) return problem;
    if (isSelfTriggering(nextEvent, nextTool)) {
      return err('self_triggering', { event: nextEvent, tool: nextTool });
    }
    // The days and the hour stay when the patch says nothing about them (an editor that does not know them must not drop
    // them); another trigger takes none along, because a Monday means nothing to a monthly rule.
    let whenJson = nextEvent === row.trigger_event ? row.trigger_at : null;
    if (trigger !== undefined && namesWhen(trigger)) {
      const when = readWhen(nextEvent, trigger);
      if ('refusal' in when) return when.refusal;
      whenJson = when.json;
    }
    const conditionJson = JSON.stringify(nextCondition ?? null);
    const templateJson = JSON.stringify(nextTemplate);
    // What the rule DOES changed (not its name): the editor is its author from here on (`EDIT_KEEPS_AUTHOR_SETTING`).
    const rewritten = nextEvent !== row.trigger_event || nextTool !== row.action_tool || conditionJson !== row.condition || templateJson !== row.action_input || whenJson !== row.trigger_at;
    const author = rewritten && ctx.actor !== row.created_by && (mine || getSetting<boolean>(ctx, EDIT_KEEPS_AUTHOR_SETTING) !== true) ? ctx.actor : row.created_by;
    if (rewritten) {
      const problemOfData = sinkProblem(ctx, nextEvent, nextCondition ?? null, nextTool, nextTemplate) ?? readProblem(ctx, author, nextEvent, nextCondition ?? null, nextTemplate);
      if (problemOfData !== undefined) return problemOfData;
      const never = neverWorks(ctx, { event: nextEvent, condition: nextCondition ?? null, tool: nextTool, template: nextTemplate });
      if (never !== undefined) return never;
    }
    if (rewritten) refuseSameRule(ctx, { trigger_event: nextEvent, condition: conditionJson, action_tool: nextTool, action_input: templateJson, created_by: author, trigger_at: whenJson }, input.ruleId);
    // P8, as on create: a rule a governed seat (the agent) becomes the author of does not run until a person enables it.
    const enabled = author !== row.created_by && isGovernedSeat(ctx.store, ctx.actor) ? 0 : row.enabled;

    ctx.store.db
      .prepare(
        `UPDATE automation_rule
            SET name = ?, trigger_event = ?, condition = ?, action_tool = ?, action_input = ?, created_by = ?, written_by = ?, enabled = ?, trigger_at = ?, trigger_since = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        typeof patch.name === 'string' ? patch.name.trim() : row.name,
        nextEvent,
        conditionJson,
        nextTool,
        templateJson,
        author,
        rewritten ? ctx.actor : row.written_by,
        enabled,
        whenJson,
        whenJson === row.trigger_at && nextEvent === row.trigger_event ? row.trigger_since : whenJson === null ? null : wallReadingOf(ctx, ctx.clock.now()),
        ctx.clock.now(),
        ctx.workspaceId,
        input.ruleId,
      );
    if (rewritten) stampContentChange(ctx, 'automation_rule', input.ruleId);
    // What waited was made by the rule as it was. It does not act in the name of the new one, and the answer counts it.
    const cancelledRuns = rewritten ? cancelWaiting(ctx, input.ruleId, 'rule_changed') : 0;
    recordRule(ctx, 'update', input.ruleId, row);
    return ok({ rule: mapRule(ctx, readRule(ctx, input.ruleId) as StoredRule), ...(cancelledRuns > 0 ? { cancelledRuns } : {}) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const key = input.idempotencyKey;
    return answeringSameRule(() => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'update_automation_rule', () => configWriteTx(ctx, run)));
  }
  // G24 K1: the write and its ledger row commit together, and a refusal after a write rolls the write back (K1C-6).
  return answeringSameRule(() => configWriteTx(ctx, run));
}

/** Enable, disable and archive all assert an ABSOLUTE state, so a replay re-asserts and settles. */
function setFlag(ctx: WorkspaceContext, ruleId: string, column: 'enabled' | 'archived', value: 0 | 1): Result {
  // G24 K1: the flag and its ledger row commit together.
  return configWriteTx(ctx, () => setFlagInTx(ctx, ruleId, column, value));
}

function setFlagInTx(ctx: WorkspaceContext, ruleId: string, column: 'enabled' | 'archived', value: 0 | 1): Result {
  const row = readRule(ctx, ruleId);
  if (row === undefined) return err('not_found', { ruleId });
  ctx.store.db
    .prepare(`UPDATE automation_rule SET ${column} = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`)
    .run(value, ctx.clock.now(), ctx.workspaceId, ruleId);
  // A rule a person had stopped and somebody else let run again runs because of them.
  if (column === 'enabled' && value === 1 && row.enabled === 0) stampContentChange(ctx, 'automation_rule', ruleId);
  settleRestoredPower(ctx, 'automation', ruleId, () => (column === 'enabled' && value === 1 ? 'on' : 'left_off'));
  // A Monday that passed while the rule was off is not made up for when it is switched on again.
  if (column === 'enabled' && value === 1 && row.enabled !== 1 && row.trigger_at !== null) {
    ctx.store.db.prepare('UPDATE automation_rule SET trigger_since = ? WHERE workspace_id = ? AND id = ?').run(wallReadingOf(ctx, ctx.clock.now()), ctx.workspaceId, ruleId);
  }
  recordRule(ctx, column === 'enabled' ? (value === 1 ? 'enable' : 'disable') : 'archive', ruleId, row);
  return ok({ rule: mapRule(ctx, readRule(ctx, ruleId) as StoredRule) });
}

export function enableAutomationRule(ctx: WorkspaceContext, input: { ruleId: string }): Result {
  const row = readRule(ctx, input.ruleId);
  if (row === undefined) return err('not_found', { ruleId: input.ruleId });
  // An archived rule cannot be quietly brought back to life by the enable toggle: that would make
  // "archived" mean nothing, and the run history it is preserving would start growing again.
  if (row.archived === 1) return err('rule_archived', { ruleId: input.ruleId });
  // Neither can a rule whose stored action the denylist has since denied (F5-R4). The
  // generation-6 migration disables exactly such rules, and this is the door the re-critic found
  // still open: create and patch were checked, the toggle was not, so the migration's work could
  // be undone with one ok:true. The fire path would still refuse every firing, but a rule that is
  // enabled and can never run is a lie on the Automations surface, and the migration would re-run
  // nothing (generation 6 is past). Refused with the same stable code the save path uses.
  if (isNotAutomatable(row.action_tool)) {
    return err('action_not_automatable', { ruleId: input.ruleId, tool: row.action_tool });
  }
  // Nor one whose author may not read what it reads (US-G01.8): it would be on and never run.
  if (row.enabled !== 1) {
    const unread = readProblem(ctx, row.created_by, row.trigger_event, storedJson(row.condition), storedJson(row.action_input));
    if (unread !== undefined) return unread;
  }
  // The same rule is on already: both would act (`sameRule.ts`). A rule that is on stays on; asking again changes nothing.
  const same = row.enabled === 1 ? undefined : sameRuleProblem(ctx, row, row.id, 'on');
  if (same !== undefined) return same;
  // A rule from before the check, or whose own field has gone since, is not switched on to fail every time.
  const never = row.enabled === 1 ? undefined : storedNeverWorks(ctx, row);
  if (never !== undefined) return never;
  return setFlag(ctx, input.ruleId, 'enabled', 1);
}

function storedNeverWorks(ctx: WorkspaceContext, row: StoredRule): Result | undefined {
  try {
    return neverWorks(ctx, { event: row.trigger_event, condition: JSON.parse(row.condition), tool: row.action_tool, template: JSON.parse(row.action_input) as Record<string, unknown> });
  } catch {
    return undefined; // Unreadable: the run says so.
  }
}

export function disableAutomationRule(ctx: WorkspaceContext, input: { ruleId: string }): Result {
  return setFlag(ctx, input.ruleId, 'enabled', 0);
}

export function archiveAutomationRule(ctx: WorkspaceContext, input: { ruleId: string }): Result {
  // G24 K1: the archive and its ledger row commit together.
  return configWriteTx(ctx, () => archiveRuleInTx(ctx, input));
}

function archiveRuleInTx(ctx: WorkspaceContext, input: { ruleId: string }): Result {
  const row = readRule(ctx, input.ruleId);
  if (row === undefined) return err('not_found', { ruleId: input.ruleId });
  // Archiving also disables, because a rule that is hidden from the list and still firing is the
  // exact surprise this capability must never produce.
  ctx.store.db
    .prepare('UPDATE automation_rule SET archived = 1, enabled = 0, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(ctx.clock.now(), ctx.workspaceId, input.ruleId);
  const cancelledRuns = cancelWaiting(ctx, input.ruleId, 'rule_off');
  recordRule(ctx, 'archive', input.ruleId, row);
  return ok({ ...(cancelledRuns > 0 ? { cancelledRuns } : {}), rule: mapRule(ctx, readRule(ctx, input.ruleId) as StoredRule) });
}

export function getAutomationRule(ctx: WorkspaceContext, input: { ruleId: string }): Result {
  const row = readRule(ctx, input.ruleId);
  if (row === undefined) return err('not_found', { ruleId: input.ruleId });
  return ok({ rule: mapRule(ctx, row) });
}

export function listAutomationRules(
  ctx: WorkspaceContext,
  input: { event?: string; enabled?: boolean; includeArchived?: boolean; savedViewId?: string } = {},
): Result {
  // G00's seam, and it is here because G01 now registers `automation_rule` as an OP3 entity kind.
  // Registering the kind is what makes `create_saved_view` accept it, so a list verb that ignored
  // `savedViewId` would let a person save a view of their rules that nothing could ever apply. ONE
  // unconditional call, exactly as `listDocuments` and `listPayments` make it: `applySavedView`
  // returns the filter untouched when no view is named and merges the stored filters underneath the
  // caller's explicit ones when one is, so this function keeps no branch of its own.
  const viewed = applySavedView(ctx, 'automation_rule', input);
  if (!viewed.ok) return viewed;
  input = viewed.filter;
  const where: string[] = ['workspace_id = ?'];
  const args: unknown[] = [ctx.workspaceId];
  if (input.includeArchived !== true) where.push('archived = 0');
  if (typeof input.event === 'string' && input.event.length > 0) {
    where.push('trigger_event = ?');
    args.push(input.event);
  }
  if (typeof input.enabled === 'boolean') {
    where.push('enabled = ?');
    args.push(input.enabled ? 1 : 0);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM automation_rule WHERE ${where.join(' AND ')} ORDER BY created_at DESC`)
    .all(...args) as StoredRule[];
  // THE CATALOGUE RIDES WITH THE LIST rather than living in an eleventh verb, and it is derived from
  // the registries rather than restated: a Studio picker offering an event or an action the engine
  // would refuse is the drift this whole capability is built to avoid, and one read cannot drift from
  // itself. It is also what an agent needs to compose a rule without guessing at a name.
  return ok({
    rules: rows.map((row) => mapRule(ctx, row)),
    // M01 US-M01.7: whether the clock may start the timed ones, so a rule that is on and cannot run does not look as if it did.
    timedRules: timedRulesState(ctx),
    // The hour the form of a new rule on a schedule starts with (`automation.new_rule_time`).
    newRuleTime: newRuleTime(ctx),
    catalogue: {
      events: AUTOMATION_EVENTS.map((e) => ({
        event: e.event,
        entityKind: e.entityKind ?? null,
        emittedBy: e.emittedBy.length > 0 ? e.emittedBy : null,
        schedule: isScheduleEvent(e.event),
      })),
      // The denylist is applied to the CATALOGUE too, not only to the save. A picker that offers an
      // action the engine refuses at save time is the drift this whole read exists to avoid.
      actions: registeredWriteActions().filter((tool) => !isNotAutomatable(tool)),
      ops: [...CONDITION_OPS],
    },
  });
}
