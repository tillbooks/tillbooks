/**
 * US-J01.16: the pattern a counted lot number is built from (`inventory.lot.number_pattern`). Pure: no store, no context.
 * The setting refuses a pattern nobody could number a lot with (`lotNumberPatternProblem`), and the counter builds with the
 * same reading (`buildLotNumber`), so what is accepted is what is built.
 *
 * Tokens: `{n}` the counter, `{n:W}` the counter with W digits (1 to 20), and the book's day as `{yyyy}`, `{yy}`, `{mm}`,
 * `{dd}`. Everything else stands as typed.
 */

/** The longest number of a lot (`lot.number`). */
export const LOT_NUMBER_MAX = 60;

export const LOT_NUMBER_PATTERN_SETTING = 'inventory.lot.number_pattern';

/** How many digits of the counter a pattern must leave room for: a million lots of one item. */
const COUNTER_ROOM = 6;
const WIDTH_MAX = 20;

/**
 * A character nobody sees on a label or in a list: every control and format character of Unicode (zero-width space and
 * joiners, the byte order mark, the soft hyphen, the marks that turn the writing direction), the line and paragraph
 * separators, every space but the plain one (a no-break space reads as a blank and is not one), the fillers that draw
 * nothing (Hangul fillers, the empty Braille cell), a private-use or unassigned code and a lone half of a pair. Two
 * numbers that differ only by one of these look alike and are two lots.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u115f\u1160\u2800\u3164\uffa0]/u;

const TOKEN = /\{([^{}]*)\}/g;
const DAY_LENGTH: Readonly<Record<string, number>> = { yyyy: 4, yy: 2, mm: 2, dd: 2 };
const COUNTER = /^n(?::(\d{1,2}))?$/;

/** True for a pattern that names its counter in a form the builder reads. */
export function hasCounterToken(pattern: string): boolean {
  return /\{n(?::\d{1,2})?\}/.test(pattern);
}

/**
 * Why a pattern cannot be stored, or null. `expected` says the form in words an agent can act on.
 */
export function lotNumberPatternProblem(value: unknown): { reason: string; token?: string; expected: string } | null {
  const expected = `text with one counter {n} or {n:W} (W from 1 to ${WIDTH_MAX}) and, if wanted, the day as {yyyy}, {yy}, {mm}, {dd}; no blank at either end and no character that cannot be seen (zero-width, no-break space, control); the number it builds is at most ${LOT_NUMBER_MAX} characters with a counter of ${COUNTER_ROOM} digits`;
  if (typeof value !== 'string') return { reason: 'not_text', expected };
  if (value.length === 0) return { reason: 'blank_at_an_end', expected };
  // Before the blank at an end: `trim` also strips a no-break space or a byte order mark, and the answer names what it is.
  if (/[\u0000-\u001f\u007f]/.test(value)) return { reason: 'control_character', expected };
  if (INVISIBLE.test(value)) return { reason: 'invisible_character', expected };
  if (value !== value.trim()) return { reason: 'blank_at_an_end', expected };
  let counters = 0;
  let length = value.length;
  for (const match of value.matchAll(TOKEN)) {
    const [whole, name] = match as unknown as [string, string];
    const counter = COUNTER.exec(name);
    if (counter !== null) {
      const width = counter[1] === undefined ? 1 : Number(counter[1]);
      if (width < 1 || width > WIDTH_MAX) return { reason: 'counter_width', token: whole, expected };
      counters += 1;
      length += Math.max(width, COUNTER_ROOM) - whole.length;
    } else if (name in DAY_LENGTH) {
      length += (DAY_LENGTH[name] as number) - whole.length;
    } else {
      return { reason: 'unknown_token', token: whole, expected };
    }
  }
  // A brace that belongs to no token: an opening one never closed, a closing one never opened.
  if (/[{}]/.test(value.replace(TOKEN, ''))) return { reason: 'unbalanced_braces', expected };
  if (counters === 0) return { reason: 'no_counter', expected };
  if (length > LOT_NUMBER_MAX) return { reason: 'too_long', expected };
  return null;
}

/**
 * The number the pattern gives for the counter `n` on the day `today` (`YYYY-MM-DD`), trimmed. A stored pattern without a
 * counter (written before the setting checked it) gets one at its end.
 * Ask `storedPatternProblem` first: a stored
 * pattern the rule would refuse for another reason numbers no lot.
 */
export function buildLotNumber(stored: string, n: number, today: string): string {
  const pattern = hasCounterToken(stored) ? stored : `${stored}{n:5}`;
  return pattern
    .replaceAll('{yyyy}', today.slice(0, 4))
    .replaceAll('{yy}', today.slice(2, 4))
    .replaceAll('{mm}', today.slice(5, 7))
    .replaceAll('{dd}', today.slice(8, 10))
    .replace(/\{n(?::(\d{1,2}))?\}/g, (_m, width: string | undefined) => String(n).padStart(width === undefined ? 1 : Number(width), '0'))
    .trim();
}

/**
 * Why a STORED pattern numbers no lot, or null. A pattern reaches the book past the rule in a row written by hand, by an
 * import or by a build from before the check. One without a counter still gets one at its end (`buildLotNumber`) and a
 * blank at an end is trimmed away; every other problem the rule names stands here too, so `lot_create` refuses with the
 * setting to repair instead of building a number nobody can read or none at all.
 */
export function storedPatternProblem(stored: unknown): { reason: string; token?: string } | null {
  const problem = lotNumberPatternProblem(typeof stored === 'string' ? stored.trim() : stored);
  if (problem === null || problem.reason === 'no_counter') return null;
  return problem.token === undefined ? { reason: problem.reason } : { reason: problem.reason, token: problem.token };
}

/** The book's folding of a number (`lower()` in SQLite): A to Z only, so «Ä» and «ä» are two letters, as the unique index reads them. */
export function foldNumber(number: string): string {
  return number.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
