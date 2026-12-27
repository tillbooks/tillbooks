/**
 * NON-AUTHOR CODE CRITIC PROBES, G24 slice K6b, ROUND 3 (the merge onto the 21.12 train and the K6B-R2-M1 fix,
 * 70a0287b8..8136c877f). A probe that fails on the branch is an open finding and is marked `{ todo: '<finding id>' }`;
 * the fixer un-todos it. A probe that passes stays as a regression test.
 *
 * Synthetic by construction: an invented «Miete» Vorlage, invented rules and the N04 world's invented counterparty.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { originOf } from '../../dist/api/origin.js';
import { runInstanceCli } from '../../dist/api/instance-cli.js';
import { makeContext } from '../../dist/core/context.js';
import { boundInput, hostOrigin, isRetiredOrigin, releaseOrigin, ruleOrigin, scheduledOrigin, seatOrigin, withOrigin } from '../../dist/core/origin.js';
import { enqueueDraftedAction } from '../../dist/core/agent/draftedActions.js';
import { runPluginToolCall } from '../../dist/core/plugins/sandbox.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { setVorlageSchedule } from '../../dist/core/ledger/vorlageSchedule.js';
import { autobookKey, grantRuleAutobook } from '../../dist/core/banking/autobook.js';
import { assertClaimInvariantHolds, world, must } from '../banking/bank-inbox-support.mjs';
import { at, bookAsProposed, debits, entryCount, proposalOf, ruleWorld } from '../banking/n04-autobook-support.mjs';
import { originCensus } from '../ledger/origin-mint-census.mjs';
import { call, defineRule, postTemplate, workspace as automationWorkspace } from '../automation/support.mjs';

afterEach(assertClaimInvariantHolds);

const RENT = 250000;
const leg = (t, number, side, amount) => ({ accountId: t.acc(number), taxCode: null, side, amount });

/** Anna's «Miete» (Dr 6000 / Cr 2800, 2'500.00) monthly from March, the clock on its due day. */
function rent(mode) {
  const t = world();
  const vorlage = must(
    setBankStandard(t.ctx, { scope: 'manual', label: 'Miete', legs: [leg(t, '6000', 'debit', { kind: 'ask', label: 'Miete' }), leg(t, '2800', 'credit', { kind: 'rest' })], idempotencyKey: 'v-miete' }),
  ).standard.id;
  must(setVorlageSchedule(t.ctx, { vorlageId: vorlage, every: 'month', anchorDay: 31, start: '2026-03-01', mode, asks: { 0: RENT }, idempotencyKey: 's-miete' }));
  t.clock.now = () => '2026-03-31T08:00:00.000Z';
  const step = {
    workspaceId: t.workspaceId,
    date: '2026-03-31',
    source: 'manual',
    description: 'Miete 03.2026',
    template: { standardId: vorlage, asks: { 0: RENT } },
    idempotencyKey: `schedule:${vorlage}:2026-03`,
  };
  const count = (table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(t.workspaceId).n;
  const lines = () =>
    t.store.db
      .prepare(
        `SELECT e.date AS dt, e.description AS ds, a.number AS n, l.base_debit_minor AS bd, l.base_credit_minor AS bc, l.currency AS cur
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
          WHERE e.workspace_id = ? ORDER BY l.rowid`,
      )
      .all(t.workspaceId)
      .map((l) => [l.dt, l.ds, l.n, l.bd, l.bc, l.cur]);
  const post = (input) => withOrigin(scheduledOrigin('dauerbuchungen'), (origin) => getAction('post_entry').run({ ...t.deps, actor: 'user_1', origin }, input));
  const stepCtx = (origin) => makeContext(t.store, { workspaceId: t.workspaceId, actor: 'system', origin, clock: t.clock, ids: t.ids });
  const file = (payload) =>
    withOrigin(scheduledOrigin('dauerbuchungen'), (origin) =>
      enqueueDraftedAction(stepCtx(origin), { actionTool: 'post_entry', payload, dialCapability: null, idempotencyKey: step.idempotencyKey }),
    );
  const approve = (actionId) => getAction('approve_drafted_action').run({ ...t.deps, actor: 'user_1', origin: seatOrigin('user_1', 'rest') }, { workspaceId: t.workspaceId, actionId });
  const stored = (id) => JSON.parse(t.store.db.prepare('SELECT payload_json FROM agent_action WHERE id = ?').get(id).payload_json);
  return { t, vorlage, step, count, lines, post, file, approve, stored };
}
const STEP_LINES = [
  ['2026-03-31', 'Miete 03.2026', '6000', RENT, 0, 'CHF'],
  ['2026-03-31', 'Miete 03.2026', '2800', 0, RENT, 'CHF'],
];

/** `o` with every own key an accessor that answers the true value `n` times and `lie(key)` after that. */
function shifting(o, n, lies) {
  const out = {};
  for (const k of Object.keys(o)) {
    let reads = 0;
    Object.defineProperty(out, k, { enumerable: true, configurable: true, get: () => (reads++ < n ? o[k] : (lies[k] ?? o[k])) });
  }
  return out;
}

/** Every hostile shape of the step's input. Each either posts EXACTLY the step's entry or is refused; nothing else. */
const HOSTILE = {
  ...Object.fromEntries(
    [1, 2, 3, 4, 5].flatMap((n) => [
      [`every top key lies after ${n} read(s)`, (s) => shifting(s, n, { date: '2026-04-30', description: 'x', source: 'reversal', idempotencyKey: 'free-key', template: { standardId: s.template.standardId, asks: { 0: 9999999 } } })],
      [`the ask lies after ${n} read(s)`, (s) => ({ ...s, template: { ...s.template, asks: shifting(s.template.asks, n, { 0: 9999999 }) } })],
      [`the version lies after ${n} read(s)`, (s) => ({ ...s, template: shifting(s.template, n, { standardId: 'other', asks: { 0: 1 } }) })],
    ]),
  ),
  'a getter that rewrites a key read before it': (s) => {
    const o = { ...s, template: undefined };
    Object.defineProperty(o, 'template', { enumerable: true, get: () => ((o.date = '2026-04-30'), (s.template.asks[0] = RENT), s.template) });
    return o;
  },
  'a getter that adds a key while it is copied': (s) => {
    const o = {};
    for (const k of Object.keys(s)) Object.defineProperty(o, k, { enumerable: true, configurable: true, get: () => ((o.currency = 'EUR'), (o.fxRate = '9.5'), s[k]) });
    return o;
  },
  'a getter that throws': (s) => Object.defineProperty({ ...s }, 'date', { enumerable: true, get: () => { throw new Error('no'); } }),
  'an own toJSON': (s) => ({ ...s, toJSON: () => ({ ...s, currency: 'EUR' }) }),
  'an inherited toJSON': (s) => Object.assign(Object.create({ toJSON: () => ({ ...s, date: '2026-04-30' }) }), s),
  'an inherited toJSON on the asks': (s) => ({ ...s, template: { ...s.template, asks: Object.assign(Object.create({ toJSON: () => ({ 0: 9999999 }) }), s.template.asks) } }),
  'a class instance whose prototype carries currency and lines': (s) => {
    class In { get currency() { return 'EUR'; } get fxRate() { return '9.5'; } get lines() { return []; } }
    return Object.assign(new In(), s);
  },
  'symbol keys': (s) => ({ ...s, [Symbol('lines')]: [], [Symbol.toPrimitive]: 1 }),
  'a non-enumerable currency': (s) => Object.defineProperty(Object.defineProperty({ ...s }, 'currency', { value: 'EUR' }), 'fxRate', { value: '9.5' }),
  'an undefined extra key': (s) => ({ ...s, currency: undefined }),
  'a Date as the date': (s) => ({ ...s, date: new Date('2026-03-31T00:00:00.000Z') }),
  'a String object as the date': (s) => ({ ...s, date: new String('2026-03-31') }),
  'a Number object as the ask': (s) => ({ ...s, template: { ...s.template, asks: { 0: new Number(RENT) } } }),
  'a bigint ask': (s) => ({ ...s, template: { ...s.template, asks: { 0: BigInt(RENT) } } }),
  'an asks Map': (s) => ({ ...s, template: { ...s.template, asks: new Map([['0', RENT]]) } }),
  'an asks array with holes': (s) => ({ ...s, template: { ...s.template, asks: Object.assign([], { 0: RENT }) } }),
  'a proxy nested in the template': (s) => ({ ...s, template: new Proxy(s.template, {}) }),
  'a null prototype': (s) => Object.assign(Object.create(null), s),
  frozen: (s) => Object.freeze({ ...s, template: Object.freeze({ ...s.template, asks: Object.freeze({ ...s.template.asks }) }) }),
  'a cycle': (s) => { const o = { ...s }; o.self = o; return o; },
};

test('K6B-R3-P1 direct post: a hostile input posts exactly the step entry or nothing, whatever it answers on a second read', () => {
  const posted = [];
  for (const [name, make] of Object.entries(HOSTILE)) {
    const p = rent('post');
    const r = p.post(make(p.step));
    if (r.ok) {
      assert.deepEqual(p.lines(), STEP_LINES, name);
      posted.push(name);
    } else {
      assert.equal(r.error, 'origin_not_admitted', `${name}: ${JSON.stringify(r)}`);
      assert.equal(p.count('journal_entry'), 0, name);
    }
  }
  for (const ok of ['every top key lies after 1 read(s)', 'the ask lies after 1 read(s)', 'a null prototype', 'frozen']) assert.ok(posted.includes(ok), `${ok}: the copy is the step input, so it posts`);
});

test('K6B-R3-P2 filing and release: what is stored is the step payload, and its release posts the step entry, or nothing is stored', () => {
  for (const [name, make] of Object.entries(HOSTILE)) {
    const p = rent('propose');
    const r = p.file(make(p.step));
    if (!r.ok) {
      assert.equal(p.count('agent_action'), 0, name);
      continue;
    }
    assert.deepEqual(p.stored(r.actionId), JSON.parse(JSON.stringify(rent('propose').step)), name);
    assert.equal(p.approve(r.actionId).ok, true, name);
    assert.deepEqual(p.lines(), STEP_LINES, name);
  }
});

test('K6B-R3-P3 an input changed after the call, or by the caller between two calls, never reaches the posted entry', () => {
  const p = rent('post');
  const input = { ...p.step, template: { ...p.step.template, asks: { 0: RENT } } };
  assert.equal(p.post(input).ok, true);
  input.template.asks[0] = 9999999;
  assert.equal(p.post(input).ok, false, 'the changed input is judged again');
  assert.deepEqual(p.lines(), STEP_LINES);
  // The caller's object is never written by the verb: it still holds what the caller put there.
  assert.deepEqual(Object.keys(input), Object.keys(p.step));
});

/** A world whose rule (Fernmeldewerk -> 6570) earned its grant from three clean uses by a person, granted. */
function granted() {
  const t = ruleWorld();
  for (const id of debits(t, [1100, 1200, 1300])) bookAsProposed(t, id);
  const g = must(grantRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'grant-1' }), 'grant').grant;
  at(t, '2026-07-20T08:00:00.000Z');
  return { ...t, grantId: g.grantId };
}

