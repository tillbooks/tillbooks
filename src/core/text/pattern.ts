/**
 * The ONE place in the engine that builds a pattern at run time (D361). A pattern written in the code as a literal is
 * read and judged by `npm run check:regex`. One that is put together from parts cannot be read there, so it is built
 * here and nowhere else: the check is red on `RegExp(` anywhere else in `src/`, and it counts the calls of the two
 * builders below, file by file, so a new one is seen and reviewed.
 *
 *  - `fixedPattern`: every part is a constant of the code (a list of keywords, a tag name a caller wrote down, another
 *    pattern's source). Its source is kept, and `test/style/built-patterns.test.mjs` judges each one like a written
 *    pattern.
 *  - `textPattern`: the source holds a text from outside the code (a name, a number, a secret, a file name), which the
 *    caller made literal with `asWritten`. Around it only fixed parts with ONE way to read a text. Each call is on a
 *    pinned list; the timing sweep (`npm run sweep:slow`) is what measures them.
 *
 * What somebody types to SEARCH never becomes a pattern at all: see `search/fold.ts`.
 */

/** A text taken as itself inside a pattern: every sign with a meaning there is escaped. */
export const asWritten = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const fixed = new Map<string, string>();
/** How many fixed sources are kept to be judged. The code holds a few dozen; a caller that passes texts here is caught by the cap. */
const FIXED_KEPT_MAX = 500;
let fixedOverflow = false;

/** A pattern whose every part is a constant of the code. */
export function fixedPattern(source: string, flags = ''): RegExp {
  const key = `${flags}/${source}`;
  if (!fixed.has(key)) {
    if (fixed.size < FIXED_KEPT_MAX) fixed.set(key, source);
    else fixedOverflow = true;
  }
  return new RegExp(source, flags);
}

/** A pattern around a text from outside the code, made literal by the caller with `asWritten`. */
export function textPattern(source: string, flags = ''): RegExp {
  return new RegExp(source, flags);
}

/** Every fixed pattern built so far, to judge them; `overflow` says that more than a code's worth were built. */
export function fixedPatternsBuilt(): { patterns: { source: string; flags: string }[]; overflow: boolean } {
  return { patterns: [...fixed].map(([key, source]) => ({ source, flags: key.slice(0, key.indexOf('/')) })), overflow: fixedOverflow };
}
