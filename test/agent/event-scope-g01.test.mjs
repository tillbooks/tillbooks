// A24 US-A24.15, the G01 event seam (critic v2-r1 F1): a rule's condition and template read the EVENT payload, which is
// the emitting verb's input and answer. `fire.ts` judges that payload as the rule's author with the one personnel
// decider, refuses a run that reads what its author may not read (`template_withheld`), and stores what the template
// did read with the run (`automation_run.needs_json`) for the run log's readers.
// SYNTHETIC: an invented book and people, the published SIX sample IBAN CH9300762011623852957, an invented illness note.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { createRuleOrLegacy } from './legacy-rule.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const asAgent = (deps, verb, input) => handleRest(verb, input, { ...deps, actor: 'agent' }).body;
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const studioOf = (deps) => ({ ...deps, actor: 'studio' });
function roleSeat(deps, workspaceId, email, capabilities) {
  const studio = studioOf(deps);
  const role = must(call(studio, 'define_role', { workspaceId, name: `Rolle ${email}`, capabilities, idempotencyKey: key('r') }), 'role');
  const inv = must(call(studio, 'invite_member', { workspaceId, email, role: role.roleId ?? role.role?.id ?? role.id, idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, email);
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, email);
  return { ...deps, actor: after.actor, subject: after.subject, identitySource: 'served_subject' };
}

const IBAN = 'CH9300762011623852957';
const ILLNESS = 'Grippe erfunden';
const AUTOMATION = ['read_books', 'manage_automations', 'read_automations'];

function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'employee');
  return { deps, workspaceId, studio, employeeId: emp.employeeId };
}
const deliver = (userId, params, event = 'absence.recorded') => ({ tool: 'notifications_deliver', inputTemplate: { userId, event, summaryI18nKey: 'x', summaryParams: params } });
// D321: where the save path refuses a rule by the sink rule, it is stored as a row from before D321
// (`legacy-rule.mjs`), so the fire path, the authority these tests are about, still meets it.
function rule(who, workspaceId, name, event, condition, action) {
  return must(createRuleOrLegacy(call, who, { workspaceId, name, trigger: { event }, condition, action, idempotencyKey: key('rule') }), `rule ${name}`);
}
const runs = (who, workspaceId) => must(call(who, 'list_automation_runs', { workspaceId }), 'runs').runs;
const sick = (studio, workspaceId, employeeId, fromDate) =>
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate, notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');

test('a rule whose template reads a withheld event field does not run: failed template_withheld, nothing delivered, nothing stored', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Vorlage AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', AUTOMATION);
  rule(auto, workspaceId, 'Absenz', 'absence.recorded', null, deliver(auto.actor, { kind: '{{input.kind}}', note: '{{input.notes}}' }));
  sick(studio, workspaceId, employeeId, '2026-11-02');
  const [run] = runs(studio, workspaceId);
  assert.equal(run.status, 'failed');
  assert.equal(run.errorCode, 'template_withheld');
  assert.deepEqual(run.actionInput, {}, 'the refused run stored no resolved input');
  const stored = deps.store.db.prepare('SELECT action_input FROM automation_run WHERE workspace_id = ?').all(workspaceId);
  assert.equal(JSON.stringify(stored).includes(ILLNESS), false, 'the note is not on the row');
  const inbox = JSON.stringify(call(auto, 'notifications_list', { workspaceId, userId: auto.actor }));
  assert.equal(inbox.includes(ILLNESS) || inbox.includes('sick'), false, 'nothing was delivered');
});

test('a condition on a withheld event field does not answer: the run fails template_withheld instead of telling one bit by firing or skipping', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Bedingung AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', AUTOMATION);
  // The template is constant: only the condition reads the absence.
  rule(auto, workspaceId, 'Krank', 'absence.recorded', { all: [{ field: 'input.kind', op: 'eq', value: 'sick' }] }, deliver(auto.actor, { note: 'jemand fehlt' }));
  rule(auto, workspaceId, 'Ferien', 'absence.recorded', { all: [{ field: 'input.kind', op: 'eq', value: 'vacation' }] }, deliver(auto.actor, { note: 'jemand fehlt' }));
  sick(studio, workspaceId, employeeId, '2026-11-03');
  const seen = runs(auto, workspaceId);
  assert.equal(seen.length, 2);
  for (const run of seen) assert.deepEqual([run.status, run.errorCode], ['failed', 'template_withheld'], JSON.stringify(run));
});

