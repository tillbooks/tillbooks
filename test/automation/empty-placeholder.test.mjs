// G01, benchmark of 26.12.2026 (docs/ux/benchmarks/automatisierung-till.md D2, D5, D6, D7). Three repairs of the engine:
//  - a place of a rule's template that the event does not carry is NAMED on the run (it used to be sent as nothing
//    with status ok and no word), and `automation.empty_placeholder` = `fail` sends nothing instead;
//  - another action starts with no inputs (the stored ones were written for the action before);
//  - the run log can be read past its newest page (`offset`, `more`).
// Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call as run, workspace } from './support.mjs';

let seed = 0;
function boot(at = '2026-03-02T08:00:00.000Z') {
  const { deps, workspaceId } = workspace(`empty-${++seed}`);
  let now = at;
  deps.clock = { ...deps.clock, now: () => new Date(now).toISOString() };
  const call = (tool, input = {}) => run(deps, tool, { workspaceId, ...input });
  return { call, deps, later: (days) => { now = new Date(Date.parse(now) + days * 86_400_000).toISOString(); } };
}
let key = 0;
const k = () => `k-${++key}`;

/** A rule: when a contact is created, create a task whose title and description read places of the event. */
function ruleOnContact(call, inputTemplate, when = {}) {
  const made = call('create_automation_rule', {
    name: 'Aufgabe bei neuem Kontakt',
    trigger: { event: 'contact.created', ...when },
    action: { tool: 'tasks_create', inputTemplate: { assigneeUserId: 'studio', ...inputTemplate } },
    enabled: true,
    idempotencyKey: k(),
  });
  assert.equal(made.ok, true, JSON.stringify(made));
  return made.rule.ruleId;
}
const newContact = (call, name, idempotencyKey = k()) => {
  const made = call('create_contact', { partyRole: 'customer', name, idempotencyKey });
  assert.equal(made.ok, true, JSON.stringify(made));
};
const runsOf = (call, ruleId, more = {}) => call('list_automation_runs', { ruleId, ...more });
const greetings = (call) => (call('tasks_list', {}).tasks ?? []).filter((t) => t.title.startsWith('Begrüssen')).length;

test('a place the event does not carry is named on the run, and the action still runs (send, the default)', () => {
  const { call } = boot();
  const ruleId = ruleOnContact(call, { title: 'Begrüssen {{input.numer}}{{result.contact.nichtda}}: {{input.name}}' });
  newContact(call, 'Muster AG');
  const { runs } = runsOf(call, ruleId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'ok', JSON.stringify(runs[0]));
  assert.deepEqual(runs[0].emptyPlaceholders, ['input.numer', 'result.contact.nichtda']);
  assert.equal(runs[0].actionInput.title, 'Begrüssen : Muster AG', 'the gap is sent, as before');
  assert.equal(greetings(call), 1);
});

test('a place that stands alone and is empty is named too, each place once', () => {
  const { call } = boot();
  const ruleId = ruleOnContact(call, { title: 'Begrüssen: {{input.name}}', description: '{{input.nichtda}}', tags: ['{{input.nichtda}}', '{{input.auchnicht}}'] });
  newContact(call, 'Muster AG');
  assert.deepEqual(runsOf(call, ruleId).runs[0].emptyPlaceholders, ['input.nichtda', 'input.auchnicht']);
});

test('a run whose places were all there names none', () => {
  const { call } = boot();
  const ruleId = ruleOnContact(call, { title: 'Begrüssen: {{input.name}}' });
  newContact(call, 'Muster AG');
  assert.deepEqual(runsOf(call, ruleId).runs[0].emptyPlaceholders, []);
});

test('with the setting on fail the action does not run, and the run says which place was empty', () => {
  const { call } = boot();
  assert.equal(call('settings_set', { key: 'automation.empty_placeholder', value: 'fail', idempotencyKey: k() }).ok, true);
  const ruleId = ruleOnContact(call, { title: 'Begrüssen {{input.numer}}: {{input.name}}' });
  newContact(call, 'Muster AG');
  const { runs } = runsOf(call, ruleId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'failed');
  assert.equal(runs[0].errorCode, 'placeholder_empty');
  assert.deepEqual(runs[0].emptyPlaceholders, ['input.numer']);
  assert.equal(greetings(call), 0);
  // The next occasion does not act either.
  newContact(call, 'Zweite AG');
  assert.equal(runsOf(call, ruleId).runs.length, 2);
  assert.equal(greetings(call), 0);
});

