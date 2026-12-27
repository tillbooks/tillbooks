/**
 * D212 phase C (D216 W2): how a query is read against a RECORD (a bank line, an entry, an account, a rule, a
 * settlement event, a Vorschlag). Pure functions, no database.
 *
 * TOKEN-AND. The query is split on white space; every token must match the record, in any order. A token
 * matches when ANY of its readings does:
 *
 *  - TEXT: the token is part of the record's text, without case, accents and umlauts (`fold.ts`). Always tried, so "129.90" still finds a remittance that spells it.
 *  - AMOUNT: the token read as money in every common Swiss spelling, compared with the record's amounts as
 *    magnitudes in Rappen: `129.90`, `129,90`, `129.9`, `1'290.90`, `1’290.90`, `1 290.90` (one token only when
 *    the caller keeps it together), `1.290,90`, `1,290.90`, `129.-` and `129.–` (whole francs), a sign in front
 *    (`-129.90`), and a whole number (`129` is 129 francs). `1.290` and `1,290` read as 1290 francs (three digits
 *    after the mark are a thousands group, never cents).
 *  - DATE: `15.11.` (that day of every year), `15.11.2026` or `15.11.26`, `2026-11-15`, and `15.11` (also an
 *    amount, 15.11), compared with the record's ISO dates. An impossible date (`32.13.`) is no date.
 *
 *  - TYPO, only when the caller asks for it (`search.typo_tolerance`, and only after nothing was found as typed): a token of
 *    five letters or more that is one letter away from a word of the text or from its start. Never a token with a digit: the
 *    invoice next to the one meant is another invoice.
 *
 * A token that is only punctuation is dropped (it would match everything). Nothing here guesses beyond these
 * spellings, and no reading is weighted: a record either matches every token or it is not a hit.
 */

import { SEARCH_WORD_MAX, finderOf, foldLetters, joinUmlauts, type Finder } from './fold.js';
import { TYPO_MIN_LENGTH, nearWord } from './matcher.js';

/** One date reading of a token: day and month, and the year when the token names one. */
export interface DateReading {
  day: number;
  month: number;
  year: number | null;
}

/** One token of the query with every reading it has. */
export interface QueryToken {
  /** The token as typed (trimmed), for ranking against a title. */
  raw: string;
  /** The text reading. */
  text: Finder;
  /** Magnitudes in Rappen the token may mean. */
  amounts: number[];
  /** Calendar days the token may mean. */
  dates: DateReading[];
  /** Whether a word of a text is one letter away from the token; null when a typo is never forgiven in it. */
  near: ((word: string) => boolean) | null;
}

/** What a record offers a query: its text as letters (`fold.ts`), its amount magnitudes in Rappen, its ISO dates. */
export interface RecordHaystack {
  text: string;
  amounts: readonly number[];
  dates: readonly string[];
}

/** A record's texts as one text to search, white space collapsed. */
export const searchText = (parts: readonly (string | number | null | undefined)[]): string =>
  foldLetters(parts.filter((p) => p !== null && p !== undefined && p !== '').join(' ').replace(/\s+/g, ' ').trim());

const MAX_SAFE_FRANCS = 90_000_000_000_000; // 9e13 francs: 9e15 Rappen stays a safe integer.

function francsAndCents(intPart: string, centPart: string | undefined): number | null {
  const francs = Number.parseInt(intPart, 10);
  if (!Number.isFinite(francs) || francs > MAX_SAFE_FRANCS) return null;
  const cents = centPart === undefined || centPart === '' ? 0 : Number.parseInt(centPart.padEnd(2, '0'), 10);
  return francs * 100 + cents;
}

