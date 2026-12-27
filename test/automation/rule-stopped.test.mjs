/** G01 US-G01.7 (gap anpassun-2): a rule that stops says so, in the rule list and in Pendenzen. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, defineRule, postTemplate, workspace, workspaceWhereActorHolds } from './support.mjs';

const NOBODY = { date: '2026-03-01', source: 'manual', lines: [{ account: 'acc_none', debit: 100 }, { account: 'acc_none', credit: 100 }] };

function book(seed, make = () => workspace(seed)) {
  const w = make();
  let now = '2026-03-10T08:00:00.000Z';
  w.deps.clock = { ...w.deps.clock, now: () => now };
  const ask = (verb, input = {}, deps = w.deps) => call(deps, verb, { workspaceId: w.workspaceId, ...input });
  return {
    ...w,
    ask,
    at: (iso) => { now = iso; },
    tick: () => assert.equal(ask('run_due_automations').ok, true),
    stopped: (ruleId) => ask('get_automation_rule', { ruleId }).rule.stopped,
    items: (deps = w.deps) => ask('attention_list', {}, deps).items.filter((i) => i.queueId === 'automation_stopped'),
  };
}

test('a rule that fails is told once, with its name, since when, how often and the code; a success ends it', () => {
  const b = book('rs-a');
  const ruleId = defineRule(b.deps, b.workspaceId, { name: 'Miete buchen', event: 'schedule.daily', tool: 'post_entry', template: NOBODY }, 'rs-a1');
  assert.equal(b.stopped(ruleId), null, 'no run yet');
  for (const day of ['10', '11', '12']) { b.at(`2026-03-${day}T08:00:00.000Z`); b.tick(); }
  const stop = b.stopped(ruleId);
  assert.deepEqual([stop.since, stop.times], ['2026-03-10T08:00:00.000Z', 3]);
  const [item, ...more] = b.items();
  assert.equal(more.length, 0);
  assert.deepEqual([item.entityId, item.titleParams, item.reasonCode, item.since], [ruleId, { rule: 'Miete buchen', count: 3 }, stop.error, stop.since]);

  // Repaired: the notice goes with the change, and stays away once the rule works.
  b.at('2026-03-12T09:00:00.000Z');
  assert.equal(b.ask('update_automation_rule', { ruleId, patch: { action: { tool: 'post_entry', inputTemplate: postTemplate(b.accId) } } }).ok, true);
  assert.equal(b.items().length, 0);
  b.at('2026-03-13T08:00:00.000Z');
  b.tick();
  assert.equal(b.stopped(ruleId), null);
});

test('a false condition does not end it, switching off does', () => {
  const b = book('rs-b');
  const ruleId = defineRule(b.deps, b.workspaceId, { name: 'R', event: 'schedule.daily', tool: 'post_entry', template: NOBODY }, 'rs-b1');
  b.tick();
  b.deps.store.db.prepare(`INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at)
    VALUES ('arun_skip', ?, ?, 'schedule.daily', 'later', 'skipped_condition', 'post_entry', '{}', 'studio', '2026-03-11T08:00:00.000Z')`).run(b.workspaceId, ruleId);
  assert.equal(b.stopped(ruleId).times, 1);
  b.ask('disable_automation_rule', { ruleId });
  assert.equal(b.stopped(ruleId), null);
  assert.equal(b.items().length, 0);
});

test('a run that never came back is told after a quarter of an hour, one under way is not', () => {
  const b = book('rs-c');
  const ruleId = defineRule(b.deps, b.workspaceId, { name: 'R', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(b.accId) }, 'rs-c1');
  b.tick();
  b.deps.store.db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE rule_id = ?").run(ruleId);
  b.at('2026-03-10T08:10:00.000Z');
  assert.equal(b.stopped(ruleId), null);
  b.at('2026-03-10T08:15:00.000Z');
  assert.equal(b.stopped(ruleId).error, 'run_hangs');
});

test('the setting keeps it out of Pendenzen, never out of the rule list', () => {
  const b = book('rs-d');
  const ruleId = defineRule(b.deps, b.workspaceId, { name: 'R', event: 'schedule.daily', tool: 'post_entry', template: NOBODY }, 'rs-d1');
  b.tick();
  assert.equal(b.items().length, 1);
  assert.equal(b.ask('settings_set', { key: 'automation.failure_notice', value: false, idempotencyKey: 'rs-d2' }).ok, true);
  assert.equal(b.items().length, 0);
  assert.equal(b.stopped(ruleId).times, 1);
});

test('only who may see the automations is told, and only of their company', () => {
  const b = book('rs-e', () => workspaceWhereActorHolds('viewer', 'rs-e'));
  defineRule(b.deps, b.workspaceId, { name: 'Geheime Regel', event: 'schedule.daily', tool: 'post_entry', template: NOBODY }, 'rs-e1');
  b.tick();
  assert.equal(b.items().length, 1);
  const role = b.ask('define_role', { name: 'Nur Kontakte', capabilities: ['read_master_data'], idempotencyKey: 'rs-e2' });
  assert.equal(role.ok, true, JSON.stringify(role));
  assert.equal(b.ask('set_role', { memberId: b.memberId, role: role.roleId }).ok, true);
  const seat = { ...b.deps, actor: 'agent' };
  assert.ok(!JSON.stringify(call(seat, 'attention_list', { workspaceId: b.workspaceId })).includes('Geheime Regel'));
  const other = call(b.deps, 'create_workspace', { name: 'Andere GmbH', idempotencyKey: 'rs-e3' });
  assert.ok(!JSON.stringify(call(b.deps, 'attention_list', { workspaceId: other.workspaceId })).includes('Geheime Regel'));
});

test('ten thousand failures cost one look, not a freeze, and count from the last success', () => {
  const b = book('rs-f');
  const ruleId = defineRule(b.deps, b.workspaceId, { name: 'R', event: 'schedule.daily', tool: 'post_entry', template: NOBODY }, 'rs-f1');
  const add = b.deps.store.db.prepare(`INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, error_code, actor, started_at)
    VALUES (?, ?, ?, 'schedule.daily', ?, ?, 'post_entry', '{}', 'x', 'studio', ?)`);
  b.deps.store.tx(() => {
    for (let i = 0; i < 10_000; i += 1) add.run(`arun_f${i}`, b.workspaceId, ruleId, `f${i}`, i === 99 ? 'ok' : 'failed', new Date(Date.parse('2026-04-01T00:00:00.000Z') + i * 1000).toISOString());
  });
  const from = performance.now();
  assert.deepEqual([b.stopped(ruleId).times, b.stopped(ruleId).since], [9900, '2026-04-01T00:01:40.000Z']);
  assert.equal(b.items()[0].titleParams.count, 9900);
  // The quadratic form took over sixteen seconds here.
  assert.ok(performance.now() - from < 3000, `${performance.now() - from} ms`);
});
