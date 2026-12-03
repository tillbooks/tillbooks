/**
 * D257 item 1: THE BOOK'S AREAS, as the rail reads them. The fourteen `areas.<id>` workspace settings arrive in the
 * one shared `settings_list` answer the palette and the Einstellungen already hold (`useSettingsCatalog`), so the
 * rail costs no read of its own, and a switch on the settings screen reaches the menu with the catalog's reload.
 *
 * While the answer is not in (or a member may not read the settings) the registry defaults stand
 * (`DEFAULT_BOOK_AREAS`, the D210 compact menu): the menu never shows an area the book may have switched off.
 */
import { useMemo } from 'react';

import { useSettingsCatalog, type SettingsCatalog } from '../lib/settings-index';
import { DEFAULT_BOOK_AREAS, bookAreaOfKey, type BookArea } from '../../../src/core/settings/bookAreas.js';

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
  return useMemo(() => bookAreasOf(catalog), [catalog]);
}
