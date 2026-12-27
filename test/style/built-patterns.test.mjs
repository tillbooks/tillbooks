// A pattern put together from constants of the code cannot be read by `npm run check:regex`: its source exists only
// once the code ran. The engine builds such a pattern in one place (`fixedPattern`, src/core/text/pattern.ts), which
// keeps each source. This file loads every module that builds one, takes what they built, adds the patterns written
// as texts in the schemas of the commands and the settings, and has the same check judge them (D361).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Every engine file that names `fixedPattern`, as its built module. */
function buildersOf(dir = join(ROOT, 'src')) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...buildersOf(path));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && readFileSync(path, 'utf8').includes('fixedPattern(')) {
      out.push(path.slice(join(ROOT, 'src').length + 1).replace(/\.ts$/, '.js'));
    }
  }
  return out.sort();
}

/** Every `pattern` written as a text in a JSON schema. */
function schemaPatterns(schema, into) {
  if (Array.isArray(schema)) schema.forEach((s) => schemaPatterns(s, into));
  else if (schema !== null && typeof schema === 'object') {
    if (typeof schema.pattern === 'string') into.add(schema.pattern);
    for (const [key, value] of Object.entries(schema)) if (key !== 'pattern' || typeof value !== 'string') schemaPatterns(value, into);
  }
}

test('every pattern the engine builds from its own constants is judged like a written one', async () => {
  const modules = buildersOf();
  assert.ok(modules.length >= 15, `only ${modules.length} modules name fixedPattern: the search for them is broken`);
  for (const module of modules) await import(pathToFileURL(join(ROOT, 'dist', module)).href);
  const { fixedPatternsBuilt } = await import('../../dist/core/text/pattern.js');
  const built = fixedPatternsBuilt();
  assert.equal(built.overflow, false, 'more fixed patterns were built than a code holds: a text from outside is passed to fixedPattern');
  assert.ok(built.patterns.length >= 8, `only ${built.patterns.length} patterns were built on load`);

  const { ACTIONS } = await import('../../dist/api/registry.js');
  const { SETTINGS } = await import('../../dist/core/settings/registry.js');
  const fromSchemas = new Set();
  for (const action of ACTIONS) schemaPatterns(action.inputSchema, fromSchemas);
  for (const setting of SETTINGS) schemaPatterns(setting.schema, fromSchemas);
  assert.ok(fromSchemas.size >= 3, `only ${fromSchemas.size} patterns in the schemas`);

  // Known slow among them, each with the reason a text from outside cannot make it slow. A new one is red.
  const KNOWN_SLOW = [
    {
      pattern: String.raw`(?:\b\d{4,6}(?: \d{2})?[ ]?[xX*]{2,}(?: [xX*]{2,})*[ ]?\d{4}\b|(?:\b[xX]{2,}|\*{2,})(?: [xX*]{2,})*[ -]?\d{4}\b)`,
      flags: '',
      reason: 'Bounded: the masked card number is looked for in at most 500 characters of a booking text (MAX_TEXT in derivedCounterparty.ts).',
    },
  ];
  // Written out as plain calls, which the check reads, in a folder of their own.
  const root = mkdtempSync(join(tmpdir(), 'till-built-'));
  try {
    const all = [...built.patterns.map((p) => [p.source, p.flags]), ...[...fromSchemas].map((source) => [source, ''])];
    const lines = [...new Map(all.map((l) => [JSON.stringify(l), l])).values()];
    const known = lines.flatMap(([source, flags]) => KNOWN_SLOW.filter((k) => k.pattern === source && k.flags === flags).map((k) => ({ file: 'ops/built.mjs', pattern: source, flags, uses: 1, verdict: 'polynomial', reason: k.reason })));
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'regex-known-slow.json'), JSON.stringify({ patterns: known }));
    mkdirSync(join(root, 'ops'), { recursive: true });
    writeFileSync(join(root, 'ops', 'built.mjs'), `${lines.map(([source, flags], i) => `export const p${i} = new RegExp(${JSON.stringify(source)}, ${JSON.stringify(flags)});`).join('\n')}\n`);
    const out = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-regex.mjs')], { encoding: 'utf8', env: { ...process.env, TILL_REGEX_ROOT: root } });
    assert.equal(out.status, 0, `${out.stdout}${out.stderr}`.slice(-6000));
    assert.match(out.stdout, new RegExp(`${lines.length} patterns`), 'each was read');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
