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

import { foldLetters, joinUmlauts } from './fold.js';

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
  const folded = joinUmlauts(foldLetters(text));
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
  return oneEditWithin(a, b, b.length);
}

/**
 * `oneEditApart(a, b.slice(0, bLen))` without the slice, and without any allocation (17.12.2026: the typo check runs
 * over every distinct word an index has, for every new token). The same answer as the version it replaced.
 */
function oneEditWithin(a: string, b: string, bLen: number): boolean {
  const la = a.length;
  const lb = bLen;
  if (la === lb && (lb === b.length ? a === b : b.startsWith(a))) return true;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  if (la === lb) {
    while (i < la && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
    if (i === la) return true;
    // One replace at i: the rest is equal.
    let k = i + 1;
    while (k < la && a.charCodeAt(k) === b.charCodeAt(k)) k += 1;
    if (k === la) return true;
    // Two neighbours swapped at i and i + 1: the rest is equal.
    if (i + 1 >= la || a.charCodeAt(i) !== b.charCodeAt(i + 1) || a.charCodeAt(i + 1) !== b.charCodeAt(i)) return false;
    for (k = i + 2; k < la; k += 1) if (a.charCodeAt(k) !== b.charCodeAt(k)) return false;
    return true;
  }
  // One letter more in the longer one: skip the common start, then the rest of the shorter one equals the longer one
  // from one place on.
  const aLonger = la > lb;
  const ls = aLonger ? lb : la;
  const at = (longer: boolean, n: number) => ((longer ? aLonger : !aLonger) ? a.charCodeAt(n) : b.charCodeAt(n));
  while (i < ls && at(false, i) === at(true, i)) i += 1;
  for (let k = i; k < ls; k += 1) if (at(false, k) !== at(true, k + 1)) return false;
  return true;
}

/** The typo floor (D212 phase A): a token of five letters or more may be one edit away from a word. */
export const TYPO_MIN_LENGTH = 5;

/** One letter wrong, missing, extra or swapped, against a whole word or against its start of the same length. Both folded. */
export const nearWord = (typed: string, word: string): boolean =>
  oneEditWithin(typed, word, word.length) || (word.length > typed.length && oneEditWithin(typed, word, typed.length));

/**
 * EVERY DISTINCT WORD HAS ONE NUMBER (23.12.2026, a speed-up only: the same scores in the same order). An index of a
 * thousand entries repeats a few thousand words, and a search used to hold every token against every word of every
 * field of every entry. Now a token is held once against each distinct word (`fitsOf`), and an entry looks its words
 * up by number (`scoreOf`). Bounded: past the cap the numbers start over, between two searches, never within one.
 */
interface Vocabulary {
  numbers: Map<string, number>;
  words: string[];
  fits: Map<string, TokenFits>;
}
const newVocabulary = (): Vocabulary => ({ numbers: new Map(), words: [], fits: new Map() });
let VOCABULARY = newVocabulary();
const VOCABULARY_CAP = 100_000;
const FITS_CAP = 20_000;

/** How a token fits a word: it starts it, it is a part of it, it is one typo away from it (or from its start). */
const STARTS = 1;
const PART = 2;
const NEAR = 4;

/** The words of the vocabulary a token fits, by number, among the first `upTo` words. */
interface TokenFits {
  upTo: number;
  ids: number[];
  how: number[];
}

/** One entry's distinct words by number, with the tier each reaches when the token starts it, is a part of it or is near it. */
interface EntryWords {
  vocabulary: Vocabulary;
  texts: readonly unknown[];
  ids: Int32Array;
  starts: Uint8Array;
  part: Uint8Array;
  near: Uint8Array;
}
const ENTRY_WORDS = new WeakMap<SettingsIndexEntry, EntryWords>();

function textsOf(e: SettingsIndexEntry): readonly unknown[] {
  return [e.label, e.otherLabel, e.areaLabel, e.subgroup, e.keywords, e.valueLabels, e.areaKeywords, e.descriptions, e.keyWords];
}

function sameTexts(t: readonly unknown[], e: SettingsIndexEntry): boolean {
  return (
    t[0] === e.label && t[1] === e.otherLabel && t[2] === e.areaLabel && t[3] === e.subgroup && t[4] === e.keywords &&
    t[5] === e.valueLabels && t[6] === e.areaKeywords && t[7] === e.descriptions && t[8] === e.keyWords
  );
}

/** The entry's words with their tiers, kept while its texts are the very same values. */
function wordsOfEntry(e: SettingsIndexEntry): EntryWords {
  const kept = ENTRY_WORDS.get(e);
  if (kept !== undefined && kept.vocabulary === VOCABULARY && sameTexts(kept.texts, e)) return kept;
  const { numbers, words } = VOCABULARY;
  const tiers = new Map<number, { starts: number; part: number; near: number }>();
  /** `starts`: the tier of a word that begins with the token. A word only a part of which fits reaches 15, 30 in the label. */
  const add = (word: string, starts: number, part = 15, near = 10) => {
    let id = numbers.get(word);
    if (id === undefined) {
      id = words.length;
      numbers.set(word, id);
      words.push(word);
    }
    const t = tiers.get(id);
    if (t === undefined) tiers.set(id, { starts, part, near });
    else tiers.set(id, { starts: Math.max(t.starts, starts), part: Math.max(t.part, part), near: Math.max(t.near, near) });
  };
  const addText = (text: string, starts: number) => {
    for (const w of wordsOf(text)) add(w, starts);
  };
  // The first word of the label reaches 100 only when nothing stands before it («(alt) Konto» starts with a bracket).
  const label = foldText(e.label);
  wordsOf(e.label).forEach((w, i) => add(w, i === 0 && label.startsWith(w) ? 100 : 80, 30, 12));
  for (const t of e.keywords) addText(t, 60);
  for (const t of e.valueLabels) addText(t, 50);
  addText(e.areaLabel, 40);
  addText(e.subgroup, 40);
  for (const t of e.areaKeywords) addText(t, 40);
  addText(e.otherLabel, 35);
  for (const t of e.descriptions) addText(t, 20);
  // A key's part counts by its own start; a word further in it is only a part.
  for (const t of e.keyWords) wordsOf(t).forEach((w, i) => add(w, i === 0 && foldText(t).startsWith(w) ? 20 : 15));
  const all = [...tiers];
  const made: EntryWords = {
    vocabulary: VOCABULARY,
    texts: textsOf(e),
    ids: Int32Array.from(all, ([id]) => id),
    starts: Uint8Array.from(all, ([, t]) => t.starts),
    part: Uint8Array.from(all, ([, t]) => t.part),
    near: Uint8Array.from(all, ([, t]) => t.near),
  };
  ENTRY_WORDS.set(e, made);
  return made;
}

/** The words the token fits, worked out once per token; words the vocabulary gained since are added. */
function fitsOf(token: string): TokenFits {
  const { words, fits } = VOCABULARY;
  let f = fits.get(token);
  if (f === undefined) {
    if (fits.size >= FITS_CAP) fits.clear();
    f = { upTo: 0, ids: [], how: [] };
    fits.set(token, f);
  }
  const typo = token.length >= TYPO_MIN_LENGTH;
  for (; f.upTo < words.length; f.upTo += 1) {
    const w = words[f.upTo] as string;
    const how =
      (w.includes(token) ? (w.startsWith(token) ? STARTS | PART : PART) : 0) |
      // D216 W1: one typo from five letters (`search.typo_tolerance`): the token against a word, or a word's start
      // of the token's length (so "Detials" finds "Details", "Farbschmea" finds "Farbschema").
      (typo && nearWord(token, w) ? NEAR : 0);
    if (how !== 0) {
      f.ids.push(f.upTo);
      f.how.push(how);
    }
  }
  return f;
}

/** The best tier a token's fits reach among an entry's words; `fits` holds how the token fits, by word number. */
function scoreOf(fits: Uint8Array, e: EntryWords, typos: boolean): number {
  const { ids, starts, part, near } = e;
  let best = 0;
  for (let i = 0; i < ids.length; i += 1) {
    const how = fits[ids[i] as number] as number;
    if (how === 0) continue;
    const tier = (how & STARTS) !== 0 ? starts[i] : (how & PART) !== 0 ? part[i] : typos ? near[i] : 0;
    if ((tier as number) > best) best = tier as number;
  }
  return best;
}

/** The token's fits laid out by word number. Asked after the entries' words are numbered, so none is missing. */
function layOut(token: string): Uint8Array {
  const { ids, how } = fitsOf(token);
  const table = new Uint8Array(VOCABULARY.words.length);
  for (let i = 0; i < ids.length; i += 1) table[ids[i] as number] = how[i] as number;
  return table;
}

/** Numbers start over once there are too many. Only ever called before a search, whose numbers must hold to its end. */
function boundVocabulary(): void {
  if (VOCABULARY.words.length > VOCABULARY_CAP) VOCABULARY = newVocabulary();
}

/** The tier one token (one folded word, as `wordsOf` cuts them) reaches in one entry (0: no field holds it). */
export function tokenScore(token: string, e: SettingsIndexEntry, typos: boolean): number {
  boundVocabulary();
  const words = wordsOfEntry(e);
  return scoreOf(layOut(token), words, typos);
}

/**
 * D216 W1: the query spelled out in full. The label, a description or a value label typed whole ranks its entry
 * first (stop words count here: "Wo die Details stehen" is the label word for word); a query that is the start of
 * the label ranks it next.
 */
export function wholeBonus(query: string, e: SettingsIndexEntry): number {
  const q = joinedWords(query);
  if (q === '') return 0;
  const label = joinedWords(e.label);
  if (q === label) return 1000;
  if (e.descriptions.some((d) => joinedWords(d) === q)) return 900;
  if (joinedWords(e.otherLabel) === q) return 800;
  if (e.valueLabels.some((v) => joinedWords(v) === q)) return 600;
  if (label.startsWith(q)) return 500;
  return 0;
}

const joinedWords = (text: string) => wordsOf(text).join(' ');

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
function groupScore(group: readonly (readonly Uint8Array[])[], e: EntryWords, typos: boolean): number {
  let best = 0;
  for (const alternative of group) {
    if (alternative.length === 0) continue;
    let score = Infinity;
    for (const word of alternative) {
      const s = scoreOf(word, e, typos);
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
  boundVocabulary();
  // The entries first: their words get their numbers before a token is held against them.
  const entryWords = index.map(wordsOfEntry);
  const tables = new Map<string, Uint8Array>();
  const tableOf = (word: string) => {
    let table = tables.get(word);
    if (table === undefined) tables.set(word, (table = layOut(word)));
    return table;
  };
  const wanted = groups.map((group) => group.map((alternative) => alternative.map(tableOf)));
  const hits: SettingsHit<E>[] = [];
  for (const [i, entry] of index.entries()) {
    let score = Infinity;
    for (const group of wanted) {
      const s = groupScore(group, entryWords[i] as EntryWords, typos);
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
