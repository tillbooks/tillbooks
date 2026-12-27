import { compileHeaderQuery as compileCore, parseDate as parseDateCore, splitTerms, type HeaderKind, type HeaderQuery } from '../../../src/core/query/headerQuery.js';
import { bookThisYear } from './bookDay';
/**
 * D262, THE HEADER QUERY as the Studio reads it. The grammar itself (every sign the `?` legend names) lives in
 * `src/core/query/headerQuery.ts`, so a list the engine pages (the Journal) and a list the browser holds read one
 * filter text the same way. This module adds the two things only the Studio has: the book's own year (the zone seam,
 * `./bookDay`) and the value list, where a tick writes the filter text.
 */

export { isBlank, isoDay, parseAmount, parseNumber, splitTerms } from '../../../src/core/query/headerQuery.js';
export type { HeaderAccount, HeaderAmount, HeaderKind, HeaderQuery, HeaderValue } from '../../../src/core/query/headerQuery.js';

export interface HeaderQueryOptions {
  /** Compare amounts with their sign (`tables.amount_sign = signed`). Default: by size. */
  signed?: boolean;
  /** "Today", for a date typed without its year. Default: now. */
  today?: Date;
}

/** A typed date to the days it covers: a day, a month (`12.2026`) or a year (`2026`). */
export function parseDate(s: string, today: Date = new Date()): { lo: number; hi: number } | null {
  return parseDateCore(s, () => bookThisYear(today));
}

/** Compile a column's filter text into a test. An empty text is inactive and passes every row. */
export function compileHeaderQuery(kind: HeaderKind, src: string, options: HeaderQueryOptions = {}): HeaderQuery {
  return compileCore(kind, src, { ...(options.signed === undefined ? {} : { signed: options.signed }), year: () => bookThisYear(options.today ?? new Date()) });
}

// --- the value list: a tick writes the filter text -----------------------------------------------------------

/** The term a value list writes for one value (`=` for blank; quoted when it holds a sign). */
export function termFor(key: string): string {
  if (key === '') return '=';
  return /[,;"!<>=*?]|^\s|\s$|\.\.|^[+-]$/.test(key) ? `"${key.replace(/"/g, '')}"` : key;
}
function bodyOf(term: string): string {
  return term.startsWith('!') ? term.slice(1).trim() : term;
}
function sameValue(term: string, key: string): boolean {
  return bodyOf(term).replace(/"/g, '').toLowerCase() === (key === '' ? '=' : key).toLowerCase();
}

/** Where a value of the list stands in the filter text: ticked (`in`), excluded (`out`) or neither. */
export function valueState(src: string, key: string): 'in' | 'out' | '' {
  let state: 'in' | 'out' | '' = '';
  for (const t of splitTerms(src)) if (sameValue(t, key)) state = t.startsWith('!') ? 'out' : 'in';
  return state;
}

/** Join terms back into filter text, quoting a term that holds a separator. */
export function joinTerms(terms: readonly string[]): string {
  return terms
    .map((t) => {
      const neg = t.startsWith('!');
      const b = bodyOf(t);
      return /[,;]/.test(b) && !b.startsWith('"') ? `${neg ? '!' : ''}"${b}"` : t;
    })
    .join(', ');
}

/** A click on a value cycles it: only this (`in`), then without this (`!`), then neither. Other terms stay. */
export function cycleValue(src: string, key: string): string {
  const terms = splitTerms(src);
  const state = valueState(src, key);
  const rest = terms.filter((t) => !sameValue(t, key));
  const term = termFor(key);
  if (state === '') return joinTerms([...rest, term]);
  if (state === 'in') return joinTerms([...rest, `!${term}`]);
  return joinTerms(rest);
}
