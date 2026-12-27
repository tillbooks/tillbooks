/**
 * G01's fire path: the one place an automation ever causes a write.
 *
 * G00 STORES DATA; G01 TAKES ACTIONS, UNATTENDED, ON AN APPEND-ONLY LEDGER. Every structural decision
 * in this file exists because of that sentence, so each one is written down beside the code rather
 * than left to be re-derived by whoever debugs it at 03:00.
 *
 * 1. THERE IS NO SECOND WRITE PATH. An action is invoked through the `ActionInvoker` the caller hands
 *    in, which resolves a name out of `ACTIONS` and calls the SAME `action.run` the MCP stdio server
 *    and the REST twins call. Nothing in this module imports a ledger verb, and nothing in it can
 *    reach one: the P3 guarantee is structural rather than a test. The tenant check, the boundary type
 *    check, the A24 capability gate and the throw guard therefore all apply to a fired action exactly
 *    as they apply to a human's call, because they are literally the same code.
 *
 * 2. A FIRING RUNS AS THE RULE'S AUTHOR AND THERE IS NO AUTOMATION IDENTITY. `invoke` takes the actor
 *    as an argument and `evaluateAndFire` always passes `rule.created_by`. The capability is resolved
 *    LIVE at that moment through the shared dispatch, never cached at save time, so a revoked or
 *    demoted author's rules begin failing `permission_denied` on their next fire with no further
 *    mechanism and nothing to remember to invalidate. D13 asks whether automation needs a third actor
 *    beside `studio` and `agent`: it must not have one. An `automation` actor would need capabilities
 *    of its own and `capabilityFor` would have to grant them, which is a hole straight through the
 *    permission system 74 specs depend on. Automation is not an identity, it is a REASON a known
 *    identity acted, and a reason belongs in the run log, which is where it is.
 *
 * 3. IDEMPOTENCY IS A ROW CONSTRAINT, NOT A CODE PATH. The run row is claimed by an INSERT that the
 *    `automation_run_once` UNIQUE index refuses on a redelivery, before any action is invoked. If
 *    every line below were wrong, a replayed event still could not fire twice. The derived
 *    `idempotencyKey` handed to the target verb is a SECOND, independent layer.
 *
 * 4. THE ENGINE IS AT-MOST-ONCE, DELIBERATELY. The row is claimed as `running` before the invocation
 *    and settled exactly once after it. A process that dies in between leaves a `running` row that
 *    never re-fires and that a human can see. On this ledger a missed follow-up is visible and
 *    repairable by hand; a double post is a correction entry in the books.
 *
 * 5. A DISPATCH FAILURE NEVER CHANGES THE EMITTING VERB'S RESULT. `dispatchAutomationEvent` returns
 *    void and swallows its own errors into run rows. An automation defect must not be able to turn a
 *    good post into a failed one.
 *
 * 6. LOOPS ARE REFUSED, DETECTED AND BOUNDED, AND EVERY SUPPRESSION IS LOGGED. See `CascadeFrame`
 *    below. A silent loop guard is a loop guard nobody can debug.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { automationEventDef, eventsEmittedBy, readPath } from './events.js';
import type { AutomationEventDef } from './events.js';
import { conditionExcludesKind, conditionHolds, emptyPlaces, resolveTemplate } from './condition.js';
import { isNotAutomatable, notAutomatableInput } from './denylist.js';
import { isContactErased } from '../sales/erasure.js';
import { isFromBeforeFileRule, judgeEventForRule, neverRefusedBy, refusedNeedsJson, runUnreadableBy, runWithheldCapability, sinkRefusedBy, SINK_REFUSED, withFileRuleMark, withReads } from './disclosure.js';
import { SUPPRESSED_SAME, sameRuleKeyOf, workKeyOf } from './sameRule.js';
import { dueAfter, storedWhen } from './when.js';
import { capabilityPort } from '../access/capability.js';
// The one Selbstbindungs-Riegel (M4): an access change made inside a firing or a retry is refused `person_only`.
import { withinAutomationFire } from '../access/accessWrite.js';
// G24 K1 (ruling R27): a firing's configuration writes are ledgered with the rule as their origin, as one act.
import { withConfigChangeSet } from '../customization/package/ledger.js';
import { ruleOrigin, withOrigin } from '../origin.js';
import { getSetting } from '../settings/settings.js';
import type { DispatchOrigin } from '../origin.js';

/**
 * The run statuses (§H-ENUM). `running` is the claim, `waiting` a claim whose day has not come (US-G01.6); the others are
 * terminal. `cancelled`: the rule was rewritten, switched off or archived before that day.
 */
export const RUN_STATUSES: readonly string[] = [
  'waiting',
  'cancelled',
  'running',
  'ok',
  'failed',
  'skipped_condition',
  'suppressed_loop',
  'suppressed_depth',
  'suppressed_same',
];

/**
 * How a fired action reaches the shared dispatch, without this module importing it.
 *
 * `asActor` is not optional and has no default on purpose. A default would be a system identity by
 * another name, and the one thing point 2 above forbids is exactly that.
 */
export type ActionInvoker = (
  tool: string,
  input: Record<string, unknown>,
  asActor: string,
  /**
   * Optional (critic r2 R2-2, one clock read per act): a composite that already read its instant runs the inner verb
   * on that instant, so the composite and the verb it delegates to decide their days from one read.
   */
  at?: string,
  /**
   * G24 K6b (US-G24.46): the origin the inner verb runs under. A rule's firing names its `rule` origin and a
   * Vorschlag's replay its `release` origin; absent, the inner verb keeps the origin of whoever called the composite.
   */
  origin?: DispatchOrigin,
) => Result;

export interface AutomationEvent {
  readonly event: string;
  readonly entityKind?: string | undefined;
  readonly entityId: string;
  /** What a condition and a template read: `{ input, result }` for a verb event. */
  readonly payload: Record<string, unknown>;
  /** The OCCURRENCE key. Two deliveries of one occurrence share it; two occurrences never do. */
  readonly eventRef: string;
  /** The day and hour a cadence serves with it, by name; only `scheduleSource` says it, the rule keeps it (`last_served`). */
  readonly serves?: string;
  /**
   * The verb whose success emitted this occurrence, so the payload (its input and answer) can be judged as that
   * verb's record (A24 US-A24.15, `disclosure.ts`). Required (critic v2-r2 F1: a status change carried the verb's
   * payload without it and passed unjudged): every producer names its verb, and only an engine-built payload (a
   * schedule, a due task, a budget alert, a warranty date) says `''`.
   */
  readonly emittedBy: string;
}

