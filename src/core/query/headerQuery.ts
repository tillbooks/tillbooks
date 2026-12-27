/**
 * D262 (owner, 04.12.2026, pick B "Menü am Kopf"): THE HEADER QUERY. One parser for the filter text a person types
 * into a column head, shared by every list that sorts and filters through `components/HeaderFilter`.
 *
 * The signs (the `?` legend in the head says the same):
 *   - `x`            contains x (text), is x (an account number, an amount, a date)
 *   - `!x`           without x; several `!` terms drop every one of them
 *   - `a, b` / `a; b` any of them (a value with a comma goes in quotes: `"Kunz, Partner"`)
 *   - `>x` `>=x` `<x` `<=x`  bigger or smaller (amounts, dates, account numbers)
 *   - `a..b` / `a-b` from a to b (a reversed range is read low to high)
 *   - `*` and `?`    any characters, one character (anchored: `Holz*` starts with Holz)
 *   - `=` / `!=`     blank, not blank; `=x` exactly x (text)
 *   - `+` / `-`      money in, money out (amounts)
 *   - `USD`, `!CHF`  the currency (amounts)
 *   - Swiss formats: `1'234.50`; `31.12.2026`, `31.12.` (this year), `12.2026` (the month), `2026` (the year).
 *
 * Positive terms combine as OR, negative terms as NONE. A term that does not parse for its column is returned in
 * `bad` and ignored, so the other terms still apply and the head can name what it did not understand.
 *
 * Without a sign an amount compares by its SIZE (`>100` finds -4'792.20 and 2'405.25); `signed: true` (the person
 * setting `tables.amount_sign = signed`) or a typed sign (`>-50`) compares with the sign. Pure: no Node, no I/O.
 *
 * ONE GRAMMAR FOR THE ENGINE AND THE STUDIO (Journal, 22.12.2026): a list the engine pages (`list_journal`) reads the
 * same signs through this module, and `app/src/lib/headerQuery.ts` is this module with the book's own year. "This
 * year" is asked of the caller, never cut out of the clock here.
 */
import { containsText, indexOfText } from '../search/contains.js';


/** What a column holds, which decides what its filter text means. */
export type HeaderKind = 'text' | 'category' | 'date' | 'amount' | 'account' | 'number';

/** An amount in minor units (Rappen) with its currency. */
export interface HeaderAmount {
  minor: number;
  currency: string;
}

/** An account: its number (digits) and its name. */
export interface HeaderAccount {
  number: string;
  name: string;
}

/** The value one row has in one column, by kind. `null` is blank. */
export type HeaderValue = string | number | readonly string[] | HeaderAmount | HeaderAccount | null;

export interface HeaderQueryOptions {
  /** Compare amounts with their sign (`tables.amount_sign = signed`). Default: by size. */
  signed?: boolean;
  /** The book's year, for a date typed without one. Asked only when a term needs it. */
  year: () => number;
}

export interface HeaderQuery {
  /** Some term applies (the column is filtered). */
  active: boolean;
  /** The terms that did not parse for this column, as typed. */
  bad: string[];
  /** Does a row's value pass? */
  test: (value: HeaderValue) => boolean;
}

type Pred = (value: HeaderValue) => boolean;
type Op = '>' | '>=' | '<' | '<=' | '=';

