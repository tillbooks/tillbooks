/**
 * A24 US-A24.32, the door of a role view: `asRole` beside any read, on every face.
 *
 * `asRole` is a transport field, taken off before the call reaches the input boundary and the verb, so no verb declares it
 * and none can forget it; the agent's record keeps it (`insertCall`). The order of the answers is the rule:
 *   1. a write is refused `preview_read_only`, whoever asks and whatever the setting says;
 *   2. the caller needs `manage_members` in this book, by their own right;
 *   3. the company has switched the view on (`access.preview_as_role`);
 *   4. the role exists here and is not archived;
 *   5. the read is about THIS company. A role is one company's: a read over several of them, over the group or over this
 *      computer (`group_report`, `instance_role_list`, `list_restorable_backups`) is judged by the person's other seats, so
 *      it would show the person's own figures under the role's name. It is refused `preview_one_company`. `asRoleIn` names
 *      the company of the view beside such a call, as the Studio does with every call of a tab.
 * Then the read runs as always, inside `withinRoleView`, which only narrows (`core/access/roleView.ts`).
 */
import { err } from '../core/result.js';
import type { Err, Result } from '../core/result.js';
import { assertCapability, isAssignableRole, PREVIEW_AS_ROLE_SETTING, withinRoleView } from '../core/access/index.js';
import { getSetting } from '../core/settings/settings.js';
import type { ActionDef, ActionInput, ApiDeps } from './registry.js';
import { wiredContext } from './registry.js';

/** The transport field that names the role. */
export const AS_ROLE_FIELD = 'asRole';
/** The transport field that names the company the view is open for. Left out: the one the call names. */
export const AS_ROLE_IN_FIELD = 'asRoleIn';

/** The reads that name no company and tell nothing of one: the person's own list of companies, and what TILL ships. */
const NAMES_NO_COMPANY: ReadonlySet<string> = new Set([
  'list_workspaces',
  'get_api_catalog',
  'list_concepts',
  'get_concept',
  'migration_list_source_adapters',
  'migration_list_locale_packs',
  'migration_list_extraction_guides',
  'migration_get_extraction_guide',
]);

function viewRefusal(deps: ApiDeps, action: ActionDef, workspaceId: string, roleId: unknown): Err | null {
  if (action.kind !== 'read') return err('preview_read_only', { action: action.name });
  if (typeof roleId !== 'string' || roleId.length === 0) return err('invalid_input', { field: AS_ROLE_FIELD });
  const allowed = assertCapability(deps.store, workspaceId, deps.actor, 'manage_members', deps.identitySource);
  if (!allowed.ok) return allowed;
  const ctx = wiredContext(deps, workspaceId);
  if (getSetting<string>(ctx, PREVIEW_AS_ROLE_SETTING) !== 'on') return err('preview_off', { setting: PREVIEW_AS_ROLE_SETTING });
  if (!isAssignableRole(ctx, roleId)) return err('role_not_found', { roleId });
  return null;
}

/**
 * Null when the call names no role. Otherwise the answer: a refusal, or the read inside the view. What TILL ships and a
 * workspace which does not exist are answered as always.
 */
export function answerAsRole(deps: ApiDeps, action: ActionDef, input: ActionInput, run: (input: ActionInput) => Result): Result | null {
  if (!Object.hasOwn(input, AS_ROLE_FIELD)) return null;
  const { [AS_ROLE_FIELD]: roleId, [AS_ROLE_IN_FIELD]: viewed, ...rest } = input as Record<string, unknown>;
  if (action.kind !== 'read') return err('preview_read_only', { action: action.name });
  const workspaceId = rest['workspaceId'];
  // The VERB says whether it is about one company, never the call: a company named beside a group's read changes nothing in it.
  const ofOneCompany = action.inputSchema.properties?.['workspaceId'] !== undefined && workspaceId !== undefined;
  if (!NAMES_NO_COMPANY.has(action.name) && (!ofOneCompany || (viewed !== undefined && viewed !== workspaceId))) return err('preview_one_company', { action: action.name });
  if (typeof workspaceId !== 'string' || deps.store.db.prepare('SELECT 1 FROM workspace WHERE id = ?').get(workspaceId) === undefined) return run(rest);
  const refused = viewRefusal(deps, action, workspaceId, roleId);
  if (refused !== null) return refused;
  return withinRoleView({ workspaceId, actor: deps.actor, roleId: roleId as string }, () => run(rest));
}
