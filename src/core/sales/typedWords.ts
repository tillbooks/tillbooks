import { normalizeText } from '../text/normalize.js';
import { fixedPattern, textPattern } from '../text/pattern.js';
/**
 * D343 (C00 §2d, Erasure): the words of a reason, cut into what has to go and found again in any text. Pure functions, no
 * database. Whose words they are decides `customerStandingErase.ts`, where they are looked for `typedWordsColumns.ts`.
 */

/** Dots that end no sentence: abbreviations, the names of months among them. */
const ABBREVIATIONS: ReadonlySet<string> = new Set(
  'fr nr dr hr st tel str art abs lit ca bzw evtl resp inkl exkl ggf vgl zzgl abzgl betr jan feb mär apr jun jul aug sep sept okt nov dez'.split(' '),
);
const MONTHS = /^(januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember)/iu;

/** Below this many words a sentence is so common that it says nothing about whom it was typed for. */
export const COMMON_BELOW = 4;

/** The words of a text that hold a letter. */
export const wordCount = (text: string): number => text.split(/\s+/u).filter((w) => /\p{L}/u.test(w)).length;

/** Is the dot at `at` inside a word, a date or an amount («z. B.», «3. Mai», «Fr. 500.-», «8.1»)? */
function dotInside(text: string, at: number): boolean {
  const next = text[at + 1] ?? '';
  const follows = text.slice(at + 1).trimStart();
  const digits = /(?<!\p{N})\p{N}+$/u.exec(text.slice(0, at))?.[0];
  if (digits !== undefined) {
    if (next === '-' || /\p{N}/u.test(next)) return true;
    return digits.length <= 2 && (MONTHS.test(follows) || /^[\p{Ll}\p{N}]/u.test(follows));
  }
  const letters = /(?<![\p{L}\p{N}])\p{L}+$/u.exec(text.slice(0, at))?.[0];
  return letters !== undefined && (letters.length === 1 || ABBREVIATIONS.has(letters.toLowerCase()));
}

