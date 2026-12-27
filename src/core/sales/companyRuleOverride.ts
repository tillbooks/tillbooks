/**
 * Who may lift a rule of the company once (D172, D287): the one judge behind `allowMoreThanFree` (D01 §13) and
 * `allowMoreThanAgreed` (D03 US-D03.43), by the rules of an item block (`overrideBlock`).
 *
 * Never an automation (a stored rule fires as its author, with no person present), a person only with the padlocked right
 * `override_item_block`, and with a reason unless the rule takes one without (`reasonOptional`: the audit log keeps who and when, D204). An agent's call with the ask is a draft before it comes here
 * (`INPUT_KEYED_DIAL_RULES`), and its approval runs as the approver, whose right is read. Where the dial `issue` stands on
 * auto no draft is made, and the agent is refused here: leave to issue is not leave to lift the company's rule.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { automationFireOrigin } from '../access/accessWrite.js';
import { isGovernedSeat } from '../access/capability.js';

/** The longest a closing, a reversal or an exception reason may be (the order-override bound). */
export const REASON_MAX = 500;

/** `field` is the input that asks, `asked` its value and `reason` why; `refusal` is what the rule answers without the ask. */
export function liftOnce(ctx: WorkspaceContext, ask: { field: string; asked: unknown; reason: unknown; reasonOptional?: true }, refusal: Result): { reason: string } | { refusal: Result } {
  if (ask.asked !== true) return { refusal };
  const reason = typeof ask.reason === 'string' ? ask.reason.trim() : '';
  if (reason.length === 0 && ask.reasonOptional !== true) return { refusal: err('invalid_input', { field: 'overrideReason', reason: `required with ${ask.field}` }) };
  if (reason.length > REASON_MAX) return { refusal: err('invalid_input', { field: 'overrideReason', maxLength: REASON_MAX }) };
  if (automationFireOrigin() !== null || isGovernedSeat(ctx.store, ctx.actor)) {
    return { refusal: { ...refusal, override: 'person_only' } as Result };
  }
  const right = ctx.capabilities.assert('override_item_block');
  if (!right.ok) return { refusal: right };
  return { reason };
}
