/**
 * start-1 (22.12.2026): WHAT THE MENU KNOWS ABOUT THIS PERSON in the open company: which pages her rights open and
 * which areas the book shows. One answer (`whoami`) carries both, so a person who may not read the settings gets
 * the book's own menu.
 *
 * NO PAGE FLASHES. While the answer is on its way the menu shows what this company's menu showed last on this
 * computer (`lib/menu-memory.ts`: one person's, rights and area names); with no memory it shows only the pages open to
 * everyone, and the rest follows. An answer that names no areas (a book without an owner yet) leaves them to the settings:
 * until those answer or refuse, the remembered areas stand. A read that fails keeps the memory; without one nothing is
 * held back, because greying out a working ledger is the dearer mistake and the engine is the gate (`CapabilitiesProvider`).
 */
import { useEffect, useMemo } from 'react';

import { useCapabilities } from '../lib/capabilities';
import { useSettingsCatalog } from '../lib/settings-index';
import { isStrings, readSeenMenu, rememberMenu, type SeenMenu } from '../lib/menu-memory';
import { GATED_PAGES, lockedPagesOf } from '../lib/page-access';

export { readSeenMenu, rememberMenu, type SeenMenu };

const MENU_BY_ROLE_KEY = 'access.menu_by_role';

/** This person's rights and the book's areas: the answer, else what was seen last, else null (nothing known). */
export function useKnownMenu(workspaceId: string | null): { known: SeenMenu | null; pending: boolean } {
  const { whoami, status } = useCapabilities();
  const { catalog, error } = useSettingsCatalog(workspaceId);
  const settingsPending = catalog === null && error === null;
  // Read again when the answer fails: a 401 has forgotten the memory, and it goes from the screen too.
  const failed = status === 'failed';
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const memory = useMemo(() => readSeenMenu(workspaceId), [workspaceId, failed]);
  const answer = useMemo<SeenMenu | null>(
    () =>
      whoami === null || !Array.isArray(whoami.capabilities)
        ? null
        : {
            who: whoami.actor,
            rights: whoami.capabilities,
            ...(isStrings(whoami.areas)
              ? { areas: whoami.areas }
              : settingsPending && memory?.areas !== undefined && (memory.who === undefined || memory.who === whoami.actor)
                ? { areas: memory.areas }
                : {}),
            ...(whoami.lockedPages === 'show' ? { lockedPages: 'show' as const } : {}),
          },
    [whoami, settingsPending, memory],
  );
  // An answer that says nothing about rights (an older engine) is an answer: nothing is held back.
  if (workspaceId === null || status === undefined || (status === 'ready' && answer === null)) return { known: null, pending: false };
  if (answer !== null) return { known: answer, pending: false };
  return { known: memory, pending: status === 'loading' };
}

export interface MenuAccess {
  /** The pages this person cannot open. */
  locked: ReadonlySet<string>;
  /** `access.menu_by_role = padlock`: they stay with their padlock, or (the default) are left out. */
  showLocked: boolean;
  /** Nothing is known yet (the first answer is on its way and nothing was remembered): quiet, never a padlock. */
  pending: boolean;
}

const NONE: ReadonlySet<string> = new Set();

/** Which pages the menu, the favourites, the palette and the area pages hold back for this person. */
export function useMenuAccess(workspaceId: string | null): MenuAccess {
  const { known, pending } = useKnownMenu(workspaceId);
  const { catalog } = useSettingsCatalog(workspaceId);
  const setting = catalog?.settings.find((s) => s.key === MENU_BY_ROLE_KEY)?.value;
  const rights = known?.rights;
  const locked = useMemo(() => (rights !== undefined ? lockedPagesOf(rights) : pending ? GATED_PAGES : NONE), [rights, pending]);
  // The settings catalog is the fresher of the two (it reloads with every write); who may not read it has `whoami`.
  const showLocked = setting === undefined ? known?.lockedPages === 'show' : setting === 'padlock';
  return useMemo(() => ({ locked, showLocked: showLocked && known !== null, pending: pending && known === null }), [locked, showLocked, known, pending]);
}

/** Remember what the menu shows, once it is known. */
export function useRememberMenu(workspaceId: string | null, areas: ReadonlySet<string>, showLocked: boolean): void {
  const { whoami } = useCapabilities();
  const rights = whoami?.capabilities;
  const who = whoami?.actor;
  useEffect(() => {
    if (workspaceId === null || !Array.isArray(rights)) return;
    rememberMenu(workspaceId, { ...(who === undefined ? {} : { who }), rights, areas: [...areas].sort(), ...(showLocked ? { lockedPages: 'show' as const } : {}) });
  }, [workspaceId, who, rights, areas, showLocked]);
}
