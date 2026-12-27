/**
 * The same rule twice does its work once (S4 of ERP-ERRORS-2312, second half).
 *
 * Two rules with the same trigger, condition, action and inputs each fired, so an invoice went out twice. Saving or
 * switching on the second is refused now, and a pair a book already holds acts once per occurrence.
 * Counted on `journal_entry`, never on a return value.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { call, count, defineRule, postTemplate, runRows, workspace, workspaceWhereActorHolds } from './support.mjs';

const ENTRIES = 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?';
const RULES = "SELECT COUNT(*) AS n FROM automation_rule WHERE workspace_id = ? AND id NOT LIKE 'builtin:%'";

const spec = (accId, over = {}) => ({ name: 'Täglich', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId), ...over });
const create = (deps, workspaceId, s, key) =>
  call(deps, 'create_automation_rule', { workspaceId, name: s.name, trigger: { event: s.event }, action: { tool: s.tool, inputTemplate: s.template }, ...(s.condition !== undefined ? { condition: s.condition } : {}), ...(s.enabled !== undefined ? { enabled: s.enabled } : {}), idempotencyKey: key });
const allow = (deps, workspaceId, value, key) => assert.equal(call(deps, 'settings_set', { workspaceId, key: 'automation.same_rule', value, idempotencyKey: key }).ok, true);

/** A book that holds the same rule twice, as books from before this repair may. */
function pair(seed, over = {}, event = 'schedule.daily') {
  const { deps, workspaceId, accId } = workspace(seed);
  const first = defineRule(deps, workspaceId, spec(accId, { event }), `${seed}-1`);
  const second = defineRule(deps, workspaceId, spec(accId, { event, ...over, template: { ...postTemplate(accId), description: 'andere' } }), `${seed}-2`);
  deps.store.db.prepare('UPDATE automation_rule SET action_input = (SELECT action_input FROM automation_rule WHERE id = ?) WHERE id = ?').run(first, second);
  return { deps, workspaceId, accId, first, second };
}

test('two equal rules in a book post one entry per occurrence, and the run log says why the second did nothing', () => {
  const { deps, workspaceId } = pair('sm-pair');
  for (let i = 0; i < 3; i += 1) assert.equal(call(deps, 'run_due_automations', { workspaceId }).ok, true);
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
  assert.deepEqual(runRows(deps, workspaceId).map((r) => r.status).sort(), ['ok', 'suppressed_same']);
});

test('an event does its work once too, and once more for the next record', () => {
  const { deps, workspaceId, accId } = workspace('sm-event');
  const s = spec(accId, { event: 'contact.created' });
  allow(deps, workspaceId, 'allow', 'sm-event-a');
  assert.equal(create(deps, workspaceId, s, 'sm-event-1').ok, true);
  assert.equal(create(deps, workspaceId, s, 'sm-event-2').ok, true, 'allow: the second is saved');
  allow(deps, workspaceId, 'refuse', 'sm-event-b');
  for (const n of [1, 2]) {
    const made = call(deps, 'create_contact', { workspaceId, name: `Muster ${n} AG`, kind: 'company', partyRole: 'customer', idempotencyKey: `sm-event-c${n}` });
    assert.equal(made.ok, true, JSON.stringify(made));
    assert.equal(count(deps, ENTRIES, workspaceId), n);
  }
});

test('allow: both act', () => {
  const { deps, workspaceId } = pair('sm-allow');
  allow(deps, workspaceId, 'allow', 'sm-allow-1');
  call(deps, 'run_due_automations', { workspaceId });
  assert.equal(count(deps, ENTRIES, workspaceId), 2);
});

