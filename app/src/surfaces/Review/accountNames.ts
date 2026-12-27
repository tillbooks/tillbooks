/**
 * How an account stands in the list (owner, 22.12.2026: "Same as the Journal"): its name the first time it appears, its
 * number after that. The choice is `journal.account_names` (once, number, always), which the Journal owns; until the
 * Journal brings it, the owner's default holds and there is nothing to choose.
 */
import { NamesOnce } from '../../components/Buchungszeile/steps';
import { usePrefsStore } from '../../lib/prefs';
import { prefDef } from '../../../../src/core/customization/prefDefs/index.js';
import type { ReviewEntry } from './model';

export const ACCOUNT_NAMES_KEY = 'journal.account_names';
export const ACCOUNT_NAMES_THERE = prefDef(ACCOUNT_NAMES_KEY) !== undefined;
const DEFAULT = 'once';

/** The page's own preferences keep it drawn again when the store changes. */
export function useAccountNames(): string {
  const store = usePrefsStore();
  return ACCOUNT_NAMES_THERE ? String(store?.value(ACCOUNT_NAMES_KEY) ?? DEFAULT) : DEFAULT;
}

export interface Named {
  debit: boolean;
  credit: boolean;
}

/** Which side of which entry carries its account's name, in reading order: row by row, Soll before Haben. */
export function namedSides(rows: readonly ReviewEntry[], names: string): Map<string, Named> {
  const once = new NamesOnce(names === 'always');
  const full = (id: string | undefined) => names !== 'number' && once.full(id ?? null);
  return new Map(rows.map((e) => [e.entryId, { debit: full(e.debit?.accountId), credit: full(e.credit?.accountId) }]));
}
