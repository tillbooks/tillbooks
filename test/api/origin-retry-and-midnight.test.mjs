/**
 * G24 K6b, the round-3 critic findings on the origin gate that a verb's caller can feel (US-G24.46):
 *
 *  - K6B-R3-L1: the retry of a rule's firing is judged against the `automation_run` row it finishes, never against the
 *    rule as it is now, and it carries nothing but that row;
 *  - the midnight case the critic read but did not run: the Dauerbuchungen step reads today once, and the gate judges
 *    its inputs on that day, so a due date arriving between two clock readings costs no booking.
 *
 * Synthetic by construction: invented rules, an invented «Miete» Vorlage and the N04 world's invented counterparty.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { retryAutomationRun } from '../../dist/core/automation/fire.js';
import { makeContext } from '../../dist/core/context.js';
import { hostOrigin, originRecord, parseOriginRecord, ruleOrigin, scheduledOrigin, withOrigin } from '../../dist/core/origin.js';
import { setBankStandard } from '../../dist/core/banking/bankStandards.js';
import { grantRuleAutobook } from '../../dist/core/banking/autobook.js';
import { setVorlageSchedule } from '../../dist/core/ledger/vorlageSchedule.js';
import { assertClaimInvariantHolds, world, must } from '../banking/bank-inbox-support.mjs';
import { at, bookAsProposed, debits, ruleWorld } from '../banking/n04-autobook-support.mjs';
import { call, defineRule, postTemplate, workspace } from '../automation/support.mjs';

afterEach(assertClaimInvariantHolds);

// --- K6B-R3-L1: the retry ------------------------------------------------------------------------------------------

/** A daily `post_entry` rule (Dr 6500 / Cr 1000 25.00) and one firing of it that was claimed and never ran. */
function stuck(tag) {
  const w = workspace(tag);
  const db = w.deps.store.db;
  const ruleId = defineRule(w.deps, w.workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(w.accId) }, `${tag}-rule`);
  const author = db.prepare('SELECT created_by AS a FROM automation_rule WHERE id = ?').get(ruleId).a;
  const runId = `arun_${tag}`;
  const input = { ...postTemplate(w.accId), workspaceId: w.workspaceId, idempotencyKey: `auto:${ruleId}:stuck` };
  db.prepare(
    "INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at, needs_json) VALUES (?, ?, ?, 'schedule.daily', 'ref-stuck', 'running', 'post_entry', ?, NULL, ?, '2026-07-16T00:00:00.000Z', json_object('v', 1, 'needs', json_array(), 'noFile', json('true')))",
  ).run(runId, w.workspaceId, ruleId, JSON.stringify(input), author);
  const entries = () => db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE status = 'posted'").get().n;
  const lines = () =>
    db
      .prepare('SELECT a.number AS n, l.base_debit_minor AS d, l.base_credit_minor AS c FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? ORDER BY l.rowid')
      .all(w.workspaceId)
      .map((l) => [l.n, l.d, l.c]);
  const status = () => db.prepare('SELECT status FROM automation_run WHERE id = ?').get(runId).status;
  const retry = () => call(w.deps, 'retry_automation_run', { workspaceId: w.workspaceId, runId });
  /** `post_entry` run directly under a retry origin, as in-process code that forges one would. */
  const forge = (origin, given = input, actor = author, verb = 'post_entry') => withOrigin(origin, (o) => getAction(verb).run({ ...w.deps, actor, origin: o }, given));
  return { ...w, db, ruleId, author, runId, input, entries, lines, status, retry, forge };
}

const BOOKED = [
  ['6500', 2500, 0],
  ['1000', 0, 2500],
];

test('K6B-R3-L1 a retry finishes the stored firing whatever a person did to the rule since: another action, disabled, archived', () => {
  const patch = (w, p) => assert.equal(call(w.deps, 'update_automation_rule', { workspaceId: w.workspaceId, ruleId: w.ruleId, patch: p, idempotencyKey: 'edit-1' }).ok, true);
  const EDITS = {
    untouched: () => undefined,
    'another-verb': (w) => patch(w, { action: { tool: 'tasks_create', inputTemplate: { title: 'Prüfen' } } }),
    'another-amount': (w) => patch(w, { action: { tool: 'post_entry', inputTemplate: { ...postTemplate(w.accId), description: 'Anders' } } }),
    disabled: (w) => assert.equal(call(w.deps, 'disable_automation_rule', { workspaceId: w.workspaceId, ruleId: w.ruleId }).ok, true),
    archived: (w) => assert.equal(call(w.deps, 'archive_automation_rule', { workspaceId: w.workspaceId, ruleId: w.ruleId }).ok, true),
  };
  for (const [name, edit] of Object.entries(EDITS)) {
    const w = stuck(`k6b-retry-${name}`);
    edit(w);
    const r = w.retry();
    assert.deepEqual([r.ok, r.status, r.errorCode, w.status(), w.entries()], [true, 'ok', null, 'ok', 1], `${name}: ${JSON.stringify(r)}`);
    assert.deepEqual(w.lines(), BOOKED, `${name}: exactly the stored input`);
    assert.equal(w.retry().error, 'run_not_stuck', name);
    assert.equal(w.entries(), 1, name);
  }
});