test('saving it again is refused and names the rule that is there, whatever the name, the key order or the switch', () => {
  const { deps, workspaceId, accId } = workspace('sm-save');
  const s = spec(accId, { condition: { all: [{ field: 'schedule.dueAt', op: 'ne', value: 'nie' }] } });
  const first = create(deps, workspaceId, s, 'sm-save-1');
  assert.equal(first.ok, true, JSON.stringify(first));
  const turned = { ...s, name: 'Anders', template: Object.fromEntries(Object.entries(s.template).reverse()) };
  const again = create(deps, workspaceId, turned, 'sm-save-2');
  assert.deepEqual([again.error, again.ruleId, again.name, again.enabled], ['same_rule_exists', first.rule.ruleId, 'Täglich', true]);
  assert.equal(create(deps, workspaceId, { ...turned, enabled: false }, 'sm-save-3').error, 'same_rule_exists');
  assert.equal(create({ ...deps, actor: 'agent' }, workspaceId, turned, 'sm-save-4').error, 'same_rule_exists');
  assert.equal(count(deps, RULES, workspaceId), 1);
  assert.equal(create(deps, workspaceId, s, 'sm-save-1').rule.ruleId, first.rule.ruleId, 'a repeated call still answers with its own rule');
});

test('another trigger, condition, amount or an archived rule is no obstacle', () => {
  const { deps, workspaceId, accId } = workspace('sm-other');
  const s = spec(accId);
  const first = create(deps, workspaceId, s, 'sm-other-1').rule.ruleId;
  const others = [
    spec(accId, { event: 'schedule.weekly' }),
    spec(accId, { condition: { all: [{ field: 'schedule.dueAt', op: 'ne', value: 'nie' }] } }),
    spec(accId, { template: postTemplate(accId, 2501) }),
  ];
  others.forEach((o, i) => assert.equal(create(deps, workspaceId, o, `sm-other-o${i}`).ok, true));
  assert.equal(call(deps, 'archive_automation_rule', { workspaceId, ruleId: first }).ok, true);
  assert.equal(create(deps, workspaceId, s, 'sm-other-2').ok, true);
});

test('no edit and no switch makes a second one; a rename and a rule that is on already are free', () => {
  const { deps, workspaceId, accId, first, second } = pair('sm-edit', { enabled: false });
  assert.equal(call(deps, 'enable_automation_rule', { workspaceId, ruleId: second }).error, 'same_rule_exists');
  assert.equal(call(deps, 'enable_automation_rule', { workspaceId, ruleId: first }).ok, true);
  assert.equal(call(deps, 'update_automation_rule', { workspaceId, ruleId: second, patch: { name: 'Neu' }, idempotencyKey: 'sm-edit-n' }).ok, true);
  const third = create(deps, workspaceId, spec(accId, { template: postTemplate(accId, 99) }), 'sm-edit-3').rule.ruleId;
  const edited = call(deps, 'update_automation_rule', { workspaceId, ruleId: third, patch: { action: { inputTemplate: postTemplate(accId) } }, idempotencyKey: 'sm-edit-u' });
  assert.equal(edited.error, 'same_rule_exists');
  assert.equal(call(deps, 'disable_automation_rule', { workspaceId, ruleId: first }).ok, true);
  assert.equal(call(deps, 'enable_automation_rule', { workspaceId, ruleId: second }).ok, true, 'with the first one off, the second may run');
});

test('a run that failed did nothing, so the other rule still acts', () => {
  const { deps, workspaceId, first } = pair('sm-fail');
  deps.store.db.prepare("UPDATE automation_rule SET created_by = 'member:u_gone' WHERE id = ?").run(first);
  const invited = call(deps, 'invite_member', { workspaceId, email: 'sm-fail@muster.example', role: 'viewer', idempotencyKey: 'sm-fail-i' });
  assert.equal(invited.ok, true);
  call(deps, 'run_due_automations', { workspaceId });
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
  assert.deepEqual(runRows(deps, workspaceId).map((r) => [r.status, r.error_code]).sort(), [['failed', 'permission_denied'], ['ok', null]]);
});

