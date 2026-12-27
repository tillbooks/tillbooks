// @ts-nocheck
/**
 * The scanner behind the book-day guard (engine-book-day, 12.12.2026; widened after critic r1 EBD-5): every place in
 * `src/` (the engine, its API doors, ebics-wire) and in the Studio (`app/src`, test files aside) that cuts a calendar
 * day, month or year out of the CLOCK or out of a stored INSTANT without going through a chokepoint
 * (`src/core/time/day.ts` for the engine, `app/src/lib/bookDay.ts` for the Studio). A cut on the UTC day is the defect class of D267: the engine has one calendar, the book's
 * (`time.zone`), and a day cut anywhere else is a second calendar.
 *
 * What it flags (one line can carry several):
 *  - clock-cut      `ctx.clock.now().slice(0, 10)` and every string, split or regex cut of a `now()` read
 *  - wall-clock     the machine's clock (`new Date()`, `new Date(Date.now())`, `Date.now()`) cut to a day: an ISO cut, a
 *                   UTC or local calendar getter on the same line, or a variable assigned from it and cut later
 *  - utc-helper     `utcDayOf(` anywhere outside the chokepoint
 *  - local-offset   `getTimezoneOffset()`, the browser's own day by shifting an instant (the machine's zone, not the book's)
 *  - split-T        `.split('T')`, the day of an ISO instant by splitting
 *  - clock-date     `new Date(<clock read>)` or `Date.parse(<clock read>)`, the start of a UTC getter or ISO cut
 *  - clock-var      a variable this file assigned from `clock.now()` (or one named `now`) cut by `.slice(0, 4|7|10)`,
 *                   or handed to `new Date(...)`
 *  - instant-cut    a value named like an instant (`*_at`, `*At`, `*timestamp`, `*instant`, `*stamp`, `*Time`) cut by
 *                   `.slice(0, 4|7|10)` or a `T` regex
 *  - instant-date   `new Date(<*_at | *At>)`, calendar arithmetic on an instant
 *  - epoch-day      `Math.floor(ms / DAY_MS)`, the UTC day number of an instant
 *  - sql-cut        `substr(<x>_at, 1, n)`, `date(<x>_at[, modifier])` or `strftime(` in SQL, in any case: a stored
 *                   instant cut on UTC
 *
 * It reads code, not comments: a line that starts with `*`, `//` or `/*` is skipped. A method chain split over lines
 * (`ctx.clock\n  .now()\n  .slice(0, 10)`) is read as one logical line and reported at its first line.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const CHOKEPOINT = 'src/core/time/day.ts';
/** The Studio's one helper for the book's day (EBD-7): the only `app/src` file allowed to cut a day from a clock. */
export const STUDIO_CHOKEPOINT = 'app/src/lib/bookDay.ts';
export const CHOKEPOINTS = new Set([CHOKEPOINT, STUDIO_CHOKEPOINT]);

/** A day, month or year cut of a string: a leading slice, or a regex that drops the time part (`.replace(/T.*$/, '')`). */
const CUT = String.raw`\??\.(?:(?:slice|substring|substr)\(\s*0\s*,\s*(?:4|7|10)\s*\)|replace\(\s*\/\\?T)`;
/** The names an instant goes by: `*_at`, `*At`, and the ones not named so (critic EBD-5: `row.timestamp`). */
const INSTANT = String.raw`\w+(?:_at|At|[Tt]imestamp|[Ii]nstant|[Ss]tamp|Time)`;
/** The machine's own clock. */
const WALL = String.raw`new Date\(\s*(?:Date\.now\(\)[^()]*)?\)|Date\.now\(\)`;

