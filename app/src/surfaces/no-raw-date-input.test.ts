/**
 * One date field (DESIGN.md S5, S20; COMPONENTS.md "Date"): a day is the shared `DateField`, a month the shared
 * `MonthField`. The browser's own field shows the browser's locale, not the person's date format, and looks like
 * nothing else in its row. This reads every `.tsx` in the Studio and names each raw `date` or `month` input.
 *
 * A field that takes a day AND a time (`datetime-local`) has no shared part yet; those are counted, so a new one shows.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));

/** Files that may hold a raw field, how many, and why. This list only gets shorter. */
const ALLOWED: Readonly<Record<string, { count: number; why: string }>> = {
  'components/DateField.tsx': { count: 1, why: 'the shared part: its hidden field opens the browser calendar where the person chose that one' },
  'surfaces/Bank/CsvFillStep.tsx': { count: 2, why: 'the bank page is being rebuilt in the session of the owner' },
  'surfaces/Bank/VorlageSchedule.tsx': { count: 2, why: 'the bank page is being rebuilt in the session of the owner' },
  'surfaces/OpenItems/Ledger.tsx': { count: 1, why: 'the key date of the OP-Liste, moved here with the list; it takes the shared part in a piece of its own' },
  'surfaces/CreditorPayments/PaymentPlanning.tsx': { count: 2, why: 'the supplier payments branch replaces it' },
};

/** Day and time in one: no shared part covers it yet. */
const DAY_AND_TIME: Readonly<Record<string, number>> = {
  'surfaces/Contacts/ContactDrawer.tsx': 2,
  'surfaces/Deals/Deals.tsx': 1,
  'surfaces/Tasks/Tasks.tsx': 2,
  'surfaces/Time/Time.tsx': 1,
};

const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

/** The raw fields of one kind, also where the type is worked out: `type={x ? 'date' : 'text'}`. */
export function rawFields(source: string, kind: string): number {
  return [...code(source).matchAll(/<input\b[\s\S]*?\/>/g)].filter(([el]) => new RegExp(`\\btype=(?:["']${kind}["']|\\{[^}]*['"]${kind}['"])`).test(el)).length;
}

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx')) yield path;
  }
}

const FILES = [...sources(SRC)].map((path) => ({ file: relative(SRC, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }));

function found(...kinds: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { file, text } of FILES) {
    const n = kinds.reduce((sum, kind) => sum + rawFields(text, kind), 0);
    if (n > 0) out[file] = n;
  }
  return out;
}

describe('one date field', () => {
  it('no page draws its own day or month field', () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(found('date', 'month', 'week')).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([file, { count }]) => [file, count])));
  });

  it('the fields with a time are the known ones', () => {
    expect(found('datetime-local')).toEqual(DAY_AND_TIME);
  });

  it('no helper hands «date» on to a raw input', () => {
    // `text('birthDate', 'date')` drew a browser field through `type={type}`: a type that may be a date needs the shared part.
    const through = FILES.filter(({ text }) => /'text' \| 'date'/.test(code(text)) && /<input\b[\s\S]*?type=\{type/.test(code(text)) && !/type === 'date' \?/.test(code(text)));
    expect(through.map(({ file }) => file)).toEqual([]);
  });

  it('the guard bites', () => {
    expect(rawFields('<input className="field" type="date" value={x} />', 'date')).toBe(1);
    expect(rawFields("<input type={day ? 'date' : 'text'} />", 'date')).toBe(1);
    expect(rawFields('// <input type="date" />\n<DateField value={x} />', 'date')).toBe(0);
  });
});