/** Split the filter text into terms at `,` or `;`, keeping a quoted comma. */
export function splitTerms(src: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (const c of src) {
    if (c === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (c === ',' || c === ';')) {
      if (cur.trim() !== '') out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim() !== '') out.push(cur.trim());
  return out;
}

/** `1'234.50` to minor units; `signed` when the person typed a sign. */
export function parseAmount(s: string): { minor: number; signed: boolean } | null {
  const m = s.replace(/['’\s]/g, '').match(/^([+-]?)(\d+(?:\.\d{1,2})?|\.\d{1,2})$/);
  if (m === null) return null;
  return { minor: Math.round(Number.parseFloat(`${m[1]}${m[2]}`) * 100), signed: m[1] !== '' };
}

const DAY_MS = 86_400_000;
function dayNumber(d: number, m: number, y: number): number | null {
  if (m < 1 || m > 12 || d < 1) return null;
  const t = Date.UTC(y, m - 1, d);
  return new Date(t).getUTCDate() === d ? Math.round(t / DAY_MS) : null;
}
/** An ISO date (`2026-12-31`, a timestamp's date part) to a day number. */
export function isoDay(iso: string): number | null {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m === null ? null : dayNumber(Number(m[3]), Number(m[2]), Number(m[1]));
}

/** A typed date to the days it covers: a day, a month (`12.2026`) or a year (`2026`). */
export function parseDate(s: string, year: () => number): { lo: number; hi: number } | null {
  let m = s.match(/^(\d{1,2})\.(\d{4})$/);
  if (m !== null) {
    const mo = Number(m[1]);
    const y = Number(m[2]);
    if (mo < 1 || mo > 12) return null;
    const lo = dayNumber(1, mo, y);
    const next = mo === 12 ? dayNumber(1, 1, y + 1) : dayNumber(1, mo + 1, y);
    return lo === null || next === null ? null : { lo, hi: next - 1 };
  }
  m = s.match(/^(\d{4})$/);
  if (m !== null) {
    const y = Number(m[1]);
    const lo = dayNumber(1, 1, y);
    const hi = dayNumber(31, 12, y);
    return lo === null || hi === null ? null : { lo, hi };
  }
  m = s.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{2}|\d{4})?)?$/);
  if (m !== null) {
    const yy = m[3];
    const y = yy === undefined || yy === '' ? year() : yy.length === 2 ? 2000 + Number(yy) : Number(yy);
    const n = dayNumber(Number(m[1]), Number(m[2]), y);
    return n === null ? null : { lo: n, hi: n };
  }
  return null;
}

/**
 * `*` and `?` over a whole value, case-insensitively. Walked by hand and not as a regular expression: `*a*a*a*b` makes
 * one backtrack for minutes, and this runs in the engine, where one such filter would hold up everybody.
 *
 * The walk goes back to its last star after a miss, which costs next to nothing on what people write and the two lengths
 * MULTIPLIED on a value made for it. So it counts its steps, and a value that takes too many is answered by
 * `piecesFit`, which never goes back: at worst about twice the walk's time, never the product (docs/planning/security-column-filter-design.md). Both give the same answer.
 */
function wildcard(p: string): { test: (x: string) => boolean } {
  const want = p.toLowerCase();
  let fits: ((s: string) => boolean) | undefined;
  return {
    test: (x) => {
      const s = x.toLowerCase();
      let i = 0;
      let j = 0;
      let star = -1;
      let from = 0;
      let left = (8 + want.length / 32) * (s.length + 64);
      while (i < s.length) {
        left -= 1;
        if (left < 0) return (fits ??= piecesFit(want))(s);
        if (want[j] === '*') {
          star = j;
          from = i;
          j += 1;
        } else if (j < want.length && (want[j] === '?' || want[j] === s[i])) {
          i += 1;
          j += 1;
        } else if (star !== -1) {
          from += 1;
          i = from;
          j = star + 1;
        } else return false;
      }
      while (want[j] === '*') j += 1;
      return j === want.length;
    },
  };
}

/** The same question without going back: the pieces between the stars, each looked for behind the one before. */
function piecesFit(want: string): (s: string) => boolean {
  const pieces = want.split('*');
  const first = pieces[0]!;
  const last = pieces[pieces.length - 1]!;
  const between = pieces.slice(1, -1).filter((piece) => piece !== '').map((piece) => ({ length: piece.length, place: piece.includes('?') ? placeWithGaps(piece) : (s: string, from: number) => indexOfText(s, piece, from) }));
  return (s) => {
    if (pieces.length === 1) return s.length === first.length && standsAt(s, first, 0);
    const end = s.length - last.length;
    if (end < first.length || !standsAt(s, first, 0) || !standsAt(s, last, end)) return false;
    let from = first.length;
    for (const piece of between) {
      const at = piece.place(s, from);
      if (at === -1 || at + piece.length > end) return false;
      from = at + piece.length;
    }
    return true;
  };
}

function standsAt(s: string, piece: string, at: number): boolean {
  for (let i = 0; i < piece.length; i += 1) if (piece[i] !== '?' && piece[i] !== s[at + i]) return false;
  return true;
}