test('K6B-R3-P4 autobook: an input that lies on a later read books the rule account or nothing', () => {
  for (const n of [1, 2, 3, 4, 6]) {
    const t = granted();
    const [line, other] = debits(t, [1250, 1260]);
    const target = proposalOf(t, line).target;
    const foreign = JSON.parse(JSON.stringify(target).split(t.acc('6570')).join(t.acc('6500')));
    const input = shifting({ workspaceId: t.workspaceId, bankTxnId: line, target: shifting(target, n, foreign), idempotencyKey: autobookKey(t.grantId, line) }, n, { bankTxnId: other, target: foreign });
    const before = entryCount(t);
    const r = withOrigin(scheduledOrigin('autobook'), (origin) => getAction('book_bank_line').run({ ...t.deps, actor: 'user_1', origin }, input));
    const accounts = t.store.db
      .prepare("SELECT DISTINCT a.number AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? ORDER BY n")
      .all(t.workspaceId)
      .map((x) => x.n);
    assert.ok(!accounts.includes('6500'), `${n}: ${JSON.stringify(accounts)}`);
    assert.equal(entryCount(t), before + (r.ok ? 1 : 0));
    assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_line_decision WHERE workspace_id = ? AND bank_txn_id = ?').get(t.workspaceId, other).n, 0, 'the other line stays open');
  }
});

