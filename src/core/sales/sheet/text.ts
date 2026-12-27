/**
 * Text for the sheet: which letters can be drawn, how wide they are, where a line breaks. Pure.
 *
 * Two faces. Helvetica in WinAnsi (Windows-1252), one of the PDF standard fonts, for everything it has; the embedded
 * subset of Liberation Sans (`./fallbackFont.ts`) for the letters it lacks, so a customer called "Dvořák" is printed as
 * such. Both have the widths of Arial (Helvetica's and Arial's agree on every letter; the PDF states the widths, so a
 * viewer that substitutes a face advances the same way). A character neither face has is drawn as an empty box and
 * reported (`unprintable`): never a different letter, never silence.
 */
import { normalizeText } from '../../text/normalize.js';
import { FALLBACK_BOLD, FALLBACK_REGULAR, FALLBACK_UNITS_PER_EM } from './fallbackFont.js';
import type { FallbackFace } from './fallbackFont.js';

/** Advance widths in 1/1000 em of the WinAnsi bytes 32 to 255 (0: no character at that byte). */
// prettier-ignore
export const WIDTHS_REGULAR: readonly number[] = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,0,556,0,222,556,333,1000,556,556,333,1000,667,333,1000,0,611,0,0,222,222,333,333,350,556,1000,333,1000,500,333,944,0,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,552,400,549,333,333,333,576,537,333,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,549,611,556,556,556,556,500,556,500];
// prettier-ignore
export const WIDTHS_BOLD: readonly number[] = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,0,556,0,278,556,500,1000,556,556,333,1000,667,333,1000,0,611,0,0,278,278,500,500,350,556,1000,333,1000,556,333,944,0,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,552,400,549,333,333,333,576,556,333,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,549,611,611,611,611,611,556,611,556];

/** The code points of the WinAnsi bytes 0x80 to 0x9F (0: the byte is not used). */
const HIGH: readonly number[] = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];
const HIGH_BYTE = new Map<number, number>(HIGH.map((cp, i) => [cp, 0x80 + i] as const).filter(([cp]) => cp !== 0));

/** The WinAnsi byte of a code point, or null when WinAnsi has no such character. */
export function winAnsiByte(cp: number): number | null {
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0xa0 && cp <= 0xff) return cp;
  return HIGH_BYTE.get(cp) ?? null;
}

interface Glyph {
  gid: number;
  advance: number;
}

function glyphTable(face: FallbackFace): Map<number, Glyph> {
  const map = new Map<number, Glyph>();
  for (let i = 0; i + 2 < face.glyphs.length; i += 3) map.set(face.glyphs[i]!, { gid: face.glyphs[i + 1]!, advance: face.glyphs[i + 2]! });
  return map;
}
const REGULAR_GLYPHS = glyphTable(FALLBACK_REGULAR);
const BOLD_GLYPHS = glyphTable(FALLBACK_BOLD);

/** The glyph of the embedded face for a letter Helvetica lacks, or null. */
export function fallbackGlyph(cp: number, bold: boolean): Glyph | null {
  return (bold ? BOLD_GLYPHS : REGULAR_GLYPHS).get(cp) ?? null;
}

/** What stands for a character no face has: an empty square, drawn by the embedded face. */
export const MISSING_BOX = '\u25a1';

/** Spaces of other widths, a no-break hyphen and marks without a shape: the same text, written with what every face has. */
const PLAIN: Readonly<Record<string, string>> = {
  '\t': ' ', '\u2002': ' ', '\u2003': ' ', '\u2004': ' ', '\u2005': ' ', '\u2006': ' ', '\u2008': ' ', '\u2009': ' ', '\u200a': ' ',
  '\u2007': '\u00a0', '\u202f': '\u00a0', '\u205f': ' ', '\u3000': ' ', '\u2010': '-', '\u2011': '-',
  '\u00ad': '', '\u200b': '', '\u200c': '', '\u200d': '', '\u200e': '', '\u200f': '', '\u2060': '', '\ufeff': '', '\ufe0e': '', '\ufe0f': '',
};

/**
 * A text as the sheet can draw it: composed letters (NFC), line ends as `\n`, no control characters, and every character
 * no face has replaced by the box and collected in `missing`.
 */
export function printable(text: string, missing?: Set<string>): string {
  let out = '';
  for (const ch of normalizeText(text, 'NFC').replace(/\r\n?|\u2028|\u2029|\v|\f/g, '\n')) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\n') out += ch;
    else if (PLAIN[ch] !== undefined) out += PLAIN[ch];
    else if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    else if (winAnsiByte(cp) !== null || fallbackGlyph(cp, false) !== null) out += ch;
    else {
      missing?.add(ch);
      out += MISSING_BOX;
    }
  }
  return out;
}

/** The width of one line in points. */
export function textWidth(text: string, size: number, bold = false): number {
  const widths = bold ? WIDTHS_BOLD : WIDTHS_REGULAR;
  let em = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const byte = winAnsiByte(cp);
    if (byte !== null) em += widths[byte - 32]! / 1000;
    else em += (fallbackGlyph(cp, bold)?.advance ?? FALLBACK_UNITS_PER_EM) / FALLBACK_UNITS_PER_EM;
  }
  return em * size;
}

/**
 * The lines a text takes in this width: at the given line ends, then between words, and inside a word only when the word
 * alone is wider. Runs of blanks at a break disappear, every other character stands exactly once.
 */
export function wrap(text: string, width: number, size: number, bold = false): string[] {
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    let lineWidth = 0;
    for (const token of paragraph.match(/ +|[^ ]+/g) ?? []) {
      const w = textWidth(token, size, bold);
      if (token[0] === ' ') {
        line += token;
        lineWidth += w;
        continue;
      }
      if (lineWidth + w <= width) {
        line += token;
        lineWidth += w;
        continue;
      }
      if (line.trim() !== '') out.push(line.trimEnd());
      line = '';
      lineWidth = 0;
      for (const ch of token) {
        const cw = textWidth(ch, size, bold);
        if (line !== '' && lineWidth + cw > width) {
          out.push(line);
          line = '';
          lineWidth = 0;
        }
        line += ch;
        lineWidth += cw;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}
