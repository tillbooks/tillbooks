/**
 * A35 THE TRACE: the recorder behind the conversation surface, and the reads that render it.
 *
 * THE RECORDING SEAM IS THE TRANSPORT DISPATCH (`src/api/agent-gate.ts` calls in here), which is the
 * whole reason the trace is complete: every call from every client, MCP or REST, funnels through the
 * two transport doors, so recording there covers all registry verbs without touching one of them,
 * including verbs whose modules never call `ctx.audit.record`. A new capability joins the trace by
 * existing rather than by remembering to.
 *
 * NO CALLER CAN ASK FOR A ROW. There is deliberately no "record this" verb: a client that could pick
 * its own session id could hide a call in a session nobody reads, so the session is derived (one MCP
 * connection is one session, keyed by its transport key; a connectionless caller joins the actor's
 * open session or a new one after `SESSION_IDLE_MINUTES`).
 *
 * The trace answers "what did the agent do, and why did it draft or execute". It is OPERATIONAL and
 * prunable (`TRACE_RETENTION_MONTHS`); the statutory record stays A03's hash-chained `audit_log`,
 * which this module never writes.
 */

import { normalizeText } from '../text/normalize.js';
import { containsText } from '../search/contains.js';
import { roleViewOf } from '../access/roleView.js';
import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ok, err } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { draftHistoryOf } from './draftHistory.js';
import { withoutStrayCaseWords } from '../debtors/caseCalls.js';
import { withoutStrayStandingWords } from '../sales/standingCalls.js';
import { CARRIERS, keptArgsJson } from './keptArgs.js';
import { traceSafeArgsJson } from './tracePrivacy.js';
import { needsJsonAtWrite, recordReader, scopeCallRecord } from './recordScope.js';
import { withoutPayers } from './payerView.js';
import { seesPayers } from '../settlement/entryText.js';
import { SESSION_IDLE_MINUTES, TRACE_RETENTION_MONTHS, TURN_GAP_SECONDS } from './constants.js';
import { textPattern } from '../text/pattern.js';

interface SessionRow {
  id: string;
  workspace_id: string;
  actor: string;
  client_label: string | null;
  transport_key: string | null;
  started_at: string;
  last_at: string;
  closed_at: string | null;
}

interface TurnRow {
  id: string;
  session_id: string;
  seq: number;
  role: string;
  text: string | null;
  at: string;
}

interface CallRow {
  id: string;
  turn_id: string;
  seq: number;
  verb: string;
  kind: string;
  args_json: string;
  mode: string;
  decision_reason: string;
  dial_capability: string | null;
  ok: number;
  error_code: string | null;
  entity_ref: string | null;
  duration_ms: number;
  at: string;
  agent_action_id: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  /** Joined from `agent_action` (F-08, J5.6): where the draft went, and the human's reason if refused. */
  draft_status: string | null;
  /** D309 (R1-3): 1 when the draft carries no pin, so a stale one was voided by a newer check, not by a change. */
  draft_no_pin: number | null;
  reject_reason: string | null;
  /** D196: the draft's history, read for a decision the agent took under the owner's grant. */
  history_json: string | null;
  /** A24 US-A24.15: the personnel rights the arguments need, decided when the row was written (null on an older row). */
  needs_json: string | null;
}

/**
 * D196: the decision the agent took on this draft under the owner's grant (the latest one), or null when a
 * person decided it (or nobody has). The Studio renders it apart from a person's decision.
 */
function decidedUnderGrantOf(raw: string | null): { decision: 'approved' | 'rejected'; by: string; grantedBy: string; grantedAt: string } | null {
  for (const entry of [...draftHistoryOf(raw)].reverse()) {
    if (entry.event === 'decided_under_grant') {
      return { decision: entry.decision, by: entry.by, grantedBy: entry.grantedBy, grantedAt: entry.grantedAt };
    }
  }
  return null;
}

/** D209: the owner's words the agent approved this draft on (the latest), or null. */
function decidedOnOwnerWordOf(raw: string | null): { quote: string; saidAt: string; grantedBy: string } | null {
  for (const entry of [...draftHistoryOf(raw)].reverse()) {
    if (entry.event === 'decided_on_owner_word') return { quote: entry.quote, saidAt: entry.saidAt, grantedBy: entry.grantedBy };
  }
  return null;
}

/** What the seam hands the recorder for one call. `argsJson` is stored verbatim (Details renders it). */
export interface RecordCallInput {
  verb: string;
  kind: 'read' | 'write';
  argsJson: string;
  mode: 'execute' | 'draft' | 'deny';
  decisionReason: string;
  dialCapability?: string | undefined;
  callOk: boolean;
  errorCode?: string | undefined;
  entityRef?: string | undefined;
  durationMs: number;
  agentActionId?: string | undefined;
  /** Stable per-connection key (MCP). Absent for connectionless callers (REST): the gap rule applies. */
  transportKey?: string | undefined;
  clientLabel?: string | undefined;
}

function isoMinusMinutes(nowIso: string, minutes: number): string {
  return new Date(new Date(nowIso).getTime() - minutes * 60_000).toISOString();
}

function isoMinusMonths(nowIso: string, months: number): string {
  const d = new Date(nowIso);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString();
}

/**
 * Prune the trace past `TRACE_RETENTION_MONTHS`, opportunistically at session open. Pruning removes
 * trace rows ONLY: it never touches a ledger effect, an `agent_action` row or the audit chain, which
 * is what makes the pruned state a designed one (the entry then points at the audit row, design row
 * 6.2) rather than an accident.
 */
export function pruneAgentTrace(ctx: WorkspaceContext): void {
  const floor = isoMinusMonths(ctx.clock.now(), TRACE_RETENTION_MONTHS);
  const db = ctx.store.db;
  db.prepare(
    `DELETE FROM agent_call WHERE workspace_id = ? AND turn_id IN
       (SELECT id FROM agent_turn WHERE workspace_id = ? AND at < ?)`,
  ).run(ctx.workspaceId, ctx.workspaceId, floor);
  db.prepare('DELETE FROM agent_turn WHERE workspace_id = ? AND at < ?').run(ctx.workspaceId, floor);
  db.prepare('DELETE FROM agent_session WHERE workspace_id = ? AND last_at < ? AND closed_at IS NOT NULL').run(
    ctx.workspaceId,
    floor,
  );
}

