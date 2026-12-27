/**
 * A44 S1, US-A44.127 (FR9.01): THE DECISION LOG. The one writer of `approval_decision` (a convention test greps
 * `src/` for any other `INSERT INTO approval_decision`), and its reader.
 *
 * The log only grows: the table's triggers abort an update or a delete with `append_only` (`./schema.ts`), so a
 * correction is a new row (a `revoke`, a `cancel`), never an edit. Each row names the request, the step, the rule
 * and its version, who decided, for whom, by which way, the outcome, the reason and comment, the fingerprint the
 * decider saw, whether they decided «allein», and when. `seq` is the order of decisions.
 *
 * In S1 nothing decides yet: `appendDecision` is called from S2's one decide transaction (§4.2b), inside the
 * caller's IMMEDIATE transaction. It refuses rather than throws (P9), and writes nothing on a refusal.
 *
 * §H-TENANT: every read and the request check filter by `workspace_id`.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { DECISION_OUTCOMES, DECISION_VIAS, type DecisionOutcome, type DecisionVia } from './schema.js';

export interface DecisionInput {
  requestId: string;
  taskId?: string | null;
  outcome: DecisionOutcome;
  via: DecisionVia;
  fingerprint: string;
  forActor?: string | null;
  reason?: string | null;
  comment?: string | null;
  alone?: boolean;
}

export interface DecisionRow {
  seq: number;
  id: string;
  requestId: string;
  taskId: string | null;
  ruleId: string | null;
  ruleVersion: number | null;
  actor: string;
  forActor: string | null;
  via: DecisionVia;
  outcome: DecisionOutcome;
  reason: string | null;
  comment: string | null;
  fingerprint: string;
  alone: boolean;
  at: string;
}

interface StoredDecision {
  seq: number;
  id: string;
  request_id: string;
  task_id: string | null;
  rule_id: string | null;
  rule_version: number | null;
  actor: string;
  for_actor: string | null;
  via: DecisionVia;
  outcome: DecisionOutcome;
  reason: string | null;
  comment: string | null;
  fingerprint: string;
  alone: number;
  at: string;
}

function toRow(r: StoredDecision): DecisionRow {
  return {
    seq: r.seq,
    id: r.id,
    requestId: r.request_id,
    taskId: r.task_id,
    ruleId: r.rule_id,
    ruleVersion: r.rule_version,
    actor: r.actor,
    forActor: r.for_actor,
    via: r.via,
    outcome: r.outcome,
    reason: r.reason,
    comment: r.comment,
    fingerprint: r.fingerprint,
    alone: r.alone === 1,
    at: r.at,
  };
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/** Append one decision of the caller (`ctx.actor`) to the log of a request of this workspace. */
export function appendDecision(ctx: WorkspaceContext, input: DecisionInput): Result<{ decision: DecisionRow }> {
  if (!(DECISION_OUTCOMES as readonly string[]).includes(input.outcome)) return err('invalid_input', { field: 'outcome', allowed: DECISION_OUTCOMES });
  if (!(DECISION_VIAS as readonly string[]).includes(input.via)) return err('invalid_input', { field: 'via', allowed: DECISION_VIAS });
  if (text(input.fingerprint) === null) return err('invalid_input', { field: 'fingerprint', reason: 'the fingerprint the decider saw' });
  const request = ctx.store.db
    .prepare('SELECT id, rule_id, rule_version FROM approval_request WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.requestId) as { id: string; rule_id: string | null; rule_version: number | null } | undefined;
  if (request === undefined) return err('not_found', { requestId: input.requestId });
  const id = ctx.ids.next('apd');
  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO approval_decision (id, workspace_id, request_id, task_id, rule_id, rule_version, actor, for_actor, via, outcome, reason, comment, fingerprint, alone, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      request.id,
      input.taskId ?? null,
      request.rule_id,
      request.rule_version,
      ctx.actor,
      input.forActor ?? null,
      input.via,
      input.outcome,
      text(input.reason),
      text(input.comment),
      input.fingerprint,
      input.alone === true ? 1 : 0,
      at,
    );
  const row = ctx.store.db.prepare('SELECT * FROM approval_decision WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as StoredDecision;
  return ok({ decision: toRow(row) });
}

/** The decisions of one request, in the order they were made. */
export function decisionsOf(ctx: WorkspaceContext, requestId: string): DecisionRow[] {
  return (ctx.store.db
    .prepare('SELECT * FROM approval_decision WHERE workspace_id = ? AND request_id = ? ORDER BY seq')
    .all(ctx.workspaceId, requestId) as StoredDecision[]).map(toRow);
}
