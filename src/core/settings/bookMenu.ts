/**
 * What `whoami` says about THE BOOK'S MENU (start-1, 22.12.2026): the names of the areas it shows, so a person who may
 * not read the settings still gets this book's menu and not the fixed one. Names only, never a setting's value, with
 * one exception the menu cannot do without: `lockedPages: 'show'` while the book keeps pages a person cannot open,
 * absent under the default. Asked for a SEATED person only (`whoami` adds it on no other branch).
 */
import type { WorkspaceContext } from '../context.js';
import { BOOK_AREAS, bookAreaKey, type BookArea } from './bookAreas.js';
import { MENU_BY_ROLE_SETTING } from './menuSettings.js';
import { getSetting } from './settings.js';

export interface BookMenu {
  areas: BookArea[];
  lockedPages?: 'show';
}

export function bookMenuOf(ctx: WorkspaceContext): BookMenu {
  return {
    areas: BOOK_AREAS.filter((area) => getSetting(ctx, bookAreaKey(area)) === true),
    ...(getSetting(ctx, MENU_BY_ROLE_SETTING) === 'padlock' ? { lockedPages: 'show' as const } : {}),
  };
}
