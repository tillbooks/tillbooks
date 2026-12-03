/**
 * D216 W1 (D212 phase A), R8 of the MCP-first audit: THE ONE MATCHER. The Studio's settings field, Cmd K and
 * /search use it (through `app/src/lib/settings-index.ts`, which re-exports it), and so does the agent's
 * `get_api_catalog { query }`, so a person and an agent find a setting, a preference or a verb by the same
 * words. There is no second copy: a change here changes both.
 *
 * PURE AND BROWSER-SAFE, AND THAT IS LOAD-BEARING. No Node import, no store, no context, and no import of a
 * module that pulls one in: the Studio bundles this file. `test/style/studio-sees-payloads.test.mjs` fails the
 * build if anything the Studio pulls in reaches a Node builtin.
 *
 * MATCHING. Lower-cased, accents folded and umlaut spellings joined (ä and a match, and so does a typed
 * two-letter spelling), every token must hit some field (AND). A token scores by the best field it hits: label
 * prefix 100, a word of the label 80, a keyword in either locale 60, a value label 50, the area or sub-heading
 * (and an area synonym) 40, a word of the label in the other locale 35, a part of a label word 30, a word of the
 * description (both locales) or of the key 20. The entry scores the weakest of its tokens, so "bank fremd" ranks
 * the setting that has both words, not one that has "bank" twice.
 *
 * On top of the tiers above (D216 W1): the words of both locales' stop lists ("wo", "die", "the") are left out of
 * the AND (unless the query is only stop words); a token also hits as a part of any word of any field (15), and a
 * token of five letters or more hits a word one letter apart (12 in the label, 10 elsewhere;
 * `search.typo_tolerance`, `one` default). An entry whose label, description or a value label the query spells
 * out in full ranks first (the Tier 1 test types every one of them verbatim in both locales): label 1000,
 * description 900, the other locale's label 800, a value label 600, the start of the label 500.
 */

export interface SettingsIndexEntry {
  kind: 'setting' | 'page';
  /** The setting key or the page id. */
  id: string;
  area: string;
  areaLabel: string;
  subgroup: string;
  label: string;
  /** The value in force in words (settings only). */
  current: string;
  valueLabels: string[];
  /** The setting's own synonyms, both locales. */
  keywords: string[];
  areaKeywords: string[];
  /** The label in the other locale. */
  otherLabel: string;
  /** The registry description, both locales (settings only). */
  descriptions: string[];
  /** The key's parts: `agent.approve_on_owner_word` reads agent, approve, on, owner, word. */
  keyWords: string[];
  /** Where a hit opens: `/settings/<area>?focus=<key>`, or the page's own route. */
  route: string;
  /** D216 W1: a person's preference (Meine Einstellungen) rather than a workspace setting. */
  scope?: 'workspace' | 'person';
}

/**
 * The entries' texts are folded again for every token of every query, so their folds and words are kept (a
 * speed-up only, the answer is the same). Bounded: past the cap a memo starts over, so arbitrary queries cannot
 * grow it.
 */
const FOLD_MEMO = new Map<string, string>();
const WORDS_MEMO = new Map<string, readonly string[]>();
const MEMO_CAP = 20_000;

/** Lower case, accents folded, umlaut spellings joined: "Grösse" and "grosse" are one word, as is the spelling with an e. */
export function foldText(text: string): string {
  const seen = FOLD_MEMO.get(text);
  if (seen !== undefined) return seen;
  const folded = text
    .toLowerCase()
    .replace(/ae/g, 'a')
    .replace(/oe/g, 'o')
    .replace(/ue/g, 'u')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss');
  if (FOLD_MEMO.size >= MEMO_CAP) FOLD_MEMO.clear();
  FOLD_MEMO.set(text, folded);
  return folded;
}

const WORD = /[^\p{L}\p{N}]+/u;

/** The folded words of a text, in order. */
export function wordsOf(text: string): readonly string[] {
  const seen = WORDS_MEMO.get(text);
  if (seen !== undefined) return seen;
  const words = foldText(text).split(WORD).filter((w) => w.length > 0);
  if (WORDS_MEMO.size >= MEMO_CAP) WORDS_MEMO.clear();
  WORDS_MEMO.set(text, words);
  return words;
}

