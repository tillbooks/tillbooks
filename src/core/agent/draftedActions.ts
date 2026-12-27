/**
 * A26 THE INBOX: the drafted-action queue and its approve/reject transitions (US-A26.8).
 *
 * A write the dial (`decideAction`) resolved to `draft` lands here as an `agent_action` row and is
 * INERT until a human approves it. Approving REPLAYS the stored verb through the shared dispatch, so
 * it gets the same tenant, boundary, A24 gate and throw guard every other call gets, and it replays
 * with the stored idempotency key, so an approve-twice cannot double-post (§H-IDEMPOTENT). The row's
 * `status` walks pending -> executed, pending -> rejected or pending -> stale, never back (§6b Fixed:
 * one source of truth for the inbox state machine), with ONE exception (D177, A39 §16.1): a bank-line
 * Vorschlag the ENGINE closed because its line was decided ("Zeile entschieden", `closure_kind`
 * `line_decided`) returns to pending when, and only when, THAT decision is undone by `reopen_bank_line`
 * (`reviveLineDraftsOnReopen`, which re-checks pin and screen); a person's rejection and an "ersetzt"
 * never return. Every such closure and revive is kept in the row's history (`draftHistory.ts`). `stale` (critic N1) is a Vorschlag whose pinned
 * record changed after the proposal (`vorschlagPin.ts`): it never ran and can never be approved.
 *
 * THE AGENT CAN NEVER SELF-APPROVE (§5, §6b Fixed), UNLESS THE OWNER GRANTS IT (D196, `decisionGrant.ts`). It is an ACTOR-and-CAPABILITY rule enforced in the
 * verb, not a routing trick: `approve_drafted_action` is gated on `manage_agent_dial` (owner-only, so
 * no `agent` role can call it at all), AND the approving actor may never match the drafting actor. The
 * replay runs AS THE APPROVER, so RBAC is re-checked against the human who is taking responsibility
 * (P3): approving a post you could not make yourself is refused with the underlying verb's own
 * `permission_denied`.
 *
 * CRASH-SAFE WITHOUT AN OUTER TRANSACTION (the verbs in `ONE_TRANSACTION_APPROVALS` have one, D309). The replay commits through the underlying verb's own
 * transactions; the status flip is a second, separate write. A process death between them leaves the
 * row `pending` and the verb committed, and a re-approve replays the verb (idempotent on its stored
 * key, so it returns the SAME result and writes nothing) and then flips the status. That is the
 * recurring-run-log shape: durability from the underlying key, never from a lock held across a
 * subprocess call.
 *
 * D165 (independent critic C, 13.10.2026): HOW the re-approve knows the act committed. The replay
 * runs under a COMMIT MARK (`SqliteStore.withCommitMark`): every transaction the act commits also
 * stamps this row, inside itself, with `committed_at` (the first such commit) and `committed_pin`, the
 * pin digest of the records AS THAT TRANSACTION LEAVES THEM. Until D165 the check looked for the act's
 * memo under (stored key, approved verb), which many verbs do not use (`issue_invoice` files under
 * `transition_document` with `[invoiceId, key]`, composite inner writes under a `>` scope, a migration
 * step under `migstep_`), and a committed act that moved its own pin was voided as `stale`.
 *
 * WHAT A MARK FORGIVES, AND WHAT IT DOES NOT (D165 round 2, critic finding 1). A mark says "some
 * transaction of the act committed", not "the act finished": a verb that commits step by step (a
 * dunning run sends and records one debtor at a time) is marked after its first step. So the mark
 * forgives exactly the act's OWN moves: a re-approve settles when the pin reads now what the act's
 * last committed transaction left (`committed_pin`), or what the person approved. Any other change
 * (a free verb rewrote a debtor's email while the run was half sent) voids the row `stale`, as an
 * unmarked row is, and the rest of the act never runs on records the person did not approve. The row
 * keeps its `committed_at`, so the record says the act ran in part before it was voided.
 *
 * WHAT MARKS AT ALL (D165 follow-up critic, 14.10.2026). Every write the replay commits marks, a
 * refusal's included: the default fails CLOSED, so a verb that answers a refusal after committing
 * business rows keeps its mark and is never recorded as rejected. What a refusal writes about itself
 * (degraded and failed dispatch rows, a migration check, a send intent and its retraction) runs under
 * `SqliteStore.withoutCommitMark` and marks nothing, so a refusal that wrote only that stays
 * rejectable. Nothing clears a mark once committed. A refusal record somebody forgot to scope keeps a
 * mark: the row stays approvable and only reject is refused, never the reverse.
 */

import type { WorkspaceContext } from '../context.js';
import type { Err, Result } from '../result.js';
import { ok, err } from '../result.js';
import type { ActionInvoker } from '../automation/index.js';
import { requireString, optionalText } from '../ledger/inputGuards.js';
import { isGovernedSeat } from '../access/capability.js';
import { describeActor } from '../checklists/actor.js';
import { SECOND_PERSON_NEEDED, askingPerson, secondPersonAsked } from '../access/secondPerson.js';
import { seesPayers } from '../settlement/entryText.js';
import { noCodeWordLabels } from '../vat/noCodeJudge.js';
import { withoutPayers } from './payerView.js';
import { isDialCapability, writeDialLevel } from './dial.js';
import { APPROVAL_CONFIRMS_FIELD } from './dialMap.js';
import { verbArgsIdentity, freeTextPolicy } from './argsIdentity.js';
import { idempotencyKeyConflict, differingArgs, excludedFreeText, keptFreeTextOf, type ArgsIdentity } from '../store/idempotencyArgs.js';
import { backfillDraftingCall, entityRefOf } from './trace.js';
import { pinFor, withDepartures, withLiveAmount, VORSCHLAG_NO_PIN_MESSAGE, VORSCHLAG_STALE_MESSAGE, type VorschlagFigures } from './vorschlagPin.js';
import { filledBillLines, type FilledBillLine } from '../purchase/billLineFill.js';
import { otherPlacesOf, type OtherPlaceView } from '../purchase/agreedPlacesCard.js';
import { taughtPricesOf, type TaughtPriceView } from '../purchase/taughtPrices.js';
import { holdingAfterCommit } from './afterCommit.js';
import { holdLastWayBackSeen, holdRefundSeen, withApproving } from './approving.js';
import { appendDraftHistory, draftHistoryOf } from './draftHistory.js';
import { getSetting } from '../settings/settings.js';
import { vorschlagBookingText, vorschlagTakesText } from '../banking/bookingText.js';
import { storedPain001Answer, storedPain001Refusal } from '../banking/pain001.js';
import { storedPayFileAnswer, storedPayFileRefusal } from '../payroll/payFileRefusal.js';
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { actionBlockRefusal } from '../access/accessRules.js';
import { refundAnswerForReader } from '../debtors/refundCredit.js';
import { fieldAnswerForReader } from '../customization/fields.js';
import { maskPayrollOutcome } from '../payroll/fieldMap.js';
import type { Capability } from '../access/capabilities.js';
// D202 point 5: a protected setting's Vorschlag is approved by a person only.
import { isPersonOnlySettingsRow, SETTINGS_WRITE_VERBS } from '../settings/agentAccess.js';
import { personOnlyQuestionRefusal } from '../settings/settings.js';
import { isPersonOnlyQuestionKey } from '../onboarding/setupCatalog.js';
import { isRuleDraftedCancelRow } from '../automation/cancelPosted.js';

/** The person-only question a stored settings Vorschlag answers (critic B1), or null. */
function personOnlyQuestionOf(row: { action_tool: string; payload_json: string }): string | null {
  if (!SETTINGS_WRITE_VERBS.has(row.action_tool)) return null;
  try {
    const key = (JSON.parse(row.payload_json) as { key?: unknown }).key;
    return isPersonOnlyQuestionKey(key) ? (key as string) : null;
  } catch {
    return null;
  }
}
import {
  agentDecisionGrantFor,
  carriesOwnerWord,
  grantExclusionFor,
  grantReachExclusion,
  ownerCanGrantHint,
  ownerWordGrantFor,
  ownerWordHint,
  parseOwnerWord,
  ownerWordBeforeDraftMs,
  ownerWordExcludedFamilies,
  ownerWordExclusionFor,
  type AgentDecisionGrant,
  type GrantExclusion,
  type OwnerWord,
  type OwnerWordExclusion,
  type OwnerWordGrant,
} from './decisionGrant.js';
import { OWNER_WORD_EXCLUDED_SETTING } from './ownerWordExcluded.js';
import { needsAtWrite, recordReader, scopeDraftRecord, tightenStoredNeeds } from './recordScope.js';
import { AGENT_DECISION_FAMILIES_SETTING, grantFamilyOf } from './grantFamilies.js';
import { WAY_BACK } from './wayBack.js';
import { boundInput, judgeOrigin, originRecord, releaseOrigin, withOrigin } from '../origin.js';

/**
 * The longest `reject_drafted_action.reason` the engine stores (governance critic F4, 2026-09-05).
 * J5.6 asked for a sentence the next session reads; 500 characters is a sentence with room, and the
 * one figure the Studio's textarea (`maxLength`) and the refusal payload (`maxLength`) both quote.
 */
export const REJECT_REASON_MAX_LENGTH = 500;

interface AgentActionRow {
  id: string;
  workspace_id: string;
  actor: string;
  dial_capability: string | null;
  action_tool: string;
  payload_json: string;
  status: string;
  idempotency_key: string | null;
  result_json: string | null;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  reject_reason: string | null;
  pin_digest: string | null;
  pin_json: string | null;
  committed_at: string | null;
  committed_pin: string | null;
  closure_kind: string | null;
  history_json: string | null;
  /** G24 K6b: the origin the row was FILED under (null on a row filed before K6b). */
  filing_origin_json?: string | null;
  /** A24 US-A24.15: the personnel rights the payload needs, decided when the row was written (null on an older row). */
  needs_json?: string | null;
}

export interface EnqueueDraftedActionInput {
  actionTool?: unknown;
  payload?: unknown;
  dialCapability?: unknown;
  idempotencyKey?: unknown;
  /**
   * D177 (critic D177-C1): the transport seam passed this draft through the verb's FULL pre-draft screen
   * (`ActionDef.prevalidate` answered nothing). Only such a draft may supersede the line's older
   * Vorschläge: one that was never validated must not withdraw one that was.
   */
  screened?: unknown;
}