test('a rule archived and made again on the day it ran does not run that day again', () => {
  const { deps, workspaceId, accId } = workspace('sm-again');
  const s = spec(accId);
  const first = create(deps, workspaceId, s, 'sm-again-1').rule.ruleId;
  call(deps, 'run_due_automations', { workspaceId });
  call(deps, 'archive_automation_rule', { workspaceId, ruleId: first });
  assert.equal(create(deps, workspaceId, s, 'sm-again-2').ok, true);
  call(deps, 'run_due_automations', { workspaceId });
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
});

test('who may not know the inputs learns nothing by trying: no refusal, and a plain failure in the run log', () => {
  const { deps, workspaceId, accId } = workspaceWhereActorHolds('viewer', 'sm-guess', 'agent');
  const role = call(deps, 'define_role', { workspaceId, name: 'Regeln', capabilities: ['read_books', 'read_automations', 'manage_automations'], idempotencyKey: 'sm-guess-r' });
  assert.equal(role.ok, true, JSON.stringify(role));
  assert.equal(create(deps, workspaceId, spec(accId), 'sm-guess-1').ok, true);
  const seat = call(deps, 'list_members', { workspaceId }).members.find((m) => m.actorId === 'agent');
  assert.equal(call(deps, 'set_role', { workspaceId, memberId: seat.memberId, role: role.roleId ?? role.role?.roleId }).ok, true);
  const guessed = create({ ...deps, actor: 'agent' }, workspaceId, spec(accId), 'sm-guess-2');
  assert.equal(guessed.ok, true, JSON.stringify(guessed));
  deps.store.db.prepare('UPDATE automation_rule SET enabled = 1 WHERE id = ?').run(guessed.rule.ruleId);
  call(deps, 'run_due_automations', { workspaceId });
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
  assert.deepEqual(runRows(deps, workspaceId).find((r) => r.rule_id === guessed.rule.ruleId).status, 'failed');
});

test('another book with the same rule is another book', () => {
  const a = pair('sm-tenant');
  const { workspaceId: b } = call(a.deps, 'create_workspace', { name: 'Zweite Muster GmbH', idempotencyKey: 'sm-tenant-b' });
  const acc = (n) => a.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(b, n).id;
  assert.equal(create(a.deps, b, spec(acc), 'sm-tenant-1').ok, true);
  call(a.deps, 'run_due_automations', { workspaceId: a.workspaceId });
  call(a.deps, 'run_due_automations', { workspaceId: b });
  assert.deepEqual([count(a.deps, ENTRIES, a.workspaceId), count(a.deps, ENTRIES, b)], [1, 1]);
});

test('the same words in another book, byte for byte, are no obstacle to saving', () => {
  const { deps, workspaceId } = workspace('sm-tenant-save');
  const { workspaceId: b } = call(deps, 'create_workspace', { name: 'Zweite Muster GmbH', idempotencyKey: 'sm-ts-b' });
  const task = { name: 'Aufgabe', event: 'contact.created', tool: 'tasks_create', template: { title: 'Willkommen vorbereiten', assigneeUserId: 'studio' } };
  assert.equal(create(deps, workspaceId, task, 'sm-ts-1').ok, true);
  const other = create(deps, b, task, 'sm-ts-2');
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.equal(create(deps, b, task, 'sm-ts-3').error, 'same_rule_exists');
});

test('switching on what is on already changes nothing and is no refusal, also in a pair', () => {
  const { deps, workspaceId, second } = pair('sm-on');
  const again = call(deps, 'enable_automation_rule', { workspaceId, ruleId: second });
  assert.equal(again.ok, true, JSON.stringify(again));
});

/** The same tests with a clock that moves by days. */
function moving(deps, day) {
  let today = day;
  deps.clock = { ...deps.clock, now: () => `${today}T09:00:00.000Z` };
  return (next) => { today = next; };
}
const tick = (deps, workspaceId) => assert.equal(call(deps, 'run_due_automations', { workspaceId }).ok, true);
const days = (from, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));