test('K6B-R3-L1 a retry origin admits only its own stuck run: a forged run, rule, verb, actor or input posts nothing', () => {
  const w = stuck('k6b-forge');
  const other = stuck('k6b-forge-other');
  // The other workspace's run, copied into this book under its own workspace: a real id of another tenant.
  w.db.prepare("INSERT INTO workspace SELECT 'ws_fremd', name || ' 2', " + w.db.prepare("SELECT name FROM pragma_table_info('workspace') WHERE name NOT IN ('id', 'name') ORDER BY cid").all().map((c) => `"${c.name}"`).join(', ') + ' FROM workspace WHERE id = ?').run(w.workspaceId);
  w.db.prepare("INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, needs_json) SELECT 'arun_fremd', 'ws_fremd', rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, needs_json FROM automation_run WHERE id = ?").run(w.runId);
  const own = () => ruleOrigin(w.ruleId, 'retry', w.runId);
  const CASES = {
    'an invented run id': [() => w.forge(ruleOrigin(w.ruleId, 'retry', 'arun_nowhere')), 'run_unknown'],
    'no run id at all': [() => w.forge(ruleOrigin(w.ruleId, 'retry')), 'run_unknown'],
    "another workspace's run": [() => w.forge(ruleOrigin(w.ruleId, 'retry', 'arun_fremd')), 'run_unknown'],
    'a run of another book': [() => w.forge(ruleOrigin(w.ruleId, 'retry', other.runId)), 'run_unknown'],
    'another rule': [() => w.forge(ruleOrigin('arl_other', 'retry', w.runId)), 'input_not_bound'],
    'another actor': [() => w.forge(own(), w.input, `${w.author}_not`), 'input_not_bound'],
    'another verb': [() => w.forge(own(), w.input, w.author, 'set_opening_balances'), 'input_not_bound'],
    'another amount': [() => w.forge(own(), { ...w.input, lines: w.input.lines.map((l) => ({ ...l, ...(l.debit ? { debit: 9999 } : { credit: 9999 }) })) }), 'input_not_bound'],
    'another key': [() => w.forge(own(), { ...w.input, idempotencyKey: 'free-key' }), 'input_not_bound'],
    'a key more': [() => w.forge(own(), { ...w.input, currency: 'EUR', fxRate: '9.5' }), 'input_not_bound'],
    'an undefined key more': [() => w.forge(own(), { ...w.input, currency: undefined }), 'input_not_bound'],
    'a key less': [() => w.forge(own(), Object.fromEntries(Object.entries(w.input).filter(([k]) => k !== 'source'))), 'input_not_bound'],
    'a proxy': [() => w.forge(own(), new Proxy(w.input, {})), 'input_not_plain'],
  };
  for (const [name, [act, reason]] of Object.entries(CASES)) {
    const r = act();
    assert.deepEqual([r.ok, r.error, r.reason], [false, 'origin_not_admitted', reason], `${name}: ${JSON.stringify(r)}`);
    assert.equal(w.entries(), 0, name);
  }
  assert.equal(w.status(), 'running', 'no refusal touched the run');

  // An input that answers the gate the stored values and the verb others: the judged copy is what posts (K6B-R2-M1).
  let reads = 0;
  const shifting = Object.defineProperty({ ...w.input }, 'lines', { enumerable: true, get: () => (reads++ === 0 ? w.input.lines : w.input.lines.map((l) => ({ ...l, ...(l.debit ? { debit: 9999 } : { credit: 9999 }) }))) });
  assert.equal(w.forge(own(), shifting).ok, true);
  assert.deepEqual(w.lines(), BOOKED);

  // A settled run is history: its origin admits nothing.
  assert.equal(w.retry().status, 'ok', 'the real retry finds its booking by the stored key');
  assert.equal(w.entries(), 1);
  const late = w.forge(own());
  assert.deepEqual([late.error, late.reason], ['origin_not_admitted', 'run_not_stuck']);
});