export interface RuleRow {
  id: string;
  name: string;
  trigger_event: string;
  condition: string;
  action_tool: string;
  action_input: string;
  created_by: string;
  /** Who wrote the inputs as they stand (`sameRule.ts`); null on a rule from before the column. */
  written_by?: string | null;
  /** When it runs beside its trigger (`when.ts`). */
  trigger_at?: string | null;
  /** The day and hour this firing serves (`AutomationEvent.serves`): every claim of it keeps the name with the run. */
  serves?: string | undefined;
}

/**
 * Beyond this many nested firings a cascade stops, whatever it is doing.
 *
 * Three, and the number is a judgement rather than a measurement: two is a rule reacting to a rule,
 * which is a legitimate and useful shape (post -> issue -> notify), and three leaves one step of
 * headroom over the deepest chain anyone has articulated a use for. A cascade that genuinely needs
 * four steps is a cascade whose author should be told, which is what `suppressed_depth` does.
 */
export const MAX_CASCADE_DEPTH = 3;

/**
 * The loop guard's state, module-scoped for the duration of ONE top-level dispatch.
 *
 * A MODULE-SCOPED FRAME IS SAFE HERE AND IS NOT A RACE, because the whole engine is synchronous:
 * `better-sqlite3` is a synchronous driver, every verb returns a value rather than a promise, and a
 * cascade therefore runs to completion before any other call can be dispatched. The alternative
 * (threading a frame through `ActionInvoker`, through `action.run`, through every verb signature, and
 * back out into the next dispatch) would put a G01 parameter on seventy-six verbs that have nothing
 * to do with automation. If the engine ever becomes asynchronous this is the first thing that must
 * move, and that is said here so it is found.
 */
interface CascadeFrame {
  depth: number;
  /** Rule ids, and the keys of what they do (`sameRuleKeyOf`). */
  fired: Set<string>;
}

let frame: CascadeFrame | undefined;

/**
 * THE OCCURRENCE KEY, and why the entity id alone was not one.
 *
 * `event_ref` is supposed to key the OCCURRENCE, not the delivery: two deliveries of one write share
 * it, two occurrences never do. The entity id delivers the first half and, for three registry rows,
 * silently broke the second. `period.closed`, `period.reopened` and `vat.period_filed` all key on
 * `input.period`, which is `2026-03` every time that month is closed. Measured on 29.07.2026: a rule
 * on `period.closed` fired on the first close of 2026-03, and after a legitimate reopen the SECOND
 * real close produced no firing, no run row and no trace at all. A month-end automation stops working
 * after the first correction and nothing says so.
 *
 * THE DISCRIMINATOR IS THE EMITTING WRITE'S OWN IDEMPOTENCY KEY, which is exactly the thing that
 * already distinguishes a redelivery from a new call everywhere else in this engine. Two deliveries
 * of one write carry the same key (that is what makes them one write, and the second one is answered
 * from `rememberIdempotent`'s memo, which still reaches this dispatch because it returns ok), so they
 * still collapse onto one `event_ref`: the guard `events.ts` reasons about for `invoice.issued` is
 * preserved exactly, and preserving it is why the key is appended rather than substituted. Two
 * genuine closes of the same month carry different keys, so they are two occurrences, which they are.
 *
 * ALL THREE REPEATABLE EVENTS REQUIRE THE KEY, verified against the live registry rather than assumed:
 * `close_month`, `reopen_month` and `vat_mark_filed` all carry `idempotencyKey` in `required`. The
 * events whose key is optional (`contact.created`, `document.created`, `invoice.issued`,
 * `invoice.sent`) key on a freshly minted id or on an id their own state machine will not admit
 * twice, so they never needed a discriminator and adding one where it exists changes nothing for
 * them: a mint cannot produce the same id under two different keys.
 *
 * NO BRANCH ON AN EVENT NAME, which is the property `events.ts` says the whole design rests on. The
 * rule is uniform: append the caller's key when the caller supplied one.
 */
function occurrenceKey(event: string, rawId: string, input: Record<string, unknown>): string {
  const key = input.idempotencyKey;
  return typeof key === 'string' && key.length > 0
    ? `${event}:${rawId}:${key}`
    : `${event}:${rawId}`;
}

/** The derived key that makes the TARGET verb refuse a double-execute independently of our index. */
const DERIVED_KEY_PREFIX = 'auto:';
const DERIVED_KEY_DIGEST_LENGTH = 16;
/** Exported for `test/api/idempotency-reserved-keys.test.mjs`: its prefix is a reserved one. */
export function derivedIdempotencyKey(ruleId: string, eventRef: string): string {
  const digest = createHash('sha256').update(`${ruleId}::${eventRef}`).digest('hex');
  return `${DERIVED_KEY_PREFIX}${ruleId}:${digest.slice(0, DERIVED_KEY_DIGEST_LENGTH)}`;
}

/**
 * The rule id a derived idempotency key names, or undefined for any other key. The reader of the
 * shape `derivedIdempotencyKey` writes, kept beside it so the two cannot drift: G22's
 * `checklist_start` records the rule as the run's creator (spec §10.8) when the workspace carries it.
 * A rule id may itself contain colons (`builtin:checklist_autostart:month_close`), so the digest is
 * cut off the END, never split off the first colon.
 */
export function automationRuleIdOfKey(key: string): string | undefined {
  if (!key.startsWith(DERIVED_KEY_PREFIX)) return undefined;
  const body = key.slice(DERIVED_KEY_PREFIX.length);
  const cut = body.length - DERIVED_KEY_DIGEST_LENGTH - 1;
  if (cut <= 0 || body[cut] !== ':' || !/^[0-9a-f]+$/.test(body.slice(cut + 1))) return undefined;
  return body.slice(0, cut);
}