for (const [event, start, late, from, count_, expected] of [
  ['schedule.weekly', '2026-07-20', '2026-07-22', '2026-07-23', 28, 5],
  ['schedule.monthly', '2026-07-20', '2026-07-22', '2026-07-23', 45, 3],
]) {
  test(`${event}: two rules started on different days act once per ${event.slice(9)} period between them`, () => {
    const { deps, workspaceId, second } = pair(`sm-${event}`, {}, event);
    const go = moving(deps, start);
    const on = deps.store.db.prepare('UPDATE automation_rule SET enabled = ? WHERE id = ?');
    on.run(0, second);
    tick(deps, workspaceId);
    on.run(1, second);
    go(late);
    tick(deps, workspaceId);
    for (const day of days(from, count_)) { go(day); tick(deps, workspaceId); }
    assert.equal(count(deps, ENTRIES, workspaceId), expected);
    assert.ok(runRows(deps, workspaceId).some((r) => r.status === 'suppressed_same'));
  });
}

test('what was done counts, not how the rule reads now: a correction made anew acts, the old text saved anew does not', () => {
  const { deps, workspaceId, accId } = workspace('sm-work');
  const amount = (n) => spec(accId, { event: 'schedule.monthly', template: postTemplate(accId, n) });
  const first = create(deps, workspaceId, amount(2500), 'sm-work-1').rule.ruleId;
  tick(deps, workspaceId);
  const edited = call(deps, 'update_automation_rule', { workspaceId, ruleId: first, patch: { action: { inputTemplate: postTemplate(accId, 9900) } }, idempotencyKey: 'sm-work-u' });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.equal(create(deps, workspaceId, amount(2500), 'sm-work-2').ok, true, 'no rule reads like this any more');
  tick(deps, workspaceId);
  assert.equal(count(deps, ENTRIES, workspaceId), 1, 'the 25.00 of this month are booked already');
  call(deps, 'archive_automation_rule', { workspaceId, ruleId: first });
  assert.equal(create(deps, workspaceId, amount(9900), 'sm-work-3').ok, true);
  tick(deps, workspaceId);
  assert.equal(count(deps, ENTRIES, workspaceId), 2, 'the 99.00 were never booked');
});

test('the refusal is no memo: the same key goes through once the other rule is gone, or under allow, an edit and a Vorschlag too', () => {
  const { deps, workspaceId, accId } = workspace('sm-memo');
  const other = create(deps, workspaceId, spec(accId), 'sm-memo-1').rule.ruleId;
  const agent = { ...deps, actor: 'agent' };
  const s = spec(accId);
  const drafted = runGoverned(agent, getAction('create_automation_rule'), { workspaceId, name: 'Vom Agenten', trigger: { event: s.event }, action: { tool: s.tool, inputTemplate: s.template }, idempotencyKey: 'sm-memo-d' });
  assert.equal(typeof drafted.actionId, 'string', JSON.stringify(drafted));
  const release = (key) => call(deps, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId, idempotencyKey: key });
  assert.equal(release('sm-memo-a1').error, 'same_rule_exists');
  assert.equal(create(deps, workspaceId, s, 'sm-memo-2').error, 'same_rule_exists');
  const third = create(deps, workspaceId, spec(accId, { template: postTemplate(accId, 77) }), 'sm-memo-3').rule.ruleId;
  const edit = () => call(deps, 'update_automation_rule', { workspaceId, ruleId: third, patch: { action: { inputTemplate: s.template } }, idempotencyKey: 'sm-memo-u' });
  assert.equal(edit().error, 'same_rule_exists');
  assert.equal(count(deps, RULES, workspaceId), 2);

  allow(deps, workspaceId, 'allow', 'sm-memo-s1');
  assert.equal(edit().ok, true, 'allowed now');
  allow(deps, workspaceId, 'refuse', 'sm-memo-s2');
  for (const ruleId of [other, third]) call(deps, 'archive_automation_rule', { workspaceId, ruleId });
  const released = release('sm-memo-a1');
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(count(deps, `${RULES} AND archived = 0`, workspaceId), 1);
});

