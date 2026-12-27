/**
 * Phase E, the REST twins: the second thin adapter over the shared action registry.
 *
 * These are pure request -> verb -> response functions with no bound HTTP server and no framework: a
 * host mounts them however it likes. Each call resolves the SAME `ActionDef` the MCP server does and
 * calls its `run`, so the two faces cannot diverge (that is the whole point of the shared registry).
 *
 * Status mapping: a successful verb `Result` is `200`, a verb rejection (`{ ok:false, ... }`) is `422`
 * (the request was well-formed but the domain refused it), and an unknown action name is `404`.
 */

import type { Result } from '../core/result.js';
import { getAction, wiredContext } from './registry.js';
import { runGoverned, runGovernedAsync } from './agent-gate.js';
import { shapeRefusal } from './refusal-shape.js';
import { refuseKeylessAgentCall } from './idempotency-contract.js';
import type { ApiDeps } from './registry.js';
import { BOOK_HELD } from '../core/store/hold.js';
import { SERVED_STRANGER_ACTOR, bindingActive, isProvisioned, memberFor, resolveCapabilities } from '../core/access/index.js';
import { workZone, type TimeZoneSetting } from '../core/time/day.js';

export interface RestResponse {
  status: number;
  body: Result;
  /**
   * The book's zone seam (engine-book-day re-cut): the `time.zone` of the workspace the call named, on every answer
   * (ok or refusal) for a caller seated on that book. The HTTP host writes it as the `x-till-book-zone` header; it is
   * never part of `body`.
   */
  bookZone?: TimeZoneSetting;
}

/** The REST twin's header for `RestResponse.bookZone`. */
export const BOOK_ZONE_HEADER = 'x-till-book-zone';

/**
 * THE BOOK'S ZONE ON THE ANSWER (engine-book-day, the Studio's zone seam re-cut). Every answer, ok or refusal, of a call
 * that names a `workspaceId` states that book's `time.zone` to a caller SEATED on it, so a client cuts its days in the
 * zone the engine posts in and never needs a zone of its own (critic r2 of the re-cut: the Studio has no fallback).
 *
 * The zone is not a secret to anyone seated on the book (every date they see is cut in it), so the rule is the seat,
 * not the verb's own gate: a member whose role lacks `read_master_data` is refused `settings_get` and still told the
 * zone, and an ungated, a plugin or an unknown verb carries it too. Nothing for a non-member, a served stranger, or a
 * workspace that does not resolve. Read AFTER the verb ran, so `settings_set time.zone` answers with the new zone and an
 * idempotent replay with the CURRENT zone: computed, never stored, read-only. The verb's Result is untouched.
 */
export function bookZoneStamp(deps: ApiDeps, input: Record<string, unknown>): TimeZoneSetting | undefined {
  const workspaceId = input['workspaceId'];
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) return undefined;
  try {
    if (!seatedOn(deps, workspaceId)) return undefined;
    return workZone(wiredContext(deps, workspaceId));
  } catch {
    // A stamp never turns an answer into a fault: without one the client shows that it cannot tell the book's day.
    return undefined;
  }
}

/**
 * Is the caller seated on this book, i.e. does it hold ANY capability there? The same decision `capabilityFor` takes,
 * asked for the seat rather than for one capability: an unprovisioned local book seats every local caller (as the
 * gate does), a provisioned one seats an accepted member whose role holds at least one capability.
 */
function seatedOn(deps: ApiDeps, workspaceId: string): boolean {
  const exists = deps.store.db.prepare('SELECT 1 AS present FROM workspace WHERE id = ?').get(workspaceId);
  if (exists === undefined) return false;
  if (deps.actor === SERVED_STRANGER_ACTOR) return false;
  if (!isProvisioned(deps.store, workspaceId)) return deps.identitySource !== 'served_subject';
  const member = memberFor(deps.store, workspaceId, deps.actor);
  // D278 V1: a paused or lapsed membership is not seated, the same answer `capabilityFor` gives.
  if (!bindingActive(member)) return false;
  return resolveCapabilities(deps.store, workspaceId, member.role).length > 0;
}

/** The response, with the stamp when there is one (absent, not `undefined`, under `exactOptionalPropertyTypes`). */
function stamped(status: number, body: Result, bookZone: TimeZoneSetting | undefined): RestResponse {
  return bookZone === undefined ? { status, body } : { status, body, bookZone };
}

/**
 * Dispatch a REST call to its action. `input` is the decoded request body (camelCase, `workspaceId`
 * included for ctx tools). Returns the status and the verb's `Result` as the body.
 */
export function handleRest(actionName: string, input: Record<string, unknown>, deps: ApiDeps): RestResponse {
  const action = getAction(actionName);
  if (action === undefined) {
    return stamped(404, { ok: false, error: 'unknown_action', action: actionName }, bookZoneStamp(deps, input ?? {}));
  }
  // A35: the governed transport dispatch. Identical to `action.run` for every non-agent actor; for
  // the agent seat it records the call and routes a dial-governed write. REST has no connection, so
  // no transport key rides along and the recorder's idle-gap session rule applies.
  // D213 (R11): one refusal shape on both doors (`refusal-shape.ts`).
  const result = shapeRefusal(input ?? {}, refuseKeylessAgentCall(deps, action, input ?? {}) ?? runGoverned(deps, action, input ?? {}));
  return stamped(statusOf(result), result, bookZoneStamp(deps, input ?? {}));
}

/**
 * D142: the same dispatch for a host that can await (the local HTTP face). Identical to `handleRest` for
 * every verb except one the host runs off the main thread (`bank_sync` under `till up`), whose answer
 * arrives when the worker finishes while the process keeps serving other requests.
 */
export async function handleRestAsync(actionName: string, input: Record<string, unknown>, deps: ApiDeps): Promise<RestResponse> {
  const action = getAction(actionName);
  if (action === undefined) {
    return stamped(404, { ok: false, error: 'unknown_action', action: actionName }, bookZoneStamp(deps, input ?? {}));
  }
  const result = shapeRefusal(input ?? {}, refuseKeylessAgentCall(deps, action, input ?? {}) ?? await runGovernedAsync(deps, action, input ?? {}));
  return stamped(statusOf(result), result, bookZoneStamp(deps, input ?? {}));
}

/**
 * `200` ok, `422` a domain refusal; `503` while the book is held by an upgrade (D263 unit 3): the
 * request was fine and the same call succeeds once the hold is released.
 */
function statusOf(result: Result): number {
  if (result.ok) return 200;
  return (result as { error?: unknown }).error === BOOK_HELD ? 503 : 422;
}

export { getAction } from './registry.js';
export type { ApiDeps } from './registry.js';
