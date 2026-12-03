/**
 * Test support for the Items suites (not a test). A detached preference store seeded with the given values, for a
 * `PrefsProvider`. The drawer suites written before D228 point 8 run with `items.record_open = sheet` (the drawer
 * is that setting's value) and the variants open, so they keep proving the editor's fields and refusals.
 */
import { PrefsStore } from '../../lib/prefs';

export function seededPrefs(values: Record<string, string | string[]>): PrefsStore {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [k, v] of Object.entries(values)) store.seed(k, v);
  return store;
}

/** The pre-D228 view: the drawer and every variant shown. */
export const SHEET_VIEW = { 'items.record_open': 'sheet', 'items.variants_view': 'open' } as const;
