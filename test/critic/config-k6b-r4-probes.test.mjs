// @ts-nocheck
/**
 * CRITIC PROBES, K6b round 4 (narrow: the fixes of round 3, `ad6a88afc...e8c85febd`). Author of none of it.
 * Synthetic by construction. An open finding is a `todo` naming it; the fix turns it green.
 * Fixed since (R74 to R77): every `todo` is a plain test now; L1 is split into what the brand closes and what is open by name.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { hostOrigin, isRetiredOrigin, ruleOrigin, scheduledOrigin, seatOrigin, withOrigin } from '../../dist/core/origin.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { setVorlageSchedule } from '../../dist/core/ledger/vorlageSchedule.js';
import { fixedClock } from '../../dist/core/clock.js';
import { AT, mintWorkspace } from '../api/support.mjs';
import { assertClaimInvariantHolds, world, must } from '../banking/bank-inbox-support.mjs';
import { call, defineRule, postTemplate, retireSeededChecklistRules } from '../automation/support.mjs';
import { originCensus } from '../ledger/origin-mint-census.mjs';
import { postingDoorCensus } from '../ledger/posting-door-census.mjs';

afterEach(assertClaimInvariantHolds);

// --- 1. The retry --------------------------------------------------------------------------------------------------

let ids = 0;
/** One book in a file, opened by two connections (two processes), with one stuck firing of a `post_entry` rule. */
function twoProcesses(t, { author = 'studio' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-k6b-r4-'));
  t.after(() => { a.store.close(); b.store.close(); rmSync(dir, { recursive: true, force: true }); });
  const open = () => ({ store: new SqliteStore({ location: join(dir, 'book.sqlite'), clock: fixedClock(AT) }), clock: fixedClock(AT), ids: { next: (p) => `${p}_${++ids}` }, actor: 'studio', embedder: true });
  const a = open();
  const { workspaceId, accId } = mintWorkspace(a, 'Automat GmbH', 'r4-ws');
  retireSeededChecklistRules(a, workspaceId);
  const ruleId = defineRule({ ...a, actor: author }, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'r4-rule');
  const input = { ...postTemplate(accId), workspaceId, idempotencyKey: `auto:${ruleId}:stuck` };
  a.store.db.prepare("INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, needs_json) VALUES ('arun_1', ?, ?, 'schedule.daily', 'ref', 'running', 'post_entry', ?, ?, ?, json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))").run(workspaceId, ruleId, JSON.stringify(input), author, AT);
  const b = open();
  const entries = () => a.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE status = 'posted'").get().n;
  const run = () => ({ ...a.store.db.prepare("SELECT status, error_code AS code FROM automation_run WHERE id = 'arun_1'").get() });
  const retry = (deps, key) => call(deps, 'retry_automation_run', { workspaceId, runId: 'arun_1', ...(key ? { idempotencyKey: key } : {}) });
  return { a, b, workspaceId, accId, ruleId, input, entries, run, retry };
}

/** Run `act` on `deps` with `other` fired once, before the `n`th moment at which `deps` holds no transaction. */
function interleave(deps, n, act, other) {
  let seen = 0;
  let fired = false;
  const at = () => {
    if (fired || deps.store.db.inTransaction || seen++ !== n) return;
    fired = true;
    other();
  };
  const tx = deps.store.tx.bind(deps.store);
  const known = deps.store.assertGenerationKnown.bind(deps.store);
  deps.store.tx = (fn) => { at(); return tx(fn); };
  deps.store.assertGenerationKnown = () => { at(); return known(); };
  try {
    return { answer: act(), fired };
  } finally {
    delete deps.store.tx;
    delete deps.store.assertGenerationKnown;
  }
}

test('K6B-R4-P1 two processes retry one stuck run at every interleaving: one posting, and the run row says ok', (t) => {
  const answers = [];
  for (const [ka, kb] of [[null, null], ['k-a', 'k-b'], ['k-a', null], [null, 'k-b']]) {
    let reached = 0;
    for (let n = 0; n < 40; n += 1) {
      const w = twoProcesses(t);
      let second;
      const { answer, fired } = interleave(w.a, n, () => w.retry(w.a, ka), () => { second = w.retry(w.b, kb); });
      if (!fired) break;
      reached += 1;
      assert.equal(w.entries(), 1, `${ka}/${kb} at ${n}`);
      assert.deepEqual(w.run(), { status: 'ok', code: null }, `${ka}/${kb} at ${n}`);
      assert.equal(second.status, 'ok');
      answers.push(`${ka ? 'key' : 'none'} at ${n}: ${answer.ok ? `${answer.status}/${answer.errorCode}` : answer.error}`);
    }
    assert.ok(reached >= 1, 'premise: an interleaving was reached');
  }
  t.diagnostic(answers.join('; '));
});

test('K6B-R4-L2 the loser of two retries never answers "failed" for the run the winner booked', (t) => {
  for (let n = 0; n < 40; n += 1) {
    const w = twoProcesses(t);
    const { answer, fired } = interleave(w.a, n, () => w.retry(w.a), () => w.retry(w.b));
    if (!fired) break;
    if (answer.ok) assert.deepEqual([answer.status, answer.errorCode], ['ok', null], `at ${n}: the row says ${JSON.stringify(w.run())}`);
  }
});

test('K6B-R4-P2 a crash after the commit, then a rule deleted, an account archived or the period locked: still one posting', (t) => {
  const CHANGES = {
    none: () => undefined,
    'the rule row gone': (w) => { w.a.store.db.pragma('foreign_keys = OFF'); w.a.store.db.prepare('DELETE FROM automation_rule WHERE id = ?').run(w.ruleId); },
    'the account archived': (w) => w.a.store.db.prepare('UPDATE account SET archived = 1 WHERE id = ?').run(w.accId('6500')),
    'the period locked': (w) => assert.equal(call(w.a, 'lock_period', { workspaceId: w.workspaceId, period: '2026-03', kind: 'hard', idempotencyKey: 'lock' }).ok, true),
  };
  const seen = {};
  for (const [name, change] of Object.entries(CHANGES)) {
    for (const committed of [false, true]) {
      const w = twoProcesses(t);
      if (committed) assert.equal(getAction('post_entry').run({ ...w.a, replay: true, origin: seatOrigin('studio', 'embedder') }, w.input).ok, true);
      change(w);
      const r = w.retry(w.a);
      seen[`${name}, ${committed ? 'committed' : 'lost'}`] = `${r.status}/${r.errorCode}/${w.entries()}`;
      assert.notEqual(r.errorCode, 'origin_not_admitted', name);
      assert.ok(w.entries() === 1 || (!committed && r.status === 'failed' && w.entries() === 0), `${name} ${committed}: ${JSON.stringify(r)}`);
      w.retry(w.b);
      assert.ok(w.entries() <= 1);
    }
  }
  t.diagnostic(JSON.stringify(seen));
});

test('K6B-R4-P3 a run an agent-made rule filed: the retry posts its stored input once and nothing else', (t) => {
  const w = twoProcesses(t, { author: 'agent' });
  const seat = getAction('post_entry').run({ ...w.a, actor: 'agent', origin: hostOrigin() }, w.input);
  assert.equal(seat.error, 'origin_not_admitted');
  const other = withOrigin(ruleOrigin(w.ruleId, 'retry', 'arun_1'), (origin) => getAction('post_entry').run({ ...w.a, actor: 'studio', origin }, w.input));
  assert.equal(other.reason, 'input_not_bound', 'a person never runs under the agent rule');
  assert.equal(w.retry(w.a).status, 'ok');
  assert.equal(w.a.store.db.prepare("SELECT created_by AS p FROM journal_entry WHERE status = 'posted'").get().p, 'agent');
  assert.equal(w.retry(w.b).error, 'run_not_stuck');
  assert.equal(w.entries(), 1);
});

test('K6B-R4-P4 a client cannot name a run: `origin` and `runId` in the body of post_entry move nothing off the caller seat', (t) => {
  const w = twoProcesses(t);
  const origin = { kind: 'rule', ruleId: w.ruleId, firing: 'retry', runId: 'arun_1' };
  const r = getAction('post_entry').run({ ...w.a, origin: hostOrigin() }, { ...w.input, origin, runId: 'arun_1' });
  assert.equal(r.error, 'origin_not_admitted');
  assert.equal(r.kind, 'host');
  assert.equal(w.entries(), 0);
});

// --- 2. Midnight ---------------------------------------------------------------------------------------------------

const STEPS = { runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false, autobook: false, settlementPull: false };
const tick = (t) => createScheduler({ ...t.deps, actor: 'agent', origin: hostOrigin() }, { ...STEPS, listWorkspaceIds: () => [t.workspaceId] }).autopilotTickOnce(t.workspaceId);
function rent({ mode = 'post', every = 'month', anchorDay, start }) {
  const t = world();
  const leg = (number, side, amount) => ({ accountId: t.acc(number), taxCode: null, side, amount });
  const vorlage = must(setBankStandard(t.ctx, { scope: 'manual', label: 'Miete', legs: [leg('6000', 'debit', { kind: 'ask', label: 'Miete' }), leg('2800', 'credit', { kind: 'rest' })], idempotencyKey: 'v' })).standard.id;
  must(setVorlageSchedule(t.ctx, { vorlageId: vorlage, every, anchorDay, start, mode, asks: { 0: 250000 }, idempotencyKey: 's' }));
  return {
    t,
    vorlage,
    runs: () => t.store.db.prepare('SELECT period AS p, outcome AS o, due_date AS d FROM vorlage_schedule_run WHERE workspace_id = ? ORDER BY due_date').all(t.workspaceId).map((r) => [r.d, r.o]),
    dates: () => t.store.db.prepare("SELECT date AS d FROM journal_entry WHERE workspace_id = ? AND status = 'posted' ORDER BY date").all(t.workspaceId).map((r) => r.d),
  };
}

/**
 * Check the claims of a rent's book as `afterEach` does, close it and let the event loop turn: hundreds of open books and
 * SQLite's memory for their statements stood at some 7 GB by the end of one test.
 */
async function done(p) {
  assertClaimInvariantHolds();
  p.t.store.close();
  await turn();
}

/** Swiss midnights as UTC: the instant the new day starts. */
const MIDNIGHTS = {
  'into the DST day of March (winter offset)': { eve: '2026-03-28', day: '2026-03-29', at: '2026-03-28T23:00:00.000Z' },
  'out of the DST day of March (summer offset)': { eve: '2026-03-29', day: '2026-03-30', at: '2026-03-29T22:00:00.000Z' },
  'into the DST day of October (summer offset)': { eve: '2026-10-24', day: '2026-10-25', at: '2026-10-24T22:00:00.000Z' },
  'out of the DST day of October (winter offset)': { eve: '2026-10-25', day: '2026-10-26', at: '2026-10-25T23:00:00.000Z' },
  'the year end': { eve: '2026-12-31', day: '2027-01-01', at: '2026-12-31T23:00:00.000Z' },
};

test('K6B-R4-P5 a rent due on the new or the old day posts exactly once across midnight, forwards, backwards, and over DST', async () => {
  let cases = 0;
  for (const [name, m] of Object.entries(MIDNIGHTS)) {
    const before = new Date(Date.parse(m.at) - 1).toISOString();
    for (const due of [m.eve, m.day]) {
      for (const every of ['month', 'quarter', 'year']) {
        for (const [first, then] of [[before, m.at], [m.at, before]]) {
          for (let n = 0; n <= 7; n += 1) {
            const p = rent({ every, anchorDay: Number(due.slice(8)), start: due });
            let reads = 0;
            p.t.clock.now = () => (reads++ < n ? first : then);
            tick(p.t);
            for (const d of p.dates()) assert.ok(d === due, `${name} ${every}: ${d}`);
            p.t.clock.now = () => before; // the clock set back
            tick(p.t);
            p.t.clock.now = () => m.at;
            tick(p.t);
            tick(p.t);
            assert.deepEqual([p.runs(), p.dates()], [[[due, 'posted']], [due]], `${name}, due ${due}, ${every}, from ${first} after reading ${n}`);
            cases += 1;
            await done(p);
          }
        }
      }
    }
  }
  assert.equal(cases, 5 * 2 * 3 * 2 * 8);
});

test('K6B-R4-P6 a clock set back by a month inside the step posts nothing twice and nothing of another day', async () => {
  for (let n = 0; n <= 10; n += 1) {
    const p = rent({ anchorDay: 1, start: '2026-03-01' });
    p.t.clock.now = () => '2026-03-01T09:00:00.000Z';
    tick(p.t);
    let reads = 0;
    p.t.clock.now = () => (reads++ < n ? '2026-04-01T09:00:00.000Z' : '2026-03-01T09:00:00.000Z');
    tick(p.t);
    tick(p.t);
    p.t.clock.now = () => '2026-04-01T09:00:00.000Z';
    tick(p.t);
    assert.deepEqual(p.dates(), ['2026-03-01', '2026-04-01'], `after reading ${n}`);
    await done(p);
  }
});

test("K6B-R4-P7 a stale step day opens no locked period: the poster's own lock check still answers", () => {
  const p = rent({ anchorDay: 1, start: '2026-03-01' });
  p.t.clock.now = () => '2026-03-31T21:59:59.999Z';
  const db = p.t.store.db;
  // The lock lands after the step's own check of the period and before the post, which only the poster can see.
  const def = getAction('post_entry');
  const run = def.run;
  let hit = 0;
  let locked;
  def.run = (deps, input) => { hit += 1; locked = must(call({ ...p.t.deps, actor: 'user_1' }, 'lock_period', { workspaceId: p.t.workspaceId, period: '2026-03', kind: 'hard', idempotencyKey: 'l' })); return run(deps, input); };
  try { tick(p.t); } finally { def.run = run; }
  assert.equal(hit, 1, 'premise: the step reached the poster');
  assert.equal(locked?.ok, true, 'premise: the lock landed');
  assert.equal(p.runs().length, 1, 'the refusal is recorded');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE status = 'posted'").get().n, 0);
});

test("K6B-R4-P9 an origin no step ever ran under is judged on the clock: May is due, and April and March are not (mutant R6)", () => {
  const p = rent({ anchorDay: 1, start: '2026-03-01' });
  const post = (date) =>
    withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
      getAction('post_entry').run(
        { ...p.t.deps, actor: 'user_1', origin },
        { workspaceId: p.t.workspaceId, date, source: 'manual', description: `Miete ${date.slice(5, 7)}.${date.slice(0, 4)}`, template: { standardId: p.vorlage, asks: { 0: 250000 } }, idempotencyKey: `schedule:${p.vorlage}:${date.slice(0, 7)}` },
      ),
    );
  p.t.clock.now = () => '2026-03-31T21:59:59.999Z';
  tick(p.t);
  p.t.clock.now = () => '2026-05-01T08:00:00.000Z';
  assert.deepEqual([post('2026-04-01').reason, post('2026-06-01').reason, post('2026-05-01').ok], ['not_a_due_post', 'not_a_due_post', true]);
  assert.deepEqual(p.dates(), ['2026-03-01', '2026-05-01']);
});