/** What is looked for: no signs around it and no number of a list before it. A stop typed or not is the same sentence, but «50%» is not «50». */
const bare = (text: string): string => normalizeText(text, 'NFC').replace(/^[^\p{L}\p{N}]+/u, '').replace(/^\p{N}{1,2}[.)]\s+/u, '').replace(/^[^\p{L}\p{N}]+|(?<![^\p{L}\p{N}%‰°\p{Sc}+#])[^\p{L}\p{N}%‰°\p{Sc}+#]+$/gu, '');

/** No accepted reason is longer than 500 signs. A refused one can be a whole mail: it is looked for in pieces that a pattern can hold. */
const LONGEST = 500;
function piecesOf(part: string): string[] {
  if (part.length <= 2 * LONGEST) return [part];
  const share = part.length / Math.ceil(part.length / LONGEST);
  const out: string[] = [];
  let piece = '';
  for (const word of part.split(/\s+/u)) {
    if (piece !== '' && piece.length + word.length >= share) {
      out.push(piece);
      piece = '';
    }
    // One word longer than a whole reason is no word of a sentence.
    if (word.length <= LONGEST) piece = piece === '' ? word : `${piece} ${word}`;
  }
  return [...out, piece].map(bare);
}

/** A typed reason as a whole, and each of its sentences of two words or more. A single word is no sentence: it would hit too much. */
export function sentencesOf(text: string): string[] {
  const out = new Set<string>();
  const whole = bare(text);
  if (/\s/u.test(whole) && wordCount(whole) > 0 && whole.length <= 2 * LONGEST) out.add(whole);
  let from = 0;
  const cut = (at: number): void => {
    for (const part of piecesOf(bare(text.slice(from, at)))) if (wordCount(part) >= 2) out.add(part);
    from = at + 1;
  };
  for (let i = 0; i < text.length; i += 1) {
    const sign = text[i] as string;
    if (/[\n\r!?…]/u.test(sign) || (sign === '.' && !dotInside(text, i))) cut(i);
  }
  cut(text.length);
  return [...out];
}

/** How a sentence begins. Some acts write only the start of a reason (the audit log its first 200 signs): eight words tell whose it was. */
export function openingOf(sentence: string): string {
  const words = sentence.split(/\s+/u);
  let opening = words[0] as string;
  for (const word of words.slice(1, 8)) {
    if (opening.length + word.length >= 100) break;
    opening = `${opening} ${word}`;
  }
  return opening;
}

/** Signs that are typed one way here and another there. */
const SAME_SIGN = ['"“”„‟«»', "'’‘‚‛`´", '-\u2010\u2011\u2012\u2013\u2014'];
/** One character of a sentence as a pattern: a quotation mark as JSON writes it too, an umlaut in either Unicode form. */
function signOf(char: string): string {
  const same = SAME_SIGN.find((signs) => signs.includes(char));
  if (same !== undefined) return `${same.includes('"') ? '\\\\*' : ''}[${same.replace('-', '\\-')}]`;
  const plain = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const apart = normalizeText(char, 'NFD');
  return apart === char ? plain(char) : `(?:${plain(char)}|${plain(apart)})`;
}

const EDGE = '\\p{L}\\p{N}\\p{M}_';
const patterns = new Map<string, RegExp>();
/**
 * The sentence as whole words, in any case, with any white space between them. A caller's key can hold a whole call as JSON
 * inside a text: a line end, a tab and a quotation mark are found there as they are written.
 */
function patternOf(sentence: string): RegExp {
  let known = patterns.get(sentence);
  if (known === undefined) {
    const words = sentence.split(/\s+/u).map((w) => [...w].map(signOf).join(''));
    known = textPattern(`(?:(?<![${EDGE}])|(?<=\\\\[nrt]))${words.join('(?:\\s|\\\\+[nrt])+')}(?![${EDGE}])${/\p{N}$/u.test(sentence) ? "(?![.,'’]\\p{N}|\\s?[%‰°])" : ''}`, 'giu');
    if (patterns.size > 5000) patterns.clear();
    patterns.set(sentence, known);
  }
  return known;
}

export const says = (text: string, sentence: string): boolean => text.search(patternOf(sentence)) >= 0;

/** One way to write it, to compare how two texts go on. */
const flat = (text: string): string =>
  SAME_SIGN.reduce((acc, signs) => acc.replace(fixedPattern(`${signs.includes('"') ? '\\\\*' : ''}[${signs.replace('-', '\\-')}]`, 'gu'), signs[0] as string), normalizeText(text, 'NFC').toLowerCase().replace(/(?<!\\)\\+[nrt]/g, ' ')).replace(/\s+/gu, ' ');

/** Does the text hold the sentence, or its start up to where the text (or the value in a stored record) ends? Some acts cut a reason short. */
export function saysStart(text: string, sentence: string): boolean {
  if (says(text, sentence)) return true;
  const opening = openingOf(sentence);
  const rest = flat(sentence.slice(opening.length));
  for (const m of text.matchAll(patternOf(opening))) {
    const from = m.index + m[0].length;
    const after = flat(text.slice(from, from + 2 * sentence.length));
    const tail = (after.split('"')[0] as string).replace(/(?<![^\p{L}\p{N}])[^\p{L}\p{N}]+$/u, '');
    // Nothing after a short opening («Siehe») tells nothing.
    if (rest.startsWith(tail) && (tail !== '' || wordCount(opening) >= COMMON_BELOW)) return true;
  }
  return false;
}

/** The text without the sentences. The longer ones go first, so that a shorter one inside leaves no rest. */
export const withoutSentences = (text: string, sentences: readonly string[], blank: string): string =>
  [...sentences].sort((a, b) => b.length - a.length).reduce((acc, s) => acc.replace(patternOf(s), blank), text);

/** The longest plain word of a sentence: a quick look whether a text can hold it at all. */
const wordOf = (sentence: string): string => sentence.split(/[^\p{L}\p{N}]+/u).reduce((a, b) => (b.length > a.length ? b : a), '');

/** A superset for SQL: the longest word of the sentence. LIKE folds ASCII only, so any other letter matches anything. */
export const likeOf = (sentence: string): string => `%${wordOf(sentence).replace(/[^\x00-\x7F]+/gu, '%')}%`;