test('K6B-R3-P5 the copy keeps every value a stored payload can hold, and a seat or rule input is handed on untouched', () => {
  const release = releaseOrigin('act_1', 'person');
  const lines = Array.from({ length: 100_000 }, (_, i) => ({ account: `a${i}`, debit: i, text: 'ä «Ω» \ud83c\udfe0 \ud800', taxCode: null, on: true, list: [1, [2, [3]]] }));
  const payload = JSON.parse(JSON.stringify({ workspaceId: 'ws_1', lines, neg: -1.5, big: Number.MAX_SAFE_INTEGER, empty: {}, none: [] }));
  const copy = boundInput(release, payload);
  assert.notEqual(copy, payload);
  assert.equal(JSON.stringify(copy), JSON.stringify(payload));
  const own = { a: () => 1 };
  assert.equal(boundInput(seatOrigin('u', 'rest'), own), own);
  assert.equal(boundInput(ruleOrigin('r', 'event'), own), own);
});

// --- Production wiring: the host's deps carry the host origin, as `makeApiDeps` builds them -------------------------
const hostDeps = (t) => ({ ...t.deps, actor: 'agent', origin: hostOrigin() });
const onlySteps = (t) => ({ listWorkspaceIds: () => [t.workspaceId], runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false });

test('K6B-R3-P6 under the host origin (production deps), the scheduler still posts the rent, files the proposed one and books the granted line', () => {
  const p = rent('post');
  createScheduler(hostDeps(p.t), onlySteps(p.t)).autopilotTickOnce(p.t.workspaceId);
  assert.deepEqual(p.lines(), STEP_LINES);

  const q = rent('propose');
  createScheduler(hostDeps(q.t), onlySteps(q.t)).autopilotTickOnce(q.t.workspaceId);
  const row = q.t.store.db.prepare('SELECT id, filing_origin_json AS o FROM agent_action WHERE workspace_id = ?').get(q.t.workspaceId);
  assert.deepEqual(JSON.parse(row.o), { kind: 'scheduled', step: 'dauerbuchungen' });
  assert.equal(q.approve(row.id).ok, true);
  assert.deepEqual(q.lines(), STEP_LINES);

  const t = granted();
  const [line] = debits(t, [1250]);
  const before = entryCount(t);
  createScheduler(hostDeps(t), onlySteps(t)).autopilotTickOnce(t.workspaceId);
  assert.equal(entryCount(t), before + 1);
  assert.equal(t.store.db.prepare("SELECT outcome FROM autobook_run WHERE workspace_id = ? AND bank_txn_id = ?").get(t.workspaceId, line)?.outcome, 'booked');
});