// --- 3. The mint census --------------------------------------------------------------------------------------------

const SCHEDULER = readFileSync(fileURLToPath(new URL('../../src/api/scheduler.ts', import.meta.url)), 'utf8');
const ANCHOR = '    if (opts.settlementPull !== false) {\n';
const text = (overlay) => originCensus(overlay).map((r) => `${r.count} ${r.key}`).join('\n');
/** The census of the tree as it stands, taken once: it reads the whole of `src/`. */
let standing;
const asItStands = () => (standing ??= text());
/** `scheduler.ts` with one more step that posts under `mint`, exactly as round 3's probe adds it. */
const withStep = (mint) => {
  assert.equal(SCHEDULER.split(ANCHOR).length, 2, 'premise: the anchor stands');
  return SCHEDULER.replace(ANCHOR, `    { ${mint} registryWrite('post_entry', seat)('studio', { workspaceId }); }\n${ANCHOR}`);
};

for (const [name, mint] of [
  ['the constructors own idiom', "const seat = { kind: 'seat' as const, actor: 'studio', via: 'rest' as const };"],
  ['a cast literal type', "const seat = { kind: 'seat' as 'seat', actor: 'studio', via: 'rest' as 'rest' };"],
]) {
  test(`K6B-R4-M1 a seat forged as a literal in a const (${name}) reds the mint census`, () => {
    assert.ok(text({ 'src/api/scheduler.ts': withStep(mint) }) !== asItStands(), 'the census is the same with and without the forged seat');
  });
}
test('K6B-R4-M1 control: the same literal under a whole `as const` is seen', () => {
  assert.notEqual(text({ 'src/api/scheduler.ts': withStep("const seat = { kind: 'seat', actor: 'studio', via: 'rest' } as const;") }), asItStands());
});

