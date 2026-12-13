// @ts-check
/**
 * EVERY PLACE THAT OPENS A BOOK FILE SAYS WHAT HAPPENS BEFORE AN UPGRADE.
 *
 * Opening a book an older TILL wrote upgrades it, and the older TILL then refuses the file. A place
 * that upgrades a real book saves a copy first (`core/store/pre-upgrade-backup.ts`). That promise held
 * only for the openers somebody remembered: the bank worker opened the book with a bare
 * `new SqliteStore` and upgraded an older book with no copy (critic R2 N1 on the copy before an
 * upgrade). Remembering is not a mechanism, so this guard reads the shipped code (`src/`, `bin/`: what
 * the npm package holds), the Studio's dev bridge (`app/dev-api.ts`, a host that opens the same book as
 * `till up`) and the repo's own tools (`scripts/`, `ops/`: a seeder pointed at a real book is an opener
 * too), and refuses any file-backed `new SqliteStore(...)` that does not name `beforeUpgrade`.
 *
 * What an opener may say is one of three things (`core/store/generation.ts`):
 *   - a copy first: the host's (`hostBeforeUpgrade`), or the mandate copy's before its swap,
 *   - `refuseUpgrade(who)`: this opener never upgrades a book,
 *   - `upgradeOfThrowawayCopy`: the file is a scratch copy this code made and removes.
 *
 * Limits, stated: the scan is text, not types. It does not follow an options object built elsewhere
 * (such an open fails here until it is written inline), and it refuses outright the shapes that would
 * walk past it (critic R3 N10, R4 N14): the store under another name (an alias, a renamed import, a
 * subclass, `Reflect.construct`, `new (SqliteStore)(...)`), the store reached through a module object
 * (`new mod.SqliteStore(...)`) or handed on as a value, an explicit `beforeUpgrade: undefined`, and a
 * spread inside the options, which could carry or overwrite the answer. What text cannot see is a variable
 * that holds `undefined` at run time; the option's type (`sqlite-store.ts`) is a function, so the type
 * check refuses that one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STORE = 'src/core/store/sqlite-store.ts';

/** Every shipped source file, the dev bridge, and the repo's own tools. */
function sources() {
  /** @type {string[]} */
  const out = [];
  const walk = (/** @type {string} */ dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name === 'node_modules') continue;
      const full = join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else if (/\.(ts|mts|mjs|js|cjs)$/.test(d.name) && !d.name.endsWith('.d.ts')) out.push(relative(ROOT, full));
    }
  };
  for (const dir of ['src', 'bin', 'scripts', 'ops']) walk(join(ROOT, dir));
  out.push('app/dev-api.ts');
  return out.sort();
}

/** The code of a file with its comments blanked, so a mention in prose is not an open. Offsets are kept. */
function withoutComments(/** @type {string} */ text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));
}

/** The argument text of every `new SqliteStore(` in `code`, by balanced parentheses. */
function opens(/** @type {string} */ code) {
  /** @type {{ args: string, line: number }[]} */
  const found = [];
  const re = /new\s+SqliteStore\s*\(/g;
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i += 1) {
      if (code[i] === '(') depth += 1;
      else if (code[i] === ')') depth -= 1;
    }
    found.push({ args: code.slice(m.index + m[0].length, i - 1).trim(), line: code.slice(0, m.index).split('\n').length });
  }
  return found;
}

/** An open that can only be the in-memory book: no arguments, or an inline object with no `location`. */
const inMemoryOnly = (/** @type {string} */ args) => args === '' || (args.startsWith('{') && !/\blocation\b/.test(args));

/**
 * Why a file-backed open does not say what happens before an upgrade, or null when it does.
 * The answer must be written inline, as a value: `beforeUpgrade: <something that is not nothing>`.
 */
function whyBare(/** @type {string} */ args) {
  if (inMemoryOnly(args)) return null;
  if (/\.\.\./.test(args)) return 'a spread in the options can carry or overwrite beforeUpgrade';
  const named = /\bbeforeUpgrade\s*:\s*([^\s,})]*)/.exec(args);
  if (named === null) return 'beforeUpgrade is not named';
  if (/^(undefined|null|void)\b/.test(named[1] ?? '')) return 'beforeUpgrade is set to nothing';
  return null;
}

/** Every file-backed open in `code` that does not say what happens before an upgrade. */
function bareOpens(/** @type {string} */ code) {
  /** @type {{ line: number, args: string, why: string }[]} */
  const out = [];
  for (const { args, line } of opens(code)) {
    const why = whyBare(args);
    if (why !== null) out.push({ line, args, why });
  }
  return out;
}

/**
 * Every line that reaches the store under another name, or builds it in a shape `opens` cannot read.
 * `SqliteStore: new (` is the one allowed colon form: the constructor's TYPE in a dynamic import.
 */
function otherNames(/** @type {string} */ code) {
  /** @type {{ line: number, text: string }[]} */
  const out = [];
  code.split('\n').forEach((text, i) => {
    const hit =
      /extends\s+SqliteStore\b/.test(text) ||
      /=\s*SqliteStore\s*[;,)\n]/.test(`${text}\n`) ||
      /\bReflect\.construct\s*\(\s*SqliteStore\b/.test(text) ||
      /\bSqliteStore\s+as\s+[A-Za-z_$]/.test(text) ||
      /\bSqliteStore\s*:\s*(?!new\b)[A-Za-z_$][\w$]*\s*[,}=]/.test(text) ||
      /\bnew\s*\(\s*SqliteStore\b/.test(text) ||
      /\.\s*SqliteStore\b/.test(text) ||
      /[[(,]\s*SqliteStore\s*[\],)]/.test(text.replace(/^\s*(import|export)\b.*$/, ''));
    if (hit) out.push({ line: i + 1, text: text.trim().slice(0, 100) });
  });
  return out;
}