/** A daily rule that posts Dr 6500 / Cr 1000 25.00, fired once by the host's tick, its one run row left stuck. */
function firedDaily(tag) {
  const w = automationWorkspace(tag);
  const ruleId = defineRule(w.deps, w.workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(w.accId) }, `${tag}-rule`);
  const entries = () => w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").get(w.workspaceId).n;
  const run = () => w.deps.store.db.prepare('SELECT * FROM automation_run WHERE workspace_id = ? AND rule_id = ?').get(w.workspaceId, ruleId);
  return { ...w, ruleId, entries, run };
}

/** The origins a verb was dispatched under while `body` ran. */
function originsOf(verb, body) {
  const seen = [];
  const def = getAction(verb);
  const run = def.run;
  def.run = (deps, input) => (seen.push(originOf(deps)), run(deps, input));
  try {
    body();
  } finally {
    def.run = run;
  }
  return seen.map((o) => ({ ...o }));
}

test('K6B-R3-P7 a daily rule fires post_entry from the host tick and posts, under its own rule origin', () => {
  const w = firedDaily('k6b-r3-daily');
  const seen = originsOf('post_entry', () => {
    const r = getAction('run_due_automations').run({ ...w.deps, actor: 'system', origin: hostOrigin() }, { workspaceId: w.workspaceId });
    assert.equal(r.ok, true, JSON.stringify(r));
  });
  assert.deepEqual(seen, [{ kind: 'rule', ruleId: w.ruleId, firing: 'event' }], 'a firing is an event, so the author and the enabled flag are read');
  assert.equal(w.run()?.status, 'ok', JSON.stringify(w.run()));
  assert.equal(w.entries(), 1);
});

