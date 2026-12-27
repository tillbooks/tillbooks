/**
 * A24 US-A24.32, the eye on a role in the Studio: this TAB looks at one company as one of its roles sees it.
 *
 * WHERE IT LIVES. One entry in the tab's `sessionStorage`: another tab, another window and tomorrow are not in the view.
 * `TillClient.call` puts the role and the company beside every call, and the engine decides everything else: a read of the
 * company is answered as for a member of that role and never past the person's own rights, a read over several companies is
 * refused `preview_one_company`, a write `preview_read_only`. Choosing another company ends the view.
 *
 * IN AND OUT IS A FULL LOAD. What the Studio holds in memory was read with other rights, so no answer of one side is ever
 * shown on the other. The menu's own memory on this computer (`menu-memory.ts`) is neither read nor written in a view.
 */
export const ROLE_VIEW_KEY = 'till-role-view';

export interface RoleView {
  workspaceId: string;
  roleId: string;
  /** The page the person came from: the way out leads back there. */
  from: string;
}

/** The one door to the browser's address, so a test can stand in it. */
export const roleViewDoor = {
  load: (path: string): void => window.location.assign(path),
};

/** The view of this tab, or null. A malformed entry is none. */
export function currentRoleView(): RoleView | null {
  try {
    const raw = window.sessionStorage.getItem(ROLE_VIEW_KEY);
    if (raw === null) return null;
    const v = JSON.parse(raw) as Partial<RoleView> | null;
    return typeof v?.workspaceId === 'string' && typeof v.roleId === 'string' && v.workspaceId !== '' && v.roleId !== ''
      ? { workspaceId: v.workspaceId, roleId: v.roleId, from: typeof v.from === 'string' && v.from.startsWith('/') && !v.from.startsWith('//') ? v.from : '/' }
      : null;
  } catch {
    return null;
  }
}

/** Look at the company as this role: from a role or a person, or another role while a view is open. */
export function startRoleView(workspaceId: string, roleId: string): void {
  const here = `${window.location.pathname}${window.location.search}`;
  const open = currentRoleView();
  const view: RoleView = { workspaceId, roleId, from: open?.from ?? here };
  try {
    window.sessionStorage.setItem(ROLE_VIEW_KEY, JSON.stringify(view));
  } catch {
    return; // Without the tab's storage there is no view, and the page stays as it is.
  }
  roleViewDoor.load(open === null ? '/' : here);
}

/** Out of the view, back to where the person came from; into another company it is that company's start page. */
export function endRoleView(to?: string): void {
  const from = to ?? currentRoleView()?.from ?? '/';
  try {
    window.sessionStorage.removeItem(ROLE_VIEW_KEY);
  } catch {
    // As above: a storage that refuses held no view.
  }
  roleViewDoor.load(from);
}

/** What a call sends: the role and its company beside EVERY call, so no write leaves this tab and no read passes the view. */
export function withRoleView(input: Record<string, unknown>): Record<string, unknown> {
  const view = currentRoleView();
  return view === null ? input : { ...input, asRole: view.roleId, asRoleIn: view.workspaceId };
}

/** The company switched the view off meanwhile: this tab leaves it by itself. */
export function noteRoleViewAnswer(body: { ok: boolean; error?: unknown }): void {
  if (body.ok === false && body.error === 'preview_off' && currentRoleView() !== null) endRoleView();
}
