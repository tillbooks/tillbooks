// @ts-check
// D248 round 4, THE CHOKEPOINT GUARD: `src/core/cash/count/standing.ts` is the ONLY module that reads `cash_count`,
// `cash_count_reversal` or `cash_count_confirmation` for meaning (which count is later, does it stand, is it booked).
// Rounds 1 to 3 each failed a critic on one reader that decided "standing" or "booked" on its own (cash_differences,
// the dossier, the checks, the count reminder, the blind withholding, the close). Enumerating readers failed; this
// guard enforces the chokepoint instead: any `FROM cash_count...` or `JOIN cash_count...` in `src/` outside the
// allowlist is red. Writes (`INSERT INTO`) are not reads and are not matched.
//
// The allowlist is EXACT: a file in it that no longer reads the table is red too, so the list cannot rot.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC = join(ROOT, 'src');

/** The files that may read the count tables, each with why. */
const ALLOWED = new Map([
  ['src/core/cash/count/standing.ts', 'the one reader: the order, standing, booked'],
  // Not a standing question: the house lock on owned entries asks "does a count NAME this entry as its difference
  // entry", by row, so `reverse_entry` refuses it whether the count stands or not (owned_by reverse_cash_count).
  ['src/core/ledger/reverseEntry.ts', 'ownership by row (OWNED_REVERSAL_SOURCES), not standing'],
]);