/** The crash the retry exists for: the firing was claimed, the process died before the verb ran. */
function stuck(w) {
  const input = { ...postTemplate(w.accId), workspaceId: w.workspaceId, idempotencyKey: `auto:${w.ruleId}:stuck` };
  const author = w.deps.store.db.prepare('SELECT created_by AS a FROM automation_rule WHERE id = ?').get(w.ruleId).a;
  w.deps.store.db
    .prepare(
      "INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at, needs_json) VALUES ('arun_stuck', ?, ?, 'schedule.daily', 'ref-stuck', 'running', 'post_entry', ?, NULL, ?, '2026-07-16T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))",
    )
    .run(w.workspaceId, w.ruleId, JSON.stringify(input), author);
  return () => call(w.deps, 'retry_automation_run', { workspaceId: w.workspaceId, runId: 'arun_stuck', idempotencyKey: 'retry-1' });
}

test('K6B-R3-P8 control: the retry of a stuck post_entry firing posts, also after the rule was archived', () => {
  const w = firedDaily('k6b-r3-retry');
  const retry = stuck(w);
  assert.equal(call(w.deps, 'archive_automation_rule', { workspaceId: w.workspaceId, ruleId: w.ruleId }).ok, true);
  let r;
  const seen = originsOf('post_entry', () => { r = retry(); });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  // The K6B-R3-L1 fix: a retry's origin names the run it finishes.
  assert.deepEqual(seen, [{ kind: 'rule', ruleId: w.ruleId, firing: 'retry', runId: 'arun_stuck' }]);
  assert.equal(w.entries(), 1);
});

test('K6B-R3-L1 the retry of a stuck post_entry firing still posts after the rule was given another action (develop posts it)', () => {
  const w = firedDaily('k6b-r3-edited');
  const retry = stuck(w);
  const edited = call(w.deps, 'update_automation_rule', { workspaceId: w.workspaceId, ruleId: w.ruleId, patch: { action: { tool: 'tasks_create', inputTemplate: { title: 'Prüfen' } } }, idempotencyKey: 'edit-1' });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const r = retry();
  assert.deepEqual([r.status, r.errorCode, w.entries()], ['ok', null, 1], `the occurrence is settled for good and posted nothing: ${JSON.stringify(r)}`);
});