test('K6B-R4-L2 the loser of two retries answers the run as the winner settled it, and an own booking stays `ok`', () => {
  // The winner settles the row while the loser's verb is under way: [the row the winner leaves, the loser's own result].
  const refused = { ok: false, error: 'origin_not_admitted' };
  const CASES = [
    ['the winner booked', ['ok', null], refused, ['ok', null]],
    ['the winner failed too', ['failed', 'period_locked'], refused, ['failed', 'period_locked']],
    ['the winner failed, and the loser wrote', ['failed', 'period_locked'], { ok: true }, ['ok', null]],
    ['no winner: its own refusal', null, { ok: false, error: 'period_locked' }, ['failed', 'period_locked']],
  ];
  CASES.forEach(([name, winner, own, expected], i) => {
    const w = stuck(`k6b-loser-${i}`);
    const ctx = makeContext(w.deps.store, { workspaceId: w.workspaceId, actor: w.author, clock: w.deps.clock, ids: w.deps.ids });
    const invoke = () => {
      if (winner !== null) w.db.prepare('UPDATE automation_run SET status = ?, error_code = ? WHERE id = ?').run(...winner, w.runId);
      return own;
    };
    const r = retryAutomationRun(ctx, invoke, { runId: w.runId });
    assert.deepEqual([r.ok, r.status, r.errorCode], [true, ...expected], `${name}: ${JSON.stringify(r)}`);
  });
});

test('K6B-R3-L1 a recorded retry origin names its run; a firing names none', () => {
  const retry = ruleOrigin('arl_1', 'retry', 'arun_1');
  assert.deepEqual(originRecord(retry), { kind: 'rule', ruleId: 'arl_1', firing: 'retry', runId: 'arun_1' });
  assert.deepEqual({ ...parseOriginRecord(originRecord(retry)) }, { ...retry });
  assert.deepEqual({ ...parseOriginRecord({ kind: 'rule', ruleId: 'arl_1', firing: 'event' }) }, { ...ruleOrigin('arl_1', 'event') });
  for (const bad of [{ firing: 'retry' }, { firing: 'retry', runId: '' }, { firing: 'retry', runId: 7 }, { firing: 'event', runId: 'arun_1' }, { firing: 'later', runId: 'arun_1' }]) {
    assert.equal(parseOriginRecord({ kind: 'rule', ruleId: 'arl_1', ...bad }), null, JSON.stringify(bad));
  }
});

// --- Midnight ------------------------------------------------------------------------------------------------------

/** 31.03.2026 23:59:59.999 in Zürich, and the instant after it. */
const BEFORE = '2026-03-31T21:59:59.999Z';
const AFTER = '2026-03-31T22:00:00.000Z';

/** Answers `first` for `n` readings and `then` from there on; `reads()` counts them. */
function turningClock(clock, n, first = BEFORE, then = AFTER) {
  let reads = 0;
  clock.now = () => (reads++ < n ? first : then);
  return () => reads;
}

const STEPS = { runDue: () => undefined, bankAutoSync: false, ruleMiner: false, belegeingang: false };
const tick = (t) => createScheduler({ ...t.deps, actor: 'agent', origin: hostOrigin() }, { ...STEPS, listWorkspaceIds: () => [t.workspaceId] }).autopilotTickOnce(t.workspaceId);

/** Anna's «Miete» (Dr 6000 / Cr 2800, 2'500.00), due on the 1st of each month from March. */
function rent(mode) {
  const t = world();
  const leg = (number, side, amount) => ({ accountId: t.acc(number), taxCode: null, side, amount });
  const vorlage = must(
    setBankStandard(t.ctx, { scope: 'manual', label: 'Miete', legs: [leg('6000', 'debit', { kind: 'ask', label: 'Miete' }), leg('2800', 'credit', { kind: 'rest' })], idempotencyKey: 'v-miete' }),
  ).standard.id;
  must(setVorlageSchedule(t.ctx, { vorlageId: vorlage, every: 'month', anchorDay: 1, start: '2026-03-01', mode, asks: { 0: 250000 }, idempotencyKey: 's-miete' }));
  const runs = () => t.store.db.prepare('SELECT period AS p, outcome AS o, reason AS r FROM vorlage_schedule_run WHERE workspace_id = ? ORDER BY period').all(t.workspaceId).map((r) => [r.p, r.o, r.r]);
  const dates = () => t.store.db.prepare("SELECT date AS d FROM journal_entry WHERE workspace_id = ? AND status = 'posted' ORDER BY date").all(t.workspaceId).map((r) => r.d);
  return { t, vorlage, runs, dates };
}

