/**
 * THE ORIGIN MINT CENSUS (G24 US-G24.46, slice K6b; rulings R33, R36, R40, R46).
 *
 * Every place in `src/` and `bin/` that mints a dispatch origin (however the mint is named there: critic K6B-R3-M1),
 * uses a mint as a value, carries an origin into an object, casts to a type that carries one, forges its literal, files a Vorschlag (a release minted ahead of time), or writes a Vorschlag's payload, pin, filing origin,
 * tool or filer, is a row with its count (generator: `origin-mint-census.mjs`). The rows must equal the reviewed
 * allowlist `origin-mint-census.allow.json` exactly, each with a reason true whoever runs it: a new mint, a stale one,
 * a changed count, a non-literal step and a forged literal all red here, and a changed entry needs a non-author review
 * of the allowlist diff. The self-test at the end feeds the generator each shape a mint can hide in and expects red.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { originCensus, originMints } from './origin-mint-census.mjs';

const ALLOW = JSON.parse(readFileSync(fileURLToPath(new URL('./origin-mint-census.allow.json', import.meta.url)), 'utf8'));

/** What the census reds: a new row, a changed count, a stale row. */
function problemsOf(rows) {
  const now = new Map(rows.map((r) => [r.key, r.count]));
  const allowed = new Map(ALLOW.map((r) => [r.key, r.count]));
  const problems = [];
  for (const [key, count] of now) {
    if (!allowed.has(key)) problems.push(`new row: ${key} (${count})`);
    else if (allowed.get(key) !== count) problems.push(`changed count: ${key} ${allowed.get(key)} -> ${count}`);
  }
  for (const key of allowed.keys()) if (!now.has(key)) problems.push(`stale row: ${key}`);
  return problems;
}

test('every origin mint, carry, cast, filing and agent_action write is on the reviewed allowlist, with its count', () => {
  assert.deepEqual(problemsOf(originCensus()), []);
});

test('the mints are generated from the two origin modules: the six constructors, the record parser and the embedder default', () => {
  assert.deepEqual(originMints().sort(), ['hostOrigin', 'originOf', 'parseOriginRecord', 'pluginOrigin', 'releaseOrigin', 'ruleOrigin', 'scheduledOrigin', 'seatOrigin']);
});

test('every allowlist entry carries a reason, and none is true only of its callers', () => {
  for (const r of ALLOW) {
    assert.ok(typeof r.reason === 'string' && r.reason.length > 20, `${r.key} has a reason`);
    assert.doesNotMatch(r.reason, /\bonly called from\b/i, `${r.key}: a reason must be true whoever calls`);
  }
});

test('no scheduled mint names a step outside ScheduledStepId, and no origin literal is forged', () => {
  const steps = readFileSync(fileURLToPath(new URL('../../src/core/origin.ts', import.meta.url)), 'utf8').match(/export type ScheduledStepId = ([^;]+);/)?.[1] ?? '';
  for (const r of originCensus()) {
    const m = /\|mint:scheduled:(.+)$/.exec(r.key);
    // The one non-literal step rebuilds a stored record, checked against SCHEDULED_STEP_IDS; its callers are rows.
    if (m && r.key !== 'src/core/origin.ts|parseOriginRecord|mint:scheduled:<non-literal>') assert.ok(steps.includes(`'${m[1]}'`), `${r.key}: the step is a literal member of ScheduledStepId`);
    assert.doesNotMatch(r.key, /\|forge:/, `${r.key}: an origin is minted by its constructor, never written as a literal`);
    assert.doesNotMatch(r.key, /\|cast:.*DispatchOrigin/, `${r.key}: no cast to DispatchOrigin`);
  }
});