test('inputs the engine sets itself make no difference, the action does', () => {
  const { deps, workspaceId, accId } = workspace('sm-engine');
  assert.equal(create(deps, workspaceId, spec(accId), 'sm-engine-1').ok, true);
  const own = spec(accId, { template: { ...postTemplate(accId), workspaceId, idempotencyKey: 'eigen' } });
  assert.equal(create(deps, workspaceId, own, 'sm-engine-2').error, 'same_rule_exists');
  const title = { title: 'Nachsehen', assigneeUserId: 'studio' };
  assert.equal(create(deps, workspaceId, spec(accId, { tool: 'tasks_create', template: title }), 'sm-engine-3').ok, true);
  const off = create(deps, workspaceId, spec(accId, { template: postTemplate(accId, 5), enabled: false }), 'sm-engine-4');
  assert.equal(off.ok, true);
  assert.equal(create(deps, workspaceId, spec(accId, { template: postTemplate(accId, 5) }), 'sm-engine-5').error, 'same_rule_exists', 'one that is off stands in the book too');
});

test('a run stuck in running keeps the work; one skipped by its condition does not', () => {
  const { deps, workspaceId, first } = pair('sm-stuck');
  tick(deps, workspaceId);
  deps.store.db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE rule_id = ?").run(first);
  deps.store.db.prepare("DELETE FROM automation_run WHERE status = 'suppressed_same'").run();
  deps.store.db.prepare('UPDATE automation_rule SET last_fired_at = NULL, last_served = NULL WHERE workspace_id = ?').run(workspaceId);
  tick(deps, workspaceId);
  assert.deepEqual([count(deps, ENTRIES, workspaceId), runRows(deps, workspaceId).map((r) => r.status).sort()], [1, ['running', 'suppressed_same']]);
});

test('three equal rules: the next takes over from one that failed, and the last does nothing', () => {
  const { deps, workspaceId, first, second } = pair('sm-three');
  const third = defineRule(deps, workspaceId, spec(workspaceAcc(deps, workspaceId), { template: { x: 1, date: '2026-01-31', source: 'manual', lines: [] }, tool: 'post_entry' }), 'sm-three-3');
  deps.store.db.prepare('UPDATE automation_rule SET action_input = (SELECT action_input FROM automation_rule WHERE id = ?) WHERE id = ?').run(first, third);
  deps.store.db.prepare("UPDATE automation_rule SET created_by = 'member:u_gone' WHERE id = ?").run(first);
  call(deps, 'invite_member', { workspaceId, email: 'sm-three@muster.example', role: 'viewer', idempotencyKey: 'sm-three-i' });
  tick(deps, workspaceId);
  assert.equal(count(deps, ENTRIES, workspaceId), 1);
  const by = (id) => runRows(deps, workspaceId).find((r) => r.rule_id === id).status;
  assert.deepEqual([by(first), by(second), by(third)], ['failed', 'ok', 'suppressed_same']);
});

test('a cascade stops at the same rule as at the rule itself', () => {
  const { deps, workspaceId } = workspace('sm-loop');
  const rules = [
    { name: 'Projekt', event: 'contact.created', tool: 'project_create', template: { name: 'Projekt', contactId: '{{result.contact.id}}' } },
    { name: 'Kontakt', event: 'project.created', tool: 'create_contact', template: { name: 'Aus dem Projekt', partyRole: 'customer' } },
  ];
  rules.forEach((r, i) => {
    const a = defineRule(deps, workspaceId, r, `sm-loop-${i}a`);
    const b = defineRule(deps, workspaceId, { ...r, template: { ...r.template, name: 'x' } }, `sm-loop-${i}b`);
    deps.store.db.prepare('UPDATE automation_rule SET action_input = (SELECT action_input FROM automation_rule WHERE id = ?) WHERE id = ?').run(a, b);
  });
  assert.equal(call(deps, 'create_contact', { workspaceId, name: 'Muster AG', partyRole: 'customer', idempotencyKey: 'sm-loop-c' }).ok, true);
  assert.equal(count(deps, 'SELECT COUNT(*) AS n FROM project WHERE workspace_id = ?', workspaceId), 1);
});