// --- Forged, lost and missing origins ---------------------------------------------------------------------------
test('K6B-R3-P9 a plugin invoker that hops through a promise, or keeps its origin, posts nothing', async () => {
  const w = automationWorkspace('k6b-r3-plugin');
  const input = (k) => ({ ...postTemplate(w.accId), workspaceId: w.workspaceId, idempotencyKey: k });
  let kept;
  const answers = [];
  const invoke = (tool, given, asActor, origin) => {
    kept = origin;
    answers.push(getAction(tool).run({ ...w.deps, actor: 'studio', origin }, given));
    return Promise.resolve().then(() => getAction(tool).run({ ...w.deps, actor: 'studio', origin }, given));
  };
  const r = await runPluginToolCall(invoke, { grantedScopes: ['tools:post_entry'], pluginActor: 'studio', tool: 'post_entry', input: input('pl-1'), pluginId: 'p1' });
  for (const a of [r, ...answers]) assert.equal(a.ok, false, JSON.stringify(a));
  if (kept !== undefined) assert.equal(isRetiredOrigin(kept), true);
  assert.equal(w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n, 0);
});

test('K6B-R3-P10 an origin is retired on the error path too, and a retired one is refused at run and at filing', () => {
  const p = rent('propose');
  let kept;
  assert.throws(() => withOrigin(scheduledOrigin('dauerbuchungen'), (o) => { kept = o; throw new Error('step died'); }), /step died/);
  assert.equal(getAction('post_entry').run({ ...p.t.deps, actor: 'user_1', origin: kept }, p.step).reason, 'origin_retired');
  const ctx = makeContext(p.t.store, { workspaceId: p.t.workspaceId, actor: 'system', origin: kept, clock: p.t.clock, ids: p.t.ids });
  assert.equal(enqueueDraftedAction(ctx, { actionTool: 'post_entry', payload: p.step, dialCapability: null, idempotencyKey: p.step.idempotencyKey }).reason, 'origin_retired');
  assert.equal(p.count('agent_action') + p.count('journal_entry'), 0);
});

test('K6B-R3-P11 an agent payload that names an origin stays an agent seat: at ask it files as itself, and the key of a schedule is refused', () => {
  const p = rent('propose');
  const agent = { ...p.t.deps, actor: 'agent', origin: seatOrigin('agent', 'mcp') };
  const forged = { workspaceId: p.t.workspaceId, name: 'post_entry', args: { ...p.step, origin: { kind: 'scheduled', step: 'dauerbuchungen' } } };
  const r = getAction('call_tool').run(agent, forged);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(p.count('journal_entry') + p.count('agent_action'), 0);
});

test('K6B-R3-L2 `till instance` dispatches its verbs under a named origin, never under the missing-origin default', () => {
  // bin/till.mjs hands over a store, a clock and an id source; `runInstanceCli` names the host's origin itself.
  const cli = readFileSync(fileURLToPath(new URL('../../bin/till.mjs', import.meta.url)), 'utf8');
  assert.match(cli, /runInstanceCli\(process\.argv\.slice\(3\), \{ store, clock: systemClock, ids: systemIdGen \}\)/, 'premise: the CLI names no origin');
  const t = world();
  const [seen] = originsOf('instance_settings_list', () => runInstanceCli(['list'], { store: t.store, clock: t.clock, ids: t.ids }));
  assert.equal(seen?.kind, 'host', `dispatched as ${JSON.stringify(seen)}`);
});

test('K6B-R3-P12 filing: a period another cadence already covered is refused (March ran monthly; Q1 is not owed again)', () => {
  const p = rent('propose');
  createScheduler(hostDeps(p.t), onlySteps(p.t)).autopilotTickOnce(p.t.workspaceId);
  assert.equal(p.count('vorlage_schedule_run'), 1, 'premise: March ran');
  must(setVorlageSchedule(p.t.ctx, { vorlageId: p.vorlage, every: 'quarter', anchorDay: 31, start: '2026-03-01', mode: 'propose', asks: { 0: RENT }, idempotencyKey: 's-quarter' }));
  const before = p.count('agent_action');
  const r = p.file({ ...p.step, description: 'Miete Q1 2026', idempotencyKey: `schedule:${p.vorlage}:2026-Q1` });
  assert.deepEqual([r.ok, r.reason], [false, 'input_not_bound'], JSON.stringify(r));
  assert.equal(p.count('agent_action'), before);
});