test('K6B-R4-M1 the gate admits no origin that no constructor minted: a literal, a copy of a retired one', () => {
  const t = world();
  const input = { workspaceId: t.workspaceId, date: '2026-03-01', source: 'manual', description: 'Probe', lines: [{ account: t.acc('6500'), debit: 100 }, { account: t.acc('1000'), credit: 100 }] };
  const post = (origin, k) => getAction('post_entry').run({ ...t.deps, actor: 'user_1', origin }, { ...input, idempotencyKey: k }).ok;
  let kept;
  assert.equal(withOrigin(seatOrigin('user_1', 'rest'), (o) => { kept = o; return post(o, 'a'); }), true, 'premise: the live seat posts');
  assert.equal(isRetiredOrigin(kept) && !post(kept, 'b'), true, 'premise: the retired one does not');
  assert.deepEqual([post(structuredClone(kept), 'c'), post({ ...kept }, 'd'), post({ kind: 'seat', actor: 'user_1', via: 'rest' }, 'e')], [false, false, false]);
});

const SEEN = {
  'a namespace destructured with a rest': "import * as O from '../core/origin.js';\nconst { hostOrigin, ...rest } = O;\nexport const f = () => rest.seatOrigin('a', 'rest');",
  'import().then': "export const f = () => import('../core/origin.js').then((m) => m.seatOrigin('a', 'rest'));",
  'a default export': "import { seatOrigin } from '../core/origin.js';\nexport default seatOrigin;",
  'a bound mint': "import { seatOrigin } from '../core/origin.js';\nexport const f = seatOrigin.bind(null, 'a', 'rest');",
  'Reflect.apply': "import { seatOrigin } from '../core/origin.js';\nexport const f = () => Reflect.apply(seatOrigin, null, ['a', 'rest']);",
  'a comma callee': "import { seatOrigin } from '../core/origin.js';\nexport const f = () => (0, seatOrigin)('a', 'rest');",
  'a cast through unknown': "import type { DispatchOrigin } from '../core/origin.js';\nexport const f = (x: { a: 1 }) => x as unknown as DispatchOrigin;",
  'satisfies': "import type { DispatchOrigin } from '../core/origin.js';\nexport const f = () => ({ kind: 'plugin', pluginId: 'p' }) satisfies DispatchOrigin;",
  'import equals': "import O = require('../core/origin.js');\nexport const f = () => O.seatOrigin('a', 'rest');",
  'a static member': "import { hostOrigin } from '../core/origin.js';\nexport class A { static mk = hostOrigin; }",
};
test('K6B-R4-P8 ten more shapes of my own that the mint census does see', () => {
  const path = (i) => `src/api/zz-r4-${i}.ts`;
  const rows = originCensus(Object.fromEntries(Object.values(SEEN).map((s, i) => [path(i), `${s}\n`])));
  Object.keys(SEEN).forEach((name, i) => assert.ok(rows.some((r) => r.key.startsWith(`${path(i)}|`)), name));
});

