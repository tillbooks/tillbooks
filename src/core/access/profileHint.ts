/**
 * G23 US-G23.20 (D278.3, choice 11): `access.profile_hint`, ONE POINTER TO THE TEAM PROFILE WHEN A SECOND PERSON
 * JOINS.
 *
 * `once` (the default): the first time a second human member is invited or accepts (not the agent seat, not a governed
 * member of kind `agent`), every person holding `manage_settings` sees one notice, once per person, pointing to the
 * Team profile's Vorschau. Closing it stores that person's `access.profile_hint_seen` (layer 2, `prefs_set`), so it
 * never returns for her. `off`: no notice. A book that already follows `team` or `gruppe` on every key the profile
 * names sees none either. The notice never applies anything and never blocks: applying stays the person's own
 * `config_apply` after the Vorschau.
 *
 * Why `once` honours D278's «no prison»: only an act a one-person install never takes (inviting a second human) makes
 * it due, and one click ends it for good.
 *
 * DERIVED, NOT AN EVENT. "A second human was invited or accepted" is read from the book's own member rows and its
 * revocation tombstones (`member_revocation`), so a pending invite revoked before acceptance still counts as the one
 * trigger: it never fires a second time, and nothing new is stored to remember it. §H-TENANT: every read names the
 * workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { capabilityFor, heldCapabilityFor, isGovernedSeat } from './capability.js';
import { SIZE_PROFILE_VALUES } from './sizeProfiles.js';

/** The workspace key: `once` (default) or `off`. */
export const PROFILE_HINT_SETTING = 'access.profile_hint';
/** The per-person, per-workspace preference that says the notice was closed. */
export const PROFILE_HINT_SEEN_PREF = 'access.profile_hint_seen';

/**
 * Has a second human been part of this book: invited (a pending row), seated, or invited and revoked? Counted over the
 * distinct users of `workspace_member` and `member_revocation` whose `user.kind` is `human` and whose bound actor is no
 * governed seat (the local `agent` row is a `human`-kind user bound to the agent actor).
 */
export function secondPersonJoined(ctx: WorkspaceContext): boolean {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT u.id AS id, u.actor_id AS actor FROM user u
        WHERE u.kind = 'human'
          AND u.id IN (SELECT user_id FROM workspace_member WHERE workspace_id = ?
                       UNION SELECT user_id FROM member_revocation WHERE workspace_id = ?)`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as { id: string; actor: string | null }[];
  return rows.filter((r) => r.actor === null || !isGovernedSeat(ctx.store, r.actor)).length >= 2;
}

/** Does the book follow `profile` on every key the profile names (the declared list, `sizeProfiles.ts`)? */
function follows(ctx: WorkspaceContext, profile: 'team' | 'gruppe'): boolean {
  const named = Object.entries(SIZE_PROFILE_VALUES).filter(([, values]) => values[profile] !== undefined);
  if (named.length === 0) return false;
  return named.every(([key, values]) => {
    try {
      return getSetting(ctx, key) === values[profile];
    } catch {
      return false;
    }
  });
}

/** A profile already applied: the book follows `team` or `gruppe` on every key the profile names. */
export function teamProfileApplied(ctx: WorkspaceContext): boolean {
  return follows(ctx, 'team') || follows(ctx, 'gruppe');
}

/** This person's own seen flag in this workspace (layer 2), read directly: a malformed row counts as not seen. */
function seenBy(ctx: WorkspaceContext, actor: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT value_json FROM person_workspace_pref WHERE workspace_id = ? AND actor = ? AND key = ?')
    .get(ctx.workspaceId, actor, PROFILE_HINT_SEEN_PREF) as { value_json: string } | undefined;
  if (row === undefined) return false;
  try {
    return JSON.parse(row.value_json) === true;
  } catch {
    return false;
  }
}

/** The book's half: the key says `once`, a second person joined, and no profile is applied. */
function dueInBook(ctx: WorkspaceContext): boolean {
  let mode: string;
  try {
    mode = getSetting<string>(ctx, PROFILE_HINT_SETTING);
  } catch {
    return false;
  }
  return mode === 'once' && secondPersonJoined(ctx) && !teamProfileApplied(ctx);
}

/** The accepted, non-governed members of this book who hold `manage_settings`: the people the notice is for. */
function settingsPeople(ctx: WorkspaceContext): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT u.actor_id AS actor FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.accepted_at IS NOT NULL AND u.actor_id IS NOT NULL`,
    )
    .all(ctx.workspaceId) as { actor: string }[];
  return rows
    .map((r) => r.actor)
    .filter((a) => !isGovernedSeat(ctx.store, a) && heldCapabilityFor(ctx.store, ctx.workspaceId, a, 'manage_settings', ctx.identitySource));
}

/**
 * Is the notice due for this caller? A person: the book's half, she holds `manage_settings`, and she has not closed it.
 * A governed seat (the agent): the book's half, and at least one person who holds `manage_settings` has not closed it,
 * so the agent can mention it (`whoami.profileHint`). Never throws: an unreadable state is "not due".
 */
export function profileHintDue(ctx: WorkspaceContext): boolean {
  try {
    if (!dueInBook(ctx)) return false;
    if (isGovernedSeat(ctx.store, ctx.actor)) return settingsPeople(ctx).some((a) => !seenBy(ctx, a));
    if (!capabilityFor(ctx.store, ctx.workspaceId, ctx.actor, 'manage_settings', ctx.identitySource)) return false;
    return !seenBy(ctx, ctx.actor);
  } catch {
    return false;
  }
}