test('under fail the same occasion delivered again stays one failed run and acts never', () => {
  const { call } = boot();
  assert.equal(call('settings_set', { key: 'automation.empty_placeholder', value: 'fail', idempotencyKey: k() }).ok, true);
  const ruleId = ruleOnContact(call, { title: 'Begrüssen {{input.numer}}: {{input.name}}' });
  newContact(call, 'Muster AG', 'derselbe-anlass');
  newContact(call, 'Muster AG', 'derselbe-anlass');
  const { runs } = runsOf(call, ruleId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].errorCode, 'placeholder_empty');
  assert.equal(greetings(call), 0);
});

test('a run that waited is judged by the setting on its day: fail sends nothing, and the run says why', () => {
  const { call, later } = boot();
  const ruleId = ruleOnContact(call, { title: 'Begrüssen {{input.numer}}: {{input.name}}' }, { afterDays: 2 });
  newContact(call, 'Muster AG');
  const [waiting] = runsOf(call, ruleId).runs;
  assert.equal(waiting.status, 'waiting');
  assert.deepEqual(waiting.emptyPlaceholders, ['input.numer'], 'named already while it waits');
  assert.equal(call('settings_set', { key: 'automation.empty_placeholder', value: 'fail', idempotencyKey: k() }).ok, true);
  later(3);
  assert.equal(call('run_due_automations', { idempotencyKey: k() }).ok, true);
  const [done] = runsOf(call, ruleId).runs;
  assert.equal(done.status, 'failed');
  assert.equal(done.errorCode, 'placeholder_empty');
  assert.equal(greetings(call), 0);
});

test('a run that waited acts on its day while the setting says send', () => {
  const { call, later } = boot();
  const ruleId = ruleOnContact(call, { title: 'Begrüssen {{input.numer}}: {{input.name}}' }, { afterDays: 2 });
  newContact(call, 'Muster AG');
  later(3);
  assert.equal(call('run_due_automations', { idempotencyKey: k() }).ok, true);
  const [done] = runsOf(call, ruleId).runs;
  assert.equal(done.status, 'ok', JSON.stringify(done));
  assert.deepEqual(done.emptyPlaceholders, ['input.numer']);
  assert.equal(greetings(call), 1);
});

test('another action starts with no inputs: the inputs of the action before do not travel', () => {
  const { call } = boot();
  const ruleId = ruleOnContact(call, { title: 'Begrüssen: {{input.name}}', description: 'Nur für die Aufgabe' });
  // tasks_create needs a title; the patch names the action alone, as the Studio does. The old title must not satisfy it.
  const kept = call('update_automation_rule', { ruleId, patch: { action: { tool: 'tasks_create' } }, idempotencyKey: k() });
  assert.equal(kept.ok, true, 'the same action keeps its inputs');
  assert.equal(kept.rule.action.inputTemplate.title, 'Begrüssen: {{input.name}}');
  const other = call('list_automation_rules', {}).catalogue.actions.find((a) => a !== 'tasks_create' && a.startsWith('tasks_'));
  assert.ok(other, 'another task verb is automatable');
  const changed = call('update_automation_rule', { ruleId, patch: { action: { tool: other } }, idempotencyKey: k() });
  if (changed.ok) assert.deepEqual(changed.rule.action.inputTemplate, {}, 'no input of the action before');
  else assert.equal(changed.error, 'action_input_missing', JSON.stringify(changed));
  // Named inputs are taken as given.
  const given = call('update_automation_rule', { ruleId, patch: { action: { tool: 'tasks_create', inputTemplate: { title: 'Neu', assigneeUserId: 'studio' } } }, idempotencyKey: k() });
  assert.equal(given.ok, true, JSON.stringify(given));
  assert.deepEqual(given.rule.action.inputTemplate, { title: 'Neu', assigneeUserId: 'studio' });
});

