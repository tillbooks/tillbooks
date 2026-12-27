/**
 * D257 item 1: THE BOOK'S AREAS, as the rail reads them. The fourteen `areas.<id>` workspace settings arrive in the
 * one shared `settings_list` answer the palette and the Einstellungen already hold (`useSettingsCatalog`), so the
 * rail costs no read of its own, and a switch on the settings screen reaches the menu with the catalog's reload.
 *
 * A person who may not read the settings has no catalog: `whoami` names the areas for her (start-1), and while neither
 * answered, what this company's menu showed last (`menu-access.ts`). With nothing known the registry defaults stand
 * (`DEFAULT_BOOK_AREAS`, the D210 compact menu): the menu never shows an area the book may have switched off.
 */
import { useMemo } from 'react';

import { useSettingsCatalog, type SettingsCatalog } from '../lib/settings-index';
import { useKnownMenu } from './menu-access';
import type { AssetsMenuPlace } from './nav';
import { BOOK_AREAS, DEFAULT_BOOK_AREAS, bookAreaOfKey, type BookArea } from '../../../src/core/settings/bookAreas.js';

/** The areas a catalog says the book shows; the defaults for an area it does not carry (or no catalog). */
export function bookAreasOf(catalog: Pick<SettingsCatalog, 'settings'> | null): Set<BookArea> {
  const on = new Set<BookArea>(DEFAULT_BOOK_AREAS);
  if (catalog === null) return on;
  for (const s of catalog.settings) {
    const area = bookAreaOfKey(s.key);
    if (area === null) continue;
    if (s.value === true) on.add(area);
    else if (s.value === false) on.delete(area);
  }
  return on;
}

/** The areas the open book shows, for its rail. */
export function useBookAreas(workspaceId: string | null): Set<BookArea> {
  const { catalog } = useSettingsCatalog(workspaceId);
  const named = useKnownMenu(workspaceId).known?.areas;
  return useMemo(
    () => (catalog === null && named !== undefined ? new Set(BOOK_AREAS.filter((area) => named.includes(area))) : bookAreasOf(catalog)),
    [catalog, named],
  );
}

/** Whether the stored settings switch containers with a deposit on; off while no catalog is in. */
export function containersOn(catalog: SettingsCatalog | null | undefined): boolean {
  return catalog?.settings.find((s) => s.key === 'containers.deposits')?.value === 'on';
}

/** Containers with a deposit are on (`containers.deposits`): their page has its row, also in a book without the area Lager. */
export function useContainersInMenu(workspaceId: string | null): boolean {
  const { catalog } = useSettingsCatalog(workspaceId);
  return containersOn(catalog);
}

/** Where the book keeps Anlagen in its menu (`assets.menu_place`, assets-3): under Buchhaltung unless it says so. */
export function useAssetsMenuPlace(workspaceId: string | null): AssetsMenuPlace {
  const { catalog } = useSettingsCatalog(workspaceId);
  return catalog?.settings.find((s) => s.key === 'assets.menu_place')?.value === 'master_data' ? 'master_data' : 'accounting';
}
