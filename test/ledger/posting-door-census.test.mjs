/**
 * THE CALLER CENSUS AT CALL-SITE GRAIN (G24 US-G24.46, slice K6b; K9-4, K6b-3; round 5 K6b-R5-1, K6b-R5-2; ruling R33).
 *
 * The generator (`posting-door-census.mjs`) reads `src/` through the TypeScript checker and yields the posting
 * primitives, the wrappers, every call of either outside the primitive files and the door's hand-over (file, declaration,
 * callee, count), every value use of either, every call of the door, and the registered verbs that reach a declaration. This
 * suite compares them with the reviewed allowlist `posting-door-census.allow.json`:
 *  1. the rows equal the allowlist exactly: a new call (an eighth postEntry in bankBooking.ts), a new declaration in an
 *     allowlisted file, a new caller of a wrapper anywhere in src/, a stale row and a changed count each red here, and
 *     a new or changed entry needs a non-author review of the allowlist diff;
 *  2. every entry carries `lines: 'caller' | 'event' | 'mirror' | 'computed'` and a reason true whoever calls;
 *     `rollsBack` is generated (every path to a primitive passes a `{ dryRun: true }` call), never declared;
 *  3. a `caller` entry that can post names the registered verbs whose handler reaches it (generated, walked upward,
 *     never through a dry run nor past a row whose own entry takes no caller-named lines), and each of those verbs has
 *     a row in ORIGIN_RULES, so a verb that takes caller-named lines without the origin gate reds here;
 *  4. no primitive and no wrapper is used as a value anywhere in src/ (the door's hand-over calls them);
 *  5. every door call names a declared event as a string literal, through the door function its declaration names,
 *     from a declaration its event names; every declaration of POSTING_EVENTS posts it;
 *  5b. every dry run the census cannot prove rolls back (no always-throwing transaction around it) is on the reviewed
 *     list with a runtime proof that nothing it books survives (critic K6B-L7);
 *  6. no gated verb's definition has its `.run` or `.runAsync` read on the const that holds it (only `gateOrigins`
 *     reads a gated def's unwrapped run);
 *  7. a synthetic self-test: the same generator over src/ plus four probe declarations finds a call through the barrel,
 *     a renamed import, a value use and a non-literal event, so the census cannot go blind on any of them; two more
 *     (critic K6B-M1, K6B-M2) find a primitive reached through a module object (a literal element access, an
 *     `import()`, a `.then`, and a module object passed on as a value) and a second way out of `door.ts` past
 *     `handOver`, and `door.ts` exports nothing beyond its six members.
 *
 * What this census is not (ruling, see the K6b report): the NUMBER census (a reference to ROLE_ACCOUNT_NUMBER as a
 * whole, Object.values over it, a control number quoted in a string or an SQL fragment) is K6r's, by the spec's own
 * slice table (US-G24.45, entry conditions K6b-R4-2 parts 1 and 2), not K6b's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ACTIONS } from '../../dist/api/registry.js';
import { ORIGIN_RULES } from '../../dist/api/origin.js';
import { POSTING_EVENTS } from '../../dist/core/ledger/postingRules/door.js';
import { postingDoorCensus } from './posting-door-census.mjs';

const ALLOW = JSON.parse(readFileSync(fileURLToPath(new URL('./posting-door-census.allow.json', import.meta.url)), 'utf8'));
const VERBS = ACTIONS.map((a) => a.name);
const census = postingDoorCensus(VERBS);
const KINDS = new Set(['caller', 'event', 'mirror', 'computed']);
const declOfRow = (key) => key.split('|').slice(0, 2).join('|');

/** A declaration whose every allowlist entry takes no caller-named lines: the verb walk does not pass it. */
const nonCallerSites = (() => {
  const byDecl = new Map();
  for (const e of ALLOW.rows) {
    const d = declOfRow(e.key);
    byDecl.set(d, (byDecl.get(d) ?? true) && e.lines !== 'caller');
  }
  return byDecl;
})();
const stopAt = (key) => nonCallerSites.get(key) === true;

