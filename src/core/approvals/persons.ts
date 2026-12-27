/**
 * A44 S1: WHO COULD APPROVE, for «Regeln prüfen» and «Weg zeigen». A READ: it lists the persons who hold a right in
 * this workspace now, so the check can say «nobody can approve this» before a request gets stuck (US-A44.58).
 *
 * A person here is the positive test the spec writes for the engine (US-A44.146): in a provisioned workspace, a
 * member whose seat `bindingActive` holds (accepted, not paused, not lapsed), whose `user.kind` is `human`, bound
 * through `user.actor_id`, and who is no governed seat (the agent, a token, a plugin call); in an unprovisioned
 * workspace on a local identity, the local Studio actor, the one person of today's one-person book (D278). A token,
 * `'system'`, `'paste_page'` and a served stranger are never persons.
 *
 * This module decides nothing and refuses nothing: the decide transaction of step 2 judges the decider itself.
 * §H-TENANT: the member query filters by `workspace_id`.
 */

import type { WorkspaceContext } from '../context.js';
import { bindingActive, heldCapabilityFor, isGovernedSeat, isProvisioned, memberFor } from '../access/capability.js';

/** The local Studio actor (`STUDIO_ACTOR`, `src/api/session.ts`): the one person of an unprovisioned local book. */
const LOCAL_PERSON = 'studio';

export interface ApprovalPerson {
  /** The actor the person acts as. */
  readonly actor: string;
  /** The user id, null for the local person of an unprovisioned book. */
  readonly userId: string | null;
  /** The name to show, or null. */
  readonly name: string | null;
}

/** Every person of this workspace who holds `right` now (every person when `right` is null). */
export function approvalPersons(ctx: WorkspaceContext, right: string | null): ApprovalPerson[] {
  const { store, workspaceId } = ctx;
  if (!isProvisioned(store, workspaceId)) {
    return ctx.identitySource === 'served_subject' ? [] : [{ actor: LOCAL_PERSON, userId: null, name: null }];
  }
  const rows = store.db
    .prepare(
      `SELECT u.id AS user_id, u.actor_id, u.display_name, u.email
         FROM workspace_member m
         JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND u.kind = 'human' AND u.actor_id IS NOT NULL
        ORDER BY COALESCE(u.display_name, u.email, u.actor_id)`,
    )
    .all(workspaceId) as { user_id: string; actor_id: string; display_name: string | null; email: string | null }[];
  return rows
    .filter((r) => bindingActive(memberFor(store, workspaceId, r.actor_id)) && !isGovernedSeat(store, r.actor_id))
    .filter((r) => right === null || heldCapabilityFor(store, workspaceId, r.actor_id, right, ctx.identitySource))
    .map((r) => ({ actor: r.actor_id, userId: r.user_id, name: r.display_name ?? r.email ?? null }));
}

/** Is `who` (an actor or a user id) one of `persons`? */
export function isAmong(persons: readonly ApprovalPerson[], who: string): boolean {
  return persons.some((p) => p.actor === who || p.userId === who);
}