test('midnight between the reading of the step and the reading of the gate loses no rent, wherever it falls', () => {
  // How often the step reads the clock in one quiet run: midnight is put after each of those readings.
  const quiet = rent('post');
  const reads = turningClock(quiet.t.clock, Infinity);
  tick(quiet.t);
  assert.deepEqual(quiet.runs(), [['2026-03', 'posted', null]]);
  const total = reads();
  assert.ok(total >= 2, 'premise: the clock is read more than once');

  for (let n = 0; n <= total; n += 1) {
    const p = rent('post');
    turningClock(p.t.clock, n);
    tick(p.t);
    // Midnight before the step's own reading: the step runs on 01.04., so March is a catch-up and is proposed.
    const march = n === 0 ? ['2026-03', 'proposed', 'catch_up'] : ['2026-03', 'posted', null];
    assert.deepEqual(p.runs(), n === 0 ? [march, ['2026-04', 'posted', null]] : [march], `midnight after reading ${n}`);
    tick(p.t);
    assert.deepEqual(p.runs(), [march, ['2026-04', 'posted', null]], `the next tick, midnight after reading ${n}`);
    assert.deepEqual(p.dates(), n === 0 ? ['2026-04-01'] : ['2026-03-01', '2026-04-01']);
  }
});

test('midnight inside the filing of a proposed rent loses no Vorschlag, and a clock set back over midnight loses none either', () => {
  for (const mode of ['propose', 'post']) {
    for (const [first, then] of [[BEFORE, AFTER], [AFTER, BEFORE]]) {
      for (let n = 0; n <= 12; n += 1) {
        const p = rent(mode);
        turningClock(p.t.clock, n, first, then);
        tick(p.t);
        assert.equal(p.runs().some(([, outcome]) => outcome === 'skipped'), false, `${mode}, ${first}, ${n}: ${JSON.stringify(p.runs())}`);
        p.t.clock.now = () => AFTER;
        tick(p.t);
        assert.deepEqual(p.runs().map(([period]) => period), ['2026-03', '2026-04'], `${mode}, ${first}, ${n}`);
        assert.equal(p.runs().some(([, outcome]) => outcome === 'skipped'), false);
      }
    }
  }
});

test("the step's day lives with the step: a later origin is judged on the clock, and a step's own day admits no other period", () => {
  const p = rent('post');
  const post = (origin, date, period) =>
    getAction('post_entry').run(
      { ...p.t.deps, actor: 'user_1', origin },
      { workspaceId: p.t.workspaceId, date, source: 'manual', description: `Miete ${period.slice(5)}.${period.slice(0, 4)}`, template: { standardId: p.vorlage, asks: { 0: 250000 } }, idempotencyKey: `schedule:${p.vorlage}:${period}` },
    );
  p.t.clock.now = () => BEFORE;
  tick(p.t);
  p.t.clock.now = () => '2026-05-01T08:00:00.000Z';
  const late = withOrigin(scheduledOrigin('dauerbuchungen'), (o) => post(o, '2026-04-01', '2026-04'));
  assert.deepEqual([late.error, late.reason], ['origin_not_admitted', 'not_a_due_post'], 'April is a catch-up in May: no day of an earlier step is remembered');
  assert.deepEqual(p.dates(), ['2026-03-01']);
});

test('midnight inside the autobook step books the granted line all the same: its binding reads no day', () => {
  const granted = () => {
    const t = ruleWorld();
    for (const id of debits(t, [1100, 1200, 1300])) bookAsProposed(t, id);
    must(grantRuleAutobook(t.ctx, { standardId: t.ruleId, idempotencyKey: 'grant-1' }), 'grant');
    at(t, '2026-07-20T08:00:00.000Z');
    return { t, line: debits(t, [1250])[0] };
  };
  for (let n = 0; n <= 12; n += 1) {
    const { t, line } = granted();
    turningClock(t.clock, n, '2026-07-20T21:59:59.999Z', '2026-07-20T22:00:00.000Z');
    tick(t);
    assert.equal(t.store.db.prepare('SELECT outcome FROM autobook_run WHERE workspace_id = ? AND bank_txn_id = ?').get(t.workspaceId, line)?.outcome, 'booked', `midnight after reading ${n}`);
  }
});
