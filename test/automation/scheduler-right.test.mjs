/**
 * The clock's one right (M01 US-M01.7, S1 of ERP-ERRORS-2312).
 *
 * Every timed rule used to stop, in silence, the moment a second person joined the book: the scheduler asks as
 * `system`, `system` is no member, and the refusal was dropped. The scheduler now opens exactly one gate
 * (`manage_automations` on `run_due_automations`), only under the origin its own step mints, and every firing still
 * runs with its author's rights. A tick that is refused all the same is written down.
 *
 * Counted on rows, never on a return value.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction, ACTIONS } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { scheduledOrigin, withOrigin, SCHEDULED_STEP_IDS } from '../../dist/core/origin.js';
import { mintWorkspace } from '../api/support.mjs';
import { call, count, defineRule, postTemplate, retireSeededChecklistRules, runRows, workspace, workspaceWhereActorHolds } from './support.mjs';

const ENTRIES = 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?';
const DAY = 24 * 60 * 60 * 1000;

/** The fixture's clock, moved by whole days, so a daily rule has a next day to come due on. */
function withDays(deps) {
  const start = Date.parse(deps.clock.now());
  let days = 0;
  const now = () => new Date(start + days * DAY).toISOString();
  deps.clock = { ...deps.clock, now };
  return { nextDay: () => { days += 1; }, now: () => new Date(now()) };
}

/** Only the timed rules of the tick: the other steps are off, so every row counted here is a rule's. */
const onlyRules = { bankAutoSync: false, belegeingang: false, ruleMiner: false, autobook: false, dauerbuchungen: false, recurringInvoices: false, retainerInvoices: false, assetAutoRun: false, settlementPull: false, procurement: false };

const invite = (deps, workspaceId, role, seed) => {
  const res = call(deps, 'invite_member', { workspaceId, email: `${seed}@muster.example`, role, idempotencyKey: `${seed}-invite` });
  assert.equal(res.ok, true, JSON.stringify(res));
};
const set = (deps, workspaceId, key, value, k) => {
  const res = call(deps, 'settings_set', { workspaceId, key, value, idempotencyKey: k });
  assert.equal(res.ok, true, JSON.stringify(res));
};

test('a daily rule keeps running after a reader is invited, one entry a day', () => {
  const { deps, workspaceId, accId } = workspace('sr-invite');
  const days = withDays(deps);
  const scheduler = createScheduler(deps, { ...onlyRules, now: days.now });
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-invite-rule');
  scheduler.tickOnce();
  assert.equal(count(deps, ENTRIES, workspaceId), 1);

  invite(deps, workspaceId, 'viewer', 'sr-invite');
  for (const expected of [2, 3]) {
    days.nextDay();
    scheduler.tickOnce();
    scheduler.tickOnce();
    assert.equal(count(deps, ENTRIES, workspaceId), expected, 'one entry for the day, however often the clock asks');
  }
  assert.deepEqual(runRows(deps, workspaceId).map((r) => [r.status, r.actor]), [['ok', 'studio'], ['ok', 'studio'], ['ok', 'studio']], 'each run is its author, never the clock');
});