const FILES = sources();
const CODE = new Map(FILES.map((f) => [f, withoutComments(readFileSync(join(ROOT, f), 'utf8'))]));

test('the scan sees the openers it is there for', () => {
  const withOpen = FILES.filter((f) => f !== STORE && opens(/** @type {string} */ (CODE.get(f))).length > 0);
  for (const known of [
    'app/dev-api.ts',
    'scripts/seed-demo-rich.mjs',
    'src/api/mcp.ts',
    'src/api/bank-sync-worker.ts',
    'src/core/landscape/copy.ts',
    'src/core/landscape/operations.ts',
    'src/core/landscape/seed.ts',
  ]) {
    assert.ok(withOpen.includes(known), `${known} opens a store and the scan must find it`);
  }
});

test('every file-backed open of a book names beforeUpgrade, inline and as a value', () => {
  /** @type {string[]} */
  const bare = [];
  for (const [file, code] of CODE) {
    if (file === STORE) continue;
    for (const { line, args, why } of bareOpens(code)) bare.push(`${file}:${line}  ${why}: new SqliteStore(${args.replace(/\s+/g, ' ').slice(0, 80)})`);
  }
  assert.deepEqual(
    bare,
    [],
    'an open of a book file that does not say what happens before an upgrade can upgrade an older book with no copy.\n' +
      'Say it inline: a copy first (hostBeforeUpgrade), refuseUpgrade(who), or upgradeOfThrowawayCopy (core/store/generation.ts).',
  );
});

test('nothing opens a book under another name or in a shape the scan cannot read', () => {
  /** @type {string[]} */
  const hits = [];
  for (const [file, code] of CODE) {
    if (file === STORE) continue;
    for (const { line, text } of otherNames(code)) hits.push(`${file}:${line}  ${text}`);
  }
  assert.deepEqual(hits, [], 'the guard above reads `new SqliteStore(`; another name or another shape would walk past it');
});

test('the guard bites: a bare file open is found, an in-memory open and a mention in a comment are not', () => {
  const sample = withoutComments(
    [
      '// new SqliteStore({ location: path }) in a comment is prose',
      '/* and so is new SqliteStore({ location: path }) here */',
      'const a = new SqliteStore();',
      'const b = new SqliteStore({ clock });',
      'const c = new SqliteStore({ location: join(dir, name(x)) });',
      'const d = new SqliteStore({ location: p, beforeUpgrade: refuseUpgrade("x") });',
      'const e = new SqliteStore(options);',
      'const f = new SqliteStore({ location: p, beforeUpgrade: undefined });',
      'const g = new SqliteStore({ location: p, beforeUpgrade: void 0 });',
      'const h = new SqliteStore({ location: p, beforeUpgrade: null });',
      'const i = new SqliteStore({ location: p, beforeUpgrade: hostBeforeUpgrade(), ...rest });',
      'const j = new SqliteStore({ ...rest, location: p, beforeUpgrade: hostBeforeUpgrade() });',
      'const k = new SqliteStore({ location: p, beforeUpgrade });',
      'const l = new SqliteStore({ location: p, beforeUpgrade: ({ generation }) => { seen = generation; } });',
    ].join('\n'),
  );
  assert.equal(opens(sample).length, 12);
  assert.deepEqual(
    bareOpens(sample).map(({ line, why }) => [line, why]),
    [
      [5, 'beforeUpgrade is not named'],
      [7, 'beforeUpgrade is not named'],
      [8, 'beforeUpgrade is set to nothing'],
      [9, 'beforeUpgrade is set to nothing'],
      [10, 'beforeUpgrade is set to nothing'],
      [11, 'a spread in the options can carry or overwrite beforeUpgrade'],
      [12, 'a spread in the options can carry or overwrite beforeUpgrade'],
      [13, 'beforeUpgrade is not named'],
    ],
    'the bare open, the options object the scan cannot read, nothing as the answer, a spread, and the shorthand',
  );
});

test('the guard bites: every other name for the store is found, the plain uses are not', () => {
  const sample = withoutComments(
    [
      "import { SqliteStore } from './sqlite-store.js';",
      "import type { SqliteStore, SqliteStoreOptions } from './sqlite-store.js';",
      'let store: SqliteStore | undefined;',
      'if (x instanceof SqliteStore) return;',
      'const { SqliteStore } = await import(url);',
      'const mod = (await import(url)) as { SqliteStore: new (o: { location: string }) => unknown };',
      'class Mine extends SqliteStore {}',
      'const Store = SqliteStore;',
      'const s = Reflect.construct(SqliteStore, [{ location: p }]);',
      "import { SqliteStore as Book } from './sqlite-store.js';",
      'const { SqliteStore: Book } = await import(url);',
      'const t = new (SqliteStore)({ location: p });',
      'const u = new ( SqliteStore )({ location: p });',
      'const { SqliteStore: Book = Fallback } = mod;',
      'const v = new mod.SqliteStore({ location: p });',
      "const w = new (await import('./sqlite-store.js')).SqliteStore({ location: p });",
      'const C = [SqliteStore][0];',
      'const x = make(SqliteStore, p);',
      "import { A, SqliteStore, B } from './sqlite-store.js';",
      'function open(store: SqliteStore, n: number): Map<string, SqliteStore> {}',
    ].join('\n'),
  );
  assert.deepEqual(
    otherNames(sample).map(({ line }) => line),
    [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
  );
});