test('the primitives and the wrappers are the generated sets the allowlist records', () => {
  assert.deepEqual(census.primitives, ALLOW.primitives, 'a new primitive in ledger/postEntry.ts or ledger/innerPosting.ts joins by itself; record it');
  assert.deepEqual(census.wrappers, ALLOW.wrappers, 'a new wrapper over a primitive joins by itself; record it');
  for (const p of ['src/core/ledger/postEntry.ts|postEntry', 'src/core/ledger/postEntry.ts|postEntryInternal', 'src/core/ledger/innerPosting.ts|postEntryInternalChecked']) {
    assert.ok(census.primitives.includes(p), `${p} is a primitive`);
  }
});

test('every call of a primitive or a wrapper outside the door is on the reviewed allowlist, with its count', () => {
  const now = new Map(census.rows.map((r) => [r.key, r.count]));
  const allowed = new Map(ALLOW.rows.map((r) => [r.key, r.count]));
  const problems = [];
  for (const [key, count] of now) {
    if (!allowed.has(key)) problems.push(`new row: ${key} (${count}): move the poster onto its door twin, or list it with a reason true whoever calls`);
    else if (allowed.get(key) !== count) problems.push(`changed count: ${key} ${allowed.get(key)} -> ${count}`);
  }
  for (const key of allowed.keys()) if (!now.has(key)) problems.push(`stale row: ${key}`);
  assert.deepEqual(problems, []);
});

test('every entry carries its line kind and a reason true whoever calls; rollsBack is generated, never declared', () => {
  const rollsBack = new Map(census.rows.map((r) => [r.key, r.rollsBack]));
  for (const e of ALLOW.rows) {
    assert.ok(KINDS.has(e.lines), `${e.key}: lines is one of caller, event, mirror, computed`);
    assert.ok(typeof e.reason === 'string' && e.reason.length > 40, `${e.key} has a reason`);
    assert.doesNotMatch(e.reason, /\bonly (?:called|reached|used) (?:from|by)\b/i, `${e.key}: a reason must be true whoever calls`);
    if (rollsBack.has(e.key)) assert.equal(e.rollsBack === true, rollsBack.get(e.key), `${e.key}: rollsBack is what the generator finds`);
  }
});

test('a caller entry names the verbs that reach it, and every one of them is gated by origin', () => {
  const problems = [];
  for (const e of ALLOW.rows) {
    if (e.lines !== 'caller' || e.rollsBack === true) {
      assert.equal(e.verbs, undefined, `${e.key}: only a caller entry that can post names its verbs`);
      continue;
    }
    const verbs = census.verbsReaching(declOfRow(e.key), stopAt);
    if (JSON.stringify(verbs) !== JSON.stringify(e.verbs)) problems.push(`${e.key}: reached by ${JSON.stringify(verbs)}, the allowlist says ${JSON.stringify(e.verbs)}`);
    if (verbs.length === 0) problems.push(`${e.key}: a caller entry no registered verb reaches`);
    for (const v of verbs) if (ORIGIN_RULES[v] === undefined) problems.push(`${e.key}: ${v} takes caller-named lines and has no row in ORIGIN_RULES`);
  }
  assert.deepEqual(problems, []);
});

test('no primitive and no wrapper is used as a value anywhere in src/', () => {
  const computed = (v) => v.endsWith('|value:import:<non-literal>');
  assert.deepEqual(census.values.filter((v) => !computed(v)), [], 'a primitive or a wrapper assigned, passed or put in an object is a way past the census');
});

test('every import() of a computed specifier is reviewed, and names no file of the engine (critic K6B-R2-L1)', () => {
  const S = '|value:import:<non-literal>';
  const reviewed = (ALLOW.computedImports ?? []).map((e) => e.key).sort();
  assert.deepEqual(census.values.filter((v) => v.endsWith(S)), reviewed, 'a computed import() can reach a poster unseen: name the module literally, or review it here');
  for (const e of ALLOW.computedImports ?? []) {
    assert.ok(typeof e.reason === 'string' && e.reason.length > 40, `${e.key} has a reason`);
    assert.ok(!e.key.startsWith('src/core/'), `${e.key}: the engine names its own modules literally`);
  }
});