// Case-insensitive, and through a quoted identifier ("cash_count", `cash_count`, [cash_count]) too (round-4 critic).
const READ = /\b(from|join)\s+["'`\[]?cash_count(_reversal|_confirmation)?\b/gi;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

function reads() {
  const hits = new Map();
  for (const file of walk(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(READ)) {
      const rel = relative(ROOT, file).split('\\').join('/');
      const line = text.slice(0, m.index).split('\n').length;
      hits.set(rel, [...(hits.get(rel) ?? []), `${rel}:${line} ${m[0]}`]);
    }
  }
  return hits;
}

test('D248 chokepoint: only standing.ts (and the by-row owner lock) reads cash_count or cash_count_reversal', () => {
  const hits = reads();
  const outside = [...hits.entries()].filter(([f]) => !ALLOWED.has(f)).flatMap(([, ls]) => ls);
  assert.deepEqual(
    outside,
    [],
    `these readers decide on a count without src/core/cash/count/standing.ts; ask its readers (standingCountsBetween, lastStandingCountOfDay, bookedDifferencesBetween, ...) instead:\n${outside.join('\n')}`,
  );
});

test('D248 chokepoint: the allowlist is exact (every allowed file still reads the tables)', () => {
  const hits = reads();
  for (const [f, why] of ALLOWED) assert.ok(hits.has(f), `${f} is allowlisted (${why}) but reads no count table: remove it from ALLOWED`);
});

// The same class without SQL: a reader that takes a count and decides "booked" from its entry field or "standing" from
// its reversal flag on its own (round 3: `cash_differences` read `differenceEntryId !== null` and ignored the
// reversal; round 5: the dossier re-derived "evidence with a difference"). Those questions go through `isBooked`,
// `bookedEntryId`, `countStatus`, `leavesDifferenceUnbooked` and the standing readers; the Studio reads the engine's
// `status` field. Scanned: all of `src/` and `app/src` (tests aside). `differenceEntryId` names a count's entry and
// nothing else, so every test of it is caught: against null either way round, negated, truthy (`? :`, `&&`, `||`,
// `if (...)`, a predicate `c => c.differenceEntryId`), and since round 7 `typeof`, `?? x`, `!= undefined`, bracket
// access and a destructured `differenceEntryId` in a condition. The reversal flag is a word other modules use too (a journal
// entry, a takings row), so it is caught in the modules that handle a count (they name `differenceEntryId`,
// `CashCountView` or `CountDto`): read (`c.reversed`) or destructured (`{ reversed }`).
const ENTRY_DECIDES = new RegExp(
  [
    String.raw`differenceEntryId\s*[!=]==?\s*(?:null|undefined)\b`,
    String.raw`\b(?:null|undefined)\s*[!=]==?\s*[\w$.?]*differenceEntryId\b`,
    // Round 7 (critic F5): typeof, nullish coalescing, bracket access, and a destructured name in a condition.
    String.raw`\btypeof\s+[\w$.?]*differenceEntryId\b`,
    String.raw`differenceEntryId['"\x60]?\s*\]?\s*\?\?`,
    String.raw`\[\s*['"\x60]differenceEntryId['"\x60]\s*\]`,
    String.raw`\(\s*!?\s*differenceEntryId\s*\)`,
    String.raw`!\s*[\w$.?]*differenceEntryId\b`,
    String.raw`differenceEntryId\s*\?(?![?.:])`,
    String.raw`differenceEntryId\s*(?:&&|\|\|)`,
    String.raw`(?:&&|\|\|)\s*[\w$.?]*differenceEntryId\b`,
    String.raw`=>\s*[\w$.?]*\.differenceEntryId\s*[),;]`,
    String.raw`\(\s*[\w$.?]*\.differenceEntryId\s*\)`,
    // Round 5: the dossier re-derived "evidence with a difference" from the status and the amount.
    String.raw`'evidence'\s*&&[^;\n]*differenceMinor`,
  ].join('|'),
  'g',
);
const REVERSED_DECIDES = /\.reversed\b|[{,]\s*reversed\s*[,}=]/g;
const HANDLES_COUNTS = /differenceEntryId|CashCountView|CountDto\b/;
const DECIDES_ROOTS = [SRC, join(ROOT, 'app', 'src')];

function decisions(text) {
  const out = [...text.matchAll(ENTRY_DECIDES)];
  if (HANDLES_COUNTS.test(text)) out.push(...text.matchAll(REVERSED_DECIDES));
  return out;
}

test('D248 chokepoint: no module in src/ or app/src but standing.ts decides booked or standing for a count', () => {
  const found = [];
  for (const file of DECIDES_ROOTS.flatMap(walk)) {
    const rel = relative(ROOT, file).split('\\').join('/');
    if (rel === 'src/core/cash/count/standing.ts' || /\.test\.(tsx?|mjs)$/.test(rel)) continue;
    const text = readFileSync(file, 'utf8');
    for (const m of decisions(text)) found.push(`${rel}:${text.slice(0, m.index).split('\n').length} ${m[0]}`);
  }
  assert.deepEqual(found, [], `ask src/core/cash/count/standing.ts (isBooked, bookedEntryId, countStatus, leavesDifferenceUnbooked) or read status instead:\n${found.join('\n')}`);
});

test('D248 chokepoint: the guard bites on a reader written outside standing.ts', () => {
  const n = (code) => decisions(`/* CashCountView */ ${code}`).length;
  assert.equal(n('rows.filter((c) => c.differenceEntryId !== null); if (c.reversed) x;'), 2);
  assert.equal(n('if (!c.differenceEntryId) a(); const { reversed } = c; if (null === c.differenceEntryId) b();'), 3);
  assert.equal(n('const label = c.differenceEntryId ? a : b;'), 1, 'a ternary');
  assert.equal(n('rows.filter((c) => c.differenceEntryId);'), 1, 'a predicate');
  assert.equal(n('interface Dto { differenceEntryId?: string }'), 0, 'an optional field type is not a test');
  assert.equal(n("const mark = status === 'evidence' && c.differenceMinor !== 0 ? 'x' : '';"), 1, 'the round-5 dossier form');
  // Round 7 (critic F5): the forms round 6 missed, each caught once.
  assert.equal(n('const { differenceEntryId } = c; if (differenceEntryId) a();'), 1, 'a destructured name in a condition');
  assert.equal(n('if (c.differenceEntryId != undefined) a();'), 1, '!= undefined');
  assert.equal(n('if (c.differenceEntryId !== undefined) a();'), 1, '!== undefined');
  assert.equal(n("if (typeof c.differenceEntryId === 'string') a();"), 1, 'typeof');
  assert.equal(n('const booked = c.differenceEntryId ?? false;'), 1, '?? false');
  assert.equal(n('const booked = c["differenceEntryId"];'), 1, 'bracket access');
  assert.equal(n('if (c.differenceEntryId) a(); const ok = x && c.differenceEntryId;'), 2, 'if and &&');
  assert.equal(n('const v = {\n  reversed: false,\n  differenceEntryId: entryId,\n  status: countStatus(v) };'), 0, 'building the view is not deciding');
  assert.equal(decisions("emit('journal.reversed'); if (row.reversed) y;").length, 0, 'a module that handles no count is free to say reversed');
  const sample = "db.prepare('SELECT 1 FROM cash_count WHERE workspace_id = ?')\n  .get(x); /* LEFT JOIN\n cash_count_reversal v */";
  assert.equal([...sample.matchAll(READ)].length, 2);
  assert.equal([...'select 1 from "cash_count" c join `cash_count_reversal` v'.matchAll(READ)].length, 2, 'lower case and quoted');
  assert.equal([..."INSERT INTO cash_count (id) VALUES (?)".matchAll(READ)].length, 0, 'a write is not a read');
});