test('a reminder belongs to whoever acts: the same rule of two people reminds both', () => {
  const { deps, workspaceId } = workspace('sm-own');
  const s = { name: 'Nachfassen', event: 'contact.created', tool: 'deals_log_activity', template: { dealId: '{{result.contact.id}}', kind: 'note', body: 'Nachfassen' } };
  assert.equal(create(deps, workspaceId, s, 'sm-own-1').ok, true);
  assert.equal(create(deps, workspaceId, s, 'sm-own-2').error, 'same_rule_exists', 'twice by one person is still twice');
  assert.equal(create({ ...deps, actor: 'agent' }, workspaceId, s, 'sm-own-3').ok, true);
});

test('who rewrote a rule they may not read learns nothing from the run log either (automation.edit_keeps_author)', () => {
  const { deps, workspaceId, accId } = workspaceWhereActorHolds('viewer', 'sm-edit-guess', 'agent');
  const role = call(deps, 'define_role', { workspaceId, name: 'Regeln', capabilities: ['read_books', 'read_automations', 'manage_automations'], idempotencyKey: 'smg-r' });
  const seat = call(deps, 'list_members', { workspaceId }).members.find((m) => m.actorId === 'agent');
  assert.equal(call(deps, 'set_role', { workspaceId, memberId: seat.memberId, role: role.roleId ?? role.role?.roleId }).ok, true);
  assert.equal(call(deps, 'settings_set', { workspaceId, key: 'automation.edit_keeps_author', value: true, idempotencyKey: 'smg-s' }).ok, true);
  assert.equal(create(deps, workspaceId, spec(accId), 'smg-1').ok, true);
  const mine = create(deps, workspaceId, spec(accId, { template: postTemplate(accId, 11) }), 'smg-2').rule.ruleId;
  const guess = call({ ...deps, actor: 'agent' }, 'update_automation_rule', { workspaceId, ruleId: mine, patch: { action: { inputTemplate: postTemplate(accId) } }, idempotencyKey: 'smg-g' });
  assert.equal(guess.ok, true, JSON.stringify(guess));
  tick(deps, workspaceId);
  assert.deepEqual(runRows(deps, workspaceId).map((r) => r.status), ['ok', 'ok'], 'the right guess looks like a wrong one');
});

test('one database row per work: a second run with the key is refused whatever the code did, in its own book only', () => {
  const { deps, workspaceId, second } = pair('sm-index');
  tick(deps, workspaceId);
  const db = deps.store.db;
  const key = db.prepare("SELECT work_key FROM automation_run WHERE status = 'ok'").get().work_key;
  const put = (ws, rule, id) => db.prepare("INSERT INTO automation_run (id, workspace_id, rule_id, trigger_event, event_ref, status, action_tool, action_input, actor, started_at, work_key) VALUES (?, ?, ?, 'schedule.daily', ?, 'running', 'post_entry', '{}', 'studio', '2026-07-16T00:00:00.000Z', ?)").run(id, ws, rule, `ref-${id}`, key);
  assert.throws(() => put(workspaceId, second, 'r1'), /UNIQUE/);
  const b = call(deps, 'create_workspace', { name: 'Zweite Muster GmbH', idempotencyKey: 'sm-index-b' }).workspaceId;
  const rule = db.prepare('SELECT id FROM automation_rule WHERE workspace_id = ? LIMIT 1').get(b).id;
  put(b, rule, 'r2');
});

const workspaceAcc = (deps, workspaceId) => (n) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n).id;