test('every door call names a declared event literally, through its declared twin, from a declaration the event names', () => {
  const problems = [];
  const posted = new Set();
  for (const { key } of census.doorCalls) {
    const [file, decl, fn, event] = key.split('|');
    const d = POSTING_EVENTS[event];
    if (d === undefined) {
      problems.push(`${key}: ${event === '<non-literal>' ? 'the event is not a string literal' : 'an event POSTING_EVENTS lacks'}`);
      continue;
    }
    if (d.door !== fn) problems.push(`${key}: ${event} is declared through ${d.door}`);
    const at = `${file.replace(/^src\/core\//, '')}#${decl}`;
    if (!d.declarations.includes(at)) problems.push(`${key}: ${at} is not a declaration ${event} names`);
    posted.add(`${event}|${at}`);
  }
  for (const [event, d] of Object.entries(POSTING_EVENTS)) {
    for (const at of d.declarations) if (!posted.has(`${event}|${at}`)) problems.push(`${event}: ${at} is declared but posts no door call`);
  }
  assert.deepEqual(problems, []);
});

test("no gated verb's definition has its run read outside gateOrigins", () => {
  // `gateOrigins` wraps run and runAsync of the def in place when the registry builds ACTIONS; a read of a gated def's
  // `.run` on the const that holds it (postEntryAction) is the one way to keep the unwrapped run past the gate.
  const gated = census.runReads.filter((r) => ORIGIN_RULES[r.split('|')[2]] !== undefined);
  assert.deepEqual(gated, []);
});

test('self-test: the census finds a call through the barrel, a renamed import, a value use and a non-literal event', () => {
  const probe = postingDoorCensus(VERBS, {
    'src/core/zz-census-probe/barrel.ts': [
      "import { postEntry } from '../ledger/index.js';",
      "import { postEntry as renamed } from '../ledger/postEntry.js';",
      "import { postEvent } from '../ledger/postingRules/door.js';",
      "import type { WorkspaceContext } from '../context.js';",
      'export function probeBarrel(ctx: WorkspaceContext): unknown { return postEntry(ctx, {} as never); }',
      'export function probeRenamed(ctx: WorkspaceContext): unknown { return renamed(ctx, {} as never); }',
      'export const probeAlias = { post: postEntry };',
      "export function probeEvent(ctx: WorkspaceContext, e: string): unknown { return postEvent(ctx, e as never, {} as never); }",
      "function makeDef(name: string, annotation: string, run: () => number) { return { name, annotation, run }; }",
      "const probeDef = makeDef('post_entry', 'write', () => 1);",
      'export const probeLeak = probeDef.run;',
    ].join('\n'),
  });
  const keys = probe.rows.map((r) => r.key);
  assert.ok(keys.includes('src/core/zz-census-probe/barrel.ts|probeBarrel|postEntry'), 'a call through the barrel is a call of postEntry');
  assert.ok(keys.includes('src/core/zz-census-probe/barrel.ts|probeRenamed|postEntry'), 'a renamed import is the same callee');
  assert.ok(probe.values.includes('src/core/zz-census-probe/barrel.ts|probeAlias|value:postEntry'), 'a primitive put in an object is a value use');
  assert.ok(probe.runReads.includes('src/core/zz-census-probe/barrel.ts|probeLeak|post_entry'), "a read of a gated def's run is seen");
  assert.ok(probe.doorCalls.some((r) => r.key === 'src/core/zz-census-probe/barrel.ts|probeEvent|postEvent|<non-literal>'), 'a non-literal event is seen');
});

