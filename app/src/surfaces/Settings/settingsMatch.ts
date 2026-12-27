/**
 * D260 fix round (non-author side-by-side, 03.12.2026): THE SETTINGS SEARCH MATCHES WHAT A PERSON SEES. "beleg" found
 * 195 rows through descriptions, keys and words such as "Bewegung", so the Einstellungen no longer use the Studio-wide
 * matcher. A row matches when EVERY searched word is found in its own words:
 *
 * - its label, its group, its topic (and its page under Seiten), its option words;
 * - a searched word is found when a word there starts with it, or, from five letters, holds it (German compounds:
 *   "Rechnungsbeleg");
 * - with `search.typo_tolerance` on, a searched word of five letters or more may be one edit away from a whole word of
 *   five letters or more ("Zahlungsfirst"); never from part of a word, so "beleg" never finds "Bewegung";
 * - the synonym table (`topics.ts`) adds the words that mean the same here.
 *
 * - a page (Betrieb, Mitglieder und Rollen) is also found by what a person does there: its own keywords
 *   (`areas.ts`: "Sicherung", "backup"), because its name alone rarely says it.
 *
 * Never the descriptions, the keys or, for a setting, the other locale's words.
 */
import { STOP_WORDS, foldText, oneEditApart, type SettingsIndexEntry } from '../../lib/settings-index';
import type { SynonymTable } from '../../../../src/core/search/matcher.js';

export const MATCH_TYPO_MIN = 5;

function wordsOf(text: string): string[] {
  return foldText(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

/** The searched words, folded, without the little words (unless the query is only those). */
export function searchWords(query: string): string[] {
  const all = wordsOf(query);
  const kept = all.filter((w) => !STOP_WORDS.has(w));
  return kept.length > 0 ? kept : all;
}

/** One searched word against one word of a row. */
export function wordMatches(token: string, word: string, typos: boolean): boolean {
  if (word.startsWith(token)) return true;
  if (token.length >= MATCH_TYPO_MIN && word.includes(token)) return true;
  return typos && token.length >= MATCH_TYPO_MIN && word.length >= MATCH_TYPO_MIN && oneEditApart(token, word);
}

function tokenIn(token: string, words: readonly string[], typos: boolean, synonyms: SynonymTable | undefined): boolean {
  if (words.some((w) => wordMatches(token, w, typos))) return true;
  for (const alt of synonyms?.get(token) ?? []) {
    if (alt.length > 0 && alt.every((a) => words.some((w) => wordMatches(a, w, false)))) return true;
  }
  return false;
}

export interface MatchOptions {
  typos: boolean;
  synonyms?: SynonymTable;
  /** The topic (and page) words of an entry, as the list names them. */
  placeWords?: (entry: SettingsIndexEntry) => readonly string[];
}

/** The page's own keyword that answered the search, when its name does not: a hit has to say why it is one. */
export function pageReason(entry: SettingsIndexEntry, query: string, opts: MatchOptions): string | null {
  const tokens = searchWords(query);
  if (entry.kind !== 'page' || tokens.length === 0) return null;
  const holds = (text: string, typos: boolean, synonyms: SynonymTable | undefined) => tokens.some((token) => tokenIn(token, wordsOf(text), typos, synonyms));
  if (holds(entry.label, opts.typos, undefined)) return null;
  // The exact keyword first, then one a typo away, then a synonym: a near miss never names itself over the real word.
  return (
    entry.keywords.find((k) => holds(k, false, undefined)) ??
    entry.keywords.find((k) => holds(k, opts.typos, undefined)) ??
    entry.keywords.find((k) => holds(k, opts.typos, opts.synonyms)) ??
    null
  );
}

/** The entries whose own words hold every searched word, those matched by their label first. */
export function matchSettings(index: readonly SettingsIndexEntry[], query: string, opts: MatchOptions): SettingsIndexEntry[] {
  const tokens = searchWords(query);
  if (tokens.length === 0) return [];
  const byLabel: SettingsIndexEntry[] = [];
  const rest: SettingsIndexEntry[] = [];
  for (const e of index) {
    const label = wordsOf(e.label);
    const own = [...label, ...wordsOf(e.subgroup), ...e.valueLabels.flatMap(wordsOf), ...(opts.placeWords?.(e) ?? []).flatMap(wordsOf), ...(e.kind === 'page' ? e.keywords.flatMap(wordsOf) : [])];
    if (!tokens.every((t) => tokenIn(t, own, opts.typos, opts.synonyms))) continue;
    if (tokens.every((t) => tokenIn(t, label, opts.typos, opts.synonyms))) byLabel.push(e);
    else rest.push(e);
  }
  return [...byLabel, ...rest];
}