/**
 * D216 W1: the words a query leaves out of the AND, both locales, folded (so "für" is "fur"): a person types
 * "wo die details" and means "details". A query of stop words only keeps them.
 */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  [
    // de-CH
    'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'eines', 'und', 'oder', 'wo', 'wie',
    'was', 'wann', 'wer', 'im', 'in', 'am', 'an', 'auf', 'aus', 'zu', 'zum', 'zur', 'mit', 'von', 'vom', 'fur', 'bei', 'ist',
    'sind', 'wird', 'werden', 'nicht', 'nur', 'auch', 'ich', 'du', 'mein', 'meine', 'dein', 'deine', 'sich', 'es', 'man',
    // en
    'the', 'a', 'an', 'and', 'or', 'of', 'to', 'on', 'for', 'with', 'is', 'are', 'be', 'where', 'what', 'how', 'when', 'my',
    'your', 'it', 'at', 'by', 'from', 'as',
  ].map(foldText),
);

/** The query's tokens without its stop words (all of them when nothing else is left). */
export function queryTokens(query: string): string[] {
  const all = wordsOf(query);
  const kept = all.filter((w) => !STOP_WORDS.has(w));
  return kept.length > 0 ? kept : [...all];
}

/** True when `a` and `b` are at most one edit apart (insert, delete, replace or swap two neighbours). */
export function oneEditApart(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diffs: number[] = [];
    for (let i = 0; i < la; i += 1) if (a[i] !== b[i]) diffs.push(i);
    if (diffs.length === 1) return true;
    const [i, j] = diffs;
    return diffs.length === 2 && i !== undefined && j === i + 1 && a[i] === b[j] && a[j] === b[i];
  }
  const [short, long] = la < lb ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i += 1;
  return short.slice(i) === long.slice(i + 1);
}

/** The typo floor (D212 phase A): a token of five letters or more may be one edit away from a word. */
export const TYPO_MIN_LENGTH = 5;

const wordStarts = (texts: readonly string[], token: string) => texts.some((t) => wordsOf(t).some((w) => w.startsWith(token)));

function allTexts(e: SettingsIndexEntry): string[] {
  return [e.label, ...e.keywords, ...e.valueLabels, e.areaLabel, e.subgroup, ...e.areaKeywords, e.otherLabel, ...e.descriptions, ...e.keyWords];
}

/** The tier one token reaches in one entry (0: no field holds it). */
export function tokenScore(token: string, e: SettingsIndexEntry, typos: boolean): number {
  const label = foldText(e.label);
  if (label.startsWith(token)) return 100;
  if (label.split(WORD).some((w) => w.startsWith(token))) return 80;
  if (wordStarts(e.keywords, token)) return 60;
  if (wordStarts(e.valueLabels, token)) return 50;
  if (wordStarts([e.areaLabel, e.subgroup, ...e.areaKeywords], token)) return 40;
  if (wordStarts([e.otherLabel], token)) return 35;
  if (label.includes(token)) return 30;
  if (wordStarts(e.descriptions, token) || e.keyWords.some((w) => foldText(w).startsWith(token))) return 20;
  // D216 W1: a part of any word of any field ("details" in "Detailspalte", "fenster" in "Zahlungsfenster").
  const words = allTexts(e).flatMap(wordsOf);
  if (words.some((w) => w.includes(token))) return 15;
  // D216 W1: one typo from five letters (`search.typo_tolerance`): the token against a word, or a word's start
  // of the token's length (so "Detials" finds "Details", "Farbschmea" finds "Farbschema").
  if (typos && token.length >= TYPO_MIN_LENGTH) {
    const near = (w: string) => oneEditApart(token, w) || (w.length > token.length && oneEditApart(token, w.slice(0, token.length)));
    // The label's own words first: "Farbschmea" means the Farbschema row, not a row that names it in passing.
    if (wordsOf(e.label).some(near)) return 12;
    if (words.some(near)) return 10;
  }
  return 0;
}

/**
 * D216 W1: the query spelled out in full. The label, a description or a value label typed whole ranks its entry
 * first (stop words count here: "Wo die Details stehen" is the label word for word); a query that is the start of
 * the label ranks it next.
 */
export function wholeBonus(query: string, e: SettingsIndexEntry): number {
  const q = wordsOf(query).join(' ');
  if (q === '') return 0;
  const label = wordsOf(e.label).join(' ');
  if (q === label) return 1000;
  if (e.descriptions.some((d) => wordsOf(d).join(' ') === q)) return 900;
  if (wordsOf(e.otherLabel).join(' ') === q) return 800;
  if (e.valueLabels.some((v) => wordsOf(v).join(' ') === q)) return 600;
  if (label.startsWith(q)) return 500;
  return 0;
}

