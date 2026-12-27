/**
 * G01's run log read models (Pattern P5): what fired, when, why, and what it did.
 *
 * A PERSON MUST BE ABLE TO SEE WHAT AN UNATTENDED SUBSYSTEM DID. That is the whole requirement, and
 * it is why the log records the RESOLVED action input rather than the configured template: the
 * question a human asks is "what was actually sent", and a template plus a payload is a puzzle they
 * would have to solve to answer it.
 *
 * THIS IS NOT A SECOND DIAGNOSTICS MECHANISM. G08 already owns the crash journal in
 * `src/core/support/`, and an unexpected throw inside the fire path is recorded there through the
 * `DiagnosticsPort` the shared dispatch already carries. Two mechanisms, two different facts: the run
 * log says what the automation DID, the diagnostics journal says what BROKE. Collapsing them would
 * either bury a domain record in a crash journal a person has to opt in to, or turn the domain log
 * into a place stack traces live.
 *
 * `error_code` IS THE TARGET VERB'S OWN REJECTION CODE, VERBATIM. A failed run reads
 * `permission_denied` or `period_locked` or `needs_qr_iban`, which is a fact the Studio can translate
 * into the same words that verb's own screen would use. Rewriting it into an automation-flavoured
 * message would lose the one piece of information that tells the operator what to fix.
 */

import type { MissingRight } from './eventReads.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isFromBeforeFileRule, oldRunWithheldBy, refusedRightOf, runUnreadableBy, runWithheldCapability, SINK_REFUSED, withheldCapability } from './disclosure.js';
import { CANCEL_POSTED_DRAFT_ACTOR, CANCEL_POSTED_VERBS } from './cancelPosted.js';

export const MAX_RUN_PAGE = 200;
const DEFAULT_RUN_PAGE = 50;

interface StoredRun {
  id: string;
  rule_id: string;
  trigger_event: string;
  event_ref: string;
  status: string;
  action_tool: string;
  action_input: string;
  error_code: string | null;
  actor: string;
  redeliveries: number;
  started_at: string;
  finished_at: string | null;
  due_at?: string | null;
  empty_json?: string | null;
  needs_json?: string | null;
}

export interface AutomationRunView {
  runId: string;
  ruleId: string;
  ruleName: string | null;
  event: string;
  eventRef: string;
  status: string;
  actionTool: string;
  /** Null when the caller could not have made this call itself. See `withheld` and `disclosure.ts`. */
  actionInput: Record<string, unknown> | null;
  /** The capability that would have been needed to see `actionInput`, or null when nothing was held back. */
  withheld: MissingRight | null;
  /** G01: a run from before the file rule. Its input is shown only to who holds every right, so `withheld` names one of several. */
  fromBefore: boolean;
  errorCode: string | null;
  /**
   * D321: on a run refused `personnel_sink_refused`, the right the rule's action would have to require for the
   * personnel data its template read. US-G01.8: on one refused `template_withheld`, the right the rule's author lacks
   * (null on a run from before it was kept). Null on every other run.
   */
  refusedRight: MissingRight | null;
  /**
   * K0 fix-rule-cancel: the Vorschlag this run drafted instead of reversing a posted document
   * (`automation.cancel_posted` = propose), or null. A person releases it in the inbox (`approve_drafted_action`).
   */
  draftedActionId: string | null;
  actor: string;
  /** How many times this occurrence was delivered again after it was already accounted for. */
  redeliveries: number;
  startedAt: string;
  finishedAt: string | null;
  /** US-G01.6: when a run that waits (or waited) is due; null on one that acted at once. */
  dueAt: string | null;
  /** The places of the rule's template the event did not carry when this run was made; empty for a reader the input is withheld from. */
  emptyPlaceholders: string[];
}

/**
 * K0 fix-rule-cancel: the Vorschlag a run of a bound verb drafted. Joined by the firing's derived idempotency key,
 * which the run row stores in its resolved input and the Vorschlag under its own key (`cancelPostedFire.ts`): one
 * key per occurrence, so at most one live row answers; a stale one (voided before release) is never named.
 */
