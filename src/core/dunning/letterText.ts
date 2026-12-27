/**
 * D344 part 2 (US-A15.33): the text a person adds to one reminder letter.
 *
 * The letter is drawn in Helvetica with the WinAnsi letters only. A character it cannot draw is REFUSED by name, never
 * replaced. A letter without such a text is drawn exactly as before; one with it wraps the text to the page and goes on
 * on a further page when the invoices no longer fit.
 */

import { err } from '../result.js';
import type { Result } from '../result.js';
import { MISSING_BOX, printable, winAnsiByte, wrap } from '../sales/sheet/text.js';

export const LETTER_TEXT_MAX_CHARS = 600;
export const LETTER_TEXT_MAX_LINES = 10;

const TEXT_WIDTH_PT = 475;
const TEXT_SIZE_PT = 10;
/** Where the page's text begins and the lowest line it may use (`pageContent` in `./pdf.ts` starts at the same height). */
const PAGE_TOP_PT = 780;
const PAGE_BOTTOM_PT = 50;

/** The text as the letter prints it, null for none, or the refusal that names what stands in the way. */
export function readLetterText(raw: string): { readonly text: string | null } | Result {
  const missing = new Set<string>();
  const text = printable(raw, missing).trim();
  if (raw.includes(MISSING_BOX)) missing.add(MISSING_BOX);
  for (const ch of text) if (ch !== '\n' && ch !== MISSING_BOX && winAnsiByte(ch.codePointAt(0)!) === null) missing.add(ch);
  if (missing.size > 0) return err('text_not_printable', { characters: [...missing] });
  if (text.length > LETTER_TEXT_MAX_CHARS) return err('invalid_input', { field: 'letterText', maxLength: LETTER_TEXT_MAX_CHARS });
  const lines = text.split('\n').length;
  if (lines > LETTER_TEXT_MAX_LINES) return err('invalid_input', { field: 'letterText', maxLines: LETTER_TEXT_MAX_LINES });
  return { text: text === '' ? null : text };
}

/** The texts one letter carries: one, unless two customers with a text each were merged after the edit. */
export function letterTextOf(items: readonly { readonly letter_text: string | null }[]): string | null {
  const texts = [...new Set(items.map((i) => i.letter_text).filter((t): t is string => t !== null && t !== ''))];
  return texts.length === 0 ? null : texts.join('\n\n');
}

interface Line {
  readonly text: string;
  readonly size?: number;
}

/** The added text as lines of the letter, each character as the byte the page's font reads. */
export function letterTextLines(text: string): Line[] {
  return wrap(text, TEXT_WIDTH_PT, TEXT_SIZE_PT).map((line) => ({
    text: [...line].map((ch) => String.fromCharCode(winAnsiByte(ch.codePointAt(0)!) ?? 0x3f)).join(''),
  }));
}

/** The letter's lines cut into pages, for a letter that carries an added text. */
export function letterPages(lines: readonly Line[]): Line[][] {
  const pages: Line[][] = [[]];
  let y = PAGE_TOP_PT;
  for (const line of lines) {
    const height = (line.size ?? TEXT_SIZE_PT) + 5;
    if (y - height < PAGE_BOTTOM_PT) {
      pages.push([]);
      y = PAGE_TOP_PT;
    }
    const page = pages[pages.length - 1]!;
    if (page.length === 0 && pages.length > 1 && line.text === '') continue; // a page does not begin with a gap
    y -= height;
    page.push(line);
  }
  return pages;
}
