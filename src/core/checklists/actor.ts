/** Who acted, as every checklist read names them (split from `runs.ts`, so the bank check names its people the same way). */

import type { WorkspaceContext } from '../context.js';
import { AGENT_ACTOR, isTokenActor, SERVED_MEMBER_ACTOR_PREFIX } from '../access/actors.js';

/** How an actor id is named on screen: the words for a seat, or a member's display name. */
export type ChecklistActorKind = 'agent' | 'studio' | 'member' | 'unknown';

/**
 * Who an actor id is, in words (DESIGN.md C3: an agent origin is named in words, a machine id never
 * reaches the screen). The G15 provider's own resolution, so both surfaces name a person the same way.
 */
export function describeActor(ctx: WorkspaceContext, actor: string | null): { kind: ChecklistActorKind; name: string | null } {
  if (actor === null || actor === '') return { kind: 'unknown', name: null };
  if (actor === AGENT_ACTOR || isTokenActor(actor)) return { kind: 'agent', name: null };
  if (actor === 'studio') return { kind: 'studio', name: null };
  const user = ctx.store.db
    .prepare('SELECT display_name, email, kind FROM user WHERE actor_id = ? LIMIT 1')
    .get(actor) as { display_name: string | null; email: string | null; kind: string | null } | undefined;
  if (user === undefined) return { kind: 'unknown', name: null };
  if (user.kind === 'agent') return { kind: 'agent', name: null };
  const name = user.display_name ?? user.email;
  if (name === null && !actor.startsWith(SERVED_MEMBER_ACTOR_PREFIX)) return { kind: 'unknown', name: null };
  return { kind: 'member', name };
}
