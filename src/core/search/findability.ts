/**
 * R8 of the MCP-first audit (with the agent half of R6): THE FINDABILITY PROBE, the one case list both matchers are
 * held to: the Studio's settings search (`app/src/lib/settings-index.ts`) and the agent's `get_api_catalog { query }`
 * (`./catalogSearch.ts`). `test/search/catalog-search.test.mjs` runs it against the engine and
 * `app/src/lib/settings-index.equivalence.test.ts` against the Studio, so the list cannot drift between them.
 *
 * NO LABEL IS WRITTEN HERE. Every query is derived from the live registries (the settings registry and presentation,
 * the areas, the preference defs) through the index a caller hands in: a label typed whole, its description, a value
 * label, its longest word, the start of that word, and a one-typo variant of it. A label a branch shortens changes
 * the queries with it, so both matchers stay in step.
 *
 * PURE, BROWSER-SAFE AND IMPORT-FREE: each caller passes in its own implementation (the engine's, the Studio's
 * re-exports), which is the point of running the same list through both.
 */

import { normalizeText } from '../text/normalize.js';

type Localised = { en: string; 'de-CH': string };
type Locale = 'en' | 'de-CH';

export interface FindableCase {
  query: string;
  id: string;
  scope: 'workspace' | 'person';
  what: 'label' | 'description' | 'value label';
}

interface SettingSource {
  key: string;
  description: Localised;
  presentation: { label: Localised; valueLabels?: Record<string, Localised> };
}

interface PrefSource {
  key: string;
  label: Localised;
  description: Localised;
  valueLabels?: Record<string, Localised> | null;
}

export interface Tier1Source<S extends SettingSource> {
  catalog: { settings: readonly S[] };
  prefs: readonly PrefSource[];
  locale: Locale;
  textOf(text: Localised | undefined, locale: Locale): string;
  plainDescription(s: NoInfer<S>, locale: Locale): string;
  queryTokens(query: string): string[];
}

/** The entry fields "spells it whole" reads. */
export interface SpelledEntry {
  label: string;
  otherLabel: string;
  descriptions: readonly string[];
  valueLabels: readonly string[];
}

/** Lower case, accents dropped, words joined by one space: the Studio findable suite's "spells it whole". */
function wholeWords(text: string): string {
  return normalizeText(text.toLowerCase(), 'NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(' ');
}

/**
 * Does `entry` spell `typed` whole (its label, the other locale's label, a description or a value label)? Two
 * entries that share such words tie, and either may lead.
 */
export function spellsWhole(entry: SpelledEntry, typed: string): boolean {
  const q = wholeWords(typed);
  return [entry.label, entry.otherLabel, ...entry.descriptions, ...entry.valueLabels].some((x) => wholeWords(x) === q);
}

/**
 * The Tier 1 cases (D216 W1): every setting's and preference's label, description and value label, typed verbatim
 * in `locale`, must return that entry first.
 */
export function tier1Cases<S extends SettingSource>(src: Tier1Source<S>): FindableCase[] {
  const { catalog, prefs, locale, textOf, plainDescription, queryTokens } = src;
  const out: FindableCase[] = [];
  for (const s of catalog.settings) {
    out.push({ query: textOf(s.presentation.label, locale), id: s.key, scope: 'workspace', what: 'label' });
    const shown = plainDescription(s, locale);
    if (shown !== '') out.push({ query: shown, id: s.key, scope: 'workspace', what: 'description' });
    for (const v of Object.values(s.presentation.valueLabels ?? {})) {
      const typed = textOf(v, locale);
      if (queryTokens(typed).join(' ') !== '') out.push({ query: typed, id: s.key, scope: 'workspace', what: 'value label' });
    }
  }
  for (const p of prefs) {
    out.push({ query: textOf(p.label, locale), id: p.key, scope: 'person', what: 'label' });
    const shown = textOf(p.description, locale);
    if (shown !== '') out.push({ query: shown, id: p.key, scope: 'person', what: 'description' });
    for (const v of Object.values(p.valueLabels ?? {})) {
      const typed = textOf(v, locale);
      if (queryTokens(typed).join(' ') !== '') out.push({ query: typed, id: p.key, scope: 'person', what: 'value label' });
    }
  }
  return out;
}

/** A one-edit variant of `word` (its second and third letters swapped), or null when that is no change. */
export function oneTypo(word: string): string | null {
  const [a, b, c] = [word[0], word[1], word[2]];
  if (word.length < 5 || a === undefined || b === undefined || c === undefined || b === c) return null;
  return `${a}${c}${b}${word.slice(3)}`;
}

/**
 * The queries the two matchers must answer alike, derived from the live labels of an index (settings and
 * preferences; pages are Studio routes): each label whole, its longest word, the first four letters of that word,
 * and a one-typo variant of it (`typo: true`, to be run with typos on and off).
 */
export function derivedQueries(index: readonly { kind: string; label: string }[], wordsOf: (text: string) => readonly string[]): { query: string; typo: boolean }[] {
  const seen = new Map<string, boolean>();
  const add = (query: string, typo = false) => {
    if (query.trim() !== '' && !seen.has(query)) seen.set(query, typo);
  };
  for (const e of index) {
    if (e.kind !== 'setting') continue;
    add(e.label);
    const longest = [...wordsOf(e.label)].sort((a, b) => b.length - a.length)[0];
    if (longest === undefined) continue;
    add(longest);
    if (longest.length > 4) add(longest.slice(0, 4));
    const typo = oneTypo(longest);
    if (typo !== null) add(typo, true);
  }
  return [...seen].map(([query, typo]) => ({ query, typo }));
}

/** Where `target` stands in `hits`, and the ids ranked above it that do not spell the query whole (must be none). */
export function firstVerdict<E extends SpelledEntry & { id: string; scope?: string | undefined }>(
  hits: readonly { entry: E }[],
  typed: string,
  target: { id: string; scope: 'workspace' | 'person' },
): { at: number; ahead: string[] } {
  const scopeOf = (e: E) => (e.scope === 'person' ? 'person' : 'workspace');
  const at = hits.findIndex((h) => h.entry.id === target.id && scopeOf(h.entry) === target.scope);
  const ahead = at < 0 ? [] : hits.slice(0, at).filter((h) => !spellsWhole(h.entry, typed)).map((h) => h.entry.id);
  return { at, ahead };
}
