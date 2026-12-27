/**
 * D213 (R12 of the MCP-first audit): AN AGENT NAMES EVERY WRITE IT MAY REPEAT. 140 writes took their
 * `idempotencyKey` optionally (`create_document`, `issue_invoice`, `send_invoice` among them), so an agent
 * that retried after a lost answer could create the invoice twice. An agent seat (`isGovernedSeat`) now
 * must pass the key on every write that takes one; the tool list advertises it as required and the write
 * as idempotent. A person's call (the Studio, the CLI) is unchanged: it keeps its own retry discipline.
 *
 * Setting `agent.require_idempotency_key` (`on` default | `off`): off returns to the optional key, for an
 * MCP client that cannot mint one. Checked on every transport door (MCP `callTool`/`callToolAsync`, REST
 * `handleRest`/`handleRestAsync`) and on every nesting (`governedRun`: `call_tool`, the batch verbs), before
 * the governed dispatch, so MCP still equals REST and an in-process `run` (a scheduler, a test) is untouched.
 * The refusal is written to the A35 trace through the same recorder the governed seam uses (critic,
 * 20.11.2026: the owner sees every agent attempt, refusals included). A token verb (`portal_quote_accept`)
 * is out of the population: the portal token, not the agent seat, is its caller. So is a call with `preview: true` on
 * a verb that declares it: it stores nothing, so there is nothing to repeat.
 */

import type { ApiDeps, ActionDef, ActionInput } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import { err } from '../core/result.js';
import type { Result } from '../core/result.js';
import { capabilityPort, isGovernedSeat, requiredCapabilitiesFor } from '../core/access/index.js';
import { getSetting } from '../core/settings/settings.js';
import { notOwnSeat } from '../core/customization/prefs.js';
import { recordAgentCall } from '../core/agent/index.js';
import { stripSecretsDeep } from '../core/agent/secretArgs.js';
// Call-time use only: the registry -> explain-permission -> here -> registry cycle evaluates nothing at load.
import { wiredContext } from './registry.js';

/** The setting that carries the rule (D172). */
export const REQUIRE_IDEMPOTENCY_KEY_SETTING = 'agent.require_idempotency_key';

/** A write whose key the registry declares optional: the population the rule covers. */
export function keyIsOptional(a: ActionDef): boolean {
  return a.kind === 'write' && 'idempotencyKey' in a.inputSchema.properties && !a.inputSchema.required.includes('idempotencyKey')
    && !('token' in a.inputSchema.properties);
}

/** Whether this call only asks what the write would do: the verb declares `preview`, and `preview: true` stores nothing. */
export function onlyPreviews(a: ActionDef, input: ActionInput): boolean {
  return 'preview' in a.inputSchema.properties && input.preview === true;
}

/** The input schema's required list as an agent is told it: the optional key becomes required. */
export function advertisedRequired(a: ActionDef): readonly string[] {
  return keyIsOptional(a) ? [...a.inputSchema.required, 'idempotencyKey'] : a.inputSchema.required;
}

/**
 * The refusal an agent seat gets for a covered write without a key, or undefined, read in `ctx`'s workspace (a
 * call with no workspace, `create_workspace`, reads the setting's default). `explain_permission` calls this
 * directly; the doors call `missingKeyRefusal`.
 */
export function agentKeyRefusal(ctx: WorkspaceContext, a: ActionDef, input: ActionInput): Result | undefined {
  if (!keyIsOptional(a) || onlyPreviews(a, input)) return undefined;
  const key = input.idempotencyKey;
  if (typeof key === 'string' && key.trim().length > 0) return undefined;
  if (!isGovernedSeat(ctx.store, ctx.actor)) return undefined;
  // A seat the verb's own A24 rule refuses meets that refusal (`permission_denied`), never this one: the key
  // rule speaks only to a caller that may make the call (the N01 rule for unknown fields does the same).
  const port = capabilityPort(ctx.store, ctx.workspaceId, ctx.actor, ctx.identitySource);
  if (!requiredCapabilitiesFor(a.name, input).every((c) => port.assert(c).ok)) return undefined;
  // The workspace's setting is read only for a member: a stranger meets the default, so the answer tells it
  // nothing about how somebody else's book is set (the N01 rule for unknown fields).
  if (notOwnSeat(ctx) === undefined && getSetting<string>(ctx, REQUIRE_IDEMPOTENCY_KEY_SETTING) === 'off') return undefined;
  return err('invalid_input', {
    field: 'idempotencyKey',
    reason: 'required_for_agents',
    hint: 'pass a key of your own for this write; resending the same key never repeats it',
  });
}

/** The rule for a pre-workspace write (`depsAction`), read in the call's workspace if it names one. */
export function missingKeyRefusal(deps: ApiDeps, a: ActionDef, input: ActionInput): Result | undefined {
  if (!keyIsOptional(a) || onlyPreviews(a, input)) return undefined;
  // While the adopted book cannot be opened the dispatch refuses every verb (D166 point 8): that stop speaks first.
  if (deps.adoptedBookUnavailable !== undefined) return undefined;
  if (!isGovernedSeat(deps.store, deps.actor)) return undefined;
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId : '';
  return agentKeyRefusal(wiredContext(deps, workspaceId), a, input);
}

/**
 * The doors' and nestings' check: the refusal (traced) or undefined. The trace row mirrors the governed seam's
 * own (`agent-gate.ts` `record`): the arguments with every secret stripped, mode deny, the refusal's code.
 */
export function refuseKeylessAgentCall(deps: ApiDeps, a: ActionDef, input: ActionInput): Result | undefined {
  const refused = missingKeyRefusal(deps, a, input);
  if (refused === undefined || refused.ok) return refused;
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId : '';
  if (workspaceId.length > 0 && deps.store.db.prepare('SELECT 1 AS p FROM workspace WHERE id = ?').get(workspaceId) !== undefined) {
    try {
      deps.store.tx(() => recordAgentCall(wiredContext(deps, workspaceId), {
        verb: a.name,
        kind: a.kind,
        argsJson: JSON.stringify(stripSecretsDeep(input)),
        mode: 'deny',
        decisionReason: 'idempotency_key_required',
        callOk: false,
        errorCode: refused.error,
        durationMs: 0,
        transportKey: deps.agentTransportKey,
        clientLabel: deps.agentClientLabel,
      }));
    } catch (e) {
      // The trace never breaks the answer: a recorder defect is a diagnostics entry, as at the governed seam.
      deps.diagnostics?.record({ kind: 'verb_error', at: new Date().toISOString(), code: 'agent_trace_failed', action: a.name, error: e });
    }
  }
  return refused;
}
