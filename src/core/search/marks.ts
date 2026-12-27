/**
 * Where a text holds what was typed, to mark it for the reader: read as the search reads it (`fold.ts`), so «muller» marks «Müller».
 * Pure and browser-safe. Positions are of the text as written.
 */

import { foldLetters, wordPlaces } from './fold.js';

/** The spans `[from, to)` of `text` that hold a typed word of two letters or more, in order, joined where they touch. */
export function markSpans(text: string, typed: string): [number, number][] {
  const patterns = typed.split(/\s+/).flatMap((word) => (word.length < 2 ? [] : (wordPlaces(word) ?? [])));
  if (patterns.length === 0) return [];
  // A letter as written can be none, one or two letters as read (a combining accent, a, ß).
  let letters = '';
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const written of text) {
    const read = foldLetters(written);
    for (let i = 0; i < read.length; i += 1) {
      from.push(at);
      to.push(at + written.length);
    }
    // A combining accent belongs to the letter before it.
    if (read === '' && to.length > 0) to[to.length - 1] = at + written.length;
    letters += read;
    at += written.length;
  }
  const spans = patterns
    .flatMap((places) => places(letters).map(([a, b]): [number, number] => [from[a]!, to[b - 1]!]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const joined: [number, number][] = [];
  for (const [a, b] of spans) {
    const last = joined[joined.length - 1];
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b);
    else joined.push([a, b]);
  }
  return joined;
}