test('a book with several people from the start (a second company, a served one) runs its timed rules too', () => {
  const { deps } = workspace('sr-first');
  const days = withDays(deps);
  const second = call(deps, 'onboard_client', { name: 'Zweite Muster GmbH', idempotencyKey: 'sr-second' });
  assert.equal(second.ok, true, JSON.stringify(second));
  // On a served instance only a member may open a company, and the creator is its owner from the start.
  const email = 'ada@muster.example';
  const attested = () => {
    const id = resolveServedActor(deps.store, email);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  const invited = call(deps, 'invite_member', { workspaceId: second.workspaceId, email, role: 'bookkeeper', idempotencyKey: 'sr-ada' });
  assert.equal(call(attested(), 'accept_invite', { token: invited.token }).ok, true);
  const served = call(attested(), 'create_workspace', { name: 'Dritte Muster GmbH', idempotencyKey: 'sr-served' });
  assert.equal(served.ok, true, JSON.stringify(served));
  createScheduler(deps, { ...onlyRules, now: days.now }).tickOnce();
  for (const workspaceId of [second.workspaceId, served.workspaceId]) {
    // The two checklist rules every book is born with.
    assert.equal(count(deps, 'SELECT COUNT(*) AS n FROM automation_run WHERE workspace_id = ?', workspaceId), 2);
    assert.equal(count(deps, "SELECT COUNT(*) AS n FROM automation_run WHERE workspace_id = ? AND error_code = 'permission_denied'", workspaceId), 0);
  }
});

test('the right is for one verb: every other one refuses `system`, under the clock\'s own origin too', () => {
  const { deps, workspaceId } = workspace('sr-verb');
  invite(deps, workspaceId, 'viewer', 'sr-verb');
  const before = count(deps, 'SELECT total_changes() AS n');
  let asked = 0;
  withOrigin(scheduledOrigin('timed_rules'), (origin) => {
    for (const action of ACTIONS) {
      if (action.name === 'run_due_automations' || action.run === undefined) continue;
      const asClock = action.run({ ...deps, actor: 'system', origin }, { workspaceId });
      const asSystem = action.run({ ...deps, actor: 'system' }, { workspaceId });
      if (asSystem.ok || asSystem.error !== 'permission_denied') continue;
      asked += 1;
      assert.equal(asClock.ok, false, action.name);
      assert.equal(asClock.error, 'permission_denied', action.name);
    }
  });
  assert.ok(asked > 300, `only ${asked} verbs reached the gate`);
  assert.equal(count(deps, 'SELECT total_changes() AS n'), before, 'nothing was written');
});

test('nobody else gets the right: another actor, no origin, another step, a forged or an ended origin', () => {
  const { deps, workspaceId, accId } = workspace('sr-who');
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-who-rule');
  invite(deps, workspaceId, 'viewer', 'sr-who');
  const ask = (over) => getAction('run_due_automations').run({ ...deps, ...over }, { workspaceId });
  const kept = scheduledOrigin('timed_rules');
  withOrigin(kept, () => {});
  const cases = {
    'system without the origin': { actor: 'system' },
    'a stranger with the origin': { actor: 'member:u_eve', origin: scheduledOrigin('timed_rules') },
    'a literal': { actor: 'system', origin: { kind: 'scheduled', step: 'timed_rules' } },
    'a copy': { actor: 'system', origin: { ...scheduledOrigin('timed_rules') } },
    'an ended origin': { actor: 'system', origin: kept },
    ...Object.fromEntries(SCHEDULED_STEP_IDS.filter((s) => s !== 'timed_rules').map((s) => [`the step ${s}`, { actor: 'system', origin: scheduledOrigin(s) }])),
  };
  for (const [name, over] of Object.entries(cases)) assert.equal(ask(over).error, 'permission_denied', name);
  assert.equal(count(deps, ENTRIES, workspaceId), 0);
  assert.equal(ask({ actor: 'system', origin: scheduledOrigin('timed_rules') }).ok, true, 'control: the clock itself passes');
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
});

test('the clock adds nothing to a rule: an author who may not post posts nothing', () => {
  const { deps, workspaceId, accId } = workspace('sr-author');
  const days = withDays(deps);
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-author-rule');
  invite(deps, workspaceId, 'viewer', 'sr-author');
  // The author becomes a member without the right to post (the agent seat stays an owner).
  const seat = call(deps, 'list_members', { workspaceId }).members.find((m) => m.actorId === 'studio');
  assert.equal(call(deps, 'set_role', { workspaceId, memberId: seat.memberId, role: 'viewer' }).ok, true);
  createScheduler(deps, { ...onlyRules, now: days.now }).tickOnce();
  assert.equal(count(deps, ENTRIES, workspaceId), 0);
  assert.deepEqual(runRows(deps, workspaceId).map((r) => [r.status, r.error_code, r.actor]), [['failed', 'permission_denied', 'studio']]);
});

test('weeks of silence end with one run, not one per missed day', () => {
  const { deps, workspaceId, accId } = workspace('sr-burst');
  const days = withDays(deps);
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-burst-rule');
  const scheduler = createScheduler(deps, { ...onlyRules, now: days.now });
  scheduler.tickOnce();
  invite(deps, workspaceId, 'viewer', 'sr-burst');
  for (let i = 0; i < 40; i += 1) days.nextDay();
  scheduler.tickOnce();
  scheduler.tickOnce();
  assert.equal(count(deps, ENTRIES, workspaceId), 2);
});

// The other three sources give one run per open case, not one per rule (the CHANGELOG warns of it). Budgets are held in
// `test/costing/d239-costing.test.mjs`, warranties in `test/assets/an-events-automation.test.mjs`, on their own fixtures.
test('a rule for due tasks that stood still acts once for each open reminder, and never again', () => {
  const { deps, workspaceId, accId } = workspace('sr-tasks');
  defineRule(deps, workspaceId, { name: 'Fällig', event: 'task.due', tool: 'post_entry', template: postTemplate(accId) }, 'sr-tasks-rule');
  invite(deps, workspaceId, 'viewer', 'sr-tasks');
  const days = withDays(deps);
  for (const n of [1, 2, 3]) {
    const made = call(deps, 'tasks_create', { workspaceId, title: `Erfundene Aufgabe ${n}`, assigneeUserId: 'studio', reminderAt: `2026-07-2${n}T08:00:00.000Z`, idempotencyKey: `sr-tasks-${n}` });
    assert.equal(made.ok, true, JSON.stringify(made));
  }
  for (let i = 0; i < 40; i += 1) days.nextDay();
  const scheduler = createScheduler(deps, { ...onlyRules, now: days.now });
  scheduler.tickOnce();
  scheduler.tickOnce();
  assert.equal(count(deps, ENTRIES, workspaceId), 3);
});

test('automations.scheduler_role = none leaves the agent its own door: under its rights and the approval settings', () => {
  const { deps, workspaceId, accId } = workspace('sr-agent');
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-agent-rule');
  invite(deps, workspaceId, 'viewer', 'sr-agent');
  set(deps, workspaceId, 'automations.scheduler_role', 'none', 'sr-agent-1');
  const agent = { ...deps, actor: 'agent' };
  runGoverned(agent, getAction('run_due_automations'), { workspaceId });
  assert.equal(count(deps, ENTRIES, workspaceId), 0, 'the default setting drafts it');
  assert.equal(call(deps, 'set_agent_dial', { workspaceId, capability: 'customize', level: 'auto', idempotencyKey: 'sr-agent-2' }).ok, true);
  assert.equal(runGoverned(agent, getAction('run_due_automations'), { workspaceId }).ok, true);
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
});

test('automations.scheduler_role = none: the clock starts nothing, a person still does; the page is told which setting', () => {
  const { deps, workspaceId, accId } = workspace('sr-none');
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-none-rule');
  invite(deps, workspaceId, 'viewer', 'sr-none');
  const agent = call({ ...deps, actor: 'agent' }, 'settings_set', { workspaceId, key: 'automations.scheduler_role', value: 'none', idempotencyKey: 'sr-none-a' });
  assert.equal(agent.error, 'human_only');
  set(deps, workspaceId, 'automations.scheduler_role', 'none', 'sr-none-1');
  const scheduler = createScheduler(deps, onlyRules);
  scheduler.tickOnce();
  assert.equal(count(deps, ENTRIES, workspaceId), 0);
  assert.equal(getAction('run_due_automations').run({ ...deps, actor: 'system', origin: scheduledOrigin('timed_rules') }, { workspaceId }).error, 'permission_denied');
  assert.deepEqual(call(deps, 'list_automation_rules', { workspaceId }).timedRules, { state: 'off', rules: 1, setting: 'automations.scheduler_role' });
  assert.equal(call(deps, 'attention_list', { workspaceId }).items.some((i) => i.queueId === 'automation_clock'), false, 'a choice is not a task');
  assert.equal(call(deps, 'run_due_automations', { workspaceId }).ok, true);
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
  set(deps, workspaceId, 'automations.scheduler_role', 'tick', 'sr-none-2');
  set(deps, workspaceId, 'automation.scheduler', 'off', 'sr-none-3');
  assert.deepEqual(call(deps, 'list_automation_rules', { workspaceId }).timedRules, { state: 'off', rules: 1, setting: 'automation.scheduler' });
});

test('a setting that cannot be read starts nothing', () => {
  const { deps, workspaceId, accId } = workspace('sr-stale');
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-stale-rule');
  deps.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'automations.scheduler_role', '{', '2026-07-01T00:00:00.000Z', 'studio')").run(workspaceId);
  const heard = [];
  let kept = false;
  const scheduler = createScheduler({ ...deps, diagnostics: { record: (e) => kept && heard.push(e.code) > 0 } }, onlyRules);
  scheduler.tickOnce(); // the log is off: nothing is kept, so nothing counts as said
  kept = true;
  scheduler.tickOnce();
  scheduler.tickOnce(); // and says so once a day, not once a minute
  assert.equal(count(deps, ENTRIES, workspaceId), 0);
  assert.deepEqual(heard, ['timed_rules_failed']);
  assert.equal(call(deps, 'list_automation_rules', { workspaceId }).timedRules.state, 'off');
});

