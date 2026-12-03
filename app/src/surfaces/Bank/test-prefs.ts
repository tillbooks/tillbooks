/**
 * Test support (D178 N2): a person's preferences for a /bank suite, held in a detached store.
 *
 * The D177 suites were written against the side panel beside the table; since D178 N2 that is the detail
 * area docked RIGHT, and the default (`automatic`) docks a short inbox at the bottom. A suite that asserts
 * the D177 layout (the compact table, the panel's Buchen) renders under `dockedRight()`, which states that
 * layout as the person's preference instead of relying on the line count. Imported by tests only.
 */
import { PrefsStore, type PrefValue } from '../../lib/prefs';

/**
 * A detached store seeded with `seed` (no engine is asked; a write applies at once).
 *
 * D224: the suites written against the D215/D216 Bank line (the text and rule fields on the row line, the legs table)
 * state that line as the person's preference (`bank.line_view = ledger`); a suite of the Pendenzen line on Bank seeds
 * `pendenzen`, the default since 22.11.2026.
 */
export function prefsStore(seed: Record<string, PrefValue> = {}): PrefsStore {
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('bank.line_view', 'ledger');
  for (const [key, value] of Object.entries(seed)) store.seed(key, value);
  return store;
}

/** The D177 layout: the detail area docked right, whatever the inbox's size. */
export function dockedRight(): PrefsStore {
  // `bank.docked_list = table`: the D177 suites assert the older table beside the area (round 4 round 2 kept it).
  return prefsStore({ 'bank.detail_position': 'right', 'bank.docked_list': 'table' });
}

/**
 * D195 (v12): the row editor (`inline`) is the default since 12.11.2026. A suite written against the D178 detail
 * area (the panel beside or under the list, the Sicherheit and paperclip columns) states that layout as the
 * person's preference: `automatic`, the default it was written under.
 */
export function legacyLayout(): PrefsStore {
  return prefsStore({ 'bank.detail_position': 'automatic', 'bank.docked_list': 'table' });
}
