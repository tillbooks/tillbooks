/**
 * WHOSE WORD A FIRING NEEDS. While a machine is the author of a rule, the approval level («ask» or «automatic», the A26 dial) is read
 * at EVERY firing, as the seam reads it when the agent calls the very verb itself: where that call would become a Vorschlag, the rule
 * files one in the agent's name and a person releases it. The level was read once, when the rule was switched on, so a level set back
 * to «ask» afterwards did not reach the rule.
 *
 * A rule whose author is a person is not asked, also when a plugin of theirs caused the event. There is no setting of its own: the approval level is the setting.
 *
 * One Vorschlag for one occasion: it is filed under the run's derived key, and the release runs the verb under that same key, so
 * neither a run tried again nor a release after a crash does the work twice.
 */
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { capabilityPort, isMachineSeat } from '../access/capability.js';
import { dialCapabilityIsForceAsk, effectiveDialLevel } from '../agent/dial.js';
import { enqueueDraftedAction } from '../agent/draftedActions.js';
import { governedDialCapability } from '../agent/ruleTier.js';
import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';

/** The approval level this call would wait under if its author made it now, or undefined where it would not wait. */
export function levelThatAsks(ctx: WorkspaceContext, author: string, tool: string, input: Readonly<Record<string, unknown>>): string | undefined {
  if (!isMachineSeat(ctx.store, author)) return undefined;
  const level = governedDialCapability(ctx, tool, input);
  if (level === undefined) return undefined;
  return dialCapabilityIsForceAsk(ctx, level) || effectiveDialLevel(ctx, level).effective !== 'auto' ? level : undefined;
}

/** What stands in for the call: its Vorschlag, or the refusal the call itself would give for a right its author lacks. */
export function fileInstead(ctx: WorkspaceContext, author: string, tool: string, input: Record<string, unknown>, dialCapability: string): Result {
  const seat: WorkspaceContext = { ...ctx, actor: author, capabilities: capabilityPort(ctx.store, ctx.workspaceId, author) };
  for (const capability of requiredCapabilitiesFor(tool, input)) {
    const allowed = seat.capabilities.assert(capability);
    if (!allowed.ok) return allowed;
  }
  return ctx.store.tx(() => enqueueDraftedAction(seat, { actionTool: tool, payload: input, dialCapability }));
}

/**
 * Did the call of this run act already, though its run was cut off before it could say so? The verb remembers its answer under the
 * run's key, or, for a document, under the pair of document and key (`transition_document`, which issuing goes through). No other verb is
 * believed: a caller may send any verb a key that merely looks like such a pair, and only this one builds the pair itself.
 */
export function hasActed(ctx: Pick<WorkspaceContext, 'store' | 'workspaceId'>, tool: string, key: unknown): boolean {
  if (typeof key !== 'string') return false;
  if (ctx.store.recallIdempotent(ctx.workspaceId, key, tool) !== undefined) return true;
  const pair = `,${JSON.stringify(key)}]`;
  return ctx.store.db
    .prepare("SELECT 1 FROM idempotency WHERE workspace_id = ? AND verb = 'transition_document' AND substr(key, -length(?)) = ? AND json_valid(result_json) AND json_extract(result_json, '$.ok') = 1 LIMIT 1")
    .get(ctx.workspaceId, pair, pair) !== undefined;
}

/** The approval level a Vorschlag of this run was filed under, or undefined where it filed none. */
export function filedLevel(ctx: Pick<WorkspaceContext, 'store' | 'workspaceId'>, tool: string, key: unknown): string | undefined {
  if (typeof key !== 'string') return undefined;
  return ctx.store.db
    .prepare('SELECT dial_capability FROM agent_action WHERE workspace_id = ? AND action_tool = ? AND idempotency_key = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .pluck()
    .get(ctx.workspaceId, tool, key) as string | undefined;
}