test('a refused tick is written down once, stands on the page and in the Pendenzen, and ends with the next good one', () => {
  const { deps, workspaceId, accId } = workspace('sr-refused');
  const other = workspaceOf(deps, 'sr-refused-b');
  const days = withDays(deps);
  const REFUSALS = 'SELECT error_code, started_at, ended_at FROM automation_tick_refusal WHERE workspace_id = ? ORDER BY rowid';
  const refusals = (id) => deps.store.db.prepare(REFUSALS).all(id).map((r) => ({ ...r }));
  const heard = [];
  const loud = { ...deps, diagnostics: { record: (e) => heard.push(e.code) } };
  Object.defineProperty(loud, 'clock', { get: () => deps.clock });
  let answer = { ok: false, error: 'permission_denied' };
  const scheduler = createScheduler(loud, { ...onlyRules, now: days.now, runDue: (id) => (id === workspaceId ? answer : { ok: true }) });
  const state = () => call(deps, 'list_automation_rules', { workspaceId }).timedRules;
  const items = (id = workspaceId) => call(deps, 'attention_list', { workspaceId: id }).items.filter((i) => i.queueId === 'automation_clock');

  scheduler.tickOnce();
  assert.equal(items().length, 0, 'no rule waits for the clock, so there is nothing to do');
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-refused-rule');
  const since = deps.clock.now();
  days.nextDay();
  scheduler.tickOnce();
  scheduler.tickOnce();
  assert.deepEqual(refusals(workspaceId), [{ error_code: 'permission_denied', started_at: since, ended_at: null }]);
  assert.deepEqual(heard, ['timed_rules_refused'], 'the log hears it once, not once a minute');
  assert.deepEqual(state(), { state: 'refused', rules: 1, error: 'permission_denied', since });
  assert.deepEqual(items().map((i) => [i.reasonCode, i.since, i.deepLink.route]), [['permission_denied', since, '/automations']]);
  // The other book waits for the clock too, with two rules: neither the refusal nor the count crosses over.
  const otherAcc = (n) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(other, n).id;
  for (const n of [1, 2]) defineRule(deps, other, { name: `Andere ${n}`, event: 'schedule.daily', tool: 'post_entry', template: postTemplate(otherAcc, n) }, `sr-refused-o${n}`);
  assert.deepEqual([refusals(other), items(other)], [[], []], 'no other book hears of it');
  assert.deepEqual(call(deps, 'list_automation_rules', { workspaceId: other }).timedRules, { state: 'on', rules: 2 });
  assert.equal(state().rules, 1);
  // The other book is refused and gets through again: this one stays refused.
  for (const next of [{ ok: false, error: 'permission_denied' }, { ok: true }]) {
    createScheduler(deps, { ...onlyRules, now: days.now, listWorkspaceIds: () => [other], runDue: () => next }).tickOnce();
  }
  assert.deepEqual([refusals(other).length, refusals(workspaceId)[0].ended_at], [1, null]);

  for (const passing of ['store_busy', 'book_held', 'schema_newer_than_runtime', 'workspace_archived']) {
    answer = { ok: false, error: passing };
    scheduler.tickOnce();
    assert.equal(state().error, 'permission_denied', `${passing} says nothing about the refusal`);
  }
  days.nextDay();
  const changed = deps.clock.now();
  answer = { ok: false, error: 'unexpected_error' };
  scheduler.tickOnce();
  days.nextDay();
  assert.deepEqual(refusals(workspaceId).map((r) => [r.error_code, r.ended_at !== null]), [['permission_denied', true], ['unexpected_error', false]]);
  answer = { ok: true };
  scheduler.tickOnce();
  assert.deepEqual([state(), items()], [{ state: 'on', rules: 1 }, []]);
  assert.deepEqual(refusals(workspaceId).map((r) => r.ended_at), [changed, deps.clock.now()], 'the rows stay, each closed once, on its own day');
});

