/**
 * D212 phase C (D216 W2): how a query is read against a RECORD (a bank line, an entry, an account, a rule, a
 * settlement event, a Vorschlag). Pure functions, no database.
 *
 * TOKEN-AND. The query is split on white space; every token must match the record, in any order. A token
 * matches when ANY of its readings does:
 *
 *  - TEXT: the folded token (lower case, accents and umlauts folded, `ü` reads `u`) is a substring of the
 *    record's folded text. Always tried, so "129.90" still finds a remittance that spells it.
 *  - AMOUNT: the token read as money in every common Swiss spelling, compared with the record's amounts as
 *    magnitudes in Rappen: `129.90`, `129,90`, `129.9`, `1'290.90`, `1’290.90`, `1 290.90` (one token only when
 *    the caller keeps it together), `1.290,90`, `1,290.90`, `129.-` and `129.–` (whole francs), a sign in front
 *    (`-129.90`), and a whole number (`129` is 129 francs). `1.290` and `1,290` read as 1290 francs (three digits
 *    after the mark are a thousands group, never cents).
 *  - DATE: `15.11.` (that day of every year), `15.11.2026` or `15.11.26`, `2026-11-15`, and `15.11` (also an
 *    amount, 15.11), compared with the record's ISO dates. An impossible date (`32.13.`) is no date.
 *
 * A token that is only punctuation is dropped (it would match everything). Nothing here guesses beyond these
 * spellings, and no reading is weighted: a record either matches every token or it is not a hit.
 */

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
  /** The folded text reading (never empty). */
  text: string;
  /** Magnitudes in Rappen the token may mean. */
  amounts: number[];
  /** Calendar days the token may mean. */
  dates: DateReading[];
}

/** What a record offers a query: its folded text, its amount magnitudes in Rappen, its ISO dates. */
export interface RecordHaystack {
  text: string;
  amounts: readonly number[];
  dates: readonly string[];
}

/** Lower case, accents and umlauts folded, white space collapsed (the bank proposals' fold, restated so this module imports nothing). */
export function foldSearchText(s: string | null | undefined): string {
  if (s === null || s === undefined) return '';
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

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

/** The query's tokens with their readings; a token with no letter or digit is dropped. */
export function parseRecordQuery(q: string): QueryToken[] {
  const out: QueryToken[] = [];
  for (const raw of q.trim().split(/\s+/)) {
    if (raw === '' || !/[\p{L}\p{N}]/u.test(raw)) continue;
    const text = foldSearchText(raw);
    if (text === '') continue;
    out.push({ raw, text, amounts: amountReadings(raw), dates: dateReadings(raw) });
  }
  return out;
}

function dateMatches(reading: DateReading, iso: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (m === null) return false;
  return Number(m[2]) === reading.month && Number(m[3]) === reading.day && (reading.year === null || Number(m[1]) === reading.year);
}

/** Does one token match the record by any of its readings? */
export function tokenMatches(token: QueryToken, hay: RecordHaystack): boolean {
  if (hay.text.includes(token.text)) return true;
  if (token.amounts.length > 0 && hay.amounts.some((a) => token.amounts.includes(Math.abs(a)))) return true;
  if (token.dates.length > 0 && hay.dates.some((d) => token.dates.some((r) => dateMatches(r, d)))) return true;
  return false;
}

/** Token-AND: every token matches. An empty token list matches nothing (a query of punctuation finds nothing). */
export function recordMatches(tokens: readonly QueryToken[], hay: RecordHaystack): boolean {
  return tokens.length > 0 && tokens.every((t) => tokenMatches(t, hay));
}