/**
 * The first place of a piece with `?` in it: bit `j` says that the piece up to its sign `j` fits what was read last, so
 * 32 signs of the piece are asked in one step and nothing is read twice.
 */
function placeWithGaps(piece: string): (s: string, from: number) => number {
  const size = (piece.length + 31) >> 5;
  const gaps = new Int32Array(size);
  for (let j = 0; j < piece.length; j += 1) if (piece[j] === '?') gaps[j >> 5]! |= 1 << (j & 31);
  const masks = new Map<string, Int32Array>();
  for (let j = 0; j < piece.length; j += 1) {
    if (piece[j] === '?') continue;
    let mask = masks.get(piece[j]!);
    if (mask === undefined) masks.set(piece[j]!, (mask = gaps.slice()));
    mask[j >> 5]! |= 1 << (j & 31);
  }
  const done = piece.length - 1;
  return (s, from) => {
    const open = new Int32Array(size);
    for (let i = from; i < s.length; i += 1) {
      const mask = masks.get(s[i]!) ?? gaps;
      let carry = 1;
      for (let w = 0; w < size; w += 1) {
        const now = open[w]!;
        open[w] = ((now << 1) | carry) & mask[w]!;
        carry = now >>> 31;
      }
      if (((open[done >> 5]! >>> (done & 31)) & 1) === 1) return i - done;
    }
    return -1;
  };
}

function hasWildcard(s: string): boolean {
  return s.includes('*') || s.includes('?');
}

/** `a..b`, or `a-b` at the first dash that splits into two parsable halves. */
function range<T>(s: string, parse: (x: string) => T | null): [T, T] | null {
  const dots = s.indexOf('..');
  if (dots > 0) {
    const a = parse(s.slice(0, dots).trim());
    const b = parse(s.slice(dots + 2).trim());
    return a !== null && b !== null ? [a, b] : null;
  }
  for (let i = 1; i < s.length - 1; i += 1) {
    if (s.charAt(i) !== '-') continue;
    const a = parse(s.slice(0, i).trim());
    const b = parse(s.slice(i + 1).trim());
    if (a !== null && b !== null) return [a, b];
  }
  return null;
}

function compare(op: Op, a: number, b: number): boolean {
  switch (op) {
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    default:
      return a === b;
  }
}

