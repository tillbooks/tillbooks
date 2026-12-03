/**
 * D213 (P8 re-cut, the paper critic of 21.11.2026): THE CALL-LEVEL REFUSALS OF A DECISION. What `approveOnce`, the
 * single reject and the two batch handlers refuse for EVERY Vorschlag, before any row is read, for any seat past the
 * A24 boundary: the authority the call rides (a call that carries the owner's word rides the word alone,
 * a reject rides the grant alone), a malformed word, `allowFuture` under an authority, a word a person carries, a
 * reject reason over the limit, an empty or oversized batch, the batch while `attention.approval_batch_mode` is `single`. `explain_permission` answers these up front; what depends on one
 * Vorschlag (its state, its family, the record pin, the replay) it leaves to the call.
 *
 * Pinned to the engine by `test/api/decision-call.test.mjs`, which runs every combination against the real verbs
 * with ids that do not exist: a refusal here equals the real call's refusal, and no refusal here means the real call
 * reached the row (`not_found`). Codes and reasons are the engine's own.
 */

import type { WorkspaceContext } from '../core/context.js';
import { err } from '../core/result.js';
import type { Result } from '../core/result.js';
import { isGovernedSeat } from '../core/access/index.js';
import { agentDecisionGrantFor, carriesOwnerWord, DECISION_VERBS, ownerWordGrantFor, parseOwnerWord } from '../core/agent/decisionGrant.js';
import { getSetting } from '../core/settings/settings.js';
import { REJECT_REASON_MAX_LENGTH } from '../core/agent/draftedActions.js';
import { BATCH_MAX_ITEMS_SETTING, batchMaxItems } from './batch-actions.js';

/** The refusal every Vorschlag would get from this call, or undefined when the outcome depends on the row. */
export function decisionCallRefusal(ctx: WorkspaceContext, verb: string, input: Readonly<Record<string, unknown>>): Result | undefined {
  if (DECISION_VERBS[verb] === undefined) return undefined;
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const onWord = carriesOwnerWord(input as { ownerWord?: unknown });
  const items = (): Result | undefined => {
    if (!Array.isArray(input.ids) || input.ids.length === 0) return err('invalid_input', { field: 'ids', reason: 'ids is a non-empty list' });
    const max = batchMaxItems(ctx);
    return input.ids.length > max ? err('batch_too_large', { field: 'ids', count: input.ids.length, max, setting: BATCH_MAX_ITEMS_SETTING }) : undefined;
  };
  const tooLong = (): Result | undefined =>
    typeof input.reason === 'string' && input.reason.trim().length > REJECT_REASON_MAX_LENGTH
      ? err('invalid_input', { field: 'reason', maxLength: REJECT_REASON_MAX_LENGTH, length: input.reason.trim().length })
      : undefined;
  const noGrant = (): Result => err('permission_denied', { capability: 'manage_agent_dial', reason: 'governed_seat' });

  // `rejectDraftedAction`: the reason's length, then the grant (for a governed seat).
  if (verb === 'reject_drafted_action') {
    return tooLong() ?? (governed && agentDecisionGrantFor(ctx, verb) === null ? noGrant() : undefined);
  }
  // The batch reject: the grant, the reason's type and length, then the ids.
  if (verb === 'reject_drafted_actions') {
    if (governed && agentDecisionGrantFor(ctx, verb) === null) return noGrant();
    if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason' });
    return tooLong() ?? items();
  }
  // `approveOnce`: a word a person carries is refused; an agent's word is parsed; then the authority it rides
  // (the word alone when carried), then `allowFuture` under that authority.
  if (verb === 'approve_drafted_action') {
    if (onWord) {
      if (!governed) return err('invalid_input', { field: 'ownerWord', reason: 'a person approves under their own authority; ownerWord is for an agent seat' });
      const parsed = parseOwnerWord(input.ownerWord, ctx.clock.now());
      if (!parsed.ok) return err('invalid_input', { field: parsed.field, reason: parsed.reason });
    }
    if (!governed) return undefined;
    const authority = onWord ? ownerWordGrantFor(ctx, verb, input as { ownerWord?: unknown }) : agentDecisionGrantFor(ctx, verb);
    if (authority === null) {
      return onWord ? err('permission_denied', { capability: 'manage_agent_dial', reason: 'owner_word_off' }) : err('cannot_self_approve', { reason: 'governed_seat' });
    }
    return input.allowFuture === true ? err('cannot_self_grant', { field: 'allowFuture' }) : undefined;
  }
  // The batch approve: the authority (a governed seat), the batch mode (every seat), then the ids.
  if (governed) {
    if (onWord && ownerWordGrantFor(ctx, verb, input as { ownerWord?: unknown }) === null) return err('permission_denied', { capability: 'manage_agent_dial', reason: 'owner_word_off' });
    if (!onWord && agentDecisionGrantFor(ctx, verb) === null) return err('cannot_self_approve', { reason: 'governed_seat' });
  }
  // The batch handler's own read: the setting, or its default (`tick`) when it cannot be read.
  let mode = 'tick';
  try {
    mode = getSetting<string>(ctx, 'attention.approval_batch_mode');
  } catch {
    mode = 'tick';
  }
  if (mode === 'single') return err('not_batchable', { reason: 'approval_batch_mode_single', setting: 'attention.approval_batch_mode' });
  return items();
}