test('self-test (critic K6B-M1): a module object reaches no primitive past the census', () => {
  const F = 'src/core/zz-census-probe/modules.ts';
  const probe = postingDoorCensus(VERBS, {
    [F]: [
      "import * as L from '../ledger/postEntry.js';",
      "import * as B from '../ledger/index.js';",
      "import type { WorkspaceContext } from '../context.js';",
      "export function viaElement(ctx: WorkspaceContext): unknown { return L['postEntry'](ctx, {} as never); }",
      "export function viaBarrelElement(ctx: WorkspaceContext): unknown { return B[`postEntry`](ctx, {} as never); }",
      "export async function viaDynamic(ctx: WorkspaceContext): Promise<unknown> { const m = await import('../ledger/postEntry.js'); return m['postEntry'](ctx, {} as never); }",
      "export async function viaInline(ctx: WorkspaceContext): Promise<unknown> { return (await import('../ledger/postEntry.js'))['postEntry'](ctx, {} as never); }",
      "export function viaThen(ctx: WorkspaceContext): Promise<unknown> { return import('../ledger/postEntry.js').then((m) => m.postEntry(ctx, {} as never)); }",
      "export function viaKey(ctx: WorkspaceContext, k: string): unknown { return (L as Record<string, (c: WorkspaceContext, i: never) => unknown>)[k]!(ctx, {} as never); }",
      'function hand(o: unknown): unknown { return o; }',
      'export function viaArgument(): unknown { return hand(L); }',
      'export function viaSpread(): unknown { return { ...L }; }',
      "export function readsOnly(): unknown { const { postEntry: p } = L; return p; }",
      // Critic K6B-R4-M2: the plain destructured form, off each kind of module object.
      "export function takenOffNamespace(ctx: WorkspaceContext): unknown { const { postEntry } = L; return postEntry(ctx, {} as never); }",
      "export async function takenOffImport(ctx: WorkspaceContext): Promise<unknown> { const { postEntry } = await import('../ledger/postEntry.js'); return postEntry(ctx, {} as never); }",
      "export function takenOffBarrel(ctx: WorkspaceContext): unknown { const { postEntry } = B; return postEntry(ctx, {} as never); }",
      "export async function takenOffBarrelImport(ctx: WorkspaceContext): Promise<unknown> { const { postEntry } = await import('../ledger/index.js'); return postEntry(ctx, {} as never); }",
      "export function takenInThen(ctx: WorkspaceContext): Promise<unknown> { return import('../ledger/postEntry.js').then(({ postEntry }) => postEntry(ctx, {} as never)); }",
      "export function takenWithDefault(ctx: WorkspaceContext): unknown { const { postEntry = null } = L; return postEntry; }",
      "export function takenByStringKey(ctx: WorkspaceContext): unknown { const { 'postEntry': p } = L; return p(ctx, {} as never); }",
      "export function takenByLiteralKey(ctx: WorkspaceContext): unknown { const { ['postEntry']: p } = L; return p(ctx, {} as never); }",
    ].join('\n'),
  });
  const keys = probe.rows.map((r) => r.key);
  for (const d of ['viaElement', 'viaBarrelElement', 'viaDynamic', 'viaInline', 'viaThen']) {
    assert.ok(keys.includes(`${F}|${d}|postEntry`), `${d}: the call through a module object is a call of postEntry (${JSON.stringify(keys.filter((k) => k.startsWith(F)))})`);
  }
  for (const d of ['viaKey', 'viaArgument', 'viaSpread']) {
    assert.ok(probe.values.includes(`${F}|${d}|value:module:src/core/ledger/postEntry.ts`), `${d}: a module object of a primitive file used past a property read is a value row (${JSON.stringify(probe.values)})`);
  }
  for (const d of ['readsOnly', 'takenOffNamespace', 'takenOffImport', 'takenOffBarrel', 'takenOffBarrelImport', 'takenInThen', 'takenWithDefault', 'takenByStringKey', 'takenByLiteralKey']) {
    assert.ok(probe.values.includes(`${F}|${d}|value:postEntry`), `${d}: a destructured primitive is a value use`);
  }
});