/** The payload of the Vorschlag a same-key call answers with (`enqueueOnce`), or undefined when the key holds none. */
export function liveDraftPayload(ctx: WorkspaceContext, actionTool: string, idempotencyKey: string): Record<string, unknown> | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT payload_json FROM agent_action
        WHERE workspace_id = ? AND action_tool = ? AND idempotency_key = ? AND status <> 'stale'
        ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, actionTool, idempotencyKey) as { payload_json: string } | undefined;
  if (row === undefined) return undefined;
  try {
    return JSON.parse(row.payload_json) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Enqueue a drafted action into the inbox. This is the ENGINE seam the write dispatch calls at
 * integration when `decideAction` returns `draft`; there is deliberately no agent-facing "draft this"
 * tool (§5: the agent reaches the customization/financial surface through the same verbs a human does,
 * and the dial routes them, never a side door). The stored `payload` is the FULL input the underlying
 * verb will be replayed with, `workspaceId` included, so approval is a faithful re-execution.
 */
export function enqueueDraftedAction(ctx: WorkspaceContext, input: EnqueueDraftedActionInput): Result {
  return enqueueOnce(ctx, input, false);
}

function enqueueOnce(ctx: WorkspaceContext, input: EnqueueDraftedActionInput, retried: boolean): Result {
  const guard = requireString(input.actionTool, 'actionTool');
  if (guard) return guard;
  const actionTool = input.actionTool as string;
  if (typeof input.payload !== 'object' || input.payload === null || Array.isArray(input.payload)) {
    return err('invalid_input', { field: 'payload' });
  }
  // K6B-R2-M1: a bound origin files the very copy the gate judges; an input that cannot be copied is not plain data.
  const payload = boundInput(ctx.origin, input.payload as Record<string, unknown>);
  if (payload === null) return err('invalid_input', { field: 'payload', reason: 'plain data only' });
  // G24 K6b (US-G24.46, rulings R38, R40): every filing is judged by the origin gate of its verb, on every filing
  // path (the seam's and the engine's alike), so a filing the gate would refuse is refused and never stored; the
  // origin (never missing: `makeContext` defaults it to `host`) is recorded with the row below.
  const refused = judgeOrigin(actionTool, ctx.origin, payload, { phase: 'filing', actor: ctx.actor, workspaceId: ctx.workspaceId, ctx });
  if (refused !== undefined) return refused;
  const dialCapability = typeof input.dialCapability === 'string' ? input.dialCapability : null;
  const idempotencyKey =
    typeof input.idempotencyKey === 'string'
      ? input.idempotencyKey
      : typeof payload.idempotencyKey === 'string'
        ? (payload.idempotencyKey as string)
        : null;

  // §H-IDEMPOTENT ON THE DRAFT ITSELF (F-08 c). The underlying verb is idempotent on its key, and until
  // 2026-09-05 the draft in front of it was not: a same-key replay at `ask` minted a second Vorschlag
  // (J3.10), so the human saw two proposals for one booking and had to clear both. A replay now answers
  // with the row the key already minted: a pending one (the natural case: the agent retried while the
  // human had not yet decided), an executed one (the verb's own key would return the same result), or
  // a rejected one (the human already said no; a second proposal with the SAME payload is not a new
  // question). Pending wins over a resolved row so the queue never gains a duplicate. Read-then-insert
  // is atomic enough here: one synchronous connection, no second writer inside the process.
  if (idempotencyKey !== null) {
    const existing = ctx.store.db
      .prepare(
        `SELECT * FROM agent_action
          WHERE workspace_id = ? AND action_tool = ? AND idempotency_key = ? AND status <> 'stale'
          ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC, id DESC
          LIMIT 1`,
      )
      .get(ctx.workspaceId, actionTool, idempotencyKey) as
      | AgentActionRow
      | undefined;
    // N01 US-N01.5 (§H-IDEMPOTENT, one key, one meaning): every replay below answers the row the key
    // already minted, or the act the key was already spent on, so it is an answer only for the same
    // arguments. The identity is the verb's own (`verbArgsIdentity`), the one the registry boundary
    // compares, under the workspace's free-text policy.
    const identity = verbArgsIdentity(actionTool, payload);
    const policy = freeTextPolicy(ctx);
    let voided = false;
    // Critic N1: a pending Vorschlag whose pinned record changed since it was drafted is VOID, and the
    // same-key proposal that arrives now is the "propose again" the refusal asks for. The old row goes
    // `stale` (never approvable again) and a fresh one is minted below with the record as it is now,
    // so the person decides on what will actually run. A stale row is never a replay target.
    // D165: a pending row whose replay already committed (a process died before its status flip) and
    // whose pin reads what its own act left is the replay target too (`settleable`), never voided over
    // the act's own move.
    // N01 critic finding 6: the void comes FIRST, so a re-proposal with other arguments still leaves the
    // unsettleable row stale (never pending behind the refusal), and is then refused below.
    const settles = existing !== undefined && existing.status === 'pending' ? settleable(ctx, existing, payload) : true;
    if (existing !== undefined && existing.status === 'pending' && !settles) {
      // D165 round 2 (critic finding 4): a void that lost its compare-and-set means another
      // process committed this row's act (or resolved it) since the read above. Never mint a
      // second pending row beside it: read again and answer from the row as it is now. The draft
      // seam runs this inside an IMMEDIATE transaction, where no other process can commit in
      // between; the engine seam holds without one too.
      if (!markStale(ctx, existing)) return lostRace(existing, () => enqueueOnce(ctx, input, true), retried);
      voided = true;
    }
    if (existing !== undefined) {
      // Free text the act KEEPS may be reworded, never added or dropped, as long as nothing ran under the key: the answer
      // would otherwise be the stored proposal, without a word that it holds no reason.
      const spentKey = ctx.store.recordedIdempotencyArgs(ctx.workspaceId, actionTool, idempotencyKey) !== undefined;
      const fields = draftArgsDiffer(actionTool, existing, identity, excludedFreeText(actionTool, policy), spentKey);
      if (fields.length > 0) {
        return idempotencyKeyConflict(idempotencyKey, actionTool, fields, { actionId: existing.id, status: voided ? 'stale' : existing.status });
      }
    }
    // The key spent DIRECTLY (outside any Vorschlag), on other arguments: the approval of this proposal
    // could only replay that other act, so it is refused here, before anything is drafted.
    const spent = ctx.store.recordedIdempotencyArgs(ctx.workspaceId, actionTool, idempotencyKey);
    if (spent !== undefined) {
      const fields = differingArgs(spent, identity, excludedFreeText(actionTool, policy));
      if (fields.length > 0) return idempotencyKeyConflict(idempotencyKey, actionTool, fields);
    }
    if (existing !== undefined && !voided) {
      if (existing.status === 'pending' && existing.pin_digest !== null) {
        return ok({ actionId: existing.id, status: existing.status, replayed: true });
      }
      // A24 US-A24.15: the stored answer and the decider's sentence are part of the record (`recordScope.ts`).
      const open = recordReader(ctx).actionWithheldBy(existing.id) === null;
      let result: Result | undefined;
      // H2: a payment file also needs the rights of the verb that made it.
      if (open && existing.status === 'executed' && existing.result_json !== null && paymentFileWithheldBy(ctx, existing) === null) {
        try {
          result = answerForReader(ctx, existing.action_tool, existing.result_json);
        } catch {
          result = undefined;
        }
        const spoilt = storedAnswerRefusal(ctx, existing);
        if (spoilt !== null) return spoilt;
      }
      return ok({
        actionId: existing.id,
        status: existing.status,
        replayed: true,
        ...(result !== undefined ? { result } : {}),
        ...(open && existing.reject_reason !== null ? { rejectReason: existing.reject_reason } : {}),
      });
    }
  }

  // WHAT YOU APPROVED IS WHAT RUNS (critic N1): pin the records this act will consume, so approval
  // can refuse when they changed after the proposal, and freeze the figures the card shows.
  const pin = pinFor(ctx, actionTool, payload);
  const id = ctx.ids.next('agent_action');
  ctx.store.db
    .prepare(
      `INSERT INTO agent_action
         (id, workspace_id, actor, dial_capability, action_tool, payload_json, status, idempotency_key, created_at, pin_digest, pin_json, filing_origin_json, needs_json)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      ctx.actor,
      dialCapability,
      actionTool,
      JSON.stringify(payload),
      idempotencyKey,
      ctx.clock.now(),
      pin?.digest ?? null,
      pin === undefined ? null : JSON.stringify(pin.figures),
      JSON.stringify(originRecord(ctx.origin)),
      // A24 US-A24.15: what a reader needs to see this payload, decided now and kept with the row (`recordScope.ts`).
      JSON.stringify(needsAtWrite(ctx, actionTool, payload)),
    );
  const superseded = input.screened === true ? supersedeOlderLineDrafts(ctx, actionTool, payload, id) : [];
  return ok({ actionId: id, status: 'pending', replayed: false, ...(superseded.length > 0 ? { supersededActionIds: superseded } : {}) });
}

/** D177 (A39 §16.1): the bank-line verbs whose Vorschläge one line holds at most one of. */
export const LINE_DECISION_DRAFT_TOOLS: readonly string[] = ['book_bank_line', 'ignore_bank_line'];

/** D177: the reason an older Vorschlag of a line carries once a newer one replaced it. */
export const DRAFT_SUPERSEDED_REASON = 'ersetzt';

/**
 * D177 (A39 §16.1, D177 point 8): ONE PENDING VORSCHLAG PER BANK LINE. A new draft that decides a bank line
 * (`book_bank_line`, `ignore_bank_line`) and passed its verb's full pre-draft screen (`screened`, critic
 * D177-C1) resolves every OLDER pending draft of either verb naming the same line BY THE SAME ACTOR (critic
 * D177-C4, owner ruling: another seat's Vorschlag stays; `list_bank_inbox` names the newest) as `rejected`
 * with the reason "ersetzt", stamped by the drafting actor and moment. The drafting call of each one is
 * backfilled in the trace as `reject_drafted_action` records a rejection, with its `entity_ref` naming the
 * NEW draft's id (critic D177-C3: which Vorschlag replaced it). The defect this closes: one line held two
 * pending drafts, the older unbookable, and the Studio showed that one. A row whose approval already
 * committed (`committed_at`) is left alone: it can no longer be rejected (D165). Tenant-bound. Returns the
 * ids it resolved.
 */
function supersedeOlderLineDrafts(ctx: WorkspaceContext, actionTool: string, payload: Record<string, unknown>, newId: string): string[] {
  if (!LINE_DECISION_DRAFT_TOOLS.includes(actionTool)) return [];
  const bankTxnId = payload.bankTxnId;
  if (typeof bankTxnId !== 'string' || bankTxnId.length === 0) return [];
  const older = ctx.store.db
    .prepare(
      `SELECT id, payload_json FROM agent_action
        WHERE workspace_id = ? AND status = 'pending' AND committed_at IS NULL AND id <> ? AND actor = ?
          AND action_tool IN (${LINE_DECISION_DRAFT_TOOLS.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, newId, ctx.actor, ...LINE_DECISION_DRAFT_TOOLS) as { id: string; payload_json: string }[];
  const resolve = ctx.store.db.prepare(
    `UPDATE agent_action
        SET status = 'rejected', resolved_at = ?, resolved_by = ?, reject_reason = ?, closure_kind = 'superseded'
      WHERE workspace_id = ? AND id = ? AND status = 'pending' AND committed_at IS NULL`,
  );
  const done: string[] = [];
  for (const row of older) {
    let named: unknown;
    try {
      named = (JSON.parse(row.payload_json) as { bankTxnId?: unknown }).bankTxnId;
    } catch {
      continue;
    }
    if (named !== bankTxnId) continue;
    const now = ctx.clock.now();
    if (resolve.run(now, ctx.actor, DRAFT_SUPERSEDED_REASON, ctx.workspaceId, row.id).changes === 0) continue;
    // Critic D177-R4-1: the row keeps the closure in its history.
    appendDraftHistory(ctx, row.id, { event: 'closed', kind: 'superseded', at: now, by: ctx.actor, reason: DRAFT_SUPERSEDED_REASON, replacedBy: newId });
    // Critic D177-C3: the trace names the Vorschlag that replaced it.
    backfillDraftingCall(ctx, row.id, newId);
    done.push(row.id);
  }
  return done;
}

/**
 * pending -> stale: the row can never be approved again, and its drafting call shows why. Only when the
 * row's commit mark is still what the caller judged (D165 critic finding 5): under D12 a second
 * process may be replaying this very row, and a commit of its act that lands between the caller's read
 * and this write must not be voided by a judgement made without it.
 */
function markStale(ctx: WorkspaceContext, row: AgentActionRow): boolean {
  const voided = ctx.store.db
    .prepare(
      `UPDATE agent_action
          SET status = 'stale', resolved_at = ?, resolved_by = ?
        WHERE workspace_id = ? AND id = ? AND status = 'pending'
          AND committed_at IS ? AND committed_pin IS ?`,
    )
    .run(ctx.clock.now(), ctx.actor, ctx.workspaceId, row.id, row.committed_at, row.committed_pin);
  if (voided.changes === 0) return false;
  backfillDraftingCall(ctx, row.id, undefined);
  return true;
}

/**
 * A `markStale` that did not void (D165 round 2, critic finding 4): the row moved under the caller (a
 * second process committed its act, which stamped a new mark, or resolved it). The caller's judgement
 * was made on the row as it WAS, so it is made again, once, on the row as it is now: the re-run reads
 * the row afresh and answers from it (executed, rejected, stale, or a pending row whose act committed
 * and now settles). Moving twice in a row means another process is replaying it right now: nothing
 * ran here, and the answer is the retryable `store_busy` every verb gives a lost race.
 */
function lostRace(row: AgentActionRow, again: () => Result, retried: boolean): Result {
  if (!retried) return again();
  return err('store_busy', {
    actionId: row.id,
    retryable: true,
    partial: false,
    message: 'the drafted action changed twice while it was being judged; nothing ran, try again',
  });
}

/**
 * The `vorschlag_stale` refusal: the code, the action, and the sentence in both languages. A row without a stored pin only
 * ever goes stale because its verb is pinned now (`pinChanged`), so it says that (`reason: no_pin`), never «changed».
 */
function staleRefusal(row: AgentActionRow): Result {
  return err('vorschlag_stale', {
    actionId: row.id,
    actionTool: row.action_tool,
    ...(row.pin_digest === null ? { reason: 'no_pin', message: VORSCHLAG_NO_PIN_MESSAGE } : { message: VORSCHLAG_STALE_MESSAGE }),
  });
}

/**
 * True when the pinned records changed since the Vorschlag was drafted. A row with no pin for a verb that needs none is
 * never stale. D309: a row with no pin for a call that is pinned NOW (drafted by a build that did not pin the verb yet,
 * or before a setting made the act read the record) cannot say what the person saw, so it asks once more; never once its
 * act ran in part.
 */
function pinChanged(ctx: WorkspaceContext, row: AgentActionRow, payload: Record<string, unknown>): boolean {
  if (row.pin_digest === null) return row.committed_at === null && pinFor(ctx, row.action_tool, payload) !== undefined;
  const current = pinFor(ctx, row.action_tool, payload)?.digest;
  if (current === row.pin_digest) return false;
  // D165: a row whose replay committed before a crash is unchanged when the pin reads what the act's
  // own last committed transaction left; only somebody else's change counts.
  return !(row.committed_pin !== null && current === row.committed_pin);
}

/**
 * The list's `changedSinceProposal` (it can no longer be approved): on every pending row that carries a pin, and on one
 * without a pin only when true, with `staleReason: no_pin` (R1-3: nothing is known to have changed), which a voided one keeps.
 */
function changedSince(changed: boolean, row: AgentActionRow): { changedSinceProposal?: boolean; staleReason?: 'no_pin' } {
  if (row.status === 'stale' && row.pin_digest === null) return { staleReason: 'no_pin' };
  if (row.status !== 'pending' || (row.pin_digest === null && !changed)) return {};
  return { changedSinceProposal: changed, ...(row.pin_digest === null ? { staleReason: 'no_pin' as const } : {}) };
}

/**
 * Thrown by an approval's commit mark when the row was rejected or voided by another process after this
 * approval's checks. The throw rolls back the act's transaction it was to mark.
 */
class DraftedActionResolvedMeanwhile extends Error {
  constructor(actionId: string) {
    super(`drafted action ${actionId} was rejected or voided by another process while its approval ran; nothing of the act committed`);
    this.name = 'DraftedActionResolvedMeanwhile';
  }
}

/**
 * D196: the refusal for a Vorschlag the owner's grant does not cover. `permission_denied` on
 * `manage_agent_dial`, so every face points the agent to where a person decides (`approveAt`).
 */
function outsideGrant(actionId: string, row: AgentActionRow, excluded: GrantExclusion): Result {
  // D213 R3: a verb of a family the owner has not opened names the setting that would open it.
  const family = excluded === 'family_not_granted' ? grantFamilyOf(row.action_tool) : null;
  return err('permission_denied', {
    capability: 'manage_agent_dial',
    actionId,
    reason: 'outside_grant',
    grantExclusion: excluded,
    actionTool: row.action_tool,
    dialCapability: row.dial_capability,
    ...(family !== null ? { grantFamily: family, ownerCanGrant: { setting: AGENT_DECISION_FAMILIES_SETTING, value: family, path: '/setup', where: 'Studio > Einrichtung > Einstellungen > Agent' } } : {}),
    ...(excluded === 'no_review_digest' ? { field: 'expectReviewSha256', fix: 'draft it again with the reviewSha256 of settlement_review for the same period as expectReviewSha256' } : {}),
    message: 'the owner\'s grant does not cover this proposal; a person decides it in the Studio',
  });
}

/**
 * D209 amendment (owner, 18.11.2026): the refusal for a Vorschlag the owner's word never approves (a family in
 * `agent.owner_word_excluded`, or a row whose family cannot be read). `permission_denied` on
 * `manage_agent_dial`, so every face adds where a person approves it (`approveAt`).
 */
function outsideOwnerWord(actionId: string, row: AgentActionRow, excluded: OwnerWordExclusion): Result {
  return err('permission_denied', {
    capability: 'manage_agent_dial',
    actionId,
    reason: 'owner_word_excluded',
    ownerWordExclusion: excluded.kind,
    ...(excluded.kind === 'excluded_family' ? { family: excluded.family, families: excluded.families } : {}),
    actionTool: row.action_tool,
    dialCapability: row.dial_capability,
    setting: OWNER_WORD_EXCLUDED_SETTING,
    message:
      excluded.kind === 'excluded_family'
        ? `the owner's word never approves this kind of proposal (${excluded.family}); ask the owner to approve it with their own click in the Studio`
        : excluded.kind === 'template_person_only'
          ? 'a booking template is saved only by a person\'s own click in the Studio, never on the owner\'s word'
          : 'the kind of this proposal cannot be read, so the owner\'s word does not approve it; ask the owner to approve it with their own click in the Studio',
  });
}

/** D196 item 9: the setting that asks the agent for a reason when it rejects under the owner's grant. */
export const REJECT_REASON_SETTING = 'agent.reject_reason';

/**
 * Whether a rejection under the owner's grant needs a reason (`agent.reject_reason`, `optional` by default since D204; a team may set `required`).
 * A stored value that cannot be read resolves to `required`, the conservative side.
 */
export function grantRejectNeedsReason(ctx: WorkspaceContext): boolean {
  try {
    return getSetting<string>(ctx, REJECT_REASON_SETTING) !== 'optional';
  } catch {
    return true;
  }
}

/**
 * D196 (critic L1): thrown by an approval's commit mark, or inside a rejection's own transaction (item 9),
 * when the owner's grant was revoked meanwhile.
 */
class DecisionGrantRevokedMeanwhile extends Error {
  constructor(actionId: string) {
    super(`the owner's grant for agent decisions was revoked while drafted action ${actionId} was being decided; nothing of the decision committed`);
    this.name = 'DecisionGrantRevokedMeanwhile';
  }
}

/**
 * Whether a pending row may still be approved (or answered as the replay target): its pin reads what
 * the person approved, or (D165) what its own committed act left. One fallback, for a row that crashed
 * under a build from before the commit mark (critic finding 3): the verb's own completed memo under
 * (stored key, approved verb). That memo is written in the same transaction as the act it records, so
 * it is found only for an act that completed, and its replay writes nothing.
 */
function settleable(ctx: WorkspaceContext, row: AgentActionRow, payload: Record<string, unknown>): boolean {
  return !pinChanged(ctx, row, payload) || completedMemo(ctx, row, payload);
}

/** The verb's own completed memo under the stored key: the pre-D165 crash check, kept as a fallback. */
function completedMemo(ctx: WorkspaceContext, row: AgentActionRow, payload: Record<string, unknown>): boolean {
  const key = row.idempotency_key ?? (typeof payload.idempotencyKey === 'string' ? payload.idempotencyKey : null);
  if (key === null) return false;
  return ctx.store.recallIdempotent<unknown>(ctx.workspaceId, key, row.action_tool) !== undefined;
}

/**
 * The arguments a same-key proposal changes against the row it would replay (N01 US-N01.5), sorted;
 * empty for the same call. A stored payload that does not parse answers empty, so such a row replays
 * exactly as before and its approval keeps reporting `corrupt_drafted_action`.
 */
function draftArgsDiffer(actionTool: string, row: AgentActionRow, identity: ArgsIdentity, excluded: readonly string[], spentKey: boolean): string[] {
  let stored: unknown;
  try {
    stored = JSON.parse(row.payload_json);
  } catch {
    return [];
  }
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return [];
  const drafted = verbArgsIdentity(actionTool, stored as Record<string, unknown>);
  const kept = spentKey ? [] : keptFreeTextOf(actionTool).filter((f) => (f in drafted.fieldHashes) !== (f in identity.fieldHashes));
  return differingArgs(drafted, identity, excluded.filter((f) => !kept.includes(f)));
}

/**
 * A24 US-A24.15: the stored answer of an executed Vorschlag is part of its record, and deciding (`manage_agent_dial`)
 * is not the drafted verb's own right. So a second approve replays the stored answer only to a caller the record
 * withholds nothing from (`recordScope.ts`); anyone else learns that it ran, and which right the answer needs.
 */
function storedAnswer(ctx: WorkspaceContext, row: AgentActionRow): Result {
  const by = recordReader(ctx).actionWithheldBy(row.id);
  const withheld = by !== null ? { resultWithheld: by } : paymentFileWithheldBy(ctx, row);
  if (withheld !== null) return ok({ actionId: row.id, status: 'executed', ...withheld });
  if (row.result_json === undefined || row.result_json === null) return ok({ actionId: row.id, status: 'executed' });
  return storedAnswerRefusal(ctx, row) ?? answerForReader(ctx, row.action_tool, row.result_json);
}

/** A stored answer, cut to what THIS caller may read: every verb whose answer depends on the reader cuts here too. */
function answerForReader(ctx: WorkspaceContext, verb: string, json: string): Result {
  // The payroll field map too, as the write dispatch applies it to a fresh answer (A24 US-A24.9, D296 F6).
  return maskPayrollOutcome(verb, fieldAnswerForReader(ctx, verb, refundAnswerForReader(ctx, JSON.parse(json) as Result)), (c) => ctx.capabilities.assert(c as Capability).ok);
}

/**
 * US-A18.13: a stored supplier payment file is money when it leaves again. It is handed out a second time only
 * while its run may still be paid (not paid, not discarded, no supplier on hold), exactly as the verb itself answers.
 * US-Q02.3: a wage file the same way, while everything it pays still stands.
 */
function storedAnswerRefusal(ctx: WorkspaceContext, row: AgentActionRow): Err | null {
  if (WAGE_FILE_TOOLS.has(row.action_tool)) return storedPayFileRefusal(ctx, parsedOr(row.result_json, null));
  if (row.action_tool !== 'generate_pain001') return null;
  return storedPain001Refusal(ctx, parsedOr<{ batchId?: unknown }>(row.payload_json, {}).batchId);
}

/** The payroll verbs whose stored answer carries a payment file. */
const WAGE_FILE_TOOLS: ReadonlySet<string> = new Set(['payroll_advance_post', 'payroll_net_pay']);

const carriesPaymentFile = (tool: string): boolean => tool === 'generate_pain001' || WAGE_FILE_TOOLS.has(tool);

function parsedOr<T>(json: string | null | undefined, otherwise: T): T {
  try {
    return (JSON.parse(json ?? 'null') as T | null) ?? otherwise;
  } catch {
    return otherwise;
  }
}

/**
 * US-A18.13 (H2, ERP-ERRORS-2312): deciding Vorschläge is not the right to hold a payment file. What stands between this
 * caller and the file, or null: the first right of the drafted verb they lack, or the verb itself where their role has it
 * blocked (D281). The file goes only to whoever the verb itself would give it.
 */
function paymentFileWithheldBy(ctx: WorkspaceContext, row: AgentActionRow): { resultWithheld: string; actionBlocked?: true } | null {
  if (!carriesPaymentFile(row.action_tool)) return null;
  const missing = requiredCapabilitiesFor(row.action_tool, {}).find((c) => !ctx.capabilities.assert(c).ok);
  if (missing !== undefined) return { resultWithheld: missing };
  // The door's second question: an action blocked for the caller's role gives its file to nobody in that role.
  return actionBlockRefusal(ctx, ctx.actor, row.action_tool) === null ? null : { resultWithheld: row.action_tool, actionBlocked: true };
}

/**
 * US-A18.13 (H3, ERP-ERRORS-2312): AN ACT THAT RAN CLOSES ITS CARD. A process death between the act's commit and the
 * flip leaves the row pending; once the run is paid or discarded, or the wage entry reversed, the replay refuses the file
 * and a rejection is refused over the mark, so nothing could close it. The act's own kept answer, or undefined: only on a
 * row an earlier attempt marked, only when that answer exists, and only when the replay refused exactly because the
 * file is not handed out again. Any other refusal (a missing right, say) leaves the card open.
 */
function answerOfSettledFile(ctx: WorkspaceContext, row: AgentActionRow, payload: Record<string, unknown>, refused: Err): Result | undefined {
  if (row.committed_at === null || !carriesPaymentFile(row.action_tool)) return undefined;
  const kept = row.action_tool === 'generate_pain001'
    ? storedPain001Answer(ctx, payload['batchId'], payload['idempotencyKey'])
    : storedPayFileAnswer(ctx, row.action_tool, payload);
  if (kept === undefined || !kept.ok) return undefined;
  const why = storedAnswerRefusal(ctx, { ...row, result_json: JSON.stringify(kept) });
  return why !== null && why.error === refused.error ? kept : undefined;
}

function loadAction(ctx: WorkspaceContext, actionId: string): AgentActionRow | undefined {
  // §H-TENANT: the workspace is part of the lookup key, so an action id from another workspace reads
  // as not-found rather than leaking or acting across tenants.
  return ctx.store.db
    .prepare('SELECT * FROM agent_action WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, actionId) as AgentActionRow | undefined;
}

export interface ListDraftedActionsInput {
  status?: unknown;
}

const ACTION_STATUSES = new Set(['pending', 'executed', 'rejected', 'stale']);

/**
 * The queue's read face (design §5 finding 3: A26 §6 designed a queue no transport could list). The
 * payload is returned PARSED so every consumer (the Vorschläge tab, the dock card, G15's hub) renders
 * one shape; the raw stored string stays an implementation detail. Default: pending only, oldest
 * first, because the oldest pending draft is the one at risk of becoming stale (design row 9.3).
 */
/** The payload keys that name a contact, resolved to its name for the card (critic phase0-installable r2). */
const CONTACT_ID_KEYS: readonly string[] = ['vendorId', 'contactId', 'customerId', 'debtorId'];
/** The payload keys that name a lot or a serial number, and their table. */
const PROJECT_ID_KEYS: readonly (readonly [string, 'project' | 'project_phase'])[] = [['projectId', 'project'], ['phaseId', 'project_phase']];
const TRACKED_ID_KEYS: readonly (readonly [string, 'lot' | 'serial'])[] = [['lotId', 'lot'], ['serialId', 'serial']];

/**
 * The human names behind the contact ids a payload carries, keyed by payload key. A drafted
 * `set_creditor_bank_profile` names its vendor by contact id only, so the approver could not see WHICH
 * vendor's IBAN was being redirected without opening the details (critic phase0-installable r2, UX).
 * Read-only, tenant-scoped, and additive: the payload itself stays exactly what the approval replays.
 * An id that resolves to no contact in THIS workspace is simply absent (the raw id still shows).
 */
function payloadLabelsOf(ctx: WorkspaceContext, payload: Record<string, unknown>): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const key of CONTACT_ID_KEYS) {
    const id = payload[key];
    if (typeof id !== 'string' || id.length === 0) continue;
    const row = ctx.store.db
      .prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, id) as { name: string | null } | undefined;
    if (row !== undefined && typeof row.name === 'string' && row.name.length > 0) labels[key] = row.name;
  }
  // A lot or a serial number reads as its number and its item, for a seat that may read them (`lot_list`).
  for (const [key, table] of TRACKED_ID_KEYS) {
    const id = payload[key];
    if (typeof id !== 'string' || id.length === 0 || !ctx.capabilities.assert('read_master_data').ok) continue;
    const row = ctx.store.db
      .prepare(`SELECT t.number AS number, i.name AS name FROM ${table} t JOIN item i ON i.workspace_id = t.workspace_id AND i.id = t.item_id WHERE t.workspace_id = ? AND t.id = ?`)
      .get(ctx.workspaceId, id) as { number: string; name: string } | undefined;
    if (row !== undefined) labels[key] = `${row.number} · ${row.name}`;
  }
  // US-J02.9: which job goods are taken for, and which phase of it, for a seat that may read projects (`project_get`).
  for (const [key, table] of PROJECT_ID_KEYS) {
    const id = payload[key];
    if (typeof id !== 'string' || id.length === 0 || !ctx.capabilities.assert('read_master_data').ok) continue;
    const row = ctx.store.db.prepare(`SELECT name FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) as { name: string | null } | undefined;
    if (typeof row?.name === 'string' && row.name.length > 0) labels[key] = row.name;
  }
  // US-D03.40: which lines of a Lieferschein come back, as quantity and words, for a seat that may read the order.
  if (Array.isArray(payload.dnLineIds) && ctx.capabilities.assert('read_sales').ok) {
    const lineOf = ctx.store.db.prepare(
      `SELECT dl.qty, COALESCE(sl.description, i.name) AS name FROM dn_line dl
         JOIN so_line sl ON sl.workspace_id = dl.workspace_id AND sl.id = dl.so_line_id
         LEFT JOIN item i ON i.workspace_id = sl.workspace_id AND i.id = sl.item_id
        WHERE dl.workspace_id = ? AND dl.delivery_note_id = ? AND dl.id = ?`,
    );
    const lines = payload.dnLineIds.map((id) => lineOf.get(ctx.workspaceId, String(payload.deliveryNoteId), String(id)) as { qty: number; name: string | null } | undefined);
    if (lines.length > 0 && lines.every((l) => l !== undefined)) labels.dnLineIds = lines.map((l) => `${(l?.qty ?? 0) / 1000} × ${l?.name ?? ''}`).join(', ');
  }
  return labels;
}

/**
 * US-D00.14a: the bill lines of a waiting `record_expense` whose account or VAT code the item gives, as they would be
 * booked now (the pin holds the item, so an approval books exactly these). Absent when every line states its own.
 */
function filledLinesOf(ctx: WorkspaceContext, row: AgentActionRow, payload: Record<string, unknown>): { filledLines?: FilledBillLine[] } {
  if (row.status !== 'pending' || row.action_tool !== 'record_expense') return {};
  const filledLines = filledBillLines(ctx, payload);
  return filledLines.length > 0 ? { filledLines } : {};
}

/** D02 7e: the supplier prices a waiting `po_upsert` states and a waiting `po_send` would teach, as they stand now. */
function taughtPricesFor(ctx: WorkspaceContext, row: AgentActionRow, payload: Record<string, unknown>): { taughtPrices?: TaughtPriceView[] } {
  if (row.status !== 'pending') return {};
  const taughtPrices = taughtPricesOf(ctx, row.action_tool, payload);
  return taughtPrices.length > 0 ? { taughtPrices } : {};
}

/** D02 7h: the lines of a waiting call-off that would not go where the agreement says, as they stand now. */
function otherPlacesFor(ctx: WorkspaceContext, row: AgentActionRow, payload: Record<string, unknown>): { otherPlaces?: OtherPlaceView[] } {
  if (row.status !== 'pending') return {};
  const otherPlaces = otherPlacesOf(ctx, row.action_tool, payload);
  return otherPlaces.length > 0 ? { otherPlaces } : {};
}

export function listDraftedActions(ctx: WorkspaceContext, input: ListDraftedActionsInput): Result {
  const status = typeof input.status === 'string' ? input.status : 'pending';
  if (!ACTION_STATUSES.has(status)) {
    return err('invalid_input', { field: 'status', allowed: [...ACTION_STATUSES] });
  }
  const rows = ctx.store.db
    .prepare('SELECT * FROM agent_action WHERE workspace_id = ? AND status = ? ORDER BY created_at ASC, id ASC')
    .all(ctx.workspaceId, status) as AgentActionRow[];
  // A24 US-A24.15: one reader for the whole list; every row goes through the one row-level wrapper (`recordScope.ts`).
  const reader = recordReader(ctx);
  const payersShown = seesPayers(ctx);
  return ok({
    actions: rows.map((row) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        // A corrupt payload still lists (the row exists and a human must be able to reject it).
      }
      let figures: VorschlagFigures | null = null;
      try {
        figures = row.pin_json === null ? null : (JSON.parse(row.pin_json) as VorschlagFigures | null);
        // A closed proposal keeps the figure it was closed with; a waiting or executed one names what it books or booked.
        if (row.status === 'pending' || row.status === 'executed') figures = withLiveAmount(ctx, row.action_tool, payload, figures);
        if (row.status === 'pending') figures = withDepartures(ctx, row.action_tool, payload, figures);
      } catch {
        figures = null;
      }
      // A personnel field is shown only to whoever holds its right (`access.agent_record_scope`). A payload withheld
      // whole takes its labels and figures with it; a record withheld in any part takes every free text with it (the
      // agent's reason, the decider's reason, the history's quotes). The card still lists who proposed what.
      const shown = scopeDraftRecord(reader, {
        verb: row.action_tool,
        payload,
        needsJson: row.needs_json,
        figures,
        rejectReason: row.reject_reason,
        historyJson: row.history_json,
        labelsOf: (scoped) => ({ ...payloadLabelsOf(ctx, scoped), ...(row.action_tool === 'vat_no_code_state' && row.status === 'pending' && ctx.capabilities.assert('read_books').ok ? noCodeWordLabels(ctx, scoped) : {}) }),
      });
      // A42: the payers of a drafted settlement document, for a reader who may not see them, on what the record scope left.
      const view = payersShown ? { args: shown.payload, hidden: false } : withoutPayers(row.action_tool, shown.payload);
      return {
        actionId: row.id,
        actor: row.actor,
        // A person's own request (a second person for cancelling): who asks, by name.
        ...(row.actor !== 'system' && !isGovernedSeat(ctx.store, row.actor) ? { askedBy: describeActor(ctx, row.actor) } : {}),
        dialCapability: row.dial_capability,
        actionTool: row.action_tool,
        // The payers of a drafted settlement document, for a reader who may not see them (`payerView.ts`): the
        // view only, the approval replays the stored payload.
        payload: view.args,
        ...(shown.withheld !== undefined ? { withheld: shown.withheld } : {}),
        ...(view.hidden ? { payersHidden: true } : {}),
        payloadLabels: shown.payloadLabels,
        // Named only where the row is shown whole: a withheld payload takes these lines with it.
        ...(shown.withheld === undefined ? { ...filledLinesOf(ctx, row, payload), ...taughtPricesFor(ctx, row, payload), ...otherPlacesFor(ctx, row, payload) } : {}),
        // N01 US-N01.8: the agent's own sentence on why it proposes this (transport-only, never part of
        // the act's arguments), shown quoted on the card; null when it gave none.
        agentReason: shown.agentReason,
        // Critic N1: the key figures of the record as it stood when the agent proposed this, and
        // whether it has changed since (a pending row only): the card shows what is being approved.
        figures: shown.figures,
        // D165: measured against what the act's own committed transactions left, when it ran in part.
        // D309: a row without a pin says it only when the call is pinned now.
        ...changedSince(row.status === 'pending' && pinChanged(ctx, row, payload), row),
        // D165: the moment the replay first committed, on a row whose act ran (in whole or in part)
        // before a crash, or before it was voided.
        ...(row.committed_at !== null ? { committedAt: row.committed_at } : {}),
        status: row.status,
        createdAt: row.created_at,
        resolvedAt: row.resolved_at,
        resolvedBy: row.resolved_by,
        rejectReason: shown.rejectReason,
        // D177 (critic R4): a system closure's kind (null for a person's rejection) and the row's history of
        // closures and revives, oldest first.
        closureKind: row.closure_kind,
        history: shown.history,
      };
    }),
  });
}

export interface ResolveDraftedActionInput {
  actionId?: unknown;
  /**
   * D103's grant arm: `true` approves AND records the standing per-capability grant ("künftig
   * automatisch") as the SAME single-row dial write `set_agent_dial` performs, with the same
   * attribution and the same revocation path. Absent or false is a plain approve.
   */
  allowFuture?: unknown;
  /**
   * Reject only (F-08, J5.6): the human's optional sentence on WHY. Stored on the row, shown in the
   * queue's rejected list and in the trace beside the drafting call, so the next session reads it.
   */
  reason?: unknown;
  /**
   * Approve only, an agent seat only (D209): the owner's own words that approved this Vorschlag, verbatim
   * (`quote`), and when they were said (`saidAt`, an ISO date-time). Honoured only while the owner's setting
   * `agent.approve_on_owner_word` is on; recorded on the row's history and the audit chain.
   */
  ownerWord?: unknown;
  /**
   * Approve only, a person only (D216 W8): the booking text the person EDITED on a bank-line Vorschlag
   * (`book_bank_line` with an `accounts` or `rule` target, `create_entry_for_txn`). It always wins; without it the
   * text follows `bank.booking_text` (`bookingText.ts`). At most 500 characters.
   */
  text?: unknown;
  /**
   * Approve only, a payment out only (US-A14.25): how much too much the approver accepts, per currency. Left out, that is
   * nothing, so a refund beyond the credit answers `refund_credit_moved` with its figures and stays waiting.
   */
  expectedRefundOver?: unknown;
  /** G04 §0d: on a proposed `delete_backup`: the approver was told that it is the last way back. */
  lastWayBackSeen?: unknown;
}

/**
 * D196 / D209: what lets a governed agent seat approve: the owner's standing grant, or the owner's word on
 * this one Vorschlag under the owner's-word setting.
 */
type DecisionAuthority =
  | { kind: 'grant'; grant: AgentDecisionGrant }
  | { kind: 'owner_word'; grant: OwnerWordGrant; word: OwnerWord };

/**
 * The outcome codes of an act that may have left the building without the book knowing (D165 follow-up
 * critic, R2-2 and R3-2): `send_invoice` after its transport threw, and a managed-rail
 * `payment_batch_transmit` whose submit threw (`transmit_in_doubt`). A row an earlier attempt of the
 * approval MARKED, whose replay answers one of these before any write, settles `executed` with that
 * answer as its stored result: the act ran and its outcome is unknown. It never runs the act again (the
 * replay answered before any write and an executed row is never replayed), and the record never says it
 * was sent or paid; the person resolves the outcome with the recipient or the bank.
 */
const UNKNOWN_OUTCOME_CODES: ReadonlySet<string> = new Set(['send_outcome_unknown', 'transmit_in_doubt']);

/**
 * The answer of an approval that settled an unknown outcome (critic round 3, R3-1): `ok` with
 * `status: 'executed'` because the row is resolved, and `outcomeUnknown: true` with the verb's code at the
 * top, because nobody knows whether the mail left or the payment went. No standing grant rides it.
 */
export type ApprovedWithUnknownOutcome = {
  actionId: string;
  status: 'executed';
  result: Result;
  outcomeUnknown: true;
  outcomeCode: string;
};

/**
 * Approve a drafted action: replay its verb and mark it executed (US-A26.8). Idempotent by
 * construction on `actionId` (the id IS the key): a second approve of an executed row replays the
 * stored result and writes nothing, which is the "settle" the double-call gate asserts.
 */
export function approveDraftedAction(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  input: ResolveDraftedActionInput,
): Result {
  // Only which verb it is and whether it still waits; the row itself is read, and judged, inside the transaction.
  const named =
    typeof input.actionId === 'string'
      ? (ctx.store.db.prepare('SELECT status, action_tool FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.actionId) as
          | Pick<AgentActionRow, 'status' | 'action_tool'>
          | undefined)
      : undefined;
  if (named?.status !== 'pending' || !ONE_TRANSACTION_APPROVALS.has(named.action_tool)) return approveOnce(ctx, invoke, input, false);
  return holdingAfterCommit(() => ctx.store.tx(() => approveOnce(ctx, invoke, input, false)));
}

/**
 * D309 (critic R1-1): the verbs whose approval is ONE transaction. `SqliteStore.tx` begins IMMEDIATE, so the write lock is
 * held from before the row and its pin are read until the act and the row's `executed` commit together: no other process
 * (the Studio beside `till mcp`, D12) can write in between. What follows from it:
 *  - the act's own transactions run as savepoints: one that throws undoes itself, as before;
 *  - a refusal is RETURNED, never thrown, so what it records (the row's `stale`) commits;
 *  - a second approver waits for the lock, then finds the row executed and answers its stored result; past the busy timeout
 *    it answers the retryable `store_busy` with the row still pending;
 *  - the rules that react to the act (G01) run after the COMMIT (`afterCommit.ts`), never under the lock.
 *
 * ONLY A VERB THAT WRITES NOTHING OUTSIDE THE BOOK (no mail, no file, no connection: held by the suite) and whose size a
 * person sees on the card. A run over all series or all rows of a file would keep the lock past the other process's busy
 * timeout, so it stays out, as does every act that sends (named in D309).
 */
export const ONE_TRANSACTION_APPROVALS: ReadonlySet<string> = new Set([
  'inventory_valuation_post',
  'post_vendor_bill',
  'approve_vendor_bill',
  'correct_vendor_bill_vat',
  'post_vendor_credit',
  'record_expense',
  'resolve_bill_series_missed',
  'expense_claim_approve',
  'account_axis_rule_set',
  'wage_journal_post',
  'asset_capitalise_from_bill',
  'asset_private_share_post',
  'book_cash_entry',
  'post_cash_takings',
  'sell_voucher',
  // US-J02.10: no other process may take the same containers between the look at the pin and the act.
  'container_return',
  'container_keep',
  'record_cash_count',
  'close_cash_day',
  // J06 §11.9: no other process may state a newer value between the look at the pin and the act.
  'inventory_writedown_set',
  'inventory_writedown_release',
  'inventory_writedown_takeover',
  // D344: another process can change one line of a proposed run (its level, its fee, whether it is in the run at all), and
  // the issue books what stands there. Changed after the approval looked at it, it asks again.
  'issue_dunning_run',
  // D00 US-D00.37: no other process may set another factor of the unit between the look at the pin and the act.
  'item_unit_set',
  // D00 row kopf-uom-site: nor another factor of the company's pair.
  'unit_conversion_set',
]);

function approveOnce(ctx: WorkspaceContext, invoke: ActionInvoker, input: ResolveDraftedActionInput, retried: boolean): Result {
  const guard = requireString(input.actionId, 'actionId');
  if (guard) return guard;
  const actionId = input.actionId as string;
  // D216 W8: an edited booking text is a string of at most 500 characters, and only a person's.
  if (input.text !== undefined && input.text !== null && (typeof input.text !== 'string' || input.text.length > 500)) {
    return err('invalid_input', { actionId, field: 'text', reason: 'the booking text, at most 500 characters' });
  }
  const editedText = typeof input.text === 'string' && input.text.trim() !== '' ? input.text : undefined;
  if (editedText !== undefined && isGovernedSeat(ctx.store, ctx.actor)) {
    return err('invalid_input', { actionId, field: 'text', reason: 'an edited booking text is a person\'s; an agent approves a Vorschlag as drafted' });
  }

  // D161: approving is human-only. THE GOVERNED SEAT NEVER APPROVES ANY Vorschlag, its own or another
  // agent seat's, enforced on the ACTOR (the `setAgentDial` shape), so it holds even for an embedder
  // whose context bypasses A24's step-0 denial of `manage_agent_dial`. Before the row is read, so the
  // seat learns nothing about the queue either.
  // D196: UNLESS the owner granted it (`agent.decide_proposals` = `decide`, live, `decisionGrant.ts`). The
  // grant never carries the standing dial grant (`allowFuture`): a dial row is the human act that decides
  // what drafts, and `writeDialLevel` would refuse the seat anyway.
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  // D209: the owner's word on THIS Vorschlag, for an agent seat only. A person approves under their own
  // authority, so words carried by a person's call would be a record of nothing: refused, never ignored.
  let word: OwnerWord | null = null;
  if (carriesOwnerWord(input)) {
    if (!governed) return err('invalid_input', { actionId, field: 'ownerWord', reason: 'a person approves under their own authority; ownerWord is for an agent seat' });
    const parsed = parseOwnerWord(input.ownerWord, ctx.clock.now());
    if (!parsed.ok) return err('invalid_input', { actionId, field: parsed.field, reason: parsed.reason });
    word = parsed.word;
  }
  // A call that carries the owner's word rides only the owner's-word setting, never the standing grant, so the
  // record always says which one it was. The standing grant is read here and AGAIN inside every transaction that
  // commits the decision (D196 critic L1). THE OWNER'S WORD IS NOT (D209 critic HIGH-1): it is a decision taken
  // when this call starts, like a person's click, and it reaches outbound acts (a sent invoice, a transmitted
  // payment) whose transport leaves before the act's last transaction; rolling that transaction back over a
  // revoke made the books say "never sent" about a mail that left. A revoke stops every LATER call.
  const readAuthority = (): DecisionAuthority | null => {
    if (!governed) return null;
    if (word !== null) {
      const g = ownerWordGrantFor(ctx, 'approve_drafted_action', input);
      return g === null ? null : { kind: 'owner_word', grant: g, word };
    }
    const g = agentDecisionGrantFor(ctx, 'approve_drafted_action');
    return g === null ? null : { kind: 'grant', grant: g };
  };
  const authority = readAuthority();
  // The refusal when the authority was withdrawn while the act ran (D196 critic L1; D209 the same for the setting).
  const revoked = (extra: Record<string, unknown> = {}): Result =>
    err('permission_denied', {
      capability: 'manage_agent_dial',
      actionId,
      reason: word !== null ? 'owner_word_revoked' : 'grant_revoked',
      ...extra,
      ownerCanGrant: word !== null ? ownerWordHint() : ownerCanGrantHint('approve_drafted_action'),
    });
  if (governed && authority === null) {
    // D209 critic r2 L2: a RETRY (this call already passed these checks; another process then moved the row) answers
    // from the row as it is now, never with a refusal that reads as if nothing ran.
    if (retried) {
      const now = loadAction(ctx, actionId);
      if (now?.status === 'executed') return storedAnswer(ctx, now);
      if (now?.status === 'rejected') return err('already_rejected', { actionId });
      if (now?.status === 'stale') return staleRefusal(now);
    }
    if (word !== null) return err('permission_denied', { capability: 'manage_agent_dial', actionId, reason: 'owner_word_off', ownerCanGrant: ownerWordHint() });
    return err('cannot_self_approve', { actionId, reason: 'governed_seat', ownerCanGrant: ownerCanGrantHint('approve_drafted_action') });
  }
  const grant = authority?.kind === 'grant' ? authority.grant : null;
  if (authority !== null && input.allowFuture === true) {
    return err('cannot_self_grant', { actionId, field: 'allowFuture', reason: 'an agent approving for the owner never sets a dial level' });
  }

  const row = loadAction(ctx, actionId);
  if (row === undefined) return err('not_found', { actionId });
  if (row.status === 'executed') {
    // Already done: replay the stored result rather than re-running, so approve-twice is a no-op.
    return storedAnswer(ctx, row);
  }
  if (row.status === 'rejected') return err('already_rejected', { actionId });
  if (row.status === 'stale') return staleRefusal(row);

  // D209 (critic MEDIUM-3): the owner's words approve a Vorschlag that existed, or was about to be drafted, when
  // they were written: never earlier than `agent.owner_word_before_draft_minutes` before the draft, so one old
  // quote can never be replayed onto every later Vorschlag as a standing grant the owner never gave.
  if (word !== null && Date.parse(word.saidAt) < Date.parse(row.created_at) - ownerWordBeforeDraftMs(ctx)) {
    return err('invalid_input', { actionId, field: 'ownerWord.saidAt', reason: 'before the Vorschlag was drafted', draftedAt: row.created_at, setting: 'agent.owner_word_before_draft_minutes' });
  }

  // D202 point 5 (I2): a PERSON-ONLY Vorschlag (a protected setting the agent proposed) is approved by a
  // person, with one click, and by nothing else: never by a governed seat, whatever grant it holds, checked
  // here before the grant's own exclusions so no widening of `GRANT_APPROVABLE_TOOLS` can reach it. And never
  // with `allowFuture`: a protected setting has no "künftig automatisch".
  // Critic B1: a Vorschlag on the MWST question (one drafted before the seam refused it) is never approved: the
  // person answers the question itself, on the step.
  const answersPersonOnlyQuestion = personOnlyQuestionOf(row);
  if (answersPersonOnlyQuestion !== null) return personOnlyQuestionRefusal(answersPersonOnlyQuestion);
  // K0 fix-rule-cancel (`automation/cancelPosted.ts`): a rule's proposed reversal of a posted document (an invoice, a
  // credit note, a vendor bill, credit or supplier prepayment) is released by a PERSON, never by a governed seat, on no grant and no
  // owner's word: the person's release is the whole point of `automation.cancel_posted` = propose.
  if (governed && isRuleDraftedCancelRow(row)) return err('cannot_self_approve', { actionId, reason: 'person_only', ownerCanGrant: null });
  if (isPersonOnlySettingsRow(row)) {
    if (governed) return err('cannot_self_approve', { actionId, reason: 'person_only', ownerCanGrant: null });
    if (input.allowFuture === true) {
      return err('invalid_input', { actionId, field: 'allowFuture', reason: 'person_only: a protected setting is approved one change at a time' });
    }
  }

  // The agent can never self-approve: a second, independent actor must review before the irreversible
  // step (§6b Fixed). Enforced on the ACTOR, beside the capability gate at the boundary.
  // D196: the owner's live grant IS that second actor's decision, taken in advance and recorded on the row.
  // D209: so is the owner's word on this one Vorschlag, recorded on the row with the words themselves.
  if (row.actor === ctx.actor && authority === null) return err('cannot_self_approve', { actionId });
  // D196 (owner answers after critic H1/P1/P2): the grant never approves a standing power, a strong default or
  // TILL's own offer; those wait for a person.
  if (grant !== null) {
    const excluded = grantExclusionFor('approve', row, ctx);
    if (excluded !== null) return outsideGrant(actionId, row, excluded);
  }
  // D209 amendment (owner, 18.11.2026, after a security review: TILL cannot verify a quote the agent supplies):
  // filing the VAT return, plugins and sharing with someone outside (`agent.owner_word_excluded`) always wait for
  // a person's click, tested against every family the stored call can draft under; no readable family fails closed.
  if (authority?.kind === 'owner_word') {
    const excluded = ownerWordExclusionFor(ctx, row, ownerWordExcludedFamilies(ctx));
    if (excluded !== null) return outsideOwnerWord(actionId, row, excluded);
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  } catch {
    return err('corrupt_drafted_action', { actionId });
  }

  // WHAT YOU APPROVED IS WHAT RUNS (critic N1). The replay names a record, so it would act on whatever
  // that record holds NOW. Recompute the pin taken at proposal; on a mismatch run nothing, void the row
  // (`stale`, never approvable again) and ask for a new proposal. After the self-approve check, so the
  // drafting actor cannot use an approval attempt to void its own proposals.
  //
  // One exception keeps the approval crash-safe (the header's recurring-run-log shape): a process death
  // between the replay and the status flip leaves the row pending while the verb committed, and the
  // committed act itself changed the record (an issued invoice is not a draft). D165: the act's own
  // transactions stamped the pin they left (`committed_pin`), so the act's own move is forgiven and
  // nobody else's is (`settleable`); the replay below completes the act on the verb's own key.
  //
  // D309 (F): inside ONE process nothing can come between this check and the act: this function, the replay and every
  // verb it can reach are synchronous (no await from here to the act's COMMIT), and so is the store. A SECOND process on
  // the same file (D12) cannot either for a verb in `ONE_TRANSACTION_APPROVALS`, whose check and act are one
  // transaction; for every other verb it still can, which belongs to the approval-integrity slice (D309 names them).
  if (!settleable(ctx, row, payload)) {
    if (markStale(ctx, row)) return staleRefusal(row);
    // D165 round 2 (critic finding 4): the void lost its compare-and-set, so the row moved since it
    // was read (another process's approval committed the act, or resolved the row). Never answer
    // "nothing ran" over it: judge again on the row as it is now.
    return lostRace(row, () => approveOnce(ctx, invoke, input, true), retried);
  }

  // D156 point 5: approving IS the human confirmation a confirm-gated verb asks for (P8), so the
  // replay carries it (`APPROVAL_CONFIRMS_FIELD`). Without this an approved `env_delete` the agent
  // drafted without `confirmed` replayed as a plan and was marked executed while nothing happened.
  // Only the replayed input changes; the stored payload, which the card showed, stays as drafted.
  const confirmField = APPROVAL_CONFIRMS_FIELD[row.action_tool];
  let replayInput = confirmField === undefined ? payload : { ...payload, [confirmField]: true };
  // D216 W8: ONE booking text on Bank and Pendenzen (`bookingText.ts`). The person's edit wins; otherwise
  // `bank.booking_text` decides (`bank_style`, the default: the line's Bank-style text; `agent`: as drafted).
  // Only the REPLAYED input changes: the stored payload keeps the agent's text as its proposal.
  if (editedText !== undefined && !vorschlagTakesText(row.action_tool, payload)) {
    return err('invalid_input', { actionId, field: 'text', reason: 'only a bank-line Vorschlag that books with a text (book_bank_line to accounts or by a rule, create_entry_for_txn) takes an edited text' });
  }
  // US-A14.25: what the approver accepts as too much travels beside the replay (`holdRefundSeen`), never in its arguments:
  // the approved call must stay the proposed call, or its key belongs to another one.
  const refundSeen = input.expectedRefundOver ?? undefined;
  if (refundSeen !== undefined && !(row.action_tool === 'record_payment' && payload.direction === 'outgoing')) {
    return err('invalid_input', { actionId, field: 'expectedRefundOver', reason: 'only a proposed payment out (record_payment) takes it' });
  }
  // The same way: a proposal that deletes the company's last way back is approved by somebody who was told so.
  const lastWayBackSeen = input.lastWayBackSeen === true;
  if (lastWayBackSeen && row.action_tool !== 'delete_backup') {
    return err('invalid_input', { actionId, field: 'lastWayBackSeen', reason: 'only a proposed deletion of a backup (delete_backup) takes it' });
  }
  const bookingText = vorschlagBookingText(ctx, row.action_tool, payload, editedText);
  if (bookingText !== null) replayInput = { ...replayInput, [bookingText.field]: bookingText.text };

  // Replay AS THE APPROVER through the shared dispatch: the human vouches under their own authority
  // and RBAC is re-checked against them (P3). The underlying verb carries its stored idempotency key,
  // so even a re-approve after a crash cannot double-post.
  //
  // D165: under a COMMIT MARK, so every transaction the act commits stamps this row inside itself
  // (see the header): the first commit's moment, and the pin as each transaction leaves the records,
  // read inside that transaction. Nothing ever clears the mark (D165 follow-up critic, findings 1 to 3):
  // a not-ok answer keeps whatever this attempt committed, because a verb may refuse AFTER it wrote
  // business rows (`bank_sync` imports a waiting statement, then answers `channel_unreachable`). What a
  // refusal writes about ITSELF runs under `SqliteStore.withoutCommitMark` and leaves no mark, so a
  // refusal that wrote only that stays rejectable, and the next approval faces the pin like any other.
  let authorityInTx: DecisionAuthority | null = null;
  // D213 R3: the grant LAPSED for this Vorschlag: withdrawn, or its reach (the families) no longer covers it.
  const grantLapsed = (): boolean => readAuthority() === null || grantReachExclusion(row, ctx) !== null;
  let attempt: ReturnType<ActionInvoker>;
  try {
    attempt = ctx.store.withCommitMark(
      (ran, outermost) => {
        let left: string | null = null;
        if (outermost && row.pin_digest !== null) { // read once: the outermost marks last, over every nested one
          try {
            left = pinFor(ctx, row.action_tool, payload)?.digest ?? null;
          } catch {
            // A pin that cannot be read forgives nothing: the re-approve then faces the approved pin.
            left = null;
          }
        }
        // `ran` false: the transaction wrote only a refusal's own bookkeeping. The records it left are
        // still the act's own (a death after a migration check must not void the commit over its own
        // check), but the act did not run, so `committed_at` stays as it was and reject stays open.
        // Only while the row is still approvable (D165 follow-up, the security review's TOCTOU): under
        // D12 another process may REJECT or VOID this row after the checks above. The mark runs inside
        // the act's own transaction, under its write lock, so a row rejected or voided meanwhile makes it
        // throw and that transaction rolls back: nothing of the act commits over a "no" already taken.
        // `executed` passes: a second approval of the same row finished first, and this one is the same
        // decision, finishing the same act on the verb's own keys. Reject compares-and-sets on
        // `committed_at` for the other order.
        const stamped = ran
          ? ctx.store.db
              .prepare("UPDATE agent_action SET committed_at = COALESCE(committed_at, ?), committed_pin = ? WHERE workspace_id = ? AND id = ? AND status IN ('pending', 'executed')")
              .run(ctx.clock.now(), left, ctx.workspaceId, actionId)
          : ctx.store.db
              .prepare("UPDATE agent_action SET committed_pin = ? WHERE workspace_id = ? AND id = ? AND status IN ('pending', 'executed')")
              .run(left, ctx.workspaceId, actionId);
        if (stamped.changes === 0) throw new DraftedActionResolvedMeanwhile(actionId);
        // D196 (critic L1): an approval under the owner's grant re-reads the grant INSIDE the act's own
        // transaction, under its write lock: a revoke another process committed after the checks above rolls
        // the act back, so nothing commits over a grant already withdrawn.
        // D209: the owner's-word setting the same way.
        if (authority?.kind === 'grant' && ran) {
          const live = readAuthority();
          // D213 R3: the grant's REACH (the owner's settings, `grantReachExclusion`) is re-read the same way: a family
        // the owner closed meanwhile rolls the act back.
          if (live === null || grantReachExclusion(row, ctx) !== null) throw new DecisionGrantRevokedMeanwhile(actionId);
          // D196 item 9 (confirming critic N2): the history names the LAST grant read inside the act's own
          // transactions, never the one read before the act.
          authorityInTx = live;
        }
      },
      // D177 (critic D177-C6): marked as being approved, so the line decision it makes resolves the line's
      // OTHER pending Vorschläge and never this one (`approving.ts`).
      // D213 P4a: on the owner's grant or word it is marked with that authority too (`decisionReplayCovers`), for a
      // verb that refuses a governed seat's own act and lets the owner's decision through.
      // G24 K6b (US-G24.46, ruling R40): the replay runs under its own `release` origin, minted here per replay and
      // retired when it ends; a gated verb admits it only for what the Vorschlag's recorded FILING origin may post.
      () =>
        withApproving(
          actionId,
          () => withOrigin(releaseOrigin(actionId, authority?.kind ?? 'person'), (origin) => {
            if (refundSeen !== undefined) holdRefundSeen(origin, refundSeen);
            if (lastWayBackSeen) holdLastWayBackSeen(origin);
            return invoke(row.action_tool, replayInput, ctx.actor, undefined, origin);
          }),
          authority?.kind ?? null,
        ),
    );
  } catch (e) {
    // D213 R3: a verb that does not turn a throw of its own transaction into an answer (the settlement verbs)
    // lets the in-transaction re-read's throw through: its transaction rolled back, so answer the revoke.
    if (e instanceof DecisionGrantRevokedMeanwhile) return revoked();
    throw e;
  }
  const settledFile = attempt.ok ? undefined : answerOfSettledFile(ctx, row, payload, attempt);
  // H3: the card closes with the answer the act gave when it ran; `attempt` says why its file stays here.
  const outcome = settledFile ?? attempt;
  // D165 (critic round 2 on the follow-ups, R2-2; round 3, R3-2): an earlier attempt of THIS approval
  // marked the row because its transport threw, so the mail may have left (or the payment gone), and
  // every replay now answers `send_outcome_unknown` (or `transmit_in_doubt`) before any write: the row
  // could never execute, and reject is refused over a mark. It settles `executed` with that answer as
  // its stored result, as a dunning run whose letter is unknown does: the record says the act ran and
  // its outcome is unknown, never that it was sent or paid (`UNKNOWN_OUTCOME_CODES`). Only on a row
  // marked before this attempt: an unmarked row (another call left the attempt) stays a refusal and
  // rejectable.
  const unknownOutcome = !outcome.ok && UNKNOWN_OUTCOME_CODES.has(outcome.error) && row.committed_at !== null;
  if (!outcome.ok && !unknownOutcome) {
    // D196 (critic L1): the grant was revoked while the replay ran, and the act rolled back.
    if (authority?.kind === 'grant' && grantLapsed()) {
      // Code critic L2: the verb's own refusal rides along, so a failure that was not the revoke stays visible.
      return revoked({ replayRefusal: outcome.error });
    }
    // A row another process resolved while this replay ran (the mark refused, rolling the act's
    // transaction back): answer from the row, never with the error the refusal surfaced as.
    if (retried === false && loadAction(ctx, actionId)?.status !== 'pending') return approveOnce(ctx, invoke, input, true);
    // A second person for cancelling (`access/secondPerson.ts`): the first yes to what no person asked for is kept, and another
    // person still has to say theirs. The person who asked learns the same.
    if (outcome.error === SECOND_PERSON_NEEDED && !governed) {
      if (askingPerson(ctx, row) === null) ctx.store.tx(() => appendDraftHistory(ctx, actionId, { event: 'first_yes', at: ctx.clock.now(), by: ctx.actor }));
      return secondPersonAsked(ctx, outcome, actionId);
    }
    return outcome;
  }

  // D196 (critic L2): the status flip and the grant's history entry commit together, so an agent-executed
  // row never reads as a person's decision after a crash between them.
  let flipped: { changes: number };
  try {
    flipped = ctx.store.tx(() => {
      // D196 item 9 (confirming critic N2): an act that committed no transaction (a spent key replays its
      // memo) never read the grant inside one, so the flip's own transaction reads it, under its write lock,
      // and a revoke committed meanwhile leaves the row pending (`grant_revoked`): nothing commits over a
      // revoke, the flip included.
      // D209: the owner's word records the authority read when the call started (see above), never a re-read.
      let recorded: DecisionAuthority | null = authority?.kind === 'owner_word' ? authority : (authorityInTx as DecisionAuthority | null);
      if (authority !== null && recorded === null) {
        recorded = readAuthority();
        if (recorded === null) throw new DecisionGrantRevokedMeanwhile(actionId);
        if (recorded.kind === 'grant' && grantReachExclusion(row, ctx) !== null) throw new DecisionGrantRevokedMeanwhile(actionId);
      }
      const done = ctx.store.db
        .prepare(
          `UPDATE agent_action
              SET status = 'executed', result_json = ?, resolved_at = ?, resolved_by = ?
            WHERE workspace_id = ? AND id = ? AND status = 'pending'`,
        )
        .run(JSON.stringify(outcome), ctx.clock.now(), ctx.actor, ctx.workspaceId, actionId);
      // A24 US-A24.15: the act ran as things stand NOW; whatever it needs beyond the draft's stored needs is added.
      if (done.changes > 0) tightenStoredNeeds(ctx, actionId);
      // D196: a decision the agent took under the owner's grant says so on the row, with the grant it rode.
      // D209: an approval on the owner's word records the words, the moment and the setting, and stamps the
      // A03 chain, in the same transaction as the flip.
      if (done.changes > 0 && recorded !== null) {
        if (recorded.kind === 'grant') recordDecisionUnderGrant(ctx, actionId, 'approved', recorded.grant);
        else recordDecisionOnOwnerWord(ctx, actionId, recorded.grant, recorded.word);
      }
      return done;
    });
  } catch (e) {
    if (e instanceof DecisionGrantRevokedMeanwhile) return revoked();
    throw e;
  }
  // Resolved by another process in the meantime (an act that wrote nothing cannot have been stopped by
  // the mark): answer from the row as it is, never claim this approval executed it.
  if (flipped.changes === 0) {
    const now = loadAction(ctx, actionId);
    return lostRace(now ?? row, () => approveOnce(ctx, invoke, input, true), retried);
  }

  // A35 §5, THE BACKLINK'S DEFAULT PATH: the replay stamps the APPROVER into the created object's
  // `created_by`, so the drafting call row is the only place the object and the agent turn can meet.
  // Fill it here, at the one moment the created reference and the approver both exist.
  backfillDraftingCall(ctx, actionId, entityRefOf(outcome));

  // D103's grant arm ("Genehmigen und künftig automatisch"): the SAME single-row dial write
  // `set_agent_dial` performs, attributed to the approving actor, revocable the same way. It runs
  // only after a successful replay: a grant must never outlive a failed approve.
  let granted: { capability: string; level: 'auto' } | undefined;
  if (attempt.ok && input.allowFuture === true && row.dial_capability !== null && isDialCapability(row.dial_capability)) {
    writeDialLevel(ctx, row.dial_capability, 'auto', `approve:${actionId}`);
    granted = { capability: row.dial_capability, level: 'auto' };
  }

  // Critic round 3 (R3-1): a settled unknown outcome says so at the TOP of the answer, so neither the
  // person nor an agent reading `ok` takes it for a send or a payment that happened.
  if (unknownOutcome) {
    return ok<ApprovedWithUnknownOutcome>({ actionId, status: 'executed', result: outcome, outcomeUnknown: true, outcomeCode: outcome.error });
  }
  // D209: the answer of an approval on the owner's word names the words it recorded and the way back of the act
  // it ran (the verbs that undo or correct it, D159), so the agent can tell the owner both.
  const said = authority?.kind === 'owner_word' ? { decidedOnOwnerWord: { quote: authority.word.quote, saidAt: authority.word.saidAt } } : {};
  const onWord = authority?.kind === 'owner_word' ? { ...said, wayBack: [...(WAY_BACK[row.action_tool] ?? [])] } : {};
  // H3: never the kept answer itself, it carries the file. Nothing ran now, so there is no way back to
  // name, and a standing grant asked for with this approval is not given.
  if (settledFile !== undefined && !attempt.ok) {
    return ok({ actionId, status: 'executed', fileRefused: attempt, ...(input.allowFuture === true ? { grantSkipped: 'act_ran_before' } : {}), ...said });
  }
  return ok({ actionId, status: 'executed', result: outcome, ...(granted !== undefined ? { granted } : {}), ...onWord });
}

/**
 * Reject a drafted action: drop it, unexecuted (US-A26.8). Idempotent on `actionId`: a second reject
 * of a rejected row settles to the same answer (carrying the reason the FIRST one stored: a replay
 * never rewrites why); an executed row refuses (`already_executed`).
 *
 * "No, and tell it why" (F-08, J5.6): `reason` is optional prose from the human. It lands on the row,
 * and the drafting call in the trace gains the resolver and the moment, the same backlink the approve
 * path writes, so a rejection is as visible in the conversation as an approval is.
 */
export function rejectDraftedAction(ctx: WorkspaceContext, input: ResolveDraftedActionInput): Result {
  const guard = requireString(input.actionId, 'actionId') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  const actionId = input.actionId as string;
  const trimmed = typeof input.reason === 'string' ? input.reason.trim() : '';
  // Governance critic F4 (2026-09-05): the reason is a sentence the next session reads and the card
  // and the trace render, not a document. Unbounded, a 2 MB reason was stored and rendered in full.
  if (trimmed.length > REJECT_REASON_MAX_LENGTH) {
    return err('invalid_input', { field: 'reason', maxLength: REJECT_REASON_MAX_LENGTH, length: trimmed.length });
  }
  const reason = trimmed.length > 0 ? trimmed : null;

  // D196: a governed seat reaches here only through the boundary's grant check; the engine asks again,
  // so an embedder that bypasses A24 still needs the owner's live grant (the approve path's shape).
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const grant = governed ? agentDecisionGrantFor(ctx, 'reject_drafted_action') : null;
  if (governed && grant === null) {
    return err('permission_denied', { capability: 'manage_agent_dial', actionId, reason: 'governed_seat', ownerCanGrant: ownerCanGrantHint('reject_drafted_action') });
  }

  const row = loadAction(ctx, actionId);
  if (row === undefined) return err('not_found', { actionId });
  if (row.status === 'rejected') {
    // Batch reject (paper critic L1): the answer SAYS this call rejected nothing, so a batch (or an agent)
    // never reports another actor's earlier rejection, with that actor's reason, as its own.
    // A24 US-A24.15: the earlier decider's sentence is a free text of the record (`recordScope.ts`).
    const shown = row.reject_reason !== null && recordReader(ctx).actionWithheldBy(actionId) === null;
    return ok({ actionId, status: 'rejected', alreadyRejected: true, ...(shown ? { reason: row.reject_reason } : {}) });
  }
  // D196 (owner answer after critic P2): TILL's own offers to the person stay the person's to answer.
  if (grant !== null && row.status === 'pending') {
    const excluded = grantExclusionFor('reject', row, ctx);
    if (excluded !== null) return outsideGrant(actionId, row, excluded);
  }
  if (row.status === 'executed') return err('already_executed', { actionId });
  if (row.status === 'stale') return staleRefusal(row);
  // D165 (critic finding 4): a pending row whose replay committed cannot be recorded as rejected, which
  // would contradict the book. Approving it completes the act, or voids it `stale` when somebody else
  // changed its records since. The reason keeps its name, `committed_before_crash`, and since the
  // follow-ups it also covers an act that ran in part and then answered a refusal or threw, with no
  // crash (`committedAt` is the moment its first transaction committed).
  if (row.committed_at !== null) {
    return err('already_executed', { actionId, committedAt: row.committed_at, reason: 'committed_before_crash' });
  }
  // D196 item 9 (`agent.reject_reason`; D204 made the default `optional`): under `required` a rejection the
  // agent takes under the owner's grant names why, because the reason is what the person reads on every row. Checked in
  // the single verb (never only in the batch, paper critic M1) and after the row's own answers above, so
  // those keep their meaning. A person's rejection never needs one.
  if (grant !== null && reason === null && grantRejectNeedsReason(ctx)) {
    return err('invalid_input', { field: 'reason', reason: 'reason_required', actionId, setting: REJECT_REASON_SETTING });
  }

  // Compare-and-set on the mark (D165 follow-up, the security review's TOCTOU): under D12 another
  // process's approval may commit this row's act between the read above and this write. Its mark then
  // stands, this write changes nothing, and the answer comes from the row as it is now. (The other
  // order is the mark's: a row rejected first rolls the act's transaction back.)
  // D196 (critic L2): the rejection and the grant's history entry commit together.
  let rejected: { changes: number };
  try {
    rejected = ctx.store.tx(() => {
      // D196 item 9 (batch reject, the approve path's critic L1 guarantee): a decision under the grant re-reads
      // the grant INSIDE this transaction, under its write lock (BEGIN IMMEDIATE), so a revoke another process
      // committed after the checks above writes nothing here; and the history names the grant read HERE, so a
      // revoke and a re-grant in between never leave a withdrawn grant on the row (paper critic L2b).
      const live = grant === null ? null : agentDecisionGrantFor(ctx, 'reject_drafted_action');
      if (grant !== null && live === null) throw new DecisionGrantRevokedMeanwhile(actionId);
      const done = ctx.store.db
        .prepare(
          `UPDATE agent_action
              SET status = 'rejected', resolved_at = ?, resolved_by = ?, reject_reason = ?
            WHERE workspace_id = ? AND id = ? AND status = 'pending' AND committed_at IS NULL`,
        )
        .run(ctx.clock.now(), ctx.actor, reason, ctx.workspaceId, actionId);
      if (done.changes > 0 && live !== null) recordDecisionUnderGrant(ctx, actionId, 'rejected', live);
      return done;
    });
  } catch (e) {
    // A thrown marker, never `changes 0`: the re-entry would answer `governed_seat` (paper critic L2a).
    if (e instanceof DecisionGrantRevokedMeanwhile) {
      return err('permission_denied', { capability: 'manage_agent_dial', actionId, reason: 'grant_revoked', ownerCanGrant: ownerCanGrantHint('reject_drafted_action') });
    }
    throw e;
  }
  // A row only leaves `pending`, and a mark is never cleared, so one re-read settles the answer.
  if (rejected.changes === 0) return rejectDraftedAction(ctx, input);
  // The trace's backlink, on the reject path too: no object was created (entity_ref stays null), but
  // WHO resolved the draft and WHEN is what the conversation renders beside the drafting call.
  backfillDraftingCall(ctx, actionId, undefined);
  return ok({ actionId, status: 'rejected', ...(reason !== null ? { reason } : {}) });
}

/**
 * D196: the row's record of a decision the agent took under the owner's grant: one history entry naming the
 * decision, the agent, the grantor and the moment of the grant, so every face (the Vorschläge list, the
 * trace beside the drafting call) shows it apart from a person's decision. `resolved_by` stays the agent.
 */
function recordDecisionUnderGrant(ctx: WorkspaceContext, actionId: string, decision: 'approved' | 'rejected', grant: AgentDecisionGrant): void {
  appendDraftHistory(ctx, actionId, {
    event: 'decided_under_grant',
    decision,
    at: ctx.clock.now(),
    by: ctx.actor,
    scope: grant.scope,
    grantedBy: grant.grantedBy,
    grantedAt: grant.grantedAt,
  });
}

/**
 * D209: the row's record of an approval the agent took on the owner's word: one history entry with the words,
 * verbatim, when they were said, the agent, and the setting it rode (who switched it on, and when); plus one
 * A03 chain row, so the Verlauf shows the decision beside every other attributable act. `resolved_by` stays
 * the agent: the agent ran it, the words say who decided.
 */
function recordDecisionOnOwnerWord(ctx: WorkspaceContext, actionId: string, grant: OwnerWordGrant, word: OwnerWord): void {
  const at = ctx.clock.now();
  appendDraftHistory(ctx, actionId, {
    event: 'decided_on_owner_word',
    decision: 'approved',
    at,
    by: ctx.actor,
    quote: word.quote,
    saidAt: word.saidAt,
    grantedBy: grant.grantedBy,
    grantedAt: grant.grantedAt,
  });
  ctx.audit.record({ entityKind: 'agent_action', entityId: actionId, action: 'approve_on_owner_word', actor: ctx.actor, at });
}

/**
 * D209: the Verlauf (A03 `get_audit_log`) shows the owner's words beside an `approve_on_owner_word` row: each
 * such row gains `ownerWord { quote, saidAt }` from the Vorschlag's history (tenant-bound). The chain itself
 * stores only who, what and when; the words live on the Vorschlag. Any other answer passes through untouched.
 */
export function withOwnerWords(ctx: WorkspaceContext, answer: Result): Result {
  if (!answer.ok || !Array.isArray(answer.rows)) return answer;
  const historyOf = ctx.store.db.prepare('SELECT history_json FROM agent_action WHERE workspace_id = ? AND id = ?');
  // A24 US-A24.15 (critic r3 F4): the quote is a free text of the Vorschlag, so it goes through the record's reader.
  const reader = recordReader(ctx);
  const rows = (answer.rows as Record<string, unknown>[]).map((r) => {
    if (r.entityKind !== 'agent_action' || r.action !== 'approve_on_owner_word' || typeof r.entityId !== 'string') return r;
    const row = historyOf.get(ctx.workspaceId, r.entityId) as { history_json: string | null } | undefined;
    const entry = draftHistoryOf(row?.history_json ?? null).find((e) => e.event === 'decided_on_owner_word');
    if (entry === undefined || entry.event !== 'decided_on_owner_word') return r;
    const by = reader.actionWithheldBy(r.entityId);
    return by === null ? { ...r, ownerWord: { quote: entry.quote, saidAt: entry.saidAt } } : { ...r, ownerWordWithheld: by };
  });
  return { ...answer, rows };
}