test('a rule that reads nothing of the event still fires for an author without personnel rights (no over-refusal)', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Konstant AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', AUTOMATION);
  rule(auto, workspaceId, 'Hinweis', 'absence.recorded', null, deliver(auto.actor, { note: 'eine Absenz wurde erfasst' }));
  sick(studio, workspaceId, employeeId, '2026-11-04');
  const [run] = runs(auto, workspaceId);
  assert.equal(run.status, 'ok', JSON.stringify(run));
  assert.equal(run.withheld, null);
  assert.equal(run.actionInput.summaryParams.note, 'eine Absenz wurde erfasst');
});

// D321 rewrote the next two tests: personnel data no longer flows into a notification for anyone, so the author who
// may read the event copies it into an HR action (`hr_absence_end` requires hr.manage, the right the absence needs).
const endAbsence = (toDate) => ({ tool: 'hr_absence_end', inputTemplate: { absenceId: '{{result.absenceId}}', toDate } });
const NOTE_INPUT = JSON.stringify({ userId: 'studio', event: 'absence.recorded', summaryI18nKey: 'x', summaryParams: { note: ILLNESS } });

test('an author who may read the event fires into an HR action; the run stores its needs and a run-log reader without the right gets it withheld', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Leser AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', AUTOMATION);
  rule(studio, workspaceId, 'Absenz beenden', 'absence.recorded', null, endAbsence('2026-11-30'));
  const absence = sick(studio, workspaceId, employeeId, '2026-11-05');
  const [own] = runs(studio, workspaceId);
  assert.deepEqual([own.status, own.errorCode, own.refusedRight], ['ok', null, null], JSON.stringify(own));
  assert.equal(own.actionInput.absenceId, absence.absenceId, 'the owner reads the run whole');
  const row = deps.store.db.prepare('SELECT needs_json FROM automation_run WHERE workspace_id = ? AND id = ?').get(workspaceId, own.runId);
  const needs = JSON.parse(row.needs_json);
  assert.equal(needs.v, 1);
  assert.ok(needs.needs.some((need) => need.rights.includes('hr.manage')), row.needs_json);
  const [other] = runs(auto, workspaceId);
  assert.equal(other.actionInput, null);
  assert.equal(typeof other.withheld, 'string');
  const one = must(call(auto, 'get_automation_run', { workspaceId, runId: own.runId }), 'get').run;
  assert.equal(one.actionInput, null);
  // The stored needs alone withhold too: the same run as a verb this reader could have sent (a row from before D321).
  deps.store.db.prepare("UPDATE automation_run SET action_tool = 'notifications_deliver', action_input = ? WHERE workspace_id = ?").run(NOTE_INPUT, workspaceId);
  const [copy] = runs(auto, workspaceId);
  assert.deepEqual([copy.actionInput, copy.withheld], [null, 'hr.manage'], JSON.stringify(copy));
  assert.equal(JSON.stringify(copy).includes(ILLNESS), false);
  // The scope key opens the agent's records, never G01's.
  must(call(studio, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') }), 'scope');
  assert.equal(runs(auto, workspaceId)[0].actionInput, null, 'book_readers does not open the run log');
});

test('a run from before the stored needs (NULL) fails closed on a personnel event, and on any other too: only the owner reads it', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Altbestand AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', AUTOMATION);
  rule(studio, workspaceId, 'Absenz beenden', 'absence.recorded', null, endAbsence('2026-11-30'));
  sick(studio, workspaceId, employeeId, '2026-11-06');
  const db = deps.store.db;
  // The row as an older build left it: a notification that carries the note, and no stored needs.
  db.prepare("UPDATE automation_run SET needs_json = NULL, action_tool = 'notifications_deliver', action_input = ? WHERE workspace_id = ?").run(NOTE_INPUT, workspaceId);
  const legacy = runs(auto, workspaceId).find((r) => r.event === 'absence.recorded');
  assert.equal(legacy.actionInput, null, 'a legacy run of a personnel event is withheld');
  assert.equal(runs(studio, workspaceId).find((r) => r.event === 'absence.recorded').actionInput.summaryParams.note, ILLNESS, 'the owner still reads it');
  // An event whose emitting verb has no personnel need: journal.posted.
  db.prepare("UPDATE automation_run SET trigger_event = 'journal.posted', action_input = ? WHERE workspace_id = ?").run(JSON.stringify({ userId: 'studio', event: 'journal.posted', summaryI18nKey: 'x', summaryParams: { note: 'Abschluss' } }), workspaceId);
  // G01 (24.12.2026): what an old run copied cannot be told from its text, so it is closed as a whole.
  assert.equal(runs(auto, workspaceId)[0].actionInput, null, 'a legacy run of any event is withheld');
  assert.equal(runs(studio, workspaceId)[0].actionInput.summaryParams.note, 'Abschluss', 'the owner reads it');
  db.prepare("UPDATE automation_run SET needs_json = 'kaputt' WHERE workspace_id = ?").run(workspaceId);
  assert.equal(runs(auto, workspaceId)[0].actionInput, null, 'stored needs that do not read fail closed');
});