test('the run log reads past its newest page: offset and more', () => {
  const { call } = boot();
  const ruleId = ruleOnContact(call, { title: 'Begrüssen: {{input.name}}' });
  for (let i = 1; i <= 5; i += 1) newContact(call, `Firma ${i}`);
  const first = runsOf(call, ruleId, { limit: 2 });
  assert.equal(first.runs.length, 2);
  assert.equal(first.more, true);
  assert.equal(first.offset, 0);
  const second = runsOf(call, ruleId, { limit: 2, offset: 2 });
  const last = runsOf(call, ruleId, { limit: 2, offset: 4 });
  assert.equal(second.more, true);
  assert.equal(last.runs.length, 1);
  assert.equal(last.more, false);
  const ids = [...first.runs, ...second.runs, ...last.runs].map((r) => r.runId);
  assert.equal(new Set(ids).size, 5, 'every run once, none lost between pages');
  assert.deepEqual(runsOf(call, ruleId, { limit: 5 }).runs.map((r) => r.runId), ids, 'the pages follow the order of the whole list');
  // An offset that is no whole number from zero up reads from the start.
  assert.equal(runsOf(call, ruleId, { limit: 2, offset: -3 }).offset, 0);
  const huge = runsOf(call, ruleId, { limit: 2, offset: 1e300 });
  assert.equal(huge.ok, true, JSON.stringify(huge));
  assert.equal(huge.offset, 0);
});

test('a run that hung is judged on its retry: fail sends nothing, but a run whose action was done says ok', () => {
  // Not done: the row hangs before the action ran.
  const a = boot();
  const ruleA = ruleOnContact(a.call, { title: 'Begrüssen {{input.numer}}: {{input.name}}' }, { afterDays: 2 });
  newContact(a.call, 'Muster AG');
  const [waits] = runsOf(a.call, ruleA).runs;
  a.deps.store.db.prepare("UPDATE automation_run SET status = 'running' WHERE id = ?").run(waits.runId);
  assert.equal(a.call('settings_set', { key: 'automation.empty_placeholder', value: 'fail', idempotencyKey: k() }).ok, true);
  const refused = a.call('retry_automation_run', { runId: waits.runId, idempotencyKey: k() });
  assert.equal(refused.error, 'placeholder_empty', JSON.stringify(refused));
  assert.equal(runsOf(a.call, ruleA).runs[0].status, 'failed');
  assert.equal(greetings(a.call), 0);

  // Done: the action is in the book, only the row was cut off. The log must not call it failed.
  const b = boot();
  const ruleB = ruleOnContact(b.call, { title: 'Begrüssen {{input.numer}}: {{input.name}}' });
  newContact(b.call, 'Muster AG');
  const [acted] = runsOf(b.call, ruleB).runs;
  assert.equal(acted.status, 'ok');
  b.deps.store.db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE id = ?").run(acted.runId);
  assert.equal(b.call('settings_set', { key: 'automation.empty_placeholder', value: 'fail', idempotencyKey: k() }).ok, true);
  const again = b.call('retry_automation_run', { runId: acted.runId, idempotencyKey: k() });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(runsOf(b.call, ruleB).runs[0].status, 'ok');
  assert.equal(greetings(b.call), 1, 'done once, not twice');
});

test('a rule with days of waiting made under fail does not wait, and a place of the schedule is never called empty', () => {
  const { call } = boot();
  assert.equal(call('settings_set', { key: 'automation.empty_placeholder', value: 'fail', idempotencyKey: k() }).ok, true);
  const ruleId = ruleOnContact(call, { title: 'Begrüssen {{input.numer}}: {{input.name}}' }, { afterDays: 2 });
  newContact(call, 'Muster AG');
  assert.equal(runsOf(call, ruleId).runs[0].status, 'failed');
  const timed = call('create_automation_rule', {
    name: 'Jeden Tag', trigger: { event: 'schedule.daily' },
    action: { tool: 'tasks_create', inputTemplate: { assigneeUserId: 'studio', title: 'Tagesaufgabe {{schedule.dueAt}}' } },
    enabled: true, idempotencyKey: k(),
  });
  assert.equal(timed.ok, true, JSON.stringify(timed));
  assert.equal(call('run_due_automations', { idempotencyKey: k() }).ok, true);
  const runs = runsOf(call, timed.rule.ruleId).runs;
  assert.ok(runs.length > 0, 'the daily rule ran');
  for (const each of runs) assert.deepEqual(each.emptyPlaceholders, [], JSON.stringify(each));
});
