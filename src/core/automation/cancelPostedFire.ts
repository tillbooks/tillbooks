/**
 * K0 fix-rule-cancel: the ONE judge of a rule firing that would reverse a posted document (`cancelPosted.ts` names
 * the setting and the verbs). Each bound verb calls it at the ENGINE, after its own guards (a cancel its own rules
 * refuse is refused for that reason, never proposed), so every road a rule takes is bound: the verb itself,
 * `call_tool`, a batch. Outside a firing it answers null and the verb runs as it always did.
 *
 * `propose` reuses the A26 inbox (`agent/draftedActions.ts`), never a second queue: the verb's own input is stored
 * as a Vorschlag drafted as `system`, under the firing's derived idempotency key. A retry of the run, or a second
 * delivery, answers the SAME Vorschlag (the inbox is idempotent on the key). Nothing is written to the books and
 * nothing is memoised under the verb's key, so the person's release replays the verb fresh, as that person,
 * outside any firing, and the verb's own key then makes a second release write nothing.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ok, err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { automationFireOrigin } from '../access/accessWrite.js';
import { fourEyesOn } from '../access/fourEyes.js';
import { enqueueDraftedAction } from '../agent/draftedActions.js';
import { CANCEL_POSTED_DRAFT_ACTOR, CANCEL_POSTED_SETTING } from './cancelPosted.js';

/**
 * Judge a reversal of a posted document by `verb` with `payload` (the verb's own input, as the release will replay
 * it). `facts` names the document for the answer. Returns null when the verb should run as it always did (no firing
 * in progress, or `allow`); otherwise the answer the verb returns instead: the refusal under `refuse` (and under any
 * value the engine does not know: fail closed), or `{ drafted: true, actionId, ... }` under `propose`.
 */
export function judgePostedCancel(
  ctx: WorkspaceContext,
  verb: string,
  payload: Record<string, unknown>,
  facts: Record<string, unknown>,
): Result | null {
  const origin = automationFireOrigin();
  if (origin === null) return null;
  const set = getSetting<string>(ctx, CANCEL_POSTED_SETTING);
  // Under a second person for cancelling a rule cancels nothing alone: allowed, it proposes.
  const mode = set === 'allow' && fourEyesOn(ctx, 'cancellation') ? 'propose' : set;
  if (mode === 'allow') return null;
  if (mode === 'propose') {
    // K0 re-critic R2-L1: what a person approves is what runs. The Vorschlag carries the status the judge saw (and,
    // where a settlement does not move the status, the amount settled against the document), and the release replays
    // the verb with them as `expectStatus` / `expectSettledMinor`: a document that moved meanwhile refuses
    // `status_changed` and nothing is reversed (`expectationRefusal`).
    const stored: Record<string, unknown> = {
      ...payload,
      ...(typeof facts.status === 'string' ? { expectStatus: facts.status } : {}),
      ...(typeof facts.settledMinor === 'number' ? { expectSettledMinor: facts.settledMinor } : {}),
      workspaceId: ctx.workspaceId,
    };
    const drafted = ctx.store.tx(() =>
      enqueueDraftedAction(
        { ...ctx, actor: CANCEL_POSTED_DRAFT_ACTOR },
        {
          actionTool: verb,
          payload: stored,
          dialCapability: null,
          ...(typeof stored.idempotencyKey === 'string' ? { idempotencyKey: stored.idempotencyKey } : {}),
        },
      ),
    );
    if (!drafted.ok) return drafted;
    return ok({
      drafted: true,
      actionId: drafted.actionId,
      status: typeof drafted.status === 'string' ? drafted.status : 'pending',
      replayed: drafted.replayed === true,
      ...facts,
      origin,
      setting: CANCEL_POSTED_SETTING,
      reason: 'an automation rule only proposes reversing a posted document; a person releases the Vorschlag',
    });
  }
  return err('posted_cancel_not_automatable', {
    ...facts,
    origin,
    setting: CANCEL_POSTED_SETTING,
    reason: 'an automation rule does not reverse a posted document; a person does, or sets the rule to propose',
  });
}

/** The optional expectation a reversal verb takes (`expectStatus`, `expectSettledMinor`), as its input carries it. */
export interface CancelExpectation {
  expectStatus?: unknown;
  expectSettledMinor?: unknown;
}

/**
 * K0 re-critic R2-L1: judge a reversal against the expectation its caller states (the rule-drafted cancel Vorschlag
 * states the status and the settled amount the judge saw; any caller may state them). Null when nothing is stated or
 * everything still holds; `invalid_input` for a malformed expectation; otherwise `status_changed` (expected, current)
 * naming the target by `idField`. A pure read: the caller runs it before its transaction and again under the lock.
 * Absent fields are not judged, so a call without them behaves as it always did (D278).
 */
export function expectationRefusal(
  input: CancelExpectation,
  idField: string,
  id: string,
  current: { status: string | null; settledMinor?: number | undefined },
): Result | null {
  if (input.expectStatus !== undefined && typeof input.expectStatus !== 'string') {
    return err('invalid_input', { field: 'expectStatus', reason: 'a status word' });
  }
  if (input.expectSettledMinor !== undefined && (!Number.isSafeInteger(input.expectSettledMinor) || (input.expectSettledMinor as number) < 0)) {
    return err('invalid_input', { field: 'expectSettledMinor', reason: 'a whole, non-negative amount in minor units' });
  }
  const statusMoved = input.expectStatus !== undefined && input.expectStatus !== current.status;
  const settledMoved = input.expectSettledMinor !== undefined && current.settledMinor !== undefined && input.expectSettledMinor !== current.settledMinor;
  if (!statusMoved && !settledMoved) return null;
  return err('status_changed', {
    [idField]: id,
    expected: input.expectStatus ?? current.status,
    current: current.status,
    ...(input.expectSettledMinor !== undefined ? { expectedSettledMinor: input.expectSettledMinor, settledMinor: current.settledMinor ?? null } : {}),
    reason: 'the document moved since the reversal was proposed; read it again and decide on its current state',
  });
}