/** The enabled rules on one event (exported for `document.status_changed`, K6: `customization/process/statusEvents.ts`). */
export function enabledRulesFor(ctx: WorkspaceContext, event: string): RuleRow[] {
  return ctx.store.db
    .prepare(
      `SELECT id, name, trigger_event, condition, action_tool, action_input, created_by, written_by, trigger_at
         FROM automation_rule
        WHERE workspace_id = ? AND trigger_event = ? AND enabled = 1 AND archived = 0
        ORDER BY created_at`,
    )
    .all(ctx.workspaceId, event) as RuleRow[];
}

/** The claim's answer when the same rule already did this work (`sameRule.ts`). */
const SAME_WORK = Symbol('same work');

/** The stored needs of a run whose input copied nothing from its event (a suppression, a refusal, an empty input). */
const NO_EVENT_COPY = JSON.stringify({ v: 1, needs: [], reads: [] });

/**
 * Claim the run row, or report that this occurrence is already accounted for.
 *
 * The UNIQUE index is what decides, not a SELECT: D12 puts a second process on the same database
 * file, so a check-then-insert would have a window between the two. Catching the constraint is the
 * only formulation with no window at all.
 */
function claimRun(
  ctx: WorkspaceContext,
  rule: RuleRow,
  eventRef: string,
  actionInput: Record<string, unknown>,
  /** A24 US-A24.15: what a reader needs for what `actionInput` copied from the event (`disclosure.ts`). */
  needsJson: string = NO_EVENT_COPY,
  /** The work this run does (`sameRule.ts`), which only one run that acts may hold. Null: not compared. */
  workKey: string | null = null,
  /** When the run is due, if it waits (US-G01.6). */
  waits: { readonly dueAt: string; readonly ruleKey: string | null } | null = null,
  /** The places of the template the event did not carry (`emptyPlaces`): only the paths, never a value. */
  empty: readonly string[] = [],
): string | undefined | typeof SAME_WORK {
  const runId = ctx.ids.next('arun');
  try {
    // Each run-log write is its own `store.tx` (M3, critic R1 F6): still one commit per step, so the
    // claim is durable before the invocation, and the generation guard reads the marker around it.
    ctx.store.tx(() => {
      // With the claim, not after the act: a program that stops in between must not serve the same week again next day.
      if (rule.serves !== undefined) ctx.store.db.prepare('UPDATE automation_rule SET last_served = ? WHERE workspace_id = ? AND id = ?').run(rule.serves, ctx.workspaceId, rule.id);
      ctx.store.db
      .prepare(
        `INSERT INTO automation_run
           (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, needs_json, work_key, due_at, cascade_json, empty_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        ctx.workspaceId,
        rule.id,
        rule.trigger_event,
        eventRef,
        waits === null ? 'running' : 'waiting',
        rule.action_tool,
        JSON.stringify(actionInput),
        rule.created_by,
        ctx.clock.now(),
        withFileRuleMark(needsJson),
        workKey,
        waits?.dueAt ?? null,
        waits === null ? null : JSON.stringify({ depth: (frame?.depth ?? 0) + 1, fired: [...(frame?.fired ?? []), rule.id, ...(waits.ruleKey === null ? [] : [waits.ruleKey])] }),
        empty.length === 0 ? null : JSON.stringify(empty),
      );
    });
    return runId;
  } catch (e) {
    // ONLY a unique-constraint violation is a no-op. Swallowing every error here would turn a real
    // schema fault into "no automation ever runs", silently, which is the worst possible failure mode
    // for a subsystem nobody is watching. Anything else is rethrown and lands in the shared dispatch's
    // throw guard, where it becomes a diagnostics entry.
    //
    // AND A REFUSED CLAIM IS NO LONGER SILENT. The refusal is correct and stays correct: this
    // occurrence already has a row and must not get a second one. What it must not do is vanish. The
    // existing row's redelivery counter is bumped, so "delivered again, already accounted for" is a
    // durable fact an operator can read instead of an absence they would have to infer.
    if (isUniqueViolation(e)) {
      // No row of its own for this occurrence: then the same rule holds the work (`automation_run_one_work`).
      return noteRedelivery(ctx, rule, eventRef) || workKey === null ? undefined : SAME_WORK;
    }
    throw e;
  }
}

/**
 * Record that an accounted-for occurrence was delivered again.
 *
 * Scoped by the UNIQUE index's own three columns, so it can only ever touch the row that refused the
 * claim, and §H-TENANT is the first of them. It deliberately does not touch `status`, `finished_at`
 * or any other fact: a redelivery changes nothing about what happened, only how many times we were
 * told about it.
 */
function noteRedelivery(ctx: WorkspaceContext, rule: RuleRow, eventRef: string): boolean {
  return ctx.store.tx(() => ctx.store.db
    .prepare(
      `UPDATE automation_run
          SET redeliveries = redeliveries + 1
        WHERE workspace_id = ? AND rule_id = ? AND event_ref = ?`,
    )
    .run(ctx.workspaceId, rule.id, eventRef)).changes > 0;
}

/** `automation_run_once` refused the claim: this occurrence already has a row. */
function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT');
}

/** Settle a claimed row exactly once. The WHERE clause is what makes "exactly once" true. */
function settleRun(
  ctx: WorkspaceContext,
  runId: string,
  status: string,
  errorCode: string | undefined,
  /** The right that was missing, on a run that is refused after it was claimed with its input. */
  missingRight: string | null = null,
): boolean {
  return ctx.store.tx(() => ctx.store.db
    .prepare(
      `UPDATE automation_run
          SET status = ?, error_code = ?, finished_at = ?,
              needs_json = CASE WHEN ? IS NULL OR needs_json IS NULL OR NOT json_valid(needs_json) THEN needs_json ELSE json_set(needs_json, '$.sinkNeeds', ?) END
        WHERE id = ? AND status = 'running'`,
    )
    .run(status, errorCode ?? null, ctx.clock.now(), missingRight, missingRight, runId)).changes === 1;
}

/**
 * Write a run row for a firing that never started: a suppression or a false condition.
 *
 * These claim and settle in one statement because there is no invocation in between for a crash to
 * land in, and because a suppression that failed to record itself is the exact failure mode point 6
 * exists to prevent.
 */
/** What a run does when a place of its template is empty: `send` (as before the setting) or `fail`. */
export const EMPTY_PLACEHOLDER_SETTING = 'automation.empty_placeholder';
/** The error of a run that sent nothing because a place was empty and the setting says `fail`. */
export const PLACEHOLDER_EMPTY = 'placeholder_empty';

/** Did a stored run find a place empty when it was made? An unreadable cell counts as none. */
function foundEmpty(json: string | null | undefined): boolean {
  if (typeof json !== 'string') return false;
  try {
    const list = JSON.parse(json) as unknown;
    return Array.isArray(list) && list.length > 0;
  } catch {
    return false;
  }
}

function recordWithoutFiring(
  ctx: WorkspaceContext,
  rule: RuleRow,
  eventRef: string,
  status: string,
): void {
  const runId = claimRun(ctx, rule, eventRef, {});
  if (typeof runId === 'string') settleRun(ctx, runId, status, undefined);
}

/**
 * What one evaluation did, so a caller can tell the four apart instead of inferring from silence.
 *
 * `already_accounted` is the one that was invisible: the claim was refused by the UNIQUE index
 * because this occurrence already has a row. It is a correct outcome and a completely different fact
 * from "the condition was false" or "it fired", and until now all three returned the same nothing.
 */
export type FireOutcome = 'fired' | 'waiting' | 'already_accounted' | 'skipped' | 'suppressed' | 'refused';

/**
 * Evaluate ONE rule against ONE occurrence and, if it holds, fire it.
 *
 * Exported for the tick, which drives the same path from a cadence rather than from a verb, so there
 * is exactly one implementation of "what happens when a rule matches".
 */
export function evaluateAndFire(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  asStored: RuleRow,
  ev: AutomationEvent,
): FireOutcome {
  const rule: RuleRow = { ...asStored, serves: ev.serves };
  // A cascade meets the same rule under another id as well: it stops there as it does at the rule itself.
  const ruleKey = sameRuleKeyOf(ctx, rule);
  if (frame !== undefined && (frame.fired.has(rule.id) || (ruleKey !== null && frame.fired.has(ruleKey)))) {
    recordWithoutFiring(ctx, rule, ev.eventRef, 'suppressed_loop');
    return 'suppressed';
  }
  if (frame !== undefined && frame.depth >= MAX_CASCADE_DEPTH) {
    recordWithoutFiring(ctx, rule, ev.eventRef, 'suppressed_depth');
    return 'suppressed';
  }

  // THE DENYLIST, AT FIRE TIME, and this line is F5-C1's whole repair. The save path has checked
  // `isNotAutomatable` since C00, but a STORED row predating a denylist entry carries whatever
  // `action_tool` was legal the day it was saved, and the critic fired `close_year`, `set_role`,
  // `unlock_period` and `create_workspace` from exactly such rows, all `status ok`. Migration
  // generation 6 disables those rules on the next open; this check is the layer that holds even for
  // a row that arrives by any other road (a restored backup, a hand-edited file, a denylist entry
  // added between open and fire). Recorded in the Verlauf as a FAILED run carrying the same stable
  // code the save-time refusal uses, never silently skipped: a rule that stopped firing must say
  // why where the operator looks.
  if (isNotAutomatable(rule.action_tool)) {
    const runId = claimRun(ctx, rule, ev.eventRef, {});
    if (typeof runId === 'string') settleRun(ctx, runId, 'failed', 'action_not_automatable');
    return 'refused';
  }

  let condition: unknown = null;
  try {
    condition = JSON.parse(rule.condition) as unknown;
  } catch {
    // A stored condition that will not parse cannot be answered, and an unanswerable condition fails
    // CLOSED (see `conditionHolds`). Recorded rather than skipped so it is visible in the Verlauf.
    recordWithoutFiring(ctx, rule, ev.eventRef, 'skipped_condition');
    return 'skipped';
  }

  let template: Record<string, unknown> = {};
  let templateReadable = true;
  try {
    template = JSON.parse(rule.action_input) as Record<string, unknown>;
  } catch {
    templateReadable = false;
  }

  if (conditionExcludesKind(condition, ev.payload)) {
    recordWithoutFiring(ctx, rule, ev.eventRef, 'skipped_condition');
    return 'skipped';
  }

  // THE EVENT IS ANOTHER VERB'S RECORD (A24 US-A24.15, critic v2-r1 F1; `disclosure.ts`). A condition field and a
  // template placeholder read the emitting verb's input and answer, so the payload is judged by the one personnel
  // decider as the rule's author, whose rights this run executes under. A rule that READS a path its author may not
  // read does not run, and says so in the Verlauf. Judged BEFORE the condition is answered: a skip on a withheld
  // field would tell the author one bit of it. The rest of the event asks the right to read its record (US-G01.8,
  // `eventReads.ts`), in the same judgement. What the template did read is stored with the run for its readers.
  const judged = judgeEventForRule(ctx, rule.created_by, ev, condition, templateReadable ? template : {});
  if (judged.withheldBy !== null) {
    // The run names the right, so the rule can say which one its author lacks (US-G01.7, US-G01.8).
    const withheldRun = claimRun(ctx, rule, ev.eventRef, {}, refusedNeedsJson(judged.needsJson, judged.withheldBy));
    if (typeof withheldRun !== 'string') return 'already_accounted';
    settleRun(ctx, withheldRun, 'failed', 'template_withheld');
    return 'refused';
  }

  // `automation.personnel_flow = never` (D321): a rule that reads such a field at all does not run, whatever its
  // condition would answer and whatever its action is.
  const never = neverRefusedBy(ctx, rule.trigger_event, judged);
  if (never !== undefined) {
    const refusedRun = claimRun(ctx, rule, ev.eventRef, {}, refusedNeedsJson(judged.needsJson, never));
    if (typeof refusedRun !== 'string') return 'already_accounted';
    settleRun(ctx, refusedRun, 'failed', SINK_REFUSED);
    return 'refused';
  }

  if (!conditionHolds(ctx, condition, ev.payload, { kind: ev.entityKind, id: ev.entityId })) {
    recordWithoutFiring(ctx, rule, ev.eventRef, 'skipped_condition');
    return 'skipped';
  }

  if (!templateReadable) {
    recordWithoutFiring(ctx, rule, ev.eventRef, 'skipped_condition');
    return 'skipped';
  }

  const resolved = resolveTemplate(template, ev.payload);
  // The tenant is never templatable: a rule may not aim an action at another workspace. This is the
  // §H-TENANT half of the fire path and it is an overwrite rather than a validation on purpose, so
  // there is no input a rule author could write that would even be considered.
  resolved.workspaceId = ctx.workspaceId;
  resolved.idempotencyKey = derivedIdempotencyKey(rule.id, ev.eventRef);

  // THE SINK RULE (A24 US-A24.15, D321; `disclosure.ts` "THE SINK, NOT THE RECIPIENT"). What the template copied
  // from the event may flow only into an action that itself requires the rights that data needs, judged on the
  // resolved input the verb would receive. Not a question about the author (answered above) or about a recipient:
  // a notification, a task, a mail or a comment carries no personnel text for anyone. Nothing is invoked and the
  // refused row stores no input (the copy is not kept where the run log's readers are); it names the right.
  const sinkMissing = sinkRefusedBy(ctx, rule.action_tool, resolved, rule.trigger_event, judged.needsJson);
  if (sinkMissing !== undefined) {
    const refusedRun = claimRun(ctx, rule, ev.eventRef, {}, refusedNeedsJson(judged.needsJson, sinkMissing));
    if (typeof refusedRun !== 'string') return 'already_accounted';
    settleRun(ctx, refusedRun, 'failed', SINK_REFUSED);
    return 'refused';
  }

  // After the sink rule, because this refusal keeps the resolved input on the run.
  // THE INPUT DENYLIST, AT FIRE TIME, ON THE RESOLVED INPUT (critic R3 on cl-periods). The save path
  // checks `notAutomatableInput` on the TEMPLATE, so `templateId: "year_close{{x}}"` passed it and then
  // resolved to the denied value here; a stored row from before an entry, or a restored backup, would
  // pass it too. This is the check that reads what the verb would actually receive. A violating rule
  // fires nothing: the run is recorded FAILED with the save-time code, so the Verlauf says why.
  if (notAutomatableInput(rule.action_tool, resolved) !== undefined) {
    const deniedRun = claimRun(ctx, rule, ev.eventRef, resolved, withReads(judged.needsJson, judged.reads));
    if (typeof deniedRun !== 'string') return 'already_accounted';
    settleRun(ctx, deniedRun, 'failed', 'template_not_automatable');
    return 'refused';
  }

  // A place the event does not carry is sent as nothing. The run names it; `automation.empty_placeholder` = `fail`
  // sends nothing instead (the default `send` is what a rule did before the setting).
  const empty = emptyPlaces(template, ev.payload);
  if (empty.length > 0 && getSetting<string>(ctx, EMPTY_PLACEHOLDER_SETTING) === 'fail') {
    const emptyRun = claimRun(ctx, rule, ev.eventRef, resolved, withReads(judged.needsJson, judged.reads), null, null, empty);
    if (typeof emptyRun !== 'string') return 'already_accounted';
    settleRun(ctx, emptyRun, 'failed', PLACEHOLDER_EMPTY);
    return 'refused';
  }

  const when = storedWhen(rule.trigger_at);
  if (when === 'unreadable') {
    const unreadable = claimRun(ctx, rule, ev.eventRef, {});
    if (typeof unreadable !== 'string') return 'already_accounted';
    settleRun(ctx, unreadable, 'failed', 'unreadable_rule_time');
    return 'refused';
  }

  // The same rule, saved twice, does its work once per occasion (`automation.same_rule`): the claim carries the work's key.
  // US-G01.6: an event that waits is judged and answered now, and acts on its day (`runWaiting`), judged again then.
  const dueAt = dueAfter(ctx, when, ctx.clock.now());
  const runId = claimRun(ctx, rule, ev.eventRef, resolved, withReads(judged.needsJson, judged.reads), workKeyOf(ruleKey, ev, when !== null), dueAt === null ? null : { dueAt, ruleKey }, empty);
  if (runId === SAME_WORK) {
    recordWithoutFiring(ctx, rule, ev.eventRef, SUPPRESSED_SAME);
    return 'suppressed';
  }
  // Already fired for this occurrence. The index said so, and `claimRun` has recorded the
  // redelivery on the row that refused the claim, so the caller can report it rather than say nothing.
  if (runId === undefined) return 'already_accounted';
  if (dueAt !== null) return 'waiting';

  const outer = frame;
  frame = { depth: (outer?.depth ?? 0) + 1, fired: new Set(outer?.fired ?? []) };
  frame.fired.add(rule.id);
  if (ruleKey !== null) frame.fired.add(ruleKey);
  let result: Result;
  try {
    result = withinAutomationFire('automation_rule', () =>
      withConfigChangeSet(ctx, { source: 'automation', sourceRef: rule.id, firing: 'event' }, () =>
        withOrigin(ruleOrigin(rule.id, 'event'), (origin) => invoke(rule.action_tool, resolved, rule.created_by, undefined, origin))).result,
    );
  } catch (e) {
    result = { ok: false, error: 'unexpected_error', message: e instanceof Error ? e.message : String(e) };
  } finally {
    frame = outer;
  }

  settleRun(ctx, runId, result.ok ? 'ok' : 'failed', result.ok ? undefined : result.error);
  return 'fired';
}

/**
 * THE BUILD-ONCE HOOK, called from the shared action dispatch after a write verb returns ok.
 *
 * It is not an MCP tool and must never become one: a caller that could emit an arbitrary event could
 * fire any rule in the workspace under its author's capabilities without performing the act the rule
 * is supposed to react to. The only legitimate emitter is the verb that really did the thing.
 */
export function dispatchAutomationEvent(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  actionName: string,
  input: Record<string, unknown>,
  result: Record<string, unknown>,
): void {
  // K0 fix-rule-cancel (`cancelPostedFire.ts`): a verb that answered with a Vorschlag (`drafted: true`) did not do
  // the act, so it emits nothing: `vendor_bill.voided` for a void that only waits for a person's release would fire
  // every rule on a bill that is still posted. The person's release is the act, and emits when it runs.
  if (result.drafted === true) return;
  const defs = eventsEmittedBy(actionName);
  if (defs.length === 0) return;

  const whole = { input, result };
  for (const def of defs) {
    const rules = enabledRulesFor(ctx, def.event);
    if (rules.length === 0) continue;
    const list = def.eachOf === undefined ? undefined : readPath(whole, def.eachOf);
    const payloads = def.eachOf === undefined ? [whole] : (Array.isArray(list) ? list : []).map((one: Record<string, unknown>) => ({ input: { ...input, ...one }, result: one }));
    for (const payload of payloads) dispatchOne(ctx, invoke, def, rules, payload, actionName);
  }
}

/** One occurrence of one event, offered to every enabled rule on it. */
function dispatchOne(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  def: AutomationEventDef,
  rules: ReturnType<typeof enabledRulesFor>,
  payload: { input: Record<string, unknown>; result: Record<string, unknown> },
  emittedBy: string,
): void {
  const { input } = payload;
  const rawId = readPath(payload, def.entityIdPath);
  // An occurrence with no resolvable entity id has no stable key, and a fabricated one would
  // collapse every occurrence of the event onto a single `event_ref` so the rule fired exactly
  // once, ever. Skipping is the honest answer and the registry row is what is wrong.
  if (typeof rawId !== 'string' || rawId.length === 0) return;
  const ev: AutomationEvent = {
    event: def.event,
    entityKind: def.entityKind,
    entityId: rawId,
    payload,
    emittedBy,
    // D239: an event may name its occurrence by several paths (events.ts `occurrenceIdPaths`).
    eventRef: occurrenceKey(
      def.event,
      def.occurrenceIdPaths === undefined ? rawId : def.occurrenceIdPaths.map((p) => String(readPath(payload, p) ?? '')).join(':'),
      input,
    ),
  };
  for (const rule of rules) evaluateAndFire(ctx, invoke, rule, ev);
}

/**
 * THE REPAIR PATH FOR A STUCK `running` ROW, and why at-most-once needed one to be finished.
 *
 * The claim-then-settle design is right and is untouched: the row is claimed before the invocation,
 * so a process that dies in between leaves a `running` row that never re-fires, and on an append-only
 * ledger a missed follow-up is better than a double post. What was missing is the other half of that
 * sentence. The design called such a row "visible and repairable by hand", and the critic enumerated
 * all ten G01 verbs and found no retry and no clear: the UNIQUE index permanently forbids re-claiming
 * that occurrence, so "by hand" meant editing the SQLite file. A safety property whose recovery path
 * is a hex editor is a safety property that will be worked around in production.
 *
 * A RETRY IS SAFE, AND IT IS THE DERIVED KEY THAT MAKES IT SO, which is the second layer point 3
 * above describes doing exactly the job it exists for. The retry re-sends the SAME stored input,
 * including `idempotencyKey: auto:<ruleId>:<hash(ruleId::eventRef)>`, which is deterministic. If the
 * lost invocation had in fact committed, the target verb answers from its own idempotency memo and
 * nothing happens twice. The verbs that carry no key are the 29 the conformance contract exempts
 * because they are ABSOLUTE state-setting writes, so a replay re-asserts the state it already
 * asserted. There is no third category, so there is no case where a retry can double-count.
 *
 * IT REUSES THE ROW RATHER THAN CLAIMING A NEW ONE, because the UNIQUE index would refuse a new one
 * and refusing is correct: this is the same occurrence, being finished, not a second one. The settle
 * still runs `WHERE status = 'running'`, so two concurrent retries cannot both settle it.
 *
 * IT RUNS AS THE ACTOR ON THE ROW, which is the rule's author restated on the row so the log stands
 * alone. That keeps the live-capability property exactly as it is for a normal firing: an author
 * demoted since the crash is refused now, and the retry records `permission_denied` like any other
 * firing. It also means a retry works after the rule has been archived, which is right, because the
 * occurrence happened while the rule was live and this only finishes it.
 *
 * WHO MAY USE IT: `manage_automations` (see `actionCapabilities.ts`). Deliberately not the tick's
 * question and not a read. A retry CAUSES a write that the engine had already declined to make.
 */
export function retryAutomationRun(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  input: { runId: string; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const row = ctx.store.db
      .prepare(
        `SELECT id, rule_id, status, action_tool, action_input, actor, trigger_event, needs_json, empty_json
           FROM automation_run
          WHERE workspace_id = ? AND id = ?`,
      )
      .get(ctx.workspaceId, input.runId) as
      | { id: string; rule_id: string; status: string; action_tool: string; action_input: string; actor: string; trigger_event: string; needs_json: string | null; empty_json: string | null }
      | undefined;
    if (row === undefined) return err('not_found', { runId: input.runId });
    // ONLY a stuck claim is retryable. A settled row is history, and re-running a firing that already
    // reported `ok` or `failed` would be a second occurrence wearing the first one's id.
    if (row.status !== 'running') {
      return err('run_not_stuck', { runId: input.runId, status: row.status });
    }
    return sendAgain(ctx, invoke, row, 'retry');
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'retry_automation_run', run);
  }
  return run();
}

/** A run whose stored input is sent now: a stuck one a person retries, or a waiting one whose day has come. */
interface StoredClaim {
  id: string;
  rule_id: string;
  status: string;
  action_tool: string;
  action_input: string;
  actor: string;
  trigger_event: string;
  needs_json: string | null;
  empty_json?: string | null;
}

/**
 * Judge a stored run as things stand NOW and send it: the second half of `retryAutomationRun` and of `runWaiting`, one
 * implementation so that neither door asks less than the other. The row is `running` and is settled here, always.
 */
function sendAgain(ctx: WorkspaceContext, invoke: ActionInvoker, row: StoredClaim, firing: 'event' | 'retry'): Result {
  // The retry is the fire path's second door and consults the SAME denylist (F5-C1): a stuck row
  // whose `action_tool` has since been denied must not be re-driven. The row is settled as failed
  // rather than left `running` forever, because a stuck row nobody can finish is the hex-editor
  // problem this verb exists to solve, and the code names the reason where the Verlauf shows it.
  if (isNotAutomatable(row.action_tool)) {
    settleRun(ctx, row.id, 'failed', 'action_not_automatable');
    return err('action_not_automatable', { runId: row.id, tool: row.action_tool });
  }
  // A run from before the file rule may hold a file nobody can recognise: it is never sent again (G01).
  if (isFromBeforeFileRule(row)) {
    settleRun(ctx, row.id, 'failed', 'run_from_before');
    return err('run_from_before', { runId: row.id, tool: row.action_tool });
  }

  let resolved: Record<string, unknown>;
  try {
    resolved = JSON.parse(row.action_input) as Record<string, unknown>;
  } catch {
    // Nothing can be re-sent, so nothing is invented. The row is settled as failed with a code that
    // says which of the two things went wrong, rather than being left stuck for ever.
    settleRun(ctx, row.id, 'failed', 'unreadable_action_input');
    return err('unreadable_action_input', { runId: row.id });
  }
  // §H-TENANT, restated on the way out exactly as `evaluateAndFire` restates it: a stored row may
  // not aim an action at another workspace, whatever it holds.
  resolved.workspaceId = ctx.workspaceId;
  // The input denylist on the stored, resolved input, exactly as `evaluateAndFire` checks it.
  const denied = notAutomatableInput(row.action_tool, resolved);
  if (denied !== undefined) {
    settleRun(ctx, row.id, 'failed', 'template_not_automatable');
    return err('template_not_automatable', { runId: row.id, tool: row.action_tool, field: denied.field, value: denied.value });
  }

  // THE PERSONNEL JUDGEMENT AGAIN, AS THINGS STAND NOW (D321, critic v2-r3 F4). The firing judged the author and
  // the sink when it claimed the row; a retry finishes that firing later, and rights, the flow setting and the
  // verbs' own rules may have moved in between. So before anything is invoked: the stored actor must still be
  // able to read what the run copied (`template_withheld`), and the action must still require the rights that
  // copy needs (`personnel_sink_refused`), both against the needs stored with the row. A row without stored
  // needs of an event that can carry personnel data fails closed. The row is settled, never left stuck.
  // The right to read the event's record is asked with it (US-G01.8): it can be lost between the event and the day.
  const asAuthor = { ...ctx, actor: row.actor, capabilities: capabilityPort(ctx.store, ctx.workspaceId, row.actor) };
  const author = runWithheldCapability(asAuthor, row.trigger_event, row.needs_json) ?? runUnreadableBy(asAuthor, row);
  if (author !== undefined) {
    settleRun(ctx, row.id, 'failed', 'template_withheld', author);
    return err('template_withheld', { runId: row.id, needs: author });
  }
  const sinkMissing = sinkRefusedBy(ctx, row.action_tool, resolved, row.trigger_event, row.needs_json);
  if (sinkMissing !== undefined) {
    settleRun(ctx, row.id, 'failed', SINK_REFUSED, sinkMissing);
    return err(SINK_REFUSED, { runId: row.id, tool: row.action_tool, needs: sinkMissing });
  }

  // The books went on while it waited, or before it was tried again, and the verbs take an erased contact as any other: a
  // step that would act FOR one (its id in an id field, not in a text) does not run, and says so.
  // Unless it was done already and only the row was cut off: then the verb answers from its memo, and the log says what is true.
  const memo = typeof resolved.idempotencyKey === 'string' ? ctx.store.recallIdempotent<Result>(ctx.workspaceId, resolved.idempotencyKey, row.action_tool) : undefined;
  const done = memo !== undefined;
  // `automation.empty_placeholder`, as the fire path asks it, on the setting as it stands NOW: a run that waited, or
  // hung, with a place it found empty sends nothing once the book says `fail`. Not one that was done already.
  if (!done && foundEmpty(row.empty_json) && getSetting<string>(ctx, EMPTY_PLACEHOLDER_SETTING) === 'fail') {
    settleRun(ctx, row.id, 'failed', PLACEHOLDER_EMPTY);
    return err(PLACEHOLDER_EMPTY, { runId: row.id, tool: row.action_tool });
  }
  const named = erasedContactIn(ctx, resolved);
  const erased = done ? null : named;
  if (erased !== null) {
    settleRun(ctx, row.id, 'failed', CONTACT_ERASED);
    return err(CONTACT_ERASED, { runId: row.id, tool: row.action_tool, field: erased });
  }

  let result: Result;
  try {
    // Done, and its contact erased since: the door refuses every call that names one (C00 US-C00.6) before the verb
    // could answer from its memo, so the memo is read here. Nothing is sent, and the log says what was done.
    result = memo !== undefined && named !== null ? memo : withinAutomationFire(firing === 'retry' ? 'retry' : 'automation_rule', () =>
      withConfigChangeSet(ctx, { source: 'automation', sourceRef: row.rule_id, firing }, () =>
        withOrigin(firing === 'retry' ? ruleOrigin(row.rule_id, 'retry', row.id) : ruleOrigin(row.rule_id, 'event'), (origin) => invoke(row.action_tool, resolved, row.actor, undefined, origin))).result,
    );
  } catch (e) {
    result = { ok: false, error: 'unexpected_error', message: e instanceof Error ? e.message : String(e) };
  }
  const settled = settleRun(ctx, row.id, result.ok ? 'ok' : 'failed', result.ok ? undefined : result.error);
  // K6B-R4-L2: another retry settled this run while ours was under way, and ours was refused for that: the run's
  // result is the one on its row, so a caller is never told `failed` for a booking that stands. An own `ok` is true
  // as it is (the write is in the book under the run's key), whatever the row says.
  if (!settled && !result.ok) {
    const now = ctx.store.db
      .prepare('SELECT status, error_code FROM automation_run WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, row.id) as { status: string; error_code: string | null };
    return ok({ runId: row.id, status: now.status, errorCode: now.error_code, draftedActionId: null });
  }
  // K0 fix-rule-cancel: a retry whose verb drafted a Vorschlag (`automation.cancel_posted` = propose) names it.
  const draftedActionId = result.ok && result.drafted === true && typeof result.actionId === 'string' ? result.actionId : null;
  return ok({ runId: row.id, status: result.ok ? 'ok' : 'failed', errorCode: result.ok ? null : result.error, draftedActionId });
}

const CONTACT_ERASED = 'contact_erased';

/** The first id field of an input that holds the id of an erased contact, or of one merged into it. */
function erasedContactIn(ctx: WorkspaceContext, value: unknown, field = ''): string | null {
  if (typeof value === 'string') return /id$/i.test(field) && isContactErased(ctx, value) ? field : null;
  if (typeof value !== 'object' || value === null) return null;
  for (const [key, inner] of Object.entries(value)) {
    const found = erasedContactIn(ctx, inner, Array.isArray(value) ? field.replace(/s$/i, '') : key);
    if (found !== null) return found;
  }
  return null;
}

/** An erasure ends the waits that began with the contact itself; the events of the books go on (their texts are swept). */
export function cancelWaitingOnContact(ctx: WorkspaceContext, identity: readonly string[]): number {
  const cancel = ctx.store.db.prepare(
    `UPDATE automation_run SET status = 'cancelled', error_code = '${CONTACT_ERASED}', finished_at = @now
      WHERE workspace_id = @ws AND status = 'waiting' AND (event_ref = trigger_event || ':' || @id OR substr(event_ref, 1, length(trigger_event) + length(@id) + 2) = trigger_event || ':' || @id || ':')`,
  );
  return identity.reduce((n, id) => n + cancel.run({ now: ctx.clock.now(), ws: ctx.workspaceId, id }).changes, 0);
}

/** Before a run is due nobody else holds its work, so two waiting runs of the same rule meet here (`automation_run_one_work`). */
function startWaiting(ctx: WorkspaceContext, runId: string): 'started' | 'taken' | 'same' {
  try {
    const { changes } = ctx.store.tx(() => ctx.store.db
      .prepare("UPDATE automation_run SET status = 'running', started_at = ? WHERE workspace_id = ? AND id = ? AND status = 'waiting'")
      .run(ctx.clock.now(), ctx.workspaceId, runId));
    return changes === 1 ? 'started' : 'taken';
  } catch (e) {
    if (isUniqueViolation(e)) return 'same';
    throw e;
  }
}

/** Settle runs that wait and will not run: `cancelled`, with the reason where the Verlauf shows one. Returns how many. */
export function cancelWaiting(ctx: WorkspaceContext, ruleId: string, reason: 'rule_changed' | 'rule_off'): number {
  return ctx.store.db
    .prepare("UPDATE automation_run SET status = 'cancelled', error_code = ?, finished_at = ? WHERE workspace_id = ? AND rule_id = ? AND status = 'waiting'")
    .run(reason, ctx.clock.now(), ctx.workspaceId, ruleId).changes;
}

/**
 * US-G01.6: act on every run whose day has come, oldest first. What the event said was judged and copied when it happened;
 * whether the rule may still act is asked now: a rule that is off cancels its run, and rights, the sink and the denylist
 * are judged again (`sendAgain`). However late the clock comes, each run acts once.
 */
export function runWaiting(ctx: WorkspaceContext, invoke: ActionInvoker, asOf: string): { fired: number; refused: number; cancelled: number; suppressed: number } {
  const counts = { fired: 0, refused: 0, cancelled: 0, suppressed: 0 };
  const due = ctx.store.db
    .prepare(
      `SELECT x.id, x.rule_id, x.status, x.action_tool, x.action_input, x.actor, x.trigger_event, x.needs_json, x.cascade_json, x.empty_json,
              r.enabled AS on_now, r.archived
         FROM automation_run x JOIN automation_rule r ON r.workspace_id = x.workspace_id AND r.id = x.rule_id
        WHERE x.workspace_id = ? AND x.status = 'waiting' AND x.due_at <= ?
        ORDER BY x.due_at, x.id`,
    )
    .all(ctx.workspaceId, asOf) as (StoredClaim & { cascade_json: string | null; on_now: number; archived: number })[];
  for (const row of due) {
    if (row.on_now !== 1 || row.archived === 1) {
      const gone = ctx.store.tx(() => ctx.store.db
        .prepare("UPDATE automation_run SET status = 'cancelled', error_code = 'rule_off', finished_at = ? WHERE workspace_id = ? AND id = ? AND status = 'waiting'")
        .run(ctx.clock.now(), ctx.workspaceId, row.id));
      counts.cancelled += gone.changes;
      continue;
    }
    const started = startWaiting(ctx, row.id);
    if (started === 'taken') continue;
    if (started === 'same') {
      ctx.store.tx(() => ctx.store.db
        .prepare("UPDATE automation_run SET status = ?, finished_at = ? WHERE workspace_id = ? AND id = ? AND status = 'waiting'")
        .run(SUPPRESSED_SAME, ctx.clock.now(), ctx.workspaceId, row.id));
      counts.suppressed += 1;
      continue;
    }
    // The cascade it was born in, itself included (`claimRun`): a chain of rules does not start afresh by waiting.
    const born = JSON.parse(row.cascade_json ?? '{}') as { depth?: number; fired?: string[] };
    const outer = frame;
    frame = { depth: born.depth ?? 1, fired: new Set(born.fired ?? [row.rule_id]) };
    try {
      if (sendAgain(ctx, invoke, { ...row, status: 'running' }, 'event').ok) counts.fired += 1;
      else counts.refused += 1;
    } finally {
      frame = outer;
    }
  }
  return counts;
}

/**
 * Is this rule's action the very verb that emits its own trigger? The one loop a static check can see.
 *
 * Refusing it at save time is worth doing even though the runtime guard would also catch it: an error
 * in the editor, next to the field, beats a `suppressed_loop` row somebody finds a week later.
 */
export function isSelfTriggering(triggerEvent: string, actionTool: string): boolean {
  const def = automationEventDef(triggerEvent);
  if (def === undefined) return false;
  return (def.emittedBy.length > 0 && def.emittedBy === actionTool) || def.selfTriggers?.includes(actionTool) === true;
}
