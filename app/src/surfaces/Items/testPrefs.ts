/**
 * Test support for the Items suites (not a test). A detached preference store seeded with the given values, for a
 * `PrefsProvider`. The drawer suites written before D228 point 8 run with `items.record_open = sheet` (the drawer
 * is that setting's value) and the variants open, so they keep proving the editor's fields and refusals.
 */
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { PrefsStore } from '../../lib/prefs';

export function seededPrefs(values: Record<string, string | string[]>): PrefsStore {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [k, v] of Object.entries(values)) store.seed(k, v);
  return store;
}

/** The pre-D228 view: the drawer, every variant shown, the categories beside the list. */
export const SHEET_VIEW = { 'items.record_open': 'sheet', 'items.variants_view': 'open', 'items.categories_place': 'side' } as const;

/** The search of the list: `/` opens the field in the head. */
export async function searchBox(): Promise<HTMLElement> {
  await userEvent.keyboard('/');
  return screen.getByRole('searchbox', { name: 'Artikel suchen' });
}

/** What stands behind the three dots of the page. */
export async function more(name: string | RegExp, role: 'menuitem' | 'menuitemcheckbox' = 'menuitem'): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Mehr zu den Artikeln' }));
  await userEvent.click(await screen.findByRole(role, { name }));
}