function draftedActionOf(ctx: WorkspaceContext, actionTool: string, actionInput: Record<string, unknown>): string | null {
  if (!CANCEL_POSTED_VERBS.has(actionTool)) return null;
  const key = actionInput.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return null;
  const row = ctx.store.db
    .prepare(
      `SELECT id FROM agent_action
        WHERE workspace_id = ? AND actor = ? AND action_tool = ? AND idempotency_key = ? AND status <> 'stale'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, CANCEL_POSTED_DRAFT_ACTOR, actionTool, key) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The places a run found empty, or none: an unreadable cell says nothing rather than break the row. */
function emptyOf(json: string | null | undefined): string[] {
  if (typeof json !== 'string') return [];
  try {
    const list = JSON.parse(json) as unknown;
    return Array.isArray(list) ? list.filter((each): each is string => typeof each === 'string') : [];
  } catch {
    return [];
  }
}

function mapRun(ctx: WorkspaceContext, row: StoredRun & { rule_name?: string | null }): AutomationRunView {
  let actionInput: Record<string, unknown> = {};
  let parsed = true;
  try {
    actionInput = JSON.parse(row.action_input) as Record<string, unknown>;
  } catch {
    // A row whose stored input will not parse is still a row worth showing: the status, the tool and
    // the error code are the fields an operator reads first, and losing the whole entry over its
    // least important field would hide the firing entirely.
    actionInput = {};
    parsed = false;
  }
  // THE PER-ROW DISCLOSURE GATE (`disclosure.ts`). `read_automations` buys the automation FACTS;
  // the payload belongs to the domain of the verb that was fired, and the row is the only place that
  // domain is knowable, which is why this cannot live at the boundary. An unparseable payload is
  // treated as unreadable rather than as empty: `{}` would claim the firing sent nothing.
  // A RUN IS NOT ITS RULE: what the template copied from the event is judged by the needs stored with the run.
  const withheld = withheldCapability(ctx, row.action_tool, actionInput) ?? runWithheldCapability(ctx, row.trigger_event, row.needs_json) ?? runUnreadableBy(ctx, row)
    ?? (isFromBeforeFileRule(row) ? oldRunWithheldBy(ctx) : undefined);
  return {
    runId: row.id,
    ruleId: row.rule_id,
    ruleName: row.rule_name ?? null,
    event: row.trigger_event,
    eventRef: row.event_ref,
    status: row.status,
    actionTool: row.action_tool,
    actionInput: withheld === undefined && parsed ? actionInput : null,
    withheld: withheld ?? null,
    fromBefore: isFromBeforeFileRule(row),
    errorCode: row.error_code,
    refusedRight: row.error_code === SINK_REFUSED || row.error_code === 'template_withheld' ? refusedRightOf(row.needs_json) : null,
    draftedActionId: row.status === 'ok' && parsed ? draftedActionOf(ctx, row.action_tool, actionInput) : null,
    actor: row.actor,
    redeliveries: row.redeliveries,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    dueAt: row.due_at ?? null,
    emptyPlaceholders: withheld === undefined ? emptyOf(row.empty_json) : [],
  };
}

/**
 * The Verlauf tab's read. Newest first, because the question is always "what just happened".
 *
 * The rule NAME is joined in rather than looked up per row by the client: a run row survives its
 * rule's archival (§H-AUDIT), so the alternative is a history full of ids the Studio cannot resolve.
 */
export function listAutomationRuns(
  ctx: WorkspaceContext,
  input: { ruleId?: string; status?: string; limit?: number; offset?: number } = {},
): Result {
  const where: string[] = ['r.workspace_id = ?'];
  const args: unknown[] = [ctx.workspaceId];
  if (typeof input.ruleId === 'string' && input.ruleId.length > 0) {
    where.push('r.rule_id = ?');
    args.push(input.ruleId);
  }
  if (typeof input.status === 'string' && input.status.length > 0) {
    where.push('r.status = ?');
    args.push(input.status);
  }
  const limit =
    typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0
      ? Math.min(input.limit, MAX_RUN_PAGE)
      : DEFAULT_RUN_PAGE;
  // The history is kept for good, so every run can be reached: `offset` skips the newer ones.
  const offset = typeof input.offset === 'number' && Number.isSafeInteger(input.offset) && input.offset > 0 ? input.offset : 0;

  const rows = ctx.store.db
    .prepare(
      `SELECT r.*, a.name AS rule_name
         FROM automation_run r
         LEFT JOIN automation_rule a ON a.id = r.rule_id AND a.workspace_id = r.workspace_id
        WHERE ${where.join(' AND ')}
        ORDER BY r.started_at DESC, r.id DESC
        LIMIT ? OFFSET ?`,
    )
    // One more than the page, so the answer can say whether older runs follow.
    .all(...args, limit + 1, offset) as (StoredRun & { rule_name: string | null })[];

  return ok({ runs: rows.slice(0, limit).map((row) => mapRun(ctx, row)), limit, offset, more: rows.length > limit });
}

export function getAutomationRun(ctx: WorkspaceContext, input: { runId: string }): Result {
  const row = ctx.store.db
    .prepare(
      `SELECT r.*, a.name AS rule_name
         FROM automation_run r
         LEFT JOIN automation_rule a ON a.id = r.rule_id AND a.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.id = ?`,
    )
    .get(ctx.workspaceId, input.runId) as (StoredRun & { rule_name: string | null }) | undefined;
  if (row === undefined) return err('not_found', { runId: input.runId });
  return ok({ run: mapRun(ctx, row) });
}