function texts(v: HeaderValue): string[] {
  if (v === null) return [];
  if (typeof v === 'string') return v === '' ? [] : [v];
  if (Array.isArray(v)) return (v as readonly string[]).filter((x) => x !== '');
  if (typeof v === 'number') return Number.isFinite(v) ? [String(v)] : [];
  if ('number' in (v as HeaderAccount)) {
    const a = v as HeaderAccount;
    return [a.number, a.name, `${a.number} ${a.name}`].filter((x) => x.trim() !== '');
  }
  return [];
}
function amountOf(v: HeaderValue): HeaderAmount | null {
  return v !== null && typeof v === 'object' && 'minor' in v ? (v as HeaderAmount) : null;
}
function accountOf(v: HeaderValue): HeaderAccount | null {
  return v !== null && typeof v === 'object' && 'number' in v ? (v as HeaderAccount) : null;
}
function numOf(v: HeaderValue): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
/** A plain number (a quantity, days, hours): Swiss grouping, a point for decimals, an optional sign. */
export function parseNumber(s: string): number | null {
  const c = s.replace(/'/g, '');
  return /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(c) ? Number(c) : null;
}
function dayOf(v: HeaderValue): number | null {
  return typeof v === 'string' ? isoDay(v) : null;
}
/** Is the value blank for its kind? */
export function isBlank(kind: HeaderKind, v: HeaderValue): boolean {
  if (kind === 'amount') return amountOf(v) === null;
  if (kind === 'account') {
    const a = accountOf(v);
    return a === null || a.number.trim() === '';
  }
  if (kind === 'date') return dayOf(v) === null;
  if (kind === 'number') return numOf(v) === null;
  return texts(v).length === 0;
}

/** Swiss grouping for the `*` match on an amount (`2'400.00`). */
function swiss(minor: number): string {
  const abs = Math.abs(Math.round(minor));
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${whole}.${String(abs % 100).padStart(2, '0')}`;
}
function swissDate(day: number): string {
  const d = new Date(day * DAY_MS);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
}

function textPred(op: Op | null, s: string): Pred | null {
  const lc = s.toLowerCase();
  if (op !== null && op !== '=') return null;
  if (op === '=') return (v) => texts(v).some((x) => x.toLowerCase() === lc);
  if (hasWildcard(s)) {
    const re = wildcard(s);
    return (v) => texts(v).some((x) => re.test(x));
  }
  return (v) => texts(v).some((x) => containsText(x.toLowerCase(), lc));
}

function accountPred(op: Op | null, s: string): Pred | null {
  const num = (x: string): number | null => (/^\d{3,6}$/.test(x) ? Number(x) : null);
  const n = num(s);
  const numberOf = (v: HeaderValue): number | null => {
    const a = accountOf(v);
    return a === null || !/^\d+$/.test(a.number) ? null : Number(a.number);
  };
  if (op === '=') {
    if (n !== null) return (v) => numberOf(v) === n;
    const lc = s.toLowerCase();
    return (v) => (accountOf(v)?.name.toLowerCase() ?? '') === lc;
  }
  if (op !== null) {
    if (n === null) return null;
    return (v) => {
      const x = numberOf(v);
      return x !== null && compare(op, x, n);
    };
  }
  const r = range(s, num);
  if (r !== null) {
    const lo = Math.min(r[0], r[1]);
    const hi = Math.max(r[0], r[1]);
    return (v) => {
      const x = numberOf(v);
      return x !== null && x >= lo && x <= hi;
    };
  }
  if (hasWildcard(s)) {
    const re = wildcard(s);
    return (v) => {
      const a = accountOf(v);
      return a !== null && a.number !== '' && (re.test(a.number) || re.test(a.name) || re.test(`${a.number} ${a.name}`));
    };
  }
  if (n !== null) return (v) => numberOf(v) === n;
  const lc = s.toLowerCase();
  return (v) => {
    const a = accountOf(v);
    return a !== null && a.number !== '' && containsText(`${a.number} ${a.name}`.toLowerCase(), lc);
  };
}

function amountPred(op: Op | null, s: string, signedAll: boolean): Pred | null {
  const size = (a: HeaderAmount, signed: boolean): number => (signed || signedAll ? a.minor : Math.abs(a.minor));
  if (op === null && (s === '+' || s === '-')) {
    return (v) => {
      const a = amountOf(v);
      return a !== null && (s === '+' ? a.minor > 0 : a.minor < 0);
    };
  }
  if (op === null && /^[a-z]{3}$/i.test(s)) {
    const cur = s.toUpperCase();
    return (v) => amountOf(v)?.currency.toUpperCase() === cur;
  }
  if (op !== null) {
    const b = parseAmount(s);
    if (b === null) return null;
    return (v) => {
      const a = amountOf(v);
      return a !== null && compare(op, size(a, b.signed), b.minor);
    };
  }
  const r = range(s, parseAmount);
  if (r !== null) {
    const signed = r[0].signed || r[1].signed;
    const lo = Math.min(r[0].minor, r[1].minor);
    const hi = Math.max(r[0].minor, r[1].minor);
    return (v) => {
      const a = amountOf(v);
      if (a === null) return false;
      const x = size(a, signed);
      return x >= lo && x <= hi;
    };
  }
  const exact = parseAmount(s);
  if (exact !== null) {
    return (v) => {
      const a = amountOf(v);
      return a !== null && size(a, exact.signed) === exact.minor;
    };
  }
  if (s.includes('*')) {
    const re = wildcard(s);
    return (v) => {
      const a = amountOf(v);
      return a !== null && (re.test(swiss(a.minor)) || re.test(swiss(a.minor).replace(/'/g, '')));
    };
  }
  return null;
}

function numberPred(op: Op | null, s: string): Pred | null {
  if (op !== null) {
    const b = parseNumber(s);
    if (b === null) return null;
    return (v) => {
      const a = numOf(v);
      return a !== null && compare(op, a, b);
    };
  }
  const r = range(s, parseNumber);
  if (r !== null) {
    const lo = Math.min(r[0], r[1]);
    const hi = Math.max(r[0], r[1]);
    return (v) => {
      const a = numOf(v);
      return a !== null && a >= lo && a <= hi;
    };
  }
  const exact = parseNumber(s);
  if (exact !== null) return (v) => numOf(v) === exact;
  if (s.includes('*') || s.includes('?')) {
    const re = wildcard(s);
    return (v) => {
      const a = numOf(v);
      return a !== null && re.test(String(a));
    };
  }
  return null;
}

function datePred(op: Op | null, s: string, year: () => number): Pred | null {
  if (op !== null) {
    const d = parseDate(s, year);
    if (d === null) return null;
    return (v) => {
      const x = dayOf(v);
      if (x === null) return false;
      switch (op) {
        case '>':
          return x > d.hi;
        case '>=':
          return x >= d.lo;
        case '<':
          return x < d.lo;
        case '<=':
          return x <= d.hi;
        default:
          return x >= d.lo && x <= d.hi;
      }
    };
  }
  const r = range(s, (x) => parseDate(x, year));
  if (r !== null) {
    const lo = Math.min(r[0].lo, r[1].lo);
    const hi = Math.max(r[0].hi, r[1].hi);
    return (v) => {
      const x = dayOf(v);
      return x !== null && x >= lo && x <= hi;
    };
  }
  const d = parseDate(s, year);
  if (d !== null) {
    return (v) => {
      const x = dayOf(v);
      return x !== null && x >= d.lo && x <= d.hi;
    };
  }
  if (s.includes('*')) {
    const re = wildcard(s);
    return (v) => {
      const x = dayOf(v);
      return x !== null && re.test(swissDate(x));
    };
  }
  return null;
}

/** One term, without its `!`, to a test; `null` when it does not parse for this kind of column. */
function termPred(kind: HeaderKind, term: string, opts: Required<HeaderQueryOptions>): Pred | null {
  if (term === '=') return (v) => isBlank(kind, v);
  const m = term.match(/^(>=|<=|>|<|=)\s*(?!\s)(.*)$/);
  const op = (m === null ? null : m[1]) as Op | null;
  const s = (m === null ? term : (m[2] ?? '')).trim();
  if (op !== null && s === '') return null;
  switch (kind) {
    case 'text':
    case 'category':
      return textPred(op, s);
    case 'account':
      return accountPred(op, s);
    case 'amount':
      return amountPred(op, s, opts.signed);
    case 'date':
      return datePred(op, s, opts.year);
    case 'number':
      return numberPred(op, s);
    default:
      return null;
  }
}

/** One term of a column's filter text: what it tests, and whether it was typed with `!`. */
export interface HeaderTerm {
  raw: string;
  negated: boolean;
  /** `null`: the term does not parse for this column. */
  test: ((value: HeaderValue) => boolean) | null;
}

/** The terms of a column's filter text, one by one, for a caller that adds a meaning of its own to some of them. */
export function headerTerms(kind: HeaderKind, src: string, options: HeaderQueryOptions): HeaderTerm[] {
  const opts: Required<HeaderQueryOptions> = { signed: options.signed ?? false, year: options.year };
  const out: HeaderTerm[] = [];
  for (const raw of splitTerms(src)) {
    const negated = raw.startsWith('!');
    const term = negated ? raw.slice(1).trim() : raw;
    if (term !== '') out.push({ raw, negated, test: termPred(kind, term, opts) });
  }
  return out;
}

/** Compile a column's filter text into a test. An empty text is inactive and passes every row. */
export function compileHeaderQuery(kind: HeaderKind, src: string, options: HeaderQueryOptions): HeaderQuery {
  const terms = headerTerms(kind, src, options);
  const pos = terms.filter((t) => !t.negated && t.test !== null).map((t) => t.test as Pred);
  const neg = terms.filter((t) => t.negated && t.test !== null).map((t) => t.test as Pred);
  return {
    active: pos.length + neg.length > 0,
    bad: terms.filter((t) => t.test === null).map((t) => t.raw),
    test: (v) => (pos.length === 0 || pos.some((p) => p(v))) && !neg.some((p) => p(v)),
  };
}
