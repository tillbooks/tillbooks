/**
 * A24 US-A24.32: the eye on a role. One read, answered as a member of another role would get it.
 *
 * IT ONLY EVER NARROWS. While a view is open, `capabilityFor` answers yes only where the CALLER's own right says yes AND
 * the viewed role holds the right, and `actionBlockRefusal` answers with the caller's own block or the viewed role's.
 * No path here turns a no into a yes, so a view can show less than the caller sees and never more.
 *
 * IT IS A READ. `src/api/role-view.ts` opens the view at the transport door, for a registered read only, and refuses
 * every write (`preview_read_only`). Nothing is stored: the view lives as long as one synchronous read.
 *
 * ONE SEAT, ONE BOOK. The view binds the calling actor in the named workspace. Another person's rights, asked inside
 * the same read (who may approve?), are that person's own. A role belongs to one workspace, so every other company
 * answers no for the caller while a view is open: a group read then shows what that role could reach here alone.
 *
 * NOT ACTING AS A PERSON. The caller stays the caller: «my time», «my drafts» and the audit name them. Working as
 * another person is `access.act_as`, which is not built.
 */

/** The view in force for the running read. */
export interface RoleViewScope {
  workspaceId: string;
  actor: string;
  roleId: string;
}

let current: RoleViewScope | null = null;

/** Run one SYNCHRONOUS read under a role's view. Never nested: an open view stays the one in force. */
export function withinRoleView<T>(scope: RoleViewScope, fn: () => T): T {
  if (current !== null) return fn();
  current = scope;
  try {
    return fn();
  } finally {
    current = null;
  }
}

/**
 * What the open view says about `actor` in `workspaceId`: null (no view, or somebody else's rights are asked), the
 * viewed role, or `elsewhere` (the caller's own seat in another company, which a role of this one never opens).
 */
export function roleViewOf(workspaceId: string, actor: string): { roleId: string } | 'elsewhere' | null {
  if (current === null || current.actor !== actor) return null;
  return current.workspaceId === workspaceId ? { roleId: current.roleId } : 'elsewhere';
}

/** Is `actor` looking at a company as one of its roles? A role holds no right of a group, whatever the person holds. */
export function inRoleView(actor: string): boolean {
  return current !== null && current.actor === actor;
}