test("gateOrigins is the only reader of a gated def's unwrapped run: no src/ file reads postEntryAction.run", () => {
  const registry = readFileSync(fileURLToPath(new URL('../../src/api/registry.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(registry, /postEntryAction\s*\.\s*run(?:Async)?\b/);
});

/**
 * Every entry point mints its origin (US-G24.46, the mint table): a seat per transport (MCP, the REST face's local and
 * served branches), one per scheduler step that posts, the G01 firing and its retry, the Vorschlag replay, the plugin
 * sandbox's call, and the host's fail-closed default. A kind with no mint would mean an entry point that dispatches
 * under an origin it never minted.
 */
test('every kind of the mint table has its mint: the transports, both steps, the firing, the replay, the sandbox, the host', () => {
  const keys = originCensus().map((r) => r.key);
  const has = (re) => keys.some((k) => re.test(k));
  assert.ok(has(/^src\/api\/mcp\.ts\|.*\|mint:seat$/), 'the MCP transport mints a seat');
  assert.ok(has(/^src\/api\/local-http\.ts\|.*\|mint:seat$/), 'the REST face (local and served, `till up` and `till serve`) mints a seat');
  assert.ok(has(/\|mint:scheduled:dauerbuchungen$/) && has(/\|mint:scheduled:autobook$/), 'each posting step mints its own');
  assert.ok(has(/^src\/api\/scheduler\.ts\|.*\|mint:scheduled:timed_rules$/), 'the tick of the timed rules mints its own, in the scheduler alone');
  assert.ok(has(/^src\/core\/automation\/fire\.ts\|.*\|mint:rule$/), 'the G01 firing mints a rule origin');
  assert.ok(has(/^src\/core\/agent\/draftedActions\.ts\|.*\|mint:release$/), 'the replay mints a release origin');
  assert.ok(has(/^src\/core\/plugins\/sandbox\.ts\|runPluginToolCall\|mint:plugin$/), 'the plugin sandbox mints a plugin origin per call');
  assert.ok(has(/^src\/core\/context\.ts\|makeContext\|mint:host$/), 'a context built without an origin is the host');
  assert.ok(has(/^src\/api\/instance-cli\.ts\|runInstanceCli\|mint:host$/), '`till instance` runs as the host');
});

/**
 * The CLI (`bin/till.mjs`) dispatches no verb itself: `till mcp` starts the MCP transport (a seat minted per session
 * request, `mcp.ts`), `till up` and `till serve` start the REST face and `/mcp` (seats minted per request,
 * `local-http.ts`), `till instance` hands its store to `runInstanceCli`, which mints the host's origin itself and takes
 * none from its caller (critic K6B-R3-L2), and `till settlement` opens no book. So the CLI has no mint row; a command
 * that reached a verb directly would dispatch under no minted origin, which this reds.
 */
test('the CLI reaches no verb but through a transport that mints its seat, or `till instance`, which mints the host', () => {
  const cli = readFileSync(fileURLToPath(new URL('../../bin/till.mjs', import.meta.url)), 'utf8');
  for (const probe of [/\bgetAction\b/, /\bcallTool\b/, /\bhandleRest\b/, /\bACTIONS\b/, /\bregistry\.js\b/, /\brest\.js\b/, /\.run(?:Async)?\s*\(/, /\bmakeContext\b/]) {
    assert.doesNotMatch(cli, probe, `bin/till.mjs: ${probe} would dispatch a verb past the transports' seat mints`);
  }
});

/**
 * Every in-tree dispatch names its origin (critic K6B-R3-L2). In `src/` the compiler holds it: `ApiDeps.origin` is
 * required, so only a cast gets past it, and the one cast to it is `originOf`'s read of the missing origin. The hosts
 * outside `src/` (the CLI, the Studio's dev bridge, the seed and ops scripts) are untyped, so there every literal that
 * assembles a call's deps is read here.
 */
test('no construction of a call\'s deps in src/ is cast past the required origin', () => {
  const casts = originCensus().map((r) => r.key).filter((k) => /\|cast:.*ApiDeps/.test(k));
  assert.deepEqual(casts, ['src/api/origin.ts|originOf|cast:Partial<ApiDeps>']);
});

/** The object literals of `text` that assemble a call's deps and name no `origin`, as `line: text`. */
function depsWithoutOrigin(text, file = 'probe.mjs') {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (n) => {
    if (ts.isObjectLiteralExpression(n)) {
      const names = new Set(n.properties.map((p) => p.name?.getText(sf)));
      const parts = ['store', 'clock', 'ids'].filter((k) => names.has(k)).length;
      // A fresh deps object, or a spread of one under another actor (the seat it carries would not be its own).
      const fresh = names.has('store') && parts >= 2;
      const reseated = names.has('actor') && n.properties.some(ts.isSpreadAssignment);
      // `till instance`'s deps go to `runInstanceCli`, whose type refuses an origin: it mints the host's itself.
      const toInstanceCli = ts.isCallExpression(n.parent) && n.parent.expression.getText(sf) === 'runInstanceCli';
      if ((fresh || reseated) && !names.has('origin') && !toInstanceCli) found.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${n.getText(sf).replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

test('every host outside src/ that assembles a call\'s deps names its origin: the CLI, the dev bridge, the scripts', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== 'dist') walk(p);
      } else if (/\.(mjs|cjs|js|ts)$/.test(e.name)) files.push(p);
    }
  };
  for (const dir of ['bin', 'scripts', 'ops', 'packaging']) if (existsSync(join(root, dir))) walk(dir);
  if (existsSync(join(root, 'app/dev-api.ts'))) files.push('app/dev-api.ts');
  assert.ok(files.includes('bin/till.mjs'), 'premise: the CLI is read');
  // OPEN BY NAME: three seed scripts still rely on the embedder default (`originOf`: a seat acting as its own actor,
  // on a demo book). The private-data scan refuses any push that touches them, for lines that were there before, so
  // naming their origin waits for that review. The list only shrinks: a script fixed or a new one left out reds here.
  const OPEN = ['scripts/seed-demo-rich.mjs', 'scripts/seed-scenarios/e2-statements.mjs', 'scripts/seed-scenarios/n4-pendenzen.mjs'];
  const missing = files.flatMap((f) => depsWithoutOrigin(readFileSync(join(root, f), 'utf8'), f).map((row) => [f, row]));
  assert.deepEqual(missing.filter(([f]) => !OPEN.includes(f)).map(([, row]) => row), []);
  assert.deepEqual([...new Set(missing.map(([f]) => f))].sort(), OPEN.filter((f) => files.includes(f)));
  // The reader sees each way to leave it out.
  assert.equal(depsWithoutOrigin("const deps = { store, clock, ids, actor: 'user_1' };").length, 1);
  assert.equal(depsWithoutOrigin("runX({ store, clock: systemClock, ids: systemIdGen });").length, 1);
  assert.equal(depsWithoutOrigin("const other = { ...deps, actor: 'studio' };").length, 1);
  assert.equal(depsWithoutOrigin("const deps = { store, clock, ids, actor: 'user_1', origin: seatOrigin('user_1', 'embedder') };").length, 0);
});

/**
 * THE SELF-TEST (critic K6B-R3-M1): each shape a mint, a cast or a filing can take, written into a file of its own that
 * the allowlist does not name. Every one must add exactly its rows, and the census must red on it.
 */
const SHAPES = {
  'an unlisted mint by its own name': ["import { seatOrigin } from '../core/origin.js';\nexport const f = () => seatOrigin('studio', 'rest');", ['f|mint:seat']],
  'a renamed import': ["import { seatOrigin as mintSeat } from '../core/origin.js';\nexport const f = () => mintSeat('studio', 'rest');", ['f|mint:seat']],
  'a namespace import': ["import * as O from '../core/origin.js';\nexport const f = () => O.seatOrigin('studio', 'rest');", ['f|mint:seat']],
  'a literal element access on a namespace': ["import * as O from '../core/origin.js';\nexport const f = () => O['seatOrigin']('studio', 'rest');", ['f|mint:seat']],
  'a computed element access on a namespace': ["import * as O from '../core/origin.js';\nexport const f = (k: 'seatOrigin') => O[k]('studio', 'rest');", ['f|module:src/core/origin.ts']],
  'a namespace destructured': ["import * as O from '../core/origin.js';\nexport const f = () => { const { seatOrigin: s } = O; return s('studio', 'rest'); };", ['f|module:src/core/origin.ts', 'f|value:seatOrigin']],
  'a renamed re-export': ["export { seatOrigin as mk } from '../core/origin.js';", ['(module)|value:seatOrigin']],
  'a call through a re-export of another file': ["import { mk } from './zz-probe-a-renamed-re-export.js';\nexport const f = () => mk('studio', 'rest');", ['f|mint:seat']],
  'a star re-export': ["export * from '../core/origin.js';", ['(module)|module:src/core/origin.ts']],
  'a call through a star re-export': ["import { hostOrigin as h } from './zz-probe-a-star-re-export.js';\nexport const f = () => h();", ['f|mint:host']],
  'an alias in a variable': ["import { seatOrigin } from '../core/origin.js';\nconst mk = seatOrigin;\nexport const f = () => mk('studio', 'rest');", ['mk|value:seatOrigin']],
  'an alias in an object': ["import { seatOrigin } from '../core/origin.js';\nexport const kit = { seatOrigin };\nexport const f = () => kit.seatOrigin('studio', 'rest');", ['kit|value:seatOrigin']],
  'a mint passed on': ["import { seatOrigin } from '../core/origin.js';\nexport const f = () => [['studio', 'rest'] as const].map((a) => seatOrigin.call(null, ...a));", ['f|value:seatOrigin']],
  'a dynamic import': ["export const f = async () => { const { seatOrigin } = await import('../core/origin.js'); return seatOrigin('studio', 'rest'); };", ['f|module:src/core/origin.ts', 'f|specifier:../core/origin.js', 'f|value:seatOrigin']],
  'an origin module loaded by a computed path': ["import { createRequire } from 'node:module';\nexport const f = () => createRequire(import.meta.url)('../core/origin.js').seatOrigin('studio', 'rest');", ['f|specifier:../core/origin.js']],
  'parseOriginRecord': ["import { parseOriginRecord } from '../core/origin.js';\nexport const f = (raw: unknown) => parseOriginRecord(raw);", ['f|mint:parseOriginRecord']],
  'originOf over deps that name none': ["import { originOf as o } from './origin.js';\nimport type { ApiDeps } from './registry.js';\nexport const f = (deps: ApiDeps) => o(deps);", ['f|mint:originOf']],
  'a step that is no literal': ["import { scheduledOrigin } from '../core/origin.js';\nimport type { ScheduledStepId } from '../core/origin.js';\nexport const f = (s: ScheduledStepId) => scheduledOrigin(s);", ['f|mint:scheduled:<non-literal>']],
  'a cast to ApiDeps': ["import type { ApiDeps } from './registry.js';\nexport const f = (d: Omit<ApiDeps, 'origin'>) => ({ ...d }) as ApiDeps;", ['f|cast:ApiDeps']],
  'a cast to ApiDeps under an alias': ["import type { ApiDeps as D } from './registry.js';\ntype Mine = D & { extra?: true };\nexport const f = (d: object) => d as unknown as Mine;", ['f|cast:Mine']],
  'an angle-bracket cast to ApiDeps': ["import type { ApiDeps } from './registry.js';\nexport const f = (d: Omit<ApiDeps, 'origin'>) => <ApiDeps>{ ...d };", ['f|cast:ApiDeps']],
  'a cast to never where deps are expected': ["import { getAction } from './registry.js';\nexport const f = (d: object) => getAction('post_entry')?.run(d as never, {});", ['f|cast:never as ApiDeps']],
  'a cast to DispatchOrigin': ["import type { DispatchOrigin as Where } from '../core/origin.js';\nexport const f = (raw: object) => raw as Where;", ['f|cast:Where']],
  'a literal written where an origin is expected': ["import type { DispatchOrigin } from '../core/origin.js';\nexport const f = (): DispatchOrigin => ({ ['kind']: 'seat', actor: 'studio', via: 'rest' });", ['f|forge:<non-literal>']],
  'a literal shaped like an origin': ["export const f = () => ({ kind: 'seat', actor: 'studio', via: 'rest' });", ['f|forge:seat']],
  // Critic K6B-R4-M1: the spelling the compiler asks for, and each other way to write the kind.
  'a forged const, the kind under as const': ["export const f = () => { const seat = { kind: 'seat' as const, actor: 'studio', via: 'rest' as const }; return seat; };", ['f|forge:seat']],
  'a forged const, the kind cast': ["export const f = () => { const step = { kind: 'scheduled' as 'scheduled', step: 'dauerbuchungen' as const }; return step; };", ['f|forge:scheduled']],
  'a forged const, the kind in parentheses': ["export const f = () => { const rule = { kind: (('rule') as const), ruleId: 'a', firing: 'event' as const }; return rule; };", ['f|forge:rule']],
  'a forged const, the kind under satisfies': ["export const f = () => { const p = { kind: <const>'plugin' satisfies string, pluginId: 'p' }; return p; };", ['f|forge:plugin']],
  'an origin module required with no extension': ["import { createRequire } from 'node:module';\nexport const f = () => createRequire(import.meta.url)('../core/origin').seatOrigin('studio', 'rest');", ['f|specifier:../core/origin']],
  'an origin assigned onto deps': ["import type { ApiDeps } from './registry.js';\nexport const f = (a: ApiDeps, b: ApiDeps) => { a.origin = b.origin; };", ['f|carry:b.origin']],
  'an origin carried into deps': ["import type { ApiDeps } from './registry.js';\nexport const f = (a: ApiDeps, b: ApiDeps): ApiDeps => ({ ...a, origin: b.origin });", ['f|carry:b.origin']],
  'a Vorschlag filed through a renamed filer': [
    "import { enqueueDraftedAction as put } from '../core/agent/index.js';\nimport type { WorkspaceContext } from '../core/context.js';\nexport const f = (ctx: WorkspaceContext) => put(ctx, { actionTool: 'post_entry', payload: {}, dialCapability: null, idempotencyKey: 'k' });",
    ['f|file:post_entry'],
  ],
};

test('self-test: every shape a mint, a cast or a filing can hide in adds its row, and the census reds on it', () => {
  const pathOf = (name) => `src/api/zz-probe-${name.toLowerCase().replace(/[^a-z]+/g, '-')}.ts`;
  const overlay = Object.fromEntries(Object.entries(SHAPES).map(([name, [text]]) => [pathOf(name), `${text}\n`]));
  assert.equal(Object.keys(overlay).length, Object.keys(SHAPES).length, 'premise: one file per shape');
  overlay['bin/zz-probe.mjs'] = "const { seatOrigin } = await import(new URL('../dist/core/origin.js', import.meta.url));\nseatOrigin('studio', 'cli');\n";
  const rows = originCensus(overlay);
  const problems = problemsOf(rows);
  for (const [name, [, expected]] of Object.entries(SHAPES)) {
    const file = pathOf(name);
    const found = rows.filter((r) => r.key.startsWith(`${file}|`)).map((r) => r.key.slice(file.length + 1));
    assert.deepEqual(found, [...expected].sort(), name);
    for (const what of expected) assert.ok(problems.includes(`new row: ${file}|${what} (1)`), `${name}: the census reds`);
  }
  assert.ok(problems.includes('new row: bin/zz-probe.mjs|(module)|specifier:../dist/core/origin.js (1)'));
  assert.ok(problems.includes('new row: bin/zz-probe.mjs|(module)|value:seatOrigin (2)'), 'bin/ is read by name');
  // A mint added to a file that already has a reviewed one changes its count.
  const context = readFileSync(fileURLToPath(new URL('../../src/core/context.ts', import.meta.url)), 'utf8');
  const twice = context.replace('origin: o.origin ?? hostOrigin(),', 'origin: o.origin ?? (hostOrigin(), hostOrigin()),');
  assert.notEqual(twice, context, 'premise: the anchor stands');
  assert.ok(problemsOf(originCensus({ 'src/core/context.ts': twice })).includes('changed count: src/core/context.ts|makeContext|mint:host 1 -> 2'));
});