/**
 * Resolve (or open) the session a call belongs to. A transport key wins: one MCP connection is one
 * session for its whole life. Without one, the actor's open session within the idle gap is joined,
 * closing any stale one so a session list never shows two "running" rows for one actor.
 */
export function resolveAgentSession(
  ctx: WorkspaceContext,
  opts: { transportKey?: string | undefined; clientLabel?: string | undefined } = {},
): string {
  const now = ctx.clock.now();
  const db = ctx.store.db;

  if (opts.transportKey !== undefined) {
    const byKey = db
      .prepare(
        'SELECT * FROM agent_session WHERE workspace_id = ? AND actor = ? AND transport_key = ? AND closed_at IS NULL',
      )
      .get(ctx.workspaceId, ctx.actor, opts.transportKey) as SessionRow | undefined;
    if (byKey !== undefined) {
      db.prepare('UPDATE agent_session SET last_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, byKey.id);
      return byKey.id;
    }
  } else {
    // D213 (P7 critic L1): a connectionless call (REST, a stateless 2026-07-28 MCP request) joins the open session
    // of the same actor AND the same client, so two agents calling alternately keep two conversations, each under
    // its own name in Gespräche, instead of one recorded under whichever came first.
    const open = db
      .prepare(
        'SELECT * FROM agent_session WHERE workspace_id = ? AND actor = ? AND transport_key IS NULL AND client_label IS ? AND closed_at IS NULL ORDER BY last_at DESC LIMIT 1',
      )
      .get(ctx.workspaceId, ctx.actor, opts.clientLabel ?? null) as SessionRow | undefined;
    if (open !== undefined) {
      if (open.last_at >= isoMinusMinutes(now, SESSION_IDLE_MINUTES)) {
        db.prepare('UPDATE agent_session SET last_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, open.id);
        return open.id;
      }
      db.prepare('UPDATE agent_session SET closed_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, open.id);
    }
  }

  pruneAgentTrace(ctx);
  const id = ctx.ids.next('agent_session');
  db.prepare(
    `INSERT INTO agent_session (id, workspace_id, actor, client_label, transport_key, started_at, last_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, ctx.workspaceId, ctx.actor, opts.clientLabel ?? null, opts.transportKey ?? null, now, now);
  return id;
}

/** The open turn within the gap, or a new one. Role is fixed per turn; a role change opens a new turn. */
function resolveTurn(ctx: WorkspaceContext, sessionId: string, role: 'user' | 'agent', text: string | null): string {
  const now = ctx.clock.now();
  const db = ctx.store.db;
  const last = db
    .prepare('SELECT * FROM agent_turn WHERE workspace_id = ? AND session_id = ? ORDER BY seq DESC LIMIT 1')
    .get(ctx.workspaceId, sessionId) as TurnRow | undefined;
  const gapFloor = isoMinusMinutes(now, TURN_GAP_SECONDS / 60);
  if (text === null && last !== undefined && last.role === role && last.at >= gapFloor) return last.id;
  const id = ctx.ids.next('agent_turn');
  const seq = (last?.seq ?? 0) + 1;
  db.prepare(
    'INSERT INTO agent_turn (id, workspace_id, session_id, seq, role, text, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, ctx.workspaceId, sessionId, seq, role, text, now);
  return id;
}

/**
 * A composer turn (D90 D-1/D-5). A turn WITH text always opens its own turn (a sentence is an
 * exchange boundary); a null-text agent turn groups under the gap rule like any other.
 */
export function recordProseTurn(ctx: WorkspaceContext, sessionId: string, role: 'user' | 'agent', text: string | null): string {
  return resolveTurn(ctx, sessionId, role, text);
}

/**
 * Lohn L2 (Q00 "Shadow payroll", point 2): the verbs whose ActionDef carries `realm: 'shadow'`, registered by the
 * registry when it builds `ACTIONS` (a set, so this file never imports the registry). Their call rows keep the verb,
 * the outcome code and the sorted top-level field NAMES of the input only, never a value, and no entity reference; so
 * does any other row whose arguments name one of them (`namesShadowRealmVerb`).
 */
const SHADOW_REALM_VERBS = new Set<string>();

/** Register a verb whose ActionDef carries `realm: 'shadow'` (the registry, once per verb). */
export function markShadowRealmVerb(name: string): void {
  SHADOW_REALM_VERBS.add(name);
}

/** Whether `name` is a shadow-realm verb. */
export function isShadowRealmVerb(name: unknown): boolean {
  return typeof name === 'string' && SHADOW_REALM_VERBS.has(name);
}

/**
 * The one refusal of a governed seat's shadow-realm write (Q00 "Shadow payroll" point 1), the same on every face: the
 * transport seam (`planGoverned`) answers it before the dial, the registry door after A24 (a missing right is named first).
 */
export function shadowPersonOnlyRefusal(verb: string): Result {
  return err('person_only', { verb, reason: 'payroll tried out in TILL is entered by a person; an agent reads it' });
}

/**
 * Whether any text anywhere in `value` names a shadow-realm verb, however it is wrapped or spelled around: `call_tool`
 * inside `call_tool`, a name with a space or another case, `explain_permission` asked about one with its arguments.
 */
function namesShadowRealmVerb(value: unknown): boolean {
  if (typeof value === 'string') {
    const text = value.toLowerCase();
    for (const v of SHADOW_REALM_VERBS) if (containsText(text, v)) return true;
    return false;
  }
  if (Array.isArray(value)) return value.some(namesShadowRealmVerb);
  return value !== null && typeof value === 'object' && Object.entries(value).some(([k, v]) => namesShadowRealmVerb(k) || namesShadowRealmVerb(v));
}

/** Every verb of the registry (`markKnownVerbs`), so a name nobody registered is known as one. */
const KNOWN_VERBS = new Set<string>();

/** Register the registry's verb names, once, when `ACTIONS` is built. */
export function markKnownVerbs(names: Iterable<string>): void {
  for (const n of names) KNOWN_VERBS.add(n);
}

/**
 * Whether a carrier call is anything but a well-formed call of a verb TILL knows. Its arguments then belong to nobody
 * TILL knows and may be a misspelt payroll call in any wrapping, so no value of them is kept: the test is what a good
 * call looks like, never a list of bad ones. A carrier inside a carrier is judged the same way.
 */
function carriesUnknownCall(verb: string, args: unknown): boolean {
  const c = Object.hasOwn(CARRIERS, verb) ? CARRIERS[verb] : undefined;
  if (c === undefined || KNOWN_VERBS.size === 0) return false;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return true;
  const { [c.verb]: called, [c.input]: inner = {}, ...others } = args as Record<string, unknown>;
  if (typeof called !== 'string' || !KNOWN_VERBS.has(called)) return true;
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return true;
  return Object.keys(others).some((k) => !c.own.includes(k)) || carriesUnknownCall(called, inner);
}

/** The field-names-only arguments of a shadow-realm call, or undefined when the call is not one. */
export function shadowTraceArgs(verb: string, argsJson: string): string | undefined {
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    args = undefined;
  }
  const named = args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
  if (!isShadowRealmVerb(verb) && !namesShadowRealmVerb(args) && !carriesUnknownCall(verb, args)) return undefined;
  return JSON.stringify({ fields: named === undefined ? [] : Object.keys(named).sort() });
}

/**
 * Record exactly ONE `agent_call` row. Reads and refusals included: a question is not a lesser event
 * (design row 3.4) and a refusal is a turn, never a silent no-op (row 2.3).
 */
export function recordAgentCall(ctx: WorkspaceContext, input: RecordCallInput): { sessionId: string; turnId: string; callId: string } {
  const sessionId = resolveAgentSession(ctx, { transportKey: input.transportKey, clientLabel: input.clientLabel });
  const turnId = resolveTurn(ctx, sessionId, 'agent', null);
  return { sessionId, turnId, callId: insertCall(ctx, turnId, input) };
}

/** A24 US-A24.32: a read in a role view is recorded with the role, or a refusal reads as if the agent itself were refused. */
function withViewedRole(ctx: WorkspaceContext, argsJson: string): string {
  const view = roleViewOf(ctx.workspaceId, ctx.actor);
  if (view === null || view === 'elsewhere') return argsJson;
  const args = JSON.parse(argsJson) as unknown;
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? JSON.stringify({ ...args, asRole: view.roleId }) : argsJson;
}

/** D343 and D344: no typed word of a call that names no customer, invoice or request TILL knows. */
const withoutStrayWords = (ctx: WorkspaceContext, verb: string, argsJson: string): string =>
  withoutStrayCaseWords(ctx, verb, JSON.stringify(withoutStrayStandingWords(ctx, verb, JSON.parse(argsJson))));

/** Insert the call row into a known turn (the composer records into its own agent turn). */
export function insertCall(ctx: WorkspaceContext, turnId: string, input: RecordCallInput): string {
  const db = ctx.store.db;
  const last = db
    .prepare('SELECT MAX(seq) AS s FROM agent_call WHERE workspace_id = ? AND turn_id = ?')
    .get(ctx.workspaceId, turnId) as { s: number | null };
  const id = ctx.ids.next('agent_call');
  const shadowArgs = shadowTraceArgs(input.verb, input.argsJson);
  // A42 (re-cut after three critic FAILs): the ONE place a call row is written scrubs the payers of a settlement
  // document from the stored arguments, whatever verb, branch or position they came through (`tracePrivacy.ts`).
  // C00 §2d: and no text the act did not ask for, nor a typed word of one that names nobody (`keptArgs.ts`, `standingCalls.ts`, `caseCalls.ts`).
  const argsJson = shadowArgs ?? withViewedRole(ctx, withoutStrayWords(ctx, input.verb, traceSafeArgsJson(keptArgsJson(input.verb, input.argsJson), input.verb)));
  db.prepare(
    `INSERT INTO agent_call
       (id, workspace_id, turn_id, seq, verb, kind, args_json, mode, decision_reason, dial_capability,
        ok, error_code, entity_ref, duration_ms, at, agent_action_id, needs_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    ctx.workspaceId,
    turnId,
    (last.s ?? 0) + 1,
    input.verb,
    input.kind,
    argsJson,
    input.mode,
    input.decisionReason,
    input.dialCapability ?? null,
    input.callOk ? 1 : 0,
    input.errorCode ?? null,
    shadowArgs === undefined ? (input.entityRef ?? null) : null,
    input.durationMs,
    ctx.clock.now(),
    input.agentActionId ?? null,
    // A24 US-A24.15: what a reader needs to see these arguments, decided now and kept with the row (`recordScope.ts`).
    needsJsonAtWrite(ctx, input.verb, argsJson),
  );
  return id;
}

/**
 * THE BACKLINK'S SECOND HALF (design §5): on a successful approval the drafting call row gains the
 * created object and the approver, at the one moment both facts exist. Called by
 * `approveDraftedAction`; the auto path filled `entity_ref` at execute time.
 */
export function backfillDraftingCall(
  ctx: WorkspaceContext,
  agentActionId: string,
  entityRef: string | undefined,
): void {
  ctx.store.db
    .prepare(
      `UPDATE agent_call SET entity_ref = ?, resolved_by = ?, resolved_at = ?
        WHERE workspace_id = ? AND agent_action_id = ?`,
    )
    .run(entityRef ?? null, ctx.actor, ctx.clock.now(), ctx.workspaceId, agentActionId);
}

/**
 * The entity reference a Result carries, if any: the first `*Id`-named string field. A heuristic,
 * stated as one: verbs answer with their own noun (`entryId`, `paymentId`, `invoiceId`), and the
 * backlink needs one join key, not a taxonomy. `workspaceId` never counts.
 */
export function entityRefOf(result: Result): string | undefined {
  if (!result.ok) return undefined;
  for (const [key, value] of Object.entries(result)) {
    if (key === 'workspaceId' || key === 'ok') continue;
    if (/Id$/.test(key) && typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/* ------------------------------------------------------------------------------ the read models */

export interface ListAgentSessionsInput {
  from?: unknown;
  to?: unknown;
  openOnly?: unknown;
  /**
   * F-08 / D118 C3: the sessions whose trace touched ONE object (`entity_ref`, the id a verb answered
   * with, or the one the approval back-filled onto the drafting call). This is how a detail view finds
   * "the conversation this row came from" in one read, so the provenance line can link into the trace.
   */
  entityRef?: unknown;
}

/**
 * The Gespräche list (US-A35.1): sessions newest first with their call counts. `schritte` counts
 * every call and is never a dash (a session with no calls does not exist); `buchungen` and
 * `vorschlaege` are counts of ATTEMPTS of that kind, and the Studio renders `-` only when the count
 * is zero because nothing of that kind was attempted (the §3e dash-versus-zero rule).
 */
export function listAgentSessions(ctx: WorkspaceContext, input: ListAgentSessionsInput): Result {
  const from = typeof input.from === 'string' ? input.from : '0001-01-01';
  // Critic F10: `last_at` is an ISO TIMESTAMP, so a date-only `to` compared lexically would drop the
  // whole boundary day ('2026-07-16' < '2026-07-16T09:00:00Z'). A date-only bound means the whole
  // day, inclusive. `from` needs no widening: a date-only string sorts before every timestamp of it.
  const toRaw = typeof input.to === 'string' ? input.to : '9999-12-31';
  const to = /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? `${toRaw}T23:59:59.999Z` : toRaw;
  const openOnly = input.openOnly === true;
  const entityRef = typeof input.entityRef === 'string' && input.entityRef.length > 0 ? input.entityRef : null;
  const rows = ctx.store.db
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM agent_call c JOIN agent_turn t ON t.id = c.turn_id
                WHERE c.workspace_id = s.workspace_id AND t.session_id = s.id) AS calls,
              (SELECT COUNT(*) FROM agent_call c JOIN agent_turn t ON t.id = c.turn_id
                WHERE c.workspace_id = s.workspace_id AND t.session_id = s.id
                  AND c.kind = 'write' AND c.mode = 'execute' AND c.ok = 1) AS writes,
              (SELECT COUNT(*) FROM agent_call c JOIN agent_turn t ON t.id = c.turn_id
                WHERE c.workspace_id = s.workspace_id AND t.session_id = s.id AND c.mode = 'draft') AS drafts
         FROM agent_session s
        WHERE s.workspace_id = ? AND s.last_at >= ? AND s.last_at <= ?
          AND (? = 0 OR s.closed_at IS NULL)
          AND (? IS NULL OR EXISTS (
                SELECT 1 FROM agent_call c JOIN agent_turn t ON t.id = c.turn_id
                 WHERE c.workspace_id = s.workspace_id AND t.session_id = s.id AND c.entity_ref = ?))
        ORDER BY s.last_at DESC`,
    )
    .all(ctx.workspaceId, from, to, openOnly ? 1 : 0, entityRef, entityRef) as (SessionRow & { calls: number; writes: number; drafts: number })[];
  return ok({
    sessions: rows.map((s) => ({
      sessionId: s.id,
      actor: s.actor,
      clientLabel: s.client_label,
      startedAt: s.started_at,
      lastAt: s.last_at,
      open: s.closed_at === null,
      calls: s.calls,
      writes: s.writes,
      drafts: s.drafts,
    })),
  });
}

export interface GetAgentSessionInput {
  sessionId?: unknown;
}

/** One session in full: its turns and their calls, in order. §H-TENANT: the id resolves only in-tenant. */
export function getAgentSession(ctx: WorkspaceContext, input: GetAgentSessionInput): Result {
  const guard = requireString(input.sessionId, 'sessionId');
  if (guard) return guard;
  const sessionId = input.sessionId as string;
  const session = ctx.store.db
    .prepare('SELECT * FROM agent_session WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, sessionId) as SessionRow | undefined;
  if (session === undefined) return err('not_found', { sessionId });
  const turns = ctx.store.db
    .prepare('SELECT * FROM agent_turn WHERE workspace_id = ? AND session_id = ? ORDER BY seq')
    .all(ctx.workspaceId, sessionId) as TurnRow[];
  // F-08 (J5.6): a drafting call carries where its draft went and, if refused, the human's reason, so
  // the conversation shows the decision beside the proposal. §H-TENANT on the join as well: the
  // agent_action row must be THIS workspace's, never matched on id alone.
  const calls = ctx.store.db
    .prepare(
      `SELECT c.*, a.status AS draft_status, a.pin_digest IS NULL AS draft_no_pin, a.reject_reason, a.history_json
         FROM agent_call c JOIN agent_turn t ON t.id = c.turn_id
         LEFT JOIN agent_action a ON a.id = c.agent_action_id AND a.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND t.session_id = ? ORDER BY t.seq, c.seq`,
    )
    .all(ctx.workspaceId, sessionId) as CallRow[];
  const byTurn = new Map<string, CallRow[]>();
  for (const c of calls) {
    const list = byTurn.get(c.turn_id) ?? [];
    list.push(c);
    byTurn.set(c.turn_id, list);
  }
  // A24 US-A24.15: one reader for the whole session; every call goes through the one row-level wrapper.
  const reader = recordReader(ctx);
  const payersShown = seesPayers(ctx);
  return ok({
    sessionId: session.id,
    actor: session.actor,
    clientLabel: session.client_label,
    startedAt: session.started_at,
    lastAt: session.last_at,
    open: session.closed_at === null,
    turns: turns.map((t) => ({
      turnId: t.id,
      seq: t.seq,
      role: t.role,
      text: t.text,
      at: t.at,
      calls: (byTurn.get(t.id) ?? []).map((c) => {
        // A personnel argument is shown only to whoever holds its right, and the texts beside a drafting call (the
        // decision's reason, the owner's word) are withheld with the Vorschlag they belong to (`recordScope.ts`).
        const shown = scopeCallRecord(reader, { verb: c.verb, argsJson: c.args_json, needsJson: c.needs_json, actionId: c.agent_action_id });
        const word = decidedOnOwnerWordOf(c.history_json);
        return {
          callId: c.id,
          seq: c.seq,
          verb: c.verb,
          kind: c.kind,
          // A42: the payers of a settlement document, on what the record scope left.
          args: payersShown ? shown.args : withoutPayers(c.verb, shown.args).args,
          ...(shown.withheld !== undefined ? { withheld: shown.withheld } : {}),
          mode: c.mode,
          decisionReason: c.decision_reason,
          dialCapability: c.dial_capability,
          ok: c.ok === 1,
          errorCode: c.error_code,
          entityRef: c.entity_ref,
          durationMs: c.duration_ms,
          at: c.at,
          agentActionId: c.agent_action_id,
          resolvedBy: c.resolved_by,
          resolvedAt: c.resolved_at,
          draftStatus: c.draft_status,
          ...(c.draft_status === 'stale' && c.draft_no_pin === 1 ? { staleReason: 'no_pin' as const } : {}),
          rejectReason: shown.textsWithheldBy === null ? c.reject_reason : null,
          ...(shown.textsWithheldBy !== null && (c.reject_reason !== null || word !== null) ? { textsWithheld: shown.textsWithheldBy } : {}),
          decidedUnderGrant: decidedUnderGrantOf(c.history_json),
          decidedOnOwnerWord: word === null || shown.textsWithheldBy === null ? word : { ...word, quote: '', withheld: shown.textsWithheldBy },
        };
      }),
    })),
  });
}

export interface AgentProseDeleteInput {
  sessionId?: unknown;
  idempotencyKey?: unknown;
}

/**
 * The verbs whose ARGUMENTS carry conversation prose: the composer verb itself, and the three read
 * models a question is routed onto (their `question` / free-text inputs are the caller's sentence,
 * from the composer AND from an external client alike). Closed set (§H-ENUM): a prose delete redacts
 * these rows' arguments and touches no other call's, because ledger arguments are not prose and ARE
 * the trace's value.
 */
const PROSE_BEARING_VERBS = ['agent_ask', 'ledger_qa', 'month_end_checklist', 'detect_anomalies'] as const;

/** What a redacted argument column holds afterwards: a marker, never the words (critic F2). */
export const REDACTED_ARGS_JSON = '{"redacted":true}';

/**
 * D90 D-5: delete ONE session's prose, EVERY copy of it (critic F2, 18.08.2026: the first cut
 * nulled `agent_turn.text` and left the same sentence verbatim in `agent_call.args_json`, twice).
 * The words go from the turn text AND from the argument record of every prose-bearing call in the
 * session; the rest of the trace (what ran, when, with what outcome, and every non-prose argument)
 * stays, because the trace is the trust view's substrate and erasing it would let a conversation
 * un-happen. The transport row for `agent_ask` never stored the sentence in the first place (the
 * recorder strips it at the seam). Idempotent per key; a replay re-asserts the same state.
 */
export function agentProseDelete(ctx: WorkspaceContext, input: AgentProseDeleteInput): Result {
  const guard = requireString(input.sessionId, 'sessionId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const sessionId = input.sessionId as string;
  const key = input.idempotencyKey as string;
  const session = ctx.store.db
    .prepare('SELECT id FROM agent_session WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, sessionId) as { id: string } | undefined;
  if (session === undefined) return err('not_found', { sessionId });
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'agent_prose_delete', () => {
    const texts = ctx.store.db
      .prepare('UPDATE agent_turn SET text = NULL WHERE workspace_id = ? AND session_id = ? AND text IS NOT NULL')
      .run(ctx.workspaceId, sessionId);
    const args = ctx.store.db
      .prepare(
        `UPDATE agent_call SET args_json = ?
          WHERE workspace_id = ?
            AND verb IN (${PROSE_BEARING_VERBS.map(() => '?').join(', ')})
            AND args_json != ?
            AND turn_id IN (SELECT id FROM agent_turn WHERE workspace_id = ? AND session_id = ?)`,
      )
      .run(REDACTED_ARGS_JSON, ctx.workspaceId, ...PROSE_BEARING_VERBS, REDACTED_ARGS_JSON, ctx.workspaceId, sessionId);
    const words = redactOwnerWordsOfSession(ctx, sessionId);
    return ok({ sessionId, cleared: Number(texts.changes), redactedCalls: Number(args.changes) + words });
  });
}

/** D209: what an erased owner's quote reads afterwards: a marker, never the words. */
export const OWNER_WORD_ERASED = '[gelöscht]';

/** The approval verbs whose arguments may carry the owner's words (`ownerWord.quote`, D209). */
const OWNER_WORD_ARG_VERBS = ['approve_drafted_action', 'approve_drafted_actions'] as const;

/**
 * D209 (critic MEDIUM-2): the owner's words are prose too. Deleting a session's prose clears the quote from every
 * approval call of that session (`args_json.ownerWord.quote`) AND from the Vorschlag each call approved
 * (`decided_on_owner_word.quote` in its history, matched by id and by the same words). What ran stays: the
 * history event, its moment, `saidAt`, the agent and the grantor. Answers how many rows changed.
 */
function redactOwnerWordsOfSession(ctx: WorkspaceContext, sessionId: string): number {
  const calls = ctx.store.db
    .prepare(
      `SELECT id, args_json FROM agent_call
        WHERE workspace_id = ?
          AND verb IN (${OWNER_WORD_ARG_VERBS.map(() => '?').join(', ')})
          AND json_valid(args_json) AND json_type(args_json, '$.ownerWord.quote') = 'text'
          AND turn_id IN (SELECT id FROM agent_turn WHERE workspace_id = ? AND session_id = ?)`,
    )
    .all(ctx.workspaceId, ...OWNER_WORD_ARG_VERBS, ctx.workspaceId, sessionId) as { id: string; args_json: string }[];
  let changed = 0;
  for (const call of calls) {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.args_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const word = args.ownerWord as Record<string, unknown>;
    const quote = typeof word.quote === 'string' ? word.quote.trim() : '';
    if (quote === OWNER_WORD_ERASED) continue;
    const ids = [args.actionId, ...(Array.isArray(args.ids) ? args.ids : [])].filter((v): v is string => typeof v === 'string');
    for (const id of ids) {
      const row = ctx.store.db.prepare('SELECT history_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { history_json: string | null } | undefined;
      if (row?.history_json == null) continue;
      let entries: unknown;
      try {
        entries = JSON.parse(row.history_json);
      } catch {
        continue;
      }
      if (!Array.isArray(entries)) continue;
      let touched = false;
      for (const e of entries as Record<string, unknown>[]) {
        if (e !== null && typeof e === 'object' && e.event === 'decided_on_owner_word' && e.quote === quote) {
          e.quote = OWNER_WORD_ERASED;
          touched = true;
        }
      }
      if (touched) {
        ctx.store.db.prepare('UPDATE agent_action SET history_json = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(entries), ctx.workspaceId, id);
        changed += 1;
      }
    }
    ctx.store.db
      .prepare("UPDATE agent_call SET args_json = json_set(args_json, '$.ownerWord.quote', ?) WHERE workspace_id = ? AND id = ?")
      .run(OWNER_WORD_ERASED, ctx.workspaceId, call.id);
    changed += 1;
  }
  return changed;
}

/** The text an erased string is replaced with, everywhere C00's erasure reaches. */
export const ERASED_TOKEN = '[anonymisiert]';

/**
 * A value that is a TILL id, exactly the two shapes `src/core/ids.ts` mints: `<prefix>_<uuid v4>`
 * (`systemIdGen`) or `<prefix>_<n>` (`sequenceIdGen`). An erasure never rewrites inside one: a name made of hex
 * letters (`Ada`, `Abba`) would otherwise corrupt a stored id (K1 code critic r2 finding 2). Only these exact
 * shapes are exempt (security review of K1 r3): an enum-looking or lowercase value is prose like any other.
 *
 * And the one engine-minted KEY: an automation firing's derived idempotency key, `auto:<rule id>:<16 hex>`
 * (`derivedIdempotencyKey`, fire.ts). The `auto:` prefix is reserved, so no caller writes one
 * (`test/api/idempotency-reserved-keys.test.mjs`), and its uuid segments sit between hyphens, where a postal
 * code such as 4051 matched as a whole token and broke the key a retry depends on (C00 US-C00.9 code critic r1).
 * The rule id is a minted id or a G22 built-in one (`builtin:checklist_autostart:month_close`), nothing wider
 * (code critic r2: the test runs on every string value, so prose must not fit it).
 */
export function isIdShaped(value: string): boolean {
  return (
    /^[a-z][a-z0-9_]*_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ||
    /^[a-z][a-z0-9_]*_[1-9][0-9]*$/.test(value) ||
    /^auto:(?:[a-z][a-z0-9_]*_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[1-9][0-9]*)|builtin:checklist_autostart:[a-z_]+):[0-9a-f]{16}$/.test(value)
  );
}

/**
 * Replace each erased string where it stands as a WHOLE TOKEN, case-insensitive: never inside a word or an
 * id (`Max` leaves `Maximilian` and `Maximalbetrag` alone), never in an id- or enum-shaped value.
 */
export function redactPersonalTokens(text: string, needles: readonly string[]): string {
  // A value that IS an erased string goes, whatever its shape (a lowercase email, a one-word name).
  const folded = text.trim().toLowerCase();
  if (needles.some((n) => n.toLowerCase() === folded)) return ERASED_TOKEN;
  if (isIdShaped(text)) return text;
  return needles.reduce((acc, needle) => tokenReplacer(needle)(acc), text);
}

/**
 * The same rule inside a JSON document: string values, and a KEY too when the key itself names the person
 * (a map keyed by an email or a name, security review of K1 r3). Ids stay as they were. Text that does not
 * parse is treated as prose.
 */
export function redactPersonalJson(text: string, needles: readonly string[]): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return redactPersonalTokens(text, needles);
  }
  const walk = (v: unknown): unknown =>
    typeof v === 'string'
      ? redactPersonalTokens(v, needles)
      : Array.isArray(v)
        ? v.map(walk)
        : v !== null && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [redactPersonalTokens(k, needles), walk(x)]))
          : v;
  const next = JSON.stringify(walk(parsed));
  return next === JSON.stringify(parsed) ? text : next;
}

/** A pattern of this many signs is quick to build; one of some ten thousand breaks. A longer erased string is compared piece by piece. */
const PIECE = 1000;

/** One erased string, replaced where it stands as a WHOLE TOKEN without case, at any length. */
function tokenReplacer(needle: string): (text: string) => string {
  const signs = [...needle];
  const pieces: string[] = [];
  for (let i = 0; i < signs.length || i === 0; i += PIECE) pieces.push(signs.slice(i, i + PIECE).join('').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const patterns = pieces.map((piece, i) =>
    textPattern(`${i === 0 ? '(?<![\\p{L}\\p{N}_])' : ''}${piece}${i === pieces.length - 1 ? '(?![\\p{L}\\p{N}_])' : ''}`, i === 0 ? 'giu' : 'iuy'),
  );
  const [first, ...rest] = patterns as [RegExp, ...RegExp[]];
  if (rest.length === 0) return (text) => text.replace(first, ERASED_TOKEN);
  return (text) => {
    let out = '';
    let from = 0;
    first.lastIndex = 0;
    for (let hit = first.exec(text); hit !== null; hit = first.exec(text)) {
      let end = first.lastIndex;
      const whole = rest.every((next) => {
        next.lastIndex = end;
        const more = next.test(text);
        end = next.lastIndex;
        return more;
      });
      if (whole) {
        out += text.slice(from, hit.index) + ERASED_TOKEN;
        from = end;
        first.lastIndex = end;
      } else {
        first.lastIndex = hit.index + String.fromCodePoint(text.codePointAt(hit.index)!).length;
      }
    }
    return out + text.slice(from);
  };
}

/** Undoes the escapes of a JSON string wherever they stand, one level: `\\"` is `"`, `\\u00eb` is `ë`. Prose is read the same way: that only adds a reading. */
const SHORT_ESCAPES: Readonly<Record<string, string>> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const unescapeOnce = (text: string): string =>
  text.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_, hex: string | undefined, sign: string | undefined) =>
    hex !== undefined ? String.fromCharCode(parseInt(hex, 16)) : (SHORT_ESCAPES[sign as string] ?? (sign as string)),
  );
/**
 * How many levels of escapes are read. A real text has one per JSON text kept inside another, and each one doubles its
 * backslashes. A text that still has more after eight was made to be slow (`\\u005cu005c...` gives one level per five
 * signs), and nobody can say whom it names: it goes whole, instead of holding the erasure up for minutes.
 */
const ESCAPE_LEVELS_MAX = 8;

/** What the sweep of the trace does with one text, and whether a text names one of the strings in any reading. */
export interface TraceEraser {
  text(value: string): string;
  names(value: string): boolean;
}

/**
 * The erasure of one text of the trace (D361, docs/planning/security-erasure-marking-design.md, second version).
 *
 * THE RESULT IS ONE OF TWO: what `redactPersonalTokens` makes of the text, or the token for the WHOLE text. The whole
 * text goes when an erased string stands in it in a reading the plain comparison does not have: composed letters (NFC)
 * where they are stored apart, or behind the escapes of a JSON text kept as a string, at any depth. The other readings
 * are taken from the text as stored and never rewrite it, so they cannot spoil what the plain comparison finds.
 *
 * Only for the trace: a log of calls may lose a text whole. A document, a note or a booking text may not, so the
 * other erasures keep `redactPersonalTokens` and `redactPersonalJson` as they are.
 *
 * `groups` are compared one after the other (the lines of an address before the names), as the two passes did.
 */
export function traceEraser(groups: readonly (readonly string[])[]): TraceEraser {
  const plainGroups = groups.map((strings) => ({ wholes: new Set(strings.map((n) => n.toLowerCase())), steps: strings.map(tokenReplacer) }));
  const given = groups.flat();
  const composed = given.map((n) => normalizeText(n, 'NFC'));
  const givenApart = composed.some((n, i) => n !== given[i]);
  const steps = [...new Set([...given, ...composed])].map(tokenReplacer);
  const hits = (text: string): boolean => !isIdShaped(text) && steps.some((step) => step(text) !== text);
  const hitsComposed = (text: string): boolean => {
    const together = normalizeText(text, 'NFC');
    return together !== text && hits(together);
  };
  const namesOtherwise = (value: string): boolean => {
    if ((givenApart && hits(value)) || hitsComposed(value)) return true;
    for (let text = value, level = 0; text.includes('\\'); level += 1) {
      const next = unescapeOnce(text);
      if (next === text) return false;
      if (level === ESCAPE_LEVELS_MAX) return true;
      text = next;
      if (hits(text) || hitsComposed(text)) return true;
    }
    return false;
  };
  const plain = (value: string): string =>
    plainGroups.reduce((text, { wholes, steps: inOrder }) => {
      if (wholes.has(text.trim().toLowerCase())) return ERASED_TOKEN;
      return isIdShaped(text) ? text : inOrder.reduce((acc, step) => step(acc), text);
    }, value);
  return {
    text: (value) => (namesOtherwise(value) ? ERASED_TOKEN : plain(value)),
    names: (value) => plain(value) !== value || namesOtherwise(value),
  };
}

/** The same for a JSON row: every string value and key on its own. A row that does not parse, is one text; one nested too deep to walk goes whole. */
export function eraseTraceJson(row: string, eraser: TraceEraser): string {
  const walk = (v: unknown): unknown =>
    typeof v === 'string'
      ? eraser.text(v)
      : Array.isArray(v)
        ? v.map(walk)
        : v !== null && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [eraser.text(k), walk(x)]))
          : v;
  try {
    const parsed: unknown = JSON.parse(row);
    const next = JSON.stringify(walk(parsed));
    return next === JSON.stringify(parsed) ? row : next;
  } catch (e) {
    if (e instanceof SyntaxError) return eraser.text(row);
    // Too deep to walk, but JSON: it stays JSON.
    if (e instanceof RangeError) return eraser.names(row) ? JSON.stringify(ERASED_TOKEN) : row;
    throw e;
  }
}

/**
 * C00's erasure seam into the trace (critic F9, owner-answered 18.08.2026): `contacts_anonymise`
 * must reach EVERY copy of the erased strings, and the trace records call arguments verbatim, so
 * the anonymise verb hands the strings it erased over and this sweeps them out of `args_json`,
 * out of any prose turn that named them, and out of the inbox queue: the drafted payload
 * (`agent_action.payload_json`, the verbatim input a human will replay) and the human's own reject
 * sentence (`agent_action.reject_reason`, F-08 J5.6, the third prose column). The governance critic
 * of 2026-09-05 (F1) reproduced a rejection naming a vendor and its email that survived the
 * vendor's erasure verbatim and was rendered by `get_agent_session`. Every prose or argument column
 * the agent tables carry is listed HERE, in one sweep, so a new column is added beside the others
 * rather than forgotten. Called INSIDE the anonymise transaction, the `purgeMailForContact` /
 * `purgeVoiceForContact` shape: deliberately not an MCP tool of its own.
 */
export function purgeAgentTraceForStrings(
  ctx: WorkspaceContext,
  values: readonly string[],
  /**
   * D253 item 8 (code critic r2): strings that name nobody on their own (the lines of an address typed for a buyer),
   * swept only from a row that also carries one of `keys` (the erased contact's ids, the erased sale's id, the buyer's
   * name). Never workspace-wide: "Schweiz" or a postcode and town in an unrelated call or Vorschlag stays.
   */
  linked?: { keys: readonly string[]; names?: readonly string[]; values: readonly string[] },
): { redacted: number } {
  const needles = values.filter((v): v is string => typeof v === 'string' && v.trim().length >= 3);
  const linkedNeedles = (linked?.values ?? []).filter((v): v is string => typeof v === 'string' && v.trim().length >= 3);
  const linkKeys = (linked?.keys ?? []).filter((k) => k.trim().length >= 3);
  // A full name links a row only where it stands as a WHOLE token (critic r3: a substring match let a short name link
  // unrelated rows); the erasure passes only distinctive names.
  const linkNames = (linked?.names ?? []).filter((n) => n.trim().length >= 3);
  const foldedKeys = linkKeys.map((k) => k.toLowerCase());
  const linkedBy = linkNames.length > 0 ? traceEraser([linkNames]) : undefined;
  const carriesLink = (value: string): boolean => {
    const folded = value.toLowerCase();
    return foldedKeys.some((k) => containsText(folded, k)) || (linkedBy !== undefined && linkedBy.names(value));
  };
  /** Every (table, column) a needle can hide in. Each carries `workspace_id` directly (§H-TENANT). */
  const columns: readonly { table: string; column: string }[] = [
    { table: 'agent_call', column: 'args_json' },
    { table: 'agent_turn', column: 'text' },
    { table: 'agent_action', column: 'payload_json' },
    { table: 'agent_action', column: 'reject_reason' },
    // K1 integration critic 23.11.2026 (probe P7): the Vorschlag card's figures (`pin_json`: counterparty,
    // recipient email) are a copy of the person like the payload. `committed_pin` is a sha256 digest today
    // and carries no text; it is listed so a change to its shape cannot reopen the leak silently.
    { table: 'agent_action', column: 'pin_json' },
    { table: 'agent_action', column: 'committed_pin' },
  ];
  // K1 r3 (code critic r2 finding 2): the trace is swept workspace-wide (a call's arguments name no
  // contact id before the contact exists), so it follows the whole-token rule: rows are SELECTED by a
  // case-insensitive LIKE (a superset) and REWRITTEN only where an erased string stands as a whole token in
  // prose or in a JSON string value, never in an id.
  // D361 (three critics, then paper): the rows are NOT selected with `LIKE`. `LIKE` reads the stored text (in a JSON
  // column `"` and `\` stand escaped), folds A to Z only and takes `_` and `%` as signs, so what it selected and what
  // the rewriting found were two different things: a name with a quote mark stayed in the trace and the erasure
  // answered ok. Every row of the workspace's columns is read and given to the one function that rewrites.
  // A row is read ONCE, as stored: whether it carries a link is asked of that text, and the lines of an address and
  // the names are erased from it together.
  let redacted = 0;
  const names = traceEraser([needles]);
  const linkedAndNames = linkedNeedles.length > 0 && (linkKeys.length > 0 || linkNames.length > 0) ? traceEraser([linkedNeedles, needles]) : undefined;
  if (needles.length > 0 || linkedAndNames !== undefined) {
    for (const { table, column } of columns) {
      const isJson = column.endsWith('_json');
      const changed: { id: string; next: string }[] = [];
      const rows = ctx.store.db.prepare(`SELECT id, ${column} AS value FROM ${table} WHERE workspace_id = ? AND ${column} IS NOT NULL`).iterate(ctx.workspaceId) as IterableIterator<{ id: string; value: unknown }>;
      for (const row of rows) {
        if (typeof row.value !== 'string') continue;
        const eraser = linkedAndNames !== undefined && carriesLink(row.value) ? linkedAndNames : names;
        const next = isJson ? eraseTraceJson(row.value, eraser) : eraser.text(row.value);
        if (next !== row.value) changed.push({ id: row.id, next });
      }
      const update = ctx.store.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE workspace_id = ? AND id = ?`);
      for (const { id, next } of changed) update.run(next, ctx.workspaceId, id);
      redacted += changed.length;
    }
  }
  // D209: the owner's words on a Vorschlag's history (`decided_on_owner_word.quote`), and the free text of the
  // other entries (`reason`). JSON-AWARE, never a raw replace over the document: a needle that matches a
  // structural value (an event name, a decision, an actor) must leave the record as it is, and a name with a
  // quote or a backslash is stored escaped in the JSON text, so only the parsed strings are compared.
  const FREE_TEXT_FIELDS = ['quote', 'reason'] as const;
  const histories = ctx.store.db
    .prepare('SELECT id, history_json FROM agent_action WHERE workspace_id = ? AND history_json IS NOT NULL')
    .all(ctx.workspaceId) as { id: string; history_json: string }[];
  for (const row of histories) {
    let entries: unknown;
    try {
      entries = JSON.parse(row.history_json);
    } catch {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    let changed = false;
    for (const entry of entries as unknown[]) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      for (const field of FREE_TEXT_FIELDS) {
        const text = e[field];
        if (typeof text !== 'string') continue;
        const redactedText = redactPersonalTokens(text, needles);
        if (redactedText !== text) {
          e[field] = redactedText;
          changed = true;
        }
      }
    }
    if (changed) {
      ctx.store.db.prepare('UPDATE agent_action SET history_json = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(entries), ctx.workspaceId, row.id);
      redacted += 1;
    }
  }
  return { redacted };
}
