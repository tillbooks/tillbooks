/**
 * M00's one new verb, `delivery_status`, defined here and spread into `ACTIONS` as one line (the
 * `guidanceActions` / `fxActions` precedent), so several agents appending to the append-only registry
 * at once collide over a line rather than a block.
 *
 * IT IS A READ AND IT IS PRE-WORKSPACE. It describes the PROCESS (how it was started, what it bound,
 * whether the Studio is served, whether a scheduler tick is alive), never any tenant's data, so it is
 * a `depsAction` with no `workspaceId`, joining the `list_concepts` / `verify_backup` workspace-free
 * family. The process facts come from `runtime-state.ts` (a module singleton the host populates); the
 * schema generation is read straight off the opened store's `PRAGMA user_version`, so a caller can
 * tell whether the file it is about to adopt was written by a newer generation of TILL (the
 * `schema_newer_than_runtime` first-run refusal is decided against this number).
 *
 * The wire payload is camelCase like every other verb's (`schemaGeneration`, `scheduler.lastTickAt`),
 * not the snake_case the spec's §4 prose illustrates.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { Result } from '../core/result.js';
import { ok } from '../core/result.js';
import { getDeliveryRuntime, TILL_VERSION } from './runtime-state.js';
import { agentPresence, lastAgentOf } from './agent-presence.js';
import { listWorkspaces, mayCreateCompany } from '../core/setup/workspace.js';
import type { ActionKind } from './actionKind.js';

export interface DeliveryActionHelpers {
  depsAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (deps: ApiDeps, input: ActionInput) => Result,
  ): ActionDef;
  depsSchema(props: Record<string, unknown>, required: string[]): JsonSchema;
}

/** The file's schema generation, read off the opened store. 0 on a pre-generation file. */
function schemaGenerationOf(deps: ApiDeps): number {
  const value = deps.store.db.pragma('user_version', { simple: true });
  return typeof value === 'number' ? value : 0;
}

/** The M00 verb, in append order (one entry). */
/** The companies this caller may open, read only when something was made in one. */
function visibleCompanies(deps: ApiDeps): (workspaceId: string) => boolean {
  let ids: ReadonlySet<string> | null = null;
  return (workspaceId) => {
    if (ids === null) {
      const answer = listWorkspaces(deps, { includeArchived: true });
      ids = new Set(answer.ok ? (answer.workspaces as { workspaceId: string }[]).map((w) => w.workspaceId) : []);
    }
    return ids.has(workspaceId);
  };
}

export function deliveryActions(h: DeliveryActionHelpers): readonly ActionDef[] {
  const { depsAction, depsSchema } = h;

  return [
    depsAction(
      'delivery_status',
      'read',
      'Inspect the running TILL delivery process: mode (up | mcp | serve | agent_session), version, the schema generation of the open database, the path of the open database file (dbPath, ":memory:" on an ephemeral run), the bound loopback host and port, whether the built Studio is served, the local scheduler (enabled, last tick, next tick), and agent: the local agent that last spoke to this process ({ client, lastSeenAt, made }) or null, lastAgent: the agent that last worked in your companies within 30 days, by any process ({ client, lastSeenAt }) or null, and mayCreateCompany: whether create_workspace would let this caller in (false only for a served person no company here has let in). Pre-workspace: it describes the process, not any tenant, so it takes no workspaceId. In agent_session mode your books run inside the agent runtime and residency is the runtime vendor, not your machine (M00 US-M00.6).',
      depsSchema({}, []),
      (deps) => {
        const rt = getDeliveryRuntime();
        // M03 (V2, the Trust data-location line): the path of the file the process actually opened,
        // read off the live handle rather than re-resolved from env, so it cannot disagree with the
        // books being served. better-sqlite3 reports ':memory:' for an ephemeral run.
        const name = (deps.store.db as unknown as { name?: unknown }).name;
        return ok({
          mode: rt.mode,
          version: TILL_VERSION,
          schemaGeneration: schemaGenerationOf(deps),
          dbPath: typeof name === 'string' ? name : null,
          host: rt.host,
          port: rt.port,
          studioServed: rt.studioServed,
          scheduler: {
            enabled: rt.scheduler.enabled,
            lastTickAt: rt.scheduler.lastTickAt,
            nextTickAt: rt.scheduler.nextTickAt,
          },
          // D166 point 8: the adopted book this `till up` could not open ({ path, reason }), or null.
          adoptedBookUnavailable: rt.adoptedBookUnavailable,
          // The first start (pick of 23.12.2026): the local agent that spoke to this process, and what it set up.
          agent: deps.identitySource === 'served_subject' ? null : agentPresence(deps.store, visibleCompanies(deps)),
          // The agent that last worked in the caller's companies, by any door (the agent panel hands a question to its app).
          lastAgent: deps.identitySource === 'served_subject' ? null : lastAgentOf(deps.store, deps.clock.now(), visibleCompanies(deps)),
          mayCreateCompany: mayCreateCompany(deps),
        });
      },
    ),
  ];
}