/**
 * F11 of the AEO audit (`get_api_catalog { synonyms }`): QUERY SYNONYMS. A key is one folded word or a folded phrase
 * (words joined by one space: "releve bancaire"); its value lists the alternatives, each a list of folded words.
 * The entries' own `keywords` are synonyms attached to an entry; this is the other half, synonyms attached to
 * what a person types, for an index whose entries carry no keywords of their own (the verb catalog). Built by
 * `synonymTable` (`./catalogSynonyms.ts`).
 */
export type SynonymTable = ReadonlyMap<string, readonly (readonly string[])[]>;

/**
 * The query as groups of alternatives: a token is a group of one alternative (itself), so without a table this is
 * `queryTokens` exactly. With a table, the longest phrase key at each position becomes one group: its own words
 * (stop words left out) plus every alternative the table names. An entry matches a group when it matches every
 * word of one alternative; the group scores the best such alternative.
 */
export function queryGroups(query: string, synonyms?: SynonymTable): (readonly string[])[][] {
  if (synonyms === undefined || synonyms.size === 0) return queryTokens(query).map((t) => [[t]]);
  const all = wordsOf(query);
  let longest = 1;
  for (const key of synonyms.keys()) longest = Math.max(longest, key.split(' ').length);
  const groups: (readonly string[])[][] = [];
  let i = 0;
  while (i < all.length) {
    let matched = false;
    for (let len = Math.min(longest, all.length - i); len >= 1; len -= 1) {
      const words = all.slice(i, i + len);
      const alternatives = synonyms.get(words.join(' '));
      if (alternatives === undefined) continue;
      const own = words.filter((w) => !STOP_WORDS.has(w));
      groups.push([...(own.length > 0 ? [own] : []), ...alternatives]);
      i += len;
      matched = true;
      break;
    }
    if (matched) continue;
    const word = all[i] as string;
    if (!STOP_WORDS.has(word)) groups.push([[word]]);
    i += 1;
  }
  return groups.length > 0 ? groups : queryTokens(query).map((t) => [[t]]);
}

/** The tier a group reaches in one entry: the best alternative, each scoring its weakest word (0: none matches). */
function groupScore(group: readonly (readonly string[])[], e: SettingsIndexEntry, typos: boolean): number {
  let best = 0;
  for (const alternative of group) {
    if (alternative.length === 0) continue;
    let score = Infinity;
    for (const word of alternative) {
      const s = tokenScore(word, e, typos);
      if (s === 0) {
        score = 0;
        break;
      }
      score = Math.min(score, s);
    }
    if (score !== Infinity && score > best) best = score;
  }
  return best;
}

export interface SettingsHit<E extends SettingsIndexEntry = SettingsIndexEntry> {
  entry: E;
  /** The tier of the weakest token (100 label prefix ... 10 a typo). */
  score: number;
  /** D216 W1: the query spelled out whole (label 1000, description 900, other label 800, value label 600, label start 500). */
  bonus: number;
}

/**
 * The entries that match every token, best first (a page before a setting at the same score). `typos` is the
 * person's `search.typo_tolerance` (one typo from five letters, on by default). `synonyms` (absent: none, the
 * Studio's case) widens a query word or phrase to its alternatives (`queryGroups`).
 */
export function searchSettings<E extends SettingsIndexEntry>(
  index: readonly E[],
  query: string,
  { typos = true, synonyms }: { typos?: boolean; synonyms?: SynonymTable } = {},
): SettingsHit<E>[] {
  const groups = queryGroups(query, synonyms);
  if (groups.length === 0) return [];
  const hits: SettingsHit<E>[] = [];
  for (const entry of index) {
    let score = Infinity;
    for (const group of groups) {
      const s = groupScore(group, entry, typos);
      if (s === 0) {
        score = 0;
        break;
      }
      score = Math.min(score, s);
    }
    if (score > 0 && score !== Infinity) hits.push({ entry, score, bonus: wholeBonus(query, entry) });
  }
  return hits.sort(
    (a, b) =>
      b.score + b.bonus - (a.score + a.bonus) ||
      Number(b.entry.kind === 'page') - Number(a.entry.kind === 'page') ||
      a.entry.label.length - b.entry.label.length ||
      a.entry.label.localeCompare(b.entry.label),
  );
}

/** The span of `text` the query matched first, for the highlight (folded positions equal raw ones here). */
export function matchSpan(text: string, query: string): [number, number] | null {
  const lower = text.toLowerCase();
  for (const token of query.toLowerCase().split(WORD).filter((t) => t.length > 0)) {
    const at = lower.indexOf(token);
    if (at >= 0) return [at, at + token.length];
  }
  return null;
}