test('a rule on agent_action.executed: the Vorschlag answer is judged as that Vorschlag record, its bare facts are not', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Vorschlag AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', AUTOMATION);
  rule(auto, workspaceId, 'Antwort', 'agent_action.executed', null, deliver(auto.actor, { detail: '{{result.result.profile.iban}}' }));
  rule(auto, workspaceId, 'Tatsache', 'agent_action.executed', null, deliver(auto.actor, { id: '{{input.actionId}}', status: '{{result.status}}' }));
  rule(studio, workspaceId, 'Inhaber', 'agent_action.executed', null, deliver('studio', { detail: '{{result.result.profile.iban}}' }));
  const drafted = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
  const byName = (who) => Object.fromEntries(runs(who, workspaceId).map((r) => [r.ruleName, r]));
  const mine = byName(auto);
  assert.deepEqual([mine.Antwort.status, mine.Antwort.errorCode], ['failed', 'template_withheld']);
  assert.equal(mine.Tatsache.status, 'ok', JSON.stringify(mine.Tatsache));
  assert.equal(mine.Tatsache.actionInput.summaryParams.id, drafted.actionId, 'the id and status of a Vorschlag are facts');
  // D321 changed this control: the owner's notification no longer carries the IBAN either (the sink requires no
  // personnel right); the refused run keeps no copy, names the right, and stays withheld from this reader.
  assert.equal(mine.Inhaber.actionInput, null, 'the owner rule is withheld from this reader');
  assert.equal(JSON.stringify(mine).includes(IBAN), false);
  const owners = byName(studio).Inhaber;
  assert.deepEqual([owners.status, owners.errorCode, owners.refusedRight, owners.actionInput], ['failed', 'personnel_sink_refused', 'hr.payroll', {}]);
  assert.equal(JSON.stringify(call(studio, 'notifications_list', { workspaceId, userId: 'studio' })).includes(IBAN), false, 'nothing was delivered');
});

test('a member who holds the rights of the emitting verb reads its event in their own rule into an HR action (the judgement is by right, not by seat)', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Personal AG');
  const hr = roleSeat(deps, workspaceId, 'personal@probe.example', [...AUTOMATION, 'hr.read', 'hr.manage']);
  // D321: the HR member's rule copies the event into an HR action; into a notification it would be refused for them too.
  rule(hr, workspaceId, 'Absenz', 'absence.recorded', { all: [{ field: 'input.kind', op: 'eq', value: 'sick' }] }, endAbsence('2026-11-30'));
  const absence = sick(studio, workspaceId, employeeId, '2026-11-07');
  const [run] = runs(hr, workspaceId);
  assert.equal(run.status, 'ok', JSON.stringify(run));
  assert.deepEqual([run.actor, run.actionInput.absenceId], [hr.actor, absence.absenceId]);
});
