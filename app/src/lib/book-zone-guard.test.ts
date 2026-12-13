/**
 * THE INVARIANT OF THE ZONE SEAM (engine-book-day re-cut, critic r2): the Studio has no zone of its own. A zone the
 * Studio could fall back to is a zone some seat eventually reaches (it happened twice: a default before load, a
 * refused read that stored the default), so the seam's files may not NAME a zone at all. Every zone they handle came
 * from an engine stamp. Read from disk as text, comments stripped (prose may name a zone; code may not).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = dirname(fileURLToPath(import.meta.url));
const FILES = ['bookDay.ts', 'BookZoneGate.tsx', 'client.ts', 'mcp-transport.ts'];

/** The code without its comments (block, JSDoc and line comments; a `//` inside a string literal is kept). */
function code(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:'"`])\/\/.*$/, '$1'))
    .join('\n');
}

/** An IANA zone written as a string literal: `'Area/Location'`. */
const ZONE_LITERAL = /['"`][A-Z][A-Za-z_]+\/[A-Za-z_+-]+['"`]/;
/** A fallback onto a fixed zone: `?? 'UTC'`, `|| 'Europe/...'`, `?? 'Etc/...'`. */
const ZONE_FALLBACK = /(?:\?\?|\|\|)\s*['"`](?:UTC|GMT|Etc\/[^'"`]*|[A-Z][A-Za-z_]+\/[A-Za-z_+-]+)['"`]/;
/** The browser's own zone, or a fixed zone handed back from a function: both are a zone the engine did not state. */
const OWN_ZONE = /resolvedOptions\(\)\s*\.\s*timeZone|return\s+['"`](?:UTC|GMT)['"`]/;
/** A named default zone, whatever it is called. */
const DEFAULT_NAME = /\bDEFAULT_(?:BOOK_)?ZONE\b|\bFALLBACK_ZONE\b/;

describe('the zone seam names no zone of its own', () => {
  for (const file of FILES) {
    it(`${file}: no zone literal, no zone fallback, no default zone`, () => {
      const lines = code(readFileSync(join(LIB, file), 'utf8')).split('\n');
      const offending = lines
        .map((line, i) => ({ line: line.trim(), at: i + 1 }))
        .filter(({ line }) => ZONE_LITERAL.test(line) || ZONE_FALLBACK.test(line) || OWN_ZONE.test(line) || DEFAULT_NAME.test(line));
      expect(offending).toEqual([]);
    });
  }

  it('the matchers bite on the shapes they forbid', () => {
    expect(ZONE_LITERAL.test("const z = 'Europe/Zurich';")).toBe(true);
    expect(ZONE_FALLBACK.test("zones.get(id) ?? 'UTC'")).toBe(true);
    expect(ZONE_FALLBACK.test("value || 'Europe/Zurich'")).toBe(true);
    expect(DEFAULT_NAME.test('return DEFAULT_ZONE;')).toBe(true);
    expect(OWN_ZONE.test('zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone')).toBe(true);
    expect(OWN_ZONE.test("catch { return 'UTC'; }")).toBe(true);
    expect(OWN_ZONE.test("return 'UTC-ish label';")).toBe(false);
    expect(ZONE_LITERAL.test("import { x } from './bookDay';")).toBe(false);
    expect(ZONE_FALLBACK.test("?.value ?? '00'")).toBe(false);
  });
});