const FIXED = [
  ['clock-cut', new RegExp(String.raw`now\(\)\s*\)*\s*\.(?:slice|substring|substr|split|replace)\(`)],
  ['wall-clock', new RegExp(String.raw`(?:${WALL})\s*\)*\s*\.(?:toISOString\(\)\s*(?:${CUT}|\.split\()|toJSON\(\)\s*${CUT}|get(?:UTC)?(?:FullYear|Month|Date|Day)\(|toLocaleDateString\()`)],
  ['utc-helper', /\butcDayOf\(/],
  ['local-offset', /getTimezoneOffset\(\)/],
  ['split-T', /\.split\(\s*['"`]T['"`]\s*\)/],
  ['clock-date', /(?:new Date|Date\.parse)\(\s*[\w.]*clock\.now\(\)\s*\)/, true],
  ['instant-cut', new RegExp(String.raw`\b${INSTANT}\b\s*\)*\s*(?:as string\s*\)*)?\s*${CUT}`)],
  ['instant-date', /new Date\(\s*[\w.]*(?:_at|At)\s*\)/, true],
  ['epoch-day', /Math\.floor\(\s*\w+\s*\/\s*(?:DAY_MS|MS_PER_DAY|86_?400_?000)\s*\)/],
  ['sql-cut', /\bsubstr\(\s*(?:\$\{\w+\})?[\w.]*_at\s*,\s*1\s*,\s*(?:4|7|10)\s*\)|(?<!new\s+)(?<![\w.])date\(\s*(?:\$\{\w+\})?[\w.]*_at\s*[,)]|\bstrftime\(/i],
];

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(p) && !p.endsWith('.d.ts') && !/\.(?:test|spec)\.tsx?$/.test(p)) out.push(p);
  }
  return out;
}

const isComment = (line) => /^\s*(\*|\/\/|\/\*)/.test(line);

/**
 * A Date built from the clock or an instant is only a DAY cut when the same line takes a calendar field of it (a UTC
 * getter or setter, or an ISO cut). Instant arithmetic (an expiry `now + 1 h`, an elapsed time) is no day.
 */
const DAY_OF_DATE = new RegExp(String.raw`get(?:UTC)?(?:FullYear|Month|Date|Day)\(|setUTC(?:FullYear|Month|Date)|toISOString\(\)${CUT}|toISOString\(\)\.split`);

/**
 * The names a file assigns from a clock read (plus `now`, which every module uses for one): a plain read, a read with a
 * fallback (`input.at ?? ctx.clock.now()`, critic EBD-5), or the machine's clock as an ISO string.
 */
function clockVars(src) {
  const names = new Set(['now', 'nowIso']);
  const READ = String.raw`(?:[\w.]*clock\.now\(\)|(?:${WALL})\s*\.toISOString\(\))`;
  const ASSIGN = String.raw`\b(\w+)\s*(?::\s*string)?\s*=\s*`;
  // The read is the whole right-hand side or its fallback operand (`a ?? b ?? read`), never an argument of a call that
  // already turns it into a day (`businessDayOf(ctx, ctx.clock.now())`).
  for (const m of src.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+${ASSIGN}(?:[^;\n]*?(?:\?\?|\|\|)\s*)?${READ}\s*[;,)\n]`, 'g'))) names.add(m[1]);
  for (const m of src.matchAll(new RegExp(String.raw`${ASSIGN}${READ}\s*[,)]`, 'g'))) names.add(m[1]);
  return names;
}

/** The names a file binds to the machine's clock as a Date (`const d = new Date();`, a defaulted parameter), cut later by a getter. */
function wallDateVars(src) {
  const names = new Set();
  for (const m of src.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(\w+)\s*(?::\s*Date)?\s*=\s*(?:${WALL.split('|Date')[0]})\s*;`, 'g'))) names.add(m[1]);
  // A parameter that defaults to the clock (`now: Date = new Date()`), cut later with a calendar getter.
  for (const m of src.matchAll(/\b(\w+)\??\s*:\s*Date\s*=\s*new Date\(\s*\)/g)) names.add(m[1]);
  return names;
}

/** The source as logical lines: a line whose successor starts with `.` (a chain split over lines) is joined to it. */
function logicalLines(src) {
  const raw = src.split('\n');
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    let text = raw[i];
    const start = i;
    while (i + 1 < raw.length && /^\s*\??\./.test(raw[i + 1]) && !isComment(raw[i + 1])) text += raw[++i].trim();
    out.push({ text, line: start + 1 });
  }
  return out;
}

/** Every flagged line of `src/` and `app/src` outside the chokepoints: `{ file, line, kinds, text }`. */
export function scanAll(root = ROOT, files = [...walk(join(root, 'src'), []), ...walk(join(root, 'app/src'), [])]) {
  const hits = [];
  for (const abs of files.sort()) {
    const file = relative(root, abs).split('\\').join('/');
    if (CHOKEPOINTS.has(file)) continue;
    const src = readFileSync(abs, 'utf8');
    hits.push(...scanSource(file, src));
  }
  return hits;
}

/** The flagged lines of one source text (exported so the guard can show that a planted cut bites). */
export function scanSource(file, src) {
  const hits = [];
  const vars = [...clockVars(src)];
  const varCut = new RegExp(String.raw`\b(?:${vars.join('|')})\b\s*\)*\s*${CUT}`);
  const varDate = new RegExp(String.raw`(?:new Date|Date\.parse)\(\s*(?:${vars.join('|')})\s*\)`);
  const dates = [...wallDateVars(src)];
  const dateCut = dates.length === 0 ? null : new RegExp(String.raw`\b(?:${dates.join('|')})\.(?:get(?:UTC)?(?:FullYear|Month|Date|Day)\(|toISOString\(\)\s*(?:${CUT}|\.split\())`);
  for (const { text, line } of logicalLines(src)) {
    if (isComment(text)) continue;
    const dayOfDate = DAY_OF_DATE.test(text);
    const kinds = FIXED.filter(([, re, needsDay]) => re.test(text) && (needsDay !== true || dayOfDate)).map(([k]) => k);
    if (varCut.test(text) || (varDate.test(text) && dayOfDate)) kinds.push('clock-var');
    if (dateCut !== null && dateCut.test(text)) kinds.push('wall-clock');
    if (kinds.length > 0) hits.push({ file, line, kinds: [...new Set(kinds)], text: text.trim() });
  }
  return hits;
}

/** The engine-only scan the first guard shipped with, kept for callers that name it. */
export function scanCore(root = ROOT) {
  return scanAll(root, walk(join(root, 'src/core'), []));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const h of scanAll()) console.log(`${h.file}:${h.line}\t${h.kinds.join(',')}\t${h.text.slice(0, 170)}`);
}
