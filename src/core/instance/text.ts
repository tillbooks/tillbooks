/**
 * M01 (lane I72, critic L4): what a person SEES of a text at the instance level. One helper for the three texts whose
 * reading decides something: a reason of only invisible characters is no reason, a role name of only invisible
 * characters is no name (and two names a person cannot tell apart are one name), and an address holding such a
 * character is refused, never silently changed. Judged by Unicode property, with one named exception.
 */

/**
 * Default-ignorable (zero width space, word joiner, Hangul filler, variation selector) and format characters, and the one
 * blank no property names: the empty Braille cell, a symbol to Unicode and nothing to the eye (critic R2-L3).
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu;
/** A control character that is no white space (a tab or a line break is white space, and reads as a gap). */
const CONTROL = /(?!\s)\p{Cc}/gu;

/** `text` as it reads: no invisible or control character, white space as single spaces, none at the ends. */
export function visibleText(text: string): string {
  return text.replace(INVISIBLE, '').replace(CONTROL, '').replace(/\s+/gu, ' ').trim();
}

/** Does `text` hold a character nobody sees? White space is seen (as a gap) and judged elsewhere. */
export function hasInvisible(text: string): boolean {
  return text.search(INVISIBLE) !== -1 || text.search(CONTROL) !== -1;
}

/**
 * Does `text` hold a character that makes a one-line name read as something else: a direction embedding, override or
 * isolate (`Bidi_Control` without the marks, which a Hebrew or Arabic name may need), or a control character, a line break
 * included? An invisible joiner inside an emoji is neither.
 */
export function misreadsAsName(text: string): boolean {
  return /[\u202A-\u202E\u2066-\u2069\p{Cc}\p{Zl}\p{Zp}]/u.test(text);
}
