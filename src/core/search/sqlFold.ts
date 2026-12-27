/**
 * Searching in SQL the way a person types (`fold.ts`). SQLite's `lower()` and `LIKE` know A to Z only, so «Ärzte» was not
 * found by «ärzte». The functions are used in questions, never in the schema, so no file depends on them.
 */
import type Database from 'better-sqlite3';

import { finderOf, foldLetters, type Finder } from './fold.js';
import { foldText } from './matcher.js';

export function registerSearchFold(db: Database.Database): void {
  // One question asks for the same few words in every row.
  let asked = new Map<string, Finder>();
  const finder = (typed: string): Finder => {
    let r = asked.get(typed);
    if (r === undefined) {
      if (asked.size >= 64) asked = new Map();
      r = finderOf(typed);
      asked.set(typed, r);
    }
    return r;
  };
  const nothing = (text: unknown): text is null | undefined => text === null || text === undefined;
  db.function('till_fold', { deterministic: true }, (text: unknown) => (nothing(text) ? null : foldText(String(text))));
  db.function('till_holds', { deterministic: true }, (text: unknown, typed: unknown) =>
    nothing(text) || nothing(typed) ? 0 : finder(String(typed))(foldLetters(String(text))) ? 1 : 0,
  );
}

/** «One of these columns holds what was typed»: one `?` for each column, bound to the text as typed, its own signs included. */
export const holdsTyped = (columns: readonly string[]): string => `(${columns.map((c) => `till_holds(${c}, ?)`).join(' OR ')})`;

/** What was typed, folded, as a `LIKE ? ESCAPE '\\'` pattern for the start of a `till_fold(...)`. */
export const foldedStart = (typed: string): string => `${foldText(typed).replace(/[\\%_]/g, '\\$&')}%`;
