/**
 * `document.status_changed` (K6, G24 US-G24.27): every legal status move the one door writes, heard by G01.
 *
 * THE DOOR RECORDS, THE DISPATCH EMITS. A move is written inside the verb's transaction, and an automation must never
 * run inside it (`fire.ts` point 5: a failing rule would roll back the invoice that triggered it). So the door only
 * notes each move in the frame of the write verb that runs it (`collectStatusChanges`, opened by the shared dispatch
 * around the verb), and the dispatch hands the frame's moves to `dispatchStatusChanges` after the verb returned ok,
 * at the same point it fires the verb's own events. A verb that failed, or answered a Vorschlag, emits nothing; a move
 * that a rolled-back savepoint inside a successful verb undid is dropped (the row no longer carries it).
 *
 * THE PAYLOAD IS VERSIONED (`version: 1`): `{ version, family, kind, documentId, from, to, workFrom, workTo }`. The work
 * tier is null until K7 lands work statuses. A rule reads it beside the verb's own `{ input, result }`.
 *
 * NO ENGINE CALL CAN EMIT IT. There is no verb and no exported writer of a change: only the door's own
 * `noteStatusChange`, called after its guarded UPDATE changed exactly one row.
 */
import type { WorkspaceContext } from '../../context.js';
import { enabledRulesFor, evaluateAndFire, type ActionInvoker, type AutomationEvent } from '../../automation/fire.js';
import { STATUS_CHANGED_EVENT, type StatusChange } from './statusFrame.js';

/**
 * Hand the moves of one successful write verb to every enabled rule on `document.status_changed`. Never throws into
 * the verb's result: the caller wraps it like every other automation dispatch.
 */
export function dispatchStatusChanges(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  input: Record<string, unknown>,
  result: Record<string, unknown>,
  changes: readonly StatusChange[],
  entityKindOf: (family: string) => string | undefined,
  emittedBy: string,
): void {
  if (changes.length === 0) return;
  // A verb that answered with a Vorschlag did not do the act (`fire.ts` `dispatchAutomationEvent`, K0 fix-rule-cancel).
  if (result.drafted === true) return;
  const rules = enabledRulesFor(ctx, STATUS_CHANGED_EVENT);
  if (rules.length === 0) return;
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : null;
  changes.forEach((c, i) => {
    const { at, ...change } = c;
    const rawId = `${c.family}:${c.documentId}:${c.from}>${c.to}:${at}:${i}`;
    const ev: AutomationEvent = {
      event: STATUS_CHANGED_EVENT,
      entityKind: entityKindOf(c.family),
      entityId: c.documentId,
      payload: { input, result, change },
      eventRef: key === null ? `${STATUS_CHANGED_EVENT}:${rawId}` : `${STATUS_CHANGED_EVENT}:${rawId}:${key}`,
      // The payload is the emitting verb's input and answer, judged as that verb's record (critic v2-r2 F1).
      emittedBy,
    };
    for (const rule of rules) evaluateAndFire(ctx, invoke, rule, ev);
  });
}