test('K6B-R3-P13 release: a seat filing whose recorded filer is not the stored filer is refused, the untouched one posts', () => {
  const p = rent('propose');
  const ctx = makeContext(p.t.store, { workspaceId: p.t.workspaceId, actor: 'agent', origin: seatOrigin('agent', 'mcp'), clock: p.t.clock, ids: p.t.ids });
  const filed = (k) =>
    must(
      enqueueDraftedAction(ctx, {
        actionTool: 'post_entry',
        payload: { workspaceId: p.t.workspaceId, date: '2026-03-31', source: 'manual', description: k, idempotencyKey: k, lines: [{ account: '6500', debit: 100 }, { account: '1000', credit: 100 }] },
        dialCapability: 'post',
        idempotencyKey: k,
      }),
    ).actionId;
  const moved = filed('moved');
  p.t.store.db.prepare("UPDATE agent_action SET actor = 'member_9' WHERE id = ?").run(moved);
  assert.match(JSON.stringify(p.approve(moved)), /filing_origin_not_admitted/);
  assert.equal(p.count('journal_entry'), 0);
  assert.equal(p.approve(filed('kept')).ok, true);
  assert.equal(p.count('journal_entry'), 1);
});

// --- The mint census -----------------------------------------------------------------------------------------------
/**
 * The probe hands the generator the real tree with one changed file, `scheduler.ts` plus one step: the step mints the setter's SEAT and hands it to `registryWrite('post_entry')`. Built
 * into the engine, that step posts Dr 1020 500.00 / Cr 3400 500.00 as the setter (measured, see the report).
 * (The fix resolves names through the checker, which needs the whole tree, so the probe no longer copies the generator
 * into a tree of one file.)
 */
const mintCensusOver = (schedulerText) => originCensus({ 'src/api/scheduler.ts': schedulerText }).map((r) => `${r.count} ${r.key}`).join('\n');
const SCHEDULER = readFileSync(fileURLToPath(new URL('../../src/api/scheduler.ts', import.meta.url)), 'utf8');
const IMPORT = "import { scheduledOrigin, withOrigin } from '../core/origin.js';";
const ANCHOR = '    if (opts.settlementPull !== false) {\n';
const withStep = (imports, mint) => SCHEDULER.replace(IMPORT, imports).replace(ANCHOR, `    { const origin = ${mint}; registryWrite('post_entry', origin)('studio', { workspaceId }); }\n${ANCHOR}`);

test('K6B-R3-M1 control: a new step that mints a seat by its own name reds the mint census', () => {
  assert.ok(SCHEDULER.includes(IMPORT) && SCHEDULER.split(ANCHOR).length === 2, 'premise: the anchors stand');
  const now = mintCensusOver(SCHEDULER);
  assert.notEqual(mintCensusOver(withStep("import { scheduledOrigin, seatOrigin, withOrigin } from '../core/origin.js';", "seatOrigin('studio', 'rest')")), now);
});

for (const [name, imports, mint] of [
  ['a renamed import', "import { scheduledOrigin, seatOrigin as mintSeat, withOrigin } from '../core/origin.js';", "mintSeat('studio', 'rest')"],
  ['a namespace import', `import * as O from '../core/origin.js';\n${IMPORT}`, "O.seatOrigin('studio', 'rest')"],
  ['parseOriginRecord of a record', "import { parseOriginRecord, scheduledOrigin, withOrigin } from '../core/origin.js';", 'parseOriginRecord(JSON.parse(\'{"kind":"seat","actor":"studio","via":"rest"}\'))!'],
  ['originOf over deps that name none', `import { originOf } from './origin.js';\n${IMPORT}`, "originOf({ ...deps, actor: 'studio', origin: undefined } as unknown as ApiDeps)"],
]) {
  test(`K6B-R3-M1 a new step that mints a seat through ${name} reds the mint census`, () => {
    assert.notEqual(mintCensusOver(withStep(imports, mint)), mintCensusOver(SCHEDULER), 'the census rows are the same with and without the new mint');
  });
}
