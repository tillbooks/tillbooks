/**
 * D213 (R11 of the MCP-first audit): ONE REFUSAL SHAPE on both doors an agent uses (MCP and REST).
 *
 * TILL answers 938 distinct refusal codes, each with free fields of its own (`src/core/result.ts`). An agent
 * had to learn per code whether trying again could help and where the fix lives. Every refusal now carries,
 * beside its own fields (nothing is removed, the Studio and every suite keep reading them):
 *   - `error`: the code, as before;
 *   - `reason`: the refusal's own sub-reason where it gives one (unchanged);
 *   - `retryable`: true only when the SAME call may succeed later unchanged (the store was busy, a sync or a
 *     year close was running, a plugin host or a source did not answer). A stale review or plan is NOT
 *     retryable: the caller reads again first;
 *   - `fix` (when TILL knows one): `{ setting, value }` the owner can change, `approveAt` where a person
 *     decides an existing Vorschlag, `where` the Studio page a person uses. `explain_permission` names the
 *     verb that would change a verdict.
 * And over MCP the tool result says `isError: true`, so a client shows a refusal as one.
 *
 * `approveAt` ONLY WHEN A DRAFT EXISTS (audit proof 7). The governed seam attaches the Vorschläge pointer to a
 * `manage_agent_dial` refusal. Where the call names a Vorschlag (`actionId`, `actionIds`: the agent tried to
 * decide one), the pointer stays: a person decides THAT one there. Where it names none (`set_agent_dial`,
 * `grant_rule_autobook`), nothing waits in Vorschläge, so the pointer moves to `fix.where` and the top-level
 * `approveAt` goes.
 *
 * Shaped at the adapters, after the governed dispatch (`agent-gate.ts` is not touched), identically on both
 * doors, so MCP still equals REST.
 */

import type { Result } from '../core/result.js';

/** The codes whose same call may succeed later, unchanged. Everything else is not retryable. */
export const RETRYABLE_REFUSALS: ReadonlySet<string> = new Set([
  'store_busy',
  'held',
  'sync_in_progress',
  'year_close_in_progress',
  'plugin_timeout',
  'plugin_start_timeout',
  'plugin_host_unavailable',
  'plugin_sandbox_unavailable',
  'source_unavailable',
  // The file of a backup could not be removed: once no program holds it, or the folder may be written, the same call does it.
  'backup_file_not_removed',
]);

/** What a refusal says would change it. */
export interface RefusalFix {
  setting?: string;
  value?: unknown;
  approveAt?: unknown;
  where?: unknown;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Whether the call names an existing Vorschlag (a decision verb's input). */
function namesADraft(input: Readonly<Record<string, unknown>>): boolean {
  return (typeof input.actionId === 'string' && input.actionId.length > 0) || (Array.isArray(input.actionIds) && input.actionIds.length > 0);
}

/** The refusal in the one shape (see the module note). A success, a draft included, is returned unchanged. */
export function shapeRefusal(input: Readonly<Record<string, unknown>>, result: Result): Result {
  if (result.ok) return result;
  const out: Record<string, unknown> = { ...result };
  const fix: RefusalFix = {};
  const grant = out.ownerCanGrant;
  if (isObject(grant) && typeof grant.setting === 'string') {
    fix.setting = grant.setting;
    if (grant.value !== undefined) fix.value = grant.value;
  } else if (typeof out.setting === 'string') {
    fix.setting = out.setting;
  }
  if (out.approveAt !== undefined) {
    if (namesADraft(input)) {
      fix.approveAt = out.approveAt;
    } else {
      fix.where = out.approveAt;
      delete out.approveAt;
    }
  }
  out.retryable = RETRYABLE_REFUSALS.has(result.error);
  if (Object.keys(fix).length > 0) out.fix = fix;
  return out as Result;
}