test('a rule that breaks the whole tick is a refusal too, in a real run', () => {
  const { deps, workspaceId, accId } = workspace('sr-broken');
  defineRule(deps, workspaceId, { name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId) }, 'sr-broken-rule');
  deps.store.db.exec("CREATE TRIGGER sr_break BEFORE UPDATE OF last_fired_at ON automation_rule BEGIN SELECT RAISE(ABORT, 'broken'); END");
  const scheduler = createScheduler(deps, onlyRules);
  scheduler.tickOnce();
  assert.equal(call(deps, 'list_automation_rules', { workspaceId }).timedRules.error, 'unexpected_error');
  deps.store.db.exec('DROP TRIGGER sr_break');
  scheduler.tickOnce();
  assert.equal(call(deps, 'list_automation_rules', { workspaceId }).timedRules.state, 'on');
  assert.equal(count(deps, ENTRIES, workspaceId), 1, 'and the day is still posted once');
});

test('one book that cannot be read never keeps the next from its turn', () => {
  const { deps, workspaceId } = workspace('sr-next');
  const other = workspaceOf(deps, 'sr-next-b');
  const seen = [];
  createScheduler(deps, { ...onlyRules, listWorkspaceIds: () => [workspaceId, other], runDue: (id) => { seen.push(id); if (id === workspaceId) throw new Error('kaputt'); } }).tickOnce();
  assert.deepEqual(seen, [workspaceId, other]);
});

test('a reader sees that the clock is refused; a non-member sees nothing', () => {
  const { deps, workspaceId } = workspaceWhereActorHolds('viewer', 'sr-read');
  assert.equal(call(deps, 'list_automation_rules', { workspaceId }).timedRules.state, 'on');
  assert.equal(call({ ...deps, actor: 'member:u_eve' }, 'list_automation_rules', { workspaceId }).error, 'permission_denied');
});

/** A second book on the same store, without its two checklist rules. */
function workspaceOf(deps, seed) {
  const made = mintWorkspace(deps, 'Andere Muster GmbH', `${seed}-ws`).workspaceId;
  retireSeededChecklistRules(deps, made);
  return made;
}