/** Every amount (Rappen, magnitude) a token may spell, in the module header's spellings. */
export function amountReadings(token: string): number[] {
  let t = token.trim().replace(/^[+-]/, '');
  // Whole francs: `129.-` and `129.–` (an en dash; the dash ranges a price, never a minus).
  const whole = /^(\d+)\.[-–]$/.exec(t);
  if (whole !== null) {
    const v = francsAndCents(whole[1]!, undefined);
    return v === null ? [] : [v];
  }
  const out = new Set<number>();
  const add = (v: number | null): void => {
    if (v !== null) out.add(v);
  };
  // Apostrophe or narrow space thousands: 1'290.90, 1’290,90.
  t = t.replace(/^(\d{1,3}(?:['’ ]\d{3})+)/, (m) => m.replace(/['’ ]/g, ''));
  let m: RegExpExecArray | null;
  if ((m = /^(\d+)$/.exec(t)) !== null) {
    add(francsAndCents(m[1]!, undefined));
  } else if ((m = /^(\d+)[.,](\d{1,2})$/.exec(t)) !== null) {
    add(francsAndCents(m[1]!, m[2]));
  } else if ((m = /^(\d{1,3})((?:\.\d{3})+),(\d{1,2})$/.exec(t)) !== null) {
    add(francsAndCents(m[1]! + m[2]!.replace(/\./g, ''), m[3]));
  } else if ((m = /^(\d{1,3})((?:,\d{3})+)\.(\d{1,2})$/.exec(t)) !== null) {
    add(francsAndCents(m[1]! + m[2]!.replace(/,/g, ''), m[3]));
  }
  // `1.290` / `1,290`: a thousands group with no cents (1290 francs), beside the decimal reading above.
  if ((m = /^(\d{1,3})[.,](\d{3})$/.exec(t)) !== null) add(francsAndCents(m[1]! + m[2]!, undefined));
  return [...out];
}

function validDay(day: number, month: number, year: number | null): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (year === null) return true;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** Every calendar day a token may spell, in the module header's spellings. */
export function dateReadings(token: string): DateReading[] {
  const t = token.trim();
  let m: RegExpExecArray | null;
  let reading: DateReading | null = null;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t)) !== null) {
    reading = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  } else if ((m = /^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})$/.exec(t)) !== null) {
    const y = Number(m[3]);
    reading = { day: Number(m[1]), month: Number(m[2]), year: m[3]!.length === 2 ? 2000 + y : y };
  } else if ((m = /^(\d{1,2})\.(\d{1,2})\.?$/.exec(t)) !== null) {
    reading = { day: Number(m[1]), month: Number(m[2]), year: null };
  }
  return reading !== null && validDay(reading.day, reading.month, reading.year) ? [reading] : [];
}

/** One answer per word, since the same few thousand words stand in every record. */
function nearly(raw: string): QueryToken['near'] {
  const typed = joinUmlauts(foldLetters(raw));
  // A word longer than any search word is not compared for a typing slip either (`SEARCH_WORD_MAX`, D361).
  if (typed.length < TYPO_MIN_LENGTH || typed.length > SEARCH_WORD_MAX || !/^\p{L}+$/u.test(typed)) return null;
  const seen = new Map<string, boolean>();
  return (word) => {
    let hit = seen.get(word);
    if (hit === undefined) seen.set(word, (hit = nearWord(typed, joinUmlauts(word))));
    return hit;
  };
}

/** The query's tokens with their readings; a token with no letter or digit is dropped. */
export function parseRecordQuery(q: string): QueryToken[] {
  const out: QueryToken[] = [];
  for (const raw of q.trim().split(/\s+/)) {
    if (raw === '' || !/[\p{L}\p{N}]/u.test(raw)) continue;
    out.push({ raw, text: finderOf(raw), amounts: amountReadings(raw), dates: dateReadings(raw), near: nearly(raw) });
  }
  return out;
}

function dateMatches(reading: DateReading, iso: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (m === null) return false;
  return Number(m[2]) === reading.month && Number(m[3]) === reading.day && (reading.year === null || Number(m[1]) === reading.year);
}

/** Does one token match the record by any of its readings? */
export function tokenMatches(token: QueryToken, hay: RecordHaystack, typos = false): boolean {
  if (token.text(hay.text)) return true;
  if (token.amounts.length > 0 && hay.amounts.some((a) => token.amounts.includes(Math.abs(a)))) return true;
  if (token.dates.length > 0 && hay.dates.some((d) => token.dates.some((r) => dateMatches(r, d)))) return true;
  return typos && token.near !== null && hay.text.split(/[^\p{L}\p{N}]+/u).some(token.near);
}

/** Token-AND: every token matches. An empty token list matches nothing (a query of punctuation finds nothing). */
export function recordMatches(tokens: readonly QueryToken[], hay: RecordHaystack, typos = false): boolean {
  return tokens.length > 0 && tokens.every((t) => tokenMatches(t, hay, typos));
}
