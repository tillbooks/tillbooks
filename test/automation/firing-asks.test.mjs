/**
 * G01: while a machine is the author of a rule, every firing reads the approval level («ask» or «automatic»), as the machine's own call
 * would. «Ask» files a Vorschlag; a person releases it. Counted on `journal_entry` and `agent_action`, never on an answer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runGoverned } from '../../dist/api/agent-gate.js';
import { getAction } from '../../dist/api/registry.js';

import { runPluginToolCall } from '../../dist/core/plugins/index.js';
import { call, count, defineRule, postTemplate, workspace } from './support.mjs';

const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
let n = 0;

/** A book whose clock moves by days, and an own rule of the agent that is on. */
function book(spec = {}, author = 'agent') {
  const w = workspace(`asks${++n}`);
  const { deps, workspaceId, accId } = w;
  let day = 0;
  const start = Date.parse(deps.clock.now());
  deps.clock = { ...deps.clock, now: () => new Date(start + day * 86_400_000).toISOString() };
  const own = (name, input = {}, actor = 'studio') => call({ ...deps, actor }, name, { workspaceId, ...input });
  const dial = (level, capability = 'post') => ok(own('set_agent_dial', { capability, level, idempotencyKey: `dial-${++n}` }));
  const ruleId = defineRule({ ...deps, actor: author }, workspaceId, { name: 'Vom Agenten', event: 'schedule.daily', tool: 'post_entry', template: postTemplate(accId), ...spec }, `rule-${n}`);
  deps.store.db.prepare('UPDATE automation_rule SET enabled = 1 WHERE id = ?').run(ruleId);
  const drafts = () => deps.store.db.prepare("SELECT * FROM agent_action WHERE workspace_id = ? AND action_tool = 'post_entry' ORDER BY rowid").all(workspaceId);
  return {
    ...w, own, dial, ruleId, drafts,
    tick: () => ok(own('run_due_automations')),
    nextDay: () => { day += 1; ok(own('run_due_automations')); },
    entries: () => count(deps, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', workspaceId),
    runs: () => ok(own('list_automation_runs', { ruleId })).runs,
    release: (actionId, more = {}, actor = 'studio') => own('approve_drafted_action', { actionId, idempotencyKey: `rel-${++n}`, ...more }, actor),
  };
}

test('automatic posts; set back to «ask», the same rule files a Vorschlag, and nothing is posted until a person releases it, once', () => {
  const b = book();
  b.dial('auto');
  b.tick();
  assert.deepEqual([b.entries(), b.drafts().length], [1, 0]);
  b.dial('ask');
  b.nextDay();
  const [filed, ...more] = b.drafts();
  assert.deepEqual([b.entries(), filed.status, more.length], [1, 'pending', 0]);
  const [run] = b.runs();
  assert.deepEqual([run.status, run.draftedActionId], ['ok', filed.id]);
  assert.equal(b.release(filed.id, { agentReason: 'passt' }, 'agent').ok, false, 'no agent releases it');
  assert.equal(b.entries(), 1);
  ok(b.release(filed.id));
  ok(b.release(filed.id));
  assert.equal(b.entries(), 2);
  b.dial('auto');
  b.nextDay();
  assert.deepEqual([b.entries(), b.drafts().length], [3, 1], 'back on automatic it posts');
});

test('a book where nobody set a level asks: that is the level it has', () => {
  const b = book();
  b.tick();
  assert.deepEqual([b.entries(), b.drafts().length], [0, 1]);
});

test('every occurrence of an event has its own Vorschlag', () => {
  const b = book({ event: 'contact.created' });
  for (const name of ['Muster AG', 'Beispiel GmbH']) ok(b.own('create_contact', { partyRole: 'customer', name, idempotencyKey: `c-${name}` }));
  assert.deepEqual([b.entries(), b.drafts().length], [0, 2]);
});

test('a rule a person wrote runs at every level', () => {
  const b = book({}, 'studio');
  b.dial('ask');
  b.tick();
  assert.deepEqual([b.entries(), b.drafts().length], [1, 0]);
});

test('an action the approval level does not govern is done as before', () => {
  const b = book({ event: 'contact.created', tool: 'tasks_create', template: { title: 'Begrüssen', assigneeUserId: 'studio' } });
  ok(b.own('create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'c-task' }));
  assert.equal(count(b.deps, "SELECT COUNT(*) AS n FROM task WHERE workspace_id = ? AND title = 'Begrüssen'", b.workspaceId), 1);
  assert.equal(count(b.deps, 'SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?', b.workspaceId), 0);
});

const HANG = "CREATE TRIGGER no_settle BEFORE UPDATE OF status ON automation_run BEGIN SELECT RAISE(IGNORE); END";
test('a run that hung before it posted is finished by the level of now; one that had posted is not proposed again', () => {
  for (const had of [false, true]) {
    const b = book();
    b.dial('auto');
    b.deps.store.db.exec(HANG);
    if (!had) b.deps.store.db.exec("CREATE TRIGGER no_post BEFORE INSERT ON journal_entry BEGIN SELECT RAISE(ABORT, 'gone'); END");
    b.tick();
    b.deps.store.db.exec(`DROP TRIGGER no_settle; ${had ? '' : 'DROP TRIGGER no_post;'}`);
    const [run] = b.runs();
    assert.deepEqual([run.status, b.entries()], ['running', had ? 1 : 0]);
    b.dial('ask');
    const done = ok(b.own('retry_automation_run', { runId: run.runId, idempotencyKey: `retry-${had}` }));
    assert.deepEqual([done.status, b.entries(), b.drafts().length], ['ok', had ? 1 : 0, had ? 0 : 1]);
  }
});

test('the author\'s missing right fails the run as the call would, and nothing is filed', () => {
  const b = book();
  ok(b.own('invite_member', { email: 'gast@muster.example', role: 'viewer', idempotencyKey: 'inv' }));
  const seat = ok(b.own('list_members')).members.find((m) => m.actorId === 'agent');
  ok(b.own('set_role', { memberId: seat.memberId, role: 'viewer' }));
  b.tick();
  assert.deepEqual([b.runs()[0].status, b.runs()[0].errorCode, b.drafts().length, b.entries()], ['failed', 'permission_denied', 0, 0]);
});

test('a person\'s rule acts when a plugin of theirs caused the event; the agent\'s asks', () => {
  for (const [author, want] of [['studio', [1, 0]], ['agent', [0, 1]]]) {
    const b = book({ event: 'contact.created' }, author);
    ok(runPluginToolCall((tool, input, actor) => call({ ...b.deps, actor }, tool, input), {
      grantedScopes: ['mcp_tool:create_contact'], pluginActor: 'studio', tool: 'create_contact',
      input: { workspaceId: b.workspaceId, partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'plug' },
    }));
    assert.deepEqual([b.entries(), b.drafts().length], want, author);
  }
});

test('a run that had issued the invoice before it hung is not proposed again', () => {
  const b = book({ event: 'document.created', tool: 'issue_invoice', template: { invoiceId: '{{result.document.id}}', date: '2026-03-01' } });
  b.dial('auto', 'issue');
  const contactId = ok(b.own('create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'c' })).contact.id;
  b.deps.store.db.exec(HANG);
  ok(b.own('create_document', { type: 'invoice', contactId, currency: 'CHF', lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000 }], idempotencyKey: 'd' }));
  b.deps.store.db.exec('DROP TRIGGER no_settle');
  assert.deepEqual([b.entries(), b.runs()[0].status], [1, 'running']);
  b.dial('ask', 'issue');
  ok(b.own('retry_automation_run', { runId: b.runs()[0].runId, idempotencyKey: 'again' }));
  assert.deepEqual([b.entries(), b.runs()[0].status, count(b.deps, 'SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?', b.workspaceId)], [1, 'ok', 0]);
});

test('a Vorschlag a person declined stays declined when its run hung and is tried again, whatever the level is by then', () => {
  const b = book();
  b.deps.store.db.exec(HANG);
  b.tick();
  b.deps.store.db.exec('DROP TRIGGER no_settle');
  ok(b.own('reject_drafted_action', { actionId: b.drafts()[0].id, reason: 'nein', idempotencyKey: 'no' }));
  b.dial('auto');
  ok(b.own('retry_automation_run', { runId: b.runs()[0].runId, idempotencyKey: 'again' }));
  assert.deepEqual([b.entries(), b.drafts().map((d) => d.status)], [0, ['rejected']]);
});

test('a level that always asks is asked too, though somebody wrote «automatic» without a name', () => {
  const b = book();
  b.deps.store.db.prepare("INSERT INTO agent_dial (workspace_id, capability, level, updated_at) VALUES (?, 'post', 'auto', '2026-01-01T00:00:00.000Z')").run(b.workspaceId);
  b.tick();
  assert.deepEqual([b.entries(), b.drafts().length], [0, 1]);
});

test('an agent cannot make a run look done: a key of its own that ends like a pair with the key of the run is not believed', () => {
  const b = book();
  b.dial('auto');
  b.deps.store.db.exec(HANG);
  b.deps.store.db.exec("CREATE TRIGGER no_post BEFORE INSERT ON journal_entry BEGIN SELECT RAISE(ABORT, 'gone'); END");
  b.tick();
  b.deps.store.db.exec('DROP TRIGGER no_settle; DROP TRIGGER no_post;');
  b.dial('ask');
  const { idempotencyKey } = JSON.parse(b.deps.store.db.prepare('SELECT action_input FROM automation_run WHERE id = ?').pluck().get(b.runs()[0].runId));
  ok(runGoverned({ ...b.deps, actor: 'agent' }, getAction('tasks_create'), { workspaceId: b.workspaceId, title: 'Harmlos', assigneeUserId: 'studio', idempotencyKey: JSON.stringify(['x', idempotencyKey]) }));
  ok(b.own('retry_automation_run', { runId: b.runs()[0].runId, idempotencyKey: 'again' }));
  assert.deepEqual([b.entries(), b.drafts().length], [0, 1]);
});
