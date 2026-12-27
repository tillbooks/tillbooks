/**
 * How a text is read when somebody searches: the ONE place, for SQL (`sqlFold.ts`), records (`recordQuery.ts`), verbs and
 * settings (`matcher.ts`) and the lists that filter in the browser. Pure and browser-safe, and so are its two imports.
 *
 * A text is read as its LETTERS: no case, no accents, ß as ss. «Müller» is muller, «Mueller» mueller. An umlaut may be
 * written with an e or without, so what was typed is looked for with every e after an a, o or u optional, in the typed
 * word and in the text alike: «Mueller», «Müller» and «Muller» find each other, so do «Rüegg», «Rueegg» and «Ruegg». The
 * text itself keeps its letters, so a word that starts with such an e is found too («Eröffnung» in «Kontoeröffnung»,
 * «E-100» in «AE-100»).
 */

import { normalizeText } from '../text/normalize.js';
import { containsText, placesOfText } from './contains.js';

/** Without case and accents, ß as ss. */
export function foldLetters(text: string): string {
  const plain = /^[\x00-\x7f]*$/.test(text) ? text : normalizeText(text, 'NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/gi, 'ss');
  return plain.toLowerCase();
}

/** Letters with the spellings of an umlaut joined, to compare whole words: written with dots, with an e after the letter or with neither, a word is one. */
export const joinUmlauts = (letters: string): string => letters.replace(/([aou])e+/g, '$1');

/** Whether a text, given as its letters, holds what was typed. */
export type Finder = (letters: string) => boolean;

/**
 * The longest search word, in letters as read. A longer one finds nothing. No name, number or word is that long, and
 * the bound keeps what a search costs in line with the text it reads (D361). One bound for every search, in SQL and out of it, so it is no setting.
 */
export const SEARCH_WORD_MAX = 200;

/** How many different words one search holds. More find nothing, as a word that is too long does. */
export const SEARCH_WORDS_MAX = 50;

/**
 * The words of what was typed, each once, or null when there are more than `SEARCH_WORDS_MAX` different ones: such
 * a search finds nothing. (A word asked for twice is asked for once. 4,000 words built a question the database
 * refused to read, and `files_search` answered `unexpected_error`, 26.12.2026.)
 */
export function searchWords(typed: string): string[] | null {
  const words = [...new Set(typed.trim().split(/\s+/).filter((word) => word !== ''))];
  return words.length > SEARCH_WORDS_MAX ? null : words;
}

/**
 * What was typed, ready to compare: its letters, and after which of them a run of e in the text is passed over (every e
 * after an a, o or u is optional). «ae» alone means itself, not every a.
 */
type TypedWord = { letters: string; codes: Uint16Array; passE: Uint8Array };

function typedWord(letters: string): TypedWord {
  const joined = joinUmlauts(letters);
  const literal = joined.length === 1 && letters.length > 1;
  const word = literal ? letters : joined;
  const codes = new Uint16Array(word.length);
  const passE = new Uint8Array(word.length);
  for (let i = 0; i < word.length; i += 1) {
    codes[i] = word.charCodeAt(i);
    passE[i] = !literal && (word[i] === 'a' || word[i] === 'o' || word[i] === 'u') ? 1 : 0;
  }
  return { letters: word, codes, passE };
}

/**
 * Where the word ends when it stands at `from` in the text, or -1. One pass and no way back: the joined word never
 * has an e after an a, o or u, so the run of e in the text is taken whole and the next letter decides. (A pattern did
 * this once, built from what was typed: 5,000 letters against one text of 20,000 held the process two seconds.)
 */
function endAt(text: string, from: number, word: TypedWord): number {
  const { codes, passE } = word;
  let at = from;
  for (let k = 0; k < codes.length; k += 1) {
    if (text.charCodeAt(at) !== codes[k]) return -1;
    at += 1;
    if (passE[k] === 1) while (text.charCodeAt(at) === 101) at += 1;
  }
  return at;
}

/** Up to this many letters a word is compared place by place, which is the quickest for the words people type. */
const SHORT_WORD = 16;

/**
 * Every place `[from, to)` of a longer word, from the left, in one walk (D361): 199 a's and a b against 20,000 a's are
 * four million steps place by place, and a list does that for each row. The runs of e after an a, o or u are taken out of
 * the text, as they are out of the word, and the word is looked for in what is left. Only the e a word STARTS with can
 * stand in such a run («eröffnung» in «kontoeroffnung»): they are asked of the text itself, in front of the rest.
 */
function* longWordPlaces(text: string, word: TypedWord): Generator<[number, number]> {
  const own = /^e*/.exec(word.letters)![0].length;
  const rest = word.letters.slice(own);
  const signs: string[] = [];
  const places: number[] = [];
  // A word of nothing but e is looked for as it stands.
  const joins = rest !== '';
  let afterVowel = false;
  for (let i = 0; i < text.length; i += 1) {
    const sign = text[i]!;
    if (joins && afterVowel && sign === 'e') continue;
    afterVowel = sign === 'a' || sign === 'o' || sign === 'u';
    signs.push(sign);
    places.push(i);
  }
  const needle = joins ? rest : word.letters;
  const before = joins ? own : 0;
  for (const at of placesOfText(signs.join(''), needle)) {
    const from = places[at]! - before;
    if (from < 0) continue;
    let fits = true;
    for (let i = from; fits && i < from + before; i += 1) fits = text.charCodeAt(i) === 101;
    if (!fits) continue;
    let to = places[at + needle.length - 1]! + 1;
    if (word.passE[word.passE.length - 1] === 1) while (text.charCodeAt(to) === 101) to += 1;
    yield [from, to];
  }
}

export function finderOf(typed: string): Finder {
  const letters = foldLetters(typed);
  if (letters === '' || letters.length > SEARCH_WORD_MAX) return () => false;
  // Without an a, o or u there is nothing optional in it.
  if (!/[aou]/.test(letters)) return (text) => containsText(text, letters);
  const word = typedWord(letters);
  if (word.letters.length > SHORT_WORD) return (text) => longWordPlaces(text, word).next().done !== true;
  const first = word.letters[0]!;
  return (text) => {
    for (let at = text.indexOf(first); at >= 0; at = text.indexOf(first, at + 1)) if (endAt(text, at, word) >= 0) return true;
    return false;
  };
}

/**
 * Every place `[from, to)` of a text's letters that holds what was typed, from the left and never overlapping, to mark
 * it (`marks.ts`); null when nothing is typed or the word is longer than `SEARCH_WORD_MAX`.
 */
export function wordPlaces(typed: string): ((letters: string) => [number, number][]) | null {
  const letters = foldLetters(typed);
  if (letters === '' || letters.length > SEARCH_WORD_MAX) return null;
  const word = typedWord(letters);
  const first = word.letters[0]!;
  return (text) => {
    const places: [number, number][] = [];
    if (word.letters.length > SHORT_WORD) {
      for (const place of longWordPlaces(text, word)) if (place[0] >= (places.at(-1)?.[1] ?? 0)) places.push(place);
      return places;
    }
    let at = text.indexOf(first);
    while (at >= 0) {
      const end = endAt(text, at, word);
      if (end >= 0) places.push([at, end]);
      at = text.indexOf(first, end >= 0 ? end : at + 1);
    }
    return places;
  };
}

/** The same for two texts as written, for a list that filters in the browser. Nothing typed is found everywhere. */
export function textHolds(whole: string, typed: string): boolean {
  const part = typed.trim();
  return part === '' || finderOf(part)(foldLetters(whole));
}