const LOOSE = {
  'a value of type any': "import type { DispatchOrigin } from '../core/origin.js';\ndeclare function port(o: DispatchOrigin): void;\nexport const f = (raw: string) => port(JSON.parse(raw));",
  'a clone of an origin': "import type { DispatchOrigin } from '../core/origin.js';\ndeclare function port(o: DispatchOrigin): void;\nexport const f = (o: DispatchOrigin) => port(structuredClone(o));",
  'a require with no extension': "import { createRequire } from 'node:module';\nexport const f = () => createRequire(import.meta.url)('../core/origin').seatOrigin('a', 'rest');",
  'an import() of a computed path': "export const f = async (p: string) => (await import(p)).seatOrigin('a', 'rest');",
  'deps held in an any': "import type { ApiDeps } from './registry.js';\ndeclare function run(d: ApiDeps): void;\nexport const f = (raw: string) => run(JSON.parse(raw));",
  'a suppressed compiler error': "import type { ApiDeps } from './registry.js';\ndeclare function run(d: ApiDeps): void;\nexport const f = (d: Omit<ApiDeps, 'origin'>) => {\n  // @ts-expect-error left out\n  run({ ...d });\n};",
};
// Closed by the brand (R74): these three carry an origin nobody minted, so whatever the census misses, nothing posts.
const CLOSED_BY_THE_BRAND = ['a value of type any', 'a clone of an origin', 'deps held in an any'];
// OPEN BY NAME (R77): the census cannot see these two. Neither forges anything (each ends at a constructor: the caller's
// own, or `originOf`'s embedder seat for deps that name none), the gate still binds the seat to its actor, and the tree
// holds none, which the last assertions keep true: a file that adds one reds here and is read by a person.
const OPEN = ['an import() of a computed path', 'a suppressed compiler error'];
test('K6B-R4-L1 an origin that arrives untyped (any, a clone, deps in an any) posts nothing', () => {
  const t = world();
  const input = { workspaceId: t.workspaceId, date: '2026-03-01', source: 'manual', description: 'Probe', lines: [{ account: t.acc('6500'), debit: 100 }, { account: t.acc('1000'), credit: 100 }] };
  const live = seatOrigin('user_1', 'rest');
  const post = (deps, k) => getAction('post_entry').run(deps, { ...input, idempotencyKey: k });
  const deps = { ...t.deps, actor: 'user_1' };
  const arrived = [JSON.parse(JSON.stringify(live)), structuredClone(live), JSON.parse(JSON.stringify({ origin: live })).origin];
  assert.deepEqual(arrived.map((origin, i) => post({ ...deps, origin }, `k${i}`).reason), arrived.map(() => 'origin_not_minted'));
  assert.equal(post({ ...deps, origin: live }, 'live').ok, true, 'premise: the origin they were copied from posts');
});
test('K6B-R4-L1 what the mint census does not see is closed by the brand, or open by name and in no file of src/', () => {
  const path = (i) => `src/api/zz-r4l-${i}.ts`;
  const rows = originCensus(Object.fromEntries(Object.values(LOOSE).map((s, i) => [path(i), `${s}\n`])));
  const missed = Object.keys(LOOSE).filter((_, i) => !rows.some((r) => r.key.startsWith(`${path(i)}|`)));
  assert.deepEqual(missed.sort(), [...CLOSED_BY_THE_BRAND, ...OPEN].sort());
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const files = readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length > 300, 'premise: the tree is read');
  const found = files.flatMap((f) => {
    const code = readFileSync(join(src, f), 'utf8');
    const computed = [...code.matchAll(/^(?!\s*(?:\*|\/\/)).*?\bimport\((?!['"`)])([^)]*)/gm)].map((m) => `${f}: import(${m[1]})`);
    return [...computed, ...(/@ts-(?:expect-error|ignore|nocheck)/.test(code) ? [`${f}: a suppressed compiler error`] : [])];
  });
  // The three load a plugin's entry inside its jail, the owner's bank wire, and a worker's ports: none an origin module.
  assert.deepEqual(found.sort(), ['api/bank-sync-worker.ts: import(job.portsModule)', 'api/host-runtime.ts: import(specifier)', 'api/plugin-jail-bootstrap.ts: import(pathToFileURL(entryPath)']);
});

// --- 5. The caller census ------------------------------------------------------------------------------------------

const VERBS = ACTIONS.map((a) => a.name);
const TAKEN = {
  viaNamespace: 'const { postEntry } = L; return postEntry(ctx, {} as never);',
  viaImport: "const { postEntry } = await import('../ledger/postEntry.js'); return postEntry(ctx, {} as never);",
  viaBarrel: "const { postEntry } = await import('../ledger/index.js'); return postEntry(ctx, {} as never);",
  viaThen: "return import('../ledger/postEntry.js').then(({ postEntry }) => postEntry(ctx, {} as never));",
  viaRename: 'const { postEntry: p } = L; return p(ctx, {} as never);',
};
let taken;
const rowsOf = (d) => {
  const F = 'src/core/zz-r4/taken.ts';
  taken ??= postingDoorCensus(VERBS, {
    [F]: ["import * as L from '../ledger/postEntry.js';", "import type { WorkspaceContext } from '../context.js';", ...Object.entries(TAKEN).map(([n, body]) => `export async function ${n}(ctx: WorkspaceContext): Promise<unknown> { ${body} }`)].join('\n'),
  });
  return [...taken.rows.map((r) => r.key), ...taken.values].filter((k) => k.startsWith(`${F}|${d}|`));
};
test('K6B-R4-M2 control: a poster destructured under another name is a row', () => assert.equal(rowsOf('viaRename').length, 1));
for (const d of ['viaNamespace', 'viaImport', 'viaBarrel', 'viaThen']) {
  test(`K6B-R4-M2 the caller census sees \`const { postEntry }\` taken off a module (${d})`, () => assert.notDeepEqual(rowsOf(d), []));
}