test('self-test (critic K6B-M2): only the hand-over of door.ts is exempt; a second way out of the door and its callers are rows', () => {
  const DOOR = 'src/core/ledger/postingRules/door.ts';
  const F = 'src/core/zz-census-probe/aside.ts';
  const door = readFileSync(fileURLToPath(new URL(`../../${DOOR}`, import.meta.url)), 'utf8');
  const probe = postingDoorCensus(VERBS, {
    [DOOR]: `${door}\nexport function postAside(ctx: WorkspaceContext, input: PostEntryInput): Result<PostEntryOk> {\n  return postEntry(ctx, input);\n}\nexport function eventAside(ctx: WorkspaceContext, input: PostEntryInput): Result<PostEntryOk> {\n  return postEvent(ctx, 'payment received', input);\n}\n`,
    [F]: ["import type { WorkspaceContext } from '../context.js';", "import { postAside } from '../ledger/postingRules/door.js';", 'export function aside(ctx: WorkspaceContext): unknown { return postAside(ctx, {} as never); }'].join('\n'),
  });
  const keys = probe.rows.map((r) => r.key);
  assert.ok(keys.includes(`${DOOR}|postAside|postEntry`), 'a primitive call in door.ts outside handOver is a row');
  assert.ok(probe.wrappers.includes(`${DOOR}|postAside`), 'and a wrapper');
  assert.ok(keys.includes(`${F}|aside|postAside`), 'and its callers are rows');
  assert.ok(probe.doorCalls.some((r) => r.key === `${DOOR}|eventAside|postEvent|payment received`), 'a door call from inside door.ts is a door call');
  assert.ok(!keys.some((k) => k.startsWith(`${DOOR}|handOver|`)), 'the hand-over itself stays exempt');
});

test('door.ts exports only the three twins, the list read, POSTING_EVENTS and the observer seam (critic K6B-M2)', async () => {
  const door = await import('../../dist/core/ledger/postingRules/door.js');
  assert.deepEqual(Object.keys(door).sort(), ['POSTING_EVENTS', 'observePostingDoorForTests', 'postEvent', 'postEventInternal', 'postEventInternalChecked', 'postingEventsList']);
});

test('self-test (critic K6B-L7): a dry run rolls back only inside a transaction that always throws, never by its flag alone', () => {
  const F = 'src/core/zz-census-probe/dry.ts';
  const probe = postingDoorCensus(VERBS, {
    [F]: [
      "import type { WorkspaceContext } from '../context.js';",
      "import { postEntry } from '../ledger/postEntry.js';",
      'class Done { constructor(readonly r: unknown) {} }',
      'function guarded<T>(f: () => T): T { return f(); }',
      // Rolled back: the flag, inside a tx whose callback has no return and ends in a throw.
      'export function rolled(ctx: WorkspaceContext): unknown { try { ctx.store.tx(() => { const r = guarded(() => postEntry(ctx, { dryRun: true })); throw new Done(r); }); } catch (e) { return e; } return null; }',
      // The flag alone: no transaction around it.
      'export function flagOnly(ctx: WorkspaceContext): unknown { return postEntry(ctx, { dryRun: true }); }',
      // A transaction that can commit: its callback returns before the throw.
      'export function commits(ctx: WorkspaceContext, x: boolean): unknown { return ctx.store.tx(() => { const r = postEntry(ctx, { dryRun: true }); if (x) return r; throw new Done(r); }); }',
      // A transaction whose callback ends in no throw.
      'export function noThrow(ctx: WorkspaceContext): unknown { return ctx.store.tx(() => { postEntry(ctx, { dryRun: true }); }); }',
    ].join('\n'),
  });
  const flagOnly = probe.dryByFlagOnly.filter((k) => k.startsWith(`${F}|`)).map((k) => k.split('|')[1]);
  assert.deepEqual(flagOnly.sort(), ['commits', 'flagOnly', 'noThrow'], 'only the always-throwing transaction proves a rollback by itself');
  assert.equal(probe.rows.find((r) => r.key === `${F}|rolled|postEntry`)?.rollsBack, true, 'the proven dry run rolls back');
});

test('every dry run trusted by its flag alone is reviewed and backed by a runtime proof (critic K6B-L7)', () => {
  const reviewed = (ALLOW.dryRunsByFlag ?? []).map((e) => e.key).sort();
  assert.deepEqual(census.dryByFlagOnly, reviewed, 'a new `{ dryRun: true }` call outside an always-throwing transaction needs a reviewed entry and a proof that nothing it books survives');
  for (const e of ALLOW.dryRunsByFlag ?? []) {
    assert.ok(typeof e.reason === 'string' && e.reason.length > 40, `${e.key} has a reason`);
    const text = readFileSync(fileURLToPath(new URL(`../../${e.proof.file}`, import.meta.url)), 'utf8');
    assert.ok(text.includes(`test('${e.proof.test}'`) || text.includes(`test("${e.proof.test}"`), `${e.key}: its proof test "${e.proof.test}" exists in ${e.proof.file}`);
  }
});
