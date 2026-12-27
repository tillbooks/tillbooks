// D321 (owner, 22.12.2026), the automation half of A24 US-A24.15 rebuilt after three critic FAILs: PERSONNEL DATA FLOWS
// ONLY INTO AN ACTION THAT ITSELF REQUIRES THE RIGHT IT NEEDS. The sink is judged, never the recipient:
//   1. a personnel field into a notification, a task, a mail or a comment is refused for EVERY author and recipient,
//      at save and at fire (`personnel_sink_refused`, naming the right); into an HR verb that requires the right it runs;
//   2. an edit of what a rule does makes the editor its author (`automation.edit_keeps_author` keeps the first one);
//   3. a retry is judged again as things stand, before anything is invoked;
//   4. `automation.personnel_flow` = `never` refuses a rule that reads such a field at all; loosening is owner-only;
//   5. a condition still needs its author's rights (`template_withheld`);
//   6. the Spesen need of D320 follows the same rule.
// SYNTHETIC BY CONSTRUCTION: an invented book and people, the published SIX sample IBAN CH9300762011623852957, an
// invented illness note and expense line.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { makeContext } from '../../dist/core/context.js';
import { createContact } from '../../dist/core/sales/index.js';
import { upsertEmployee } from '../../dist/core/hr/index.js';
import { updateAutomationRule } from '../../dist/core/automation/index.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { CONTROL_SETTING_KEYS } from '../../dist/core/access/controlSettings.js';
import { RANKED_ACCESS_KEYS, accessKeyLoosens } from '../../dist/core/access/accessRank.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { storeLegacyRule } from '../agent/legacy-rule.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const asAgent = (deps, verb, input) => handleRest(verb, input, { ...deps, actor: 'agent' }).body;
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const studioOf = (deps) => ({ ...deps, actor: 'studio' });
const memberOf = (deps, who) => ({ ...deps, actor: who.actor, subject: who.subject, identitySource: 'served_subject' });
function seat(deps, workspaceId, email, role) {
  const inv = must(call(studioOf(deps), 'invite_member', { workspaceId, email, role, idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, email);
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, email);
  return { actor: after.actor, subject: after.subject };
}
function roleSeat(deps, workspaceId, email, capabilities) {
  const role = must(call(studioOf(deps), 'define_role', { workspaceId, name: `Rolle ${email}`, capabilities, idempotencyKey: key('r') }), 'role');
  return memberOf(deps, seat(deps, workspaceId, email, role.roleId ?? role.role?.id ?? role.id));
}
const create = (who, workspaceId, name, event, action, condition = null) =>
  call(who, 'create_automation_rule', { workspaceId, name, trigger: { event }, condition, action, idempotencyKey: key('rule') });
const legacy = (who, workspaceId, name, event, action, condition = null) => storeLegacyRule(who, { workspaceId, name, trigger: { event }, condition, action });
const runsOf = (who, workspaceId) => must(call(who, 'list_automation_runs', { workspaceId }), 'runs').runs;
const runNamed = (who, workspaceId, name) => runsOf(who, workspaceId).find((r) => r.ruleName === name);
const inboxOf = (who, workspaceId) => JSON.stringify(call(who, 'notifications_list', { workspaceId, userId: who.actor }));
const setting = (who, workspaceId, k, value) => call(who, 'settings_set', { workspaceId, key: k, value, idempotencyKey: key('s') });

const ILLNESS = 'Grippe erfunden';
const ALL_PERSONNEL = ['hr.read', 'hr.manage', 'hr.payroll', 'hr.sensitive'];
const HR_FULL = ['read_books', 'manage_automations', 'read_automations', 'tasks.read', 'tasks.write', ...ALL_PERSONNEL];

function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const contact = createContact(ctx, { partyRole: 'vendor', name: 'Erfunden Probeperson', idempotencyKey: key('c') });
  assert.equal(contact.ok, true, JSON.stringify(contact).slice(0, 200));
  const emp = must(upsertEmployee(ctx, { employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', contactId: contact.contact.id, actorRef: 'claimant' }, idempotencyKey: key('e') }), 'employee');
  return { deps, workspaceId, studio, employeeId: emp.employeeId };
}
const sick = (studio, workspaceId, employeeId, fromDate = '2026-11-02') =>
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate, notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');

/** The sinks that require no personnel right: an inbox, a task, two mails, a comment. Each carries `{{input.notes}}`. */
const NON_HR_SINKS = (to) => [
  ['Mitteilung', { tool: 'notifications_deliver', inputTemplate: { userId: to, event: 'absence.recorded', summaryI18nKey: 'x', summaryParams: { note: '{{input.notes}}' } } }],
  ['Aufgabe', { tool: 'tasks_create', inputTemplate: { title: 'Absenz {{input.kind}}', notes: '{{input.notes}}', assigneeUserId: to } }],
  ['Rechnung senden', { tool: 'send_invoice', inputTemplate: { invoiceId: 'inv_erfunden', message: '{{input.notes}}' } }],
  ['Bestellung mailen', { tool: 'po_mail', inputTemplate: { purchaseOrderId: 'po_erfunden', message: '{{input.notes}}' } }],
  ['Kommentar', { tool: 'comment_entry', inputTemplate: { entryId: 'entry_erfunden', comment: '{{input.notes}}' } }],
];
const endAbsence = { tool: 'hr_absence_end', inputTemplate: { absenceId: '{{result.absenceId}}', toDate: '2026-11-30' } };

test('save: a personnel field into a notification, a task, a mail or a comment is refused for the owner and a full HR member, naming the right', () => {
  const { deps, workspaceId, studio } = book('Senke Speichern AG');
  const hr = roleSeat(deps, workspaceId, 'personal@probe.example', HR_FULL);
  const before = must(call(studio, 'list_automation_rules', { workspaceId }), 'rules').rules.length;
  for (const who of [studio, hr]) {
    for (const [name, action] of NON_HR_SINKS(who.actor)) {
      const refused = create(who, workspaceId, `${name} ${who.actor}`, 'absence.recorded', action);
      assert.deepEqual([refused.ok, refused.error, refused.needs, refused.setting], [false, 'personnel_sink_refused', 'hr.manage', undefined], `no value of the setting lets it through, so none is named: ${name} as ${who.actor}: ${JSON.stringify(refused).slice(0, 300)}`);
    }
  }
  assert.equal(must(call(studio, 'list_automation_rules', { workspaceId }), 'rules').rules.length, before, 'no rule was stored');
  // The same edit of an existing rule.
  const plain = must(create(studio, workspaceId, 'Hinweis', 'absence.recorded', { tool: 'tasks_create', inputTemplate: { title: 'Eine Absenz wurde erfasst', assigneeUserId: 'studio' } }), 'a rule that reads nothing');
  const patched = call(studio, 'update_automation_rule', { workspaceId, ruleId: plain.rule.ruleId, patch: { action: { inputTemplate: { title: '{{input.notes}}', assigneeUserId: 'studio' } } }, idempotencyKey: key('u') });
  assert.deepEqual([patched.error, patched.needs], ['personnel_sink_refused', 'hr.manage']);
  must(call(studio, 'update_automation_rule', { workspaceId, ruleId: plain.rule.ruleId, patch: { name: 'Hinweis neu' }, idempotencyKey: key('u') }), 'a rename is not judged');
});

test('fire: a stored rule that copies the note into a notification, a task, a mail or a comment is refused for every author; nothing is written and no copy is kept', () => {
  const { deps, workspaceId, studio, employeeId } = book('Senke Feuern AG');
  const hr = roleSeat(deps, workspaceId, 'personal@probe.example', HR_FULL);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  // To the author themselves, and to a bookkeeper: the recipient decides nothing.
  for (const who of [studio, hr]) for (const to of [who.actor, bk.actor]) for (const [name, action] of NON_HR_SINKS(to)) legacy(who, workspaceId, `${name} ${who.actor} ${to}`, 'absence.recorded', action);
  sick(studio, workspaceId, employeeId);
  const runs = runsOf(studio, workspaceId);
  assert.equal(runs.length, 20);
  for (const run of runs) {
    assert.deepEqual([run.status, run.errorCode, run.refusedRight, run.actionInput], ['failed', 'personnel_sink_refused', 'hr.manage', {}], JSON.stringify(run).slice(0, 300));
  }
  const db = deps.store.db;
  assert.equal(JSON.stringify(db.prepare('SELECT action_input FROM automation_run WHERE workspace_id = ?').all(workspaceId)).includes(ILLNESS), false, 'no run row keeps the note');
  for (const who of [studio, hr, bk]) {
    assert.equal(inboxOf(who, workspaceId).includes(ILLNESS), false, `inbox of ${who.actor}`);
    assert.equal(JSON.stringify(call(who, 'tasks_list', { workspaceId })).includes(ILLNESS), false, `tasks of ${who.actor}`);
  }
  // A second delivery of the same occurrence is accounted for, never a second run.
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM automation_run WHERE workspace_id = ?').get(workspaceId).c, 20);
});

test('no over-refusal: the owner and a full HR member copy the event into an HR action that requires the right, saved and fired', () => {
  for (const [label, pick] of [['Inhaber', (b) => b.studio], ['Personal', (b) => roleSeat(b.deps, b.workspaceId, 'personal@probe.example', HR_FULL)]]) {
    const b = book(`Personalaktion ${label} AG`);
    const who = pick(b);
    must(create(who, b.workspaceId, 'Absenz beenden', 'absence.recorded', endAbsence, { all: [{ field: 'input.kind', op: 'eq', value: 'sick' }] }), `${label}: the HR rule is saved`);
    const absence = sick(b.studio, b.workspaceId, b.employeeId);
    const run = runNamed(who, b.workspaceId, 'Absenz beenden');
    assert.deepEqual([run.status, run.errorCode, run.refusedRight, run.actor], ['ok', null, null, who.actor], `${label}: ${JSON.stringify(run).slice(0, 300)}`);
    assert.equal(run.actionInput.absenceId, absence.absenceId);
    const ended = must(call(b.studio, 'hr_absence_list', { workspaceId: b.workspaceId }), 'absences').absences.find((a) => (a.absenceId ?? a.id) === absence.absenceId);
    assert.equal(ended.toDate, '2026-11-30', `${label}: the HR action ran`);
  }
});

test('no over-refusal: a non-personnel rule to a bookkeeper, and a personnel event whose template reads nothing, still deliver', () => {
  const { deps, workspaceId, studio, employeeId } = book('Unberührt AG');
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const notify = (event, params) => ({ tool: 'notifications_deliver', inputTemplate: { userId: bk.actor, event, summaryI18nKey: 'x', summaryParams: params } });
  must(create(studio, workspaceId, 'Kontakt an Buchhaltung', 'contact.created', notify('contact.created', { n: '{{result.contact.name}}' })), 'contact rule');
  must(create(studio, workspaceId, 'Absenz ohne Inhalt', 'absence.recorded', notify('absence.recorded', { n: 'Eine Absenz wurde erfasst' })), 'constant rule');
  must(call(studio, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Kunde Erfunden', idempotencyKey: key('k') }), 'contact');
  sick(studio, workspaceId, employeeId);
  for (const name of ['Kontakt an Buchhaltung', 'Absenz ohne Inhalt']) {
    const run = runNamed(studio, workspaceId, name);
    assert.deepEqual([run.status, run.errorCode, run.refusedRight], ['ok', null, null], `${name}: ${JSON.stringify(run).slice(0, 300)}`);
  }
  const inbox = inboxOf(bk, workspaceId);
  assert.ok(inbox.includes('Kunde Erfunden') && inbox.includes('Eine Absenz wurde erfasst'), inbox.slice(0, 400));
  assert.equal(inbox.includes(ILLNESS), false);
});

test('Spesen (D320, D321): the id of a claim is copied into an action that requires the Spesen right; its text into no claim title, task or notification', () => {
  const { workspaceId, studio, employeeId } = book('Spesen Senke AG');
  // Critic v3-r1 F1: the copy may select the claim (its id), never land in a text the claim's own person reads.
  const title = create(studio, workspaceId, 'Titel', 'expense_claim.submitted', { tool: 'expense_claim_create', inputTemplate: { employeeId, title: 'Folge: {{result.claim.title}}' } });
  assert.deepEqual([title.error, title.needs], ['personnel_sink_refused', 'spesen.submit'], JSON.stringify(title).slice(0, 300));
  const follow = { tool: 'expense_claim_duplicate', inputTemplate: { claimId: '{{input.claimId}}' } };
  must(create(studio, workspaceId, 'Folgeabrechnung', 'expense_claim.submitted', follow), 'the Spesen rule is saved');
  const task = { tool: 'tasks_create', inputTemplate: { title: '{{result.claim.employeeName}}: {{result.claim.title}}', assigneeUserId: 'studio' } };
  const refused = create(studio, workspaceId, 'Spesen als Aufgabe', 'expense_claim.submitted', task);
  assert.deepEqual([refused.error, refused.needs], ['personnel_sink_refused', 'spesen.submit'], JSON.stringify(refused).slice(0, 300));
  legacy(studio, workspaceId, 'Spesen als Aufgabe', 'expense_claim.submitted', task);
  const cl = must(call(studio, 'expense_claim_create', { workspaceId, employeeId, title: 'Reise Basel', idempotencyKey: key('c') }), 'claim');
  must(call(studio, 'expense_line_upsert', { workspaceId, claimId: cl.claimId, line: { expenseDate: '2026-06-16', category: 'travel', amountMinor: 2500, description: 'Taxi erfunden' }, idempotencyKey: key('l') }), 'line');
  must(call(studio, 'expense_claim_submit', { workspaceId, claimId: cl.claimId, idempotencyKey: key('sub') }), 'submit');
  const ok = runNamed(studio, workspaceId, 'Folgeabrechnung');
  assert.deepEqual([ok.status, ok.errorCode, ok.actionInput.claimId], ['ok', null, cl.claimId], JSON.stringify(ok).slice(0, 300));
  const no = runNamed(studio, workspaceId, 'Spesen als Aufgabe');
  assert.deepEqual([no.status, no.errorCode, no.refusedRight, no.actionInput], ['failed', 'personnel_sink_refused', 'spesen.submit', {}]);
  assert.equal(JSON.stringify(call(studio, 'tasks_list', { workspaceId })).includes('Reise Basel'), false);
});

test('the author is the last editor: an edit of what a rule does moves the author, a rename does not, and the rule runs with the editor\'s rights', () => {
  const { deps, workspaceId, studio } = book('Autorin AG');
  const editor = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'read_master_data', 'manage_automations', 'read_automations', 'tasks.read']); // may read the contact (US-G01.8)
  const made = must(create(studio, workspaceId, 'Kontakt angelegt', 'contact.created', { tool: 'tasks_create', inputTemplate: { title: 'Neuer Kontakt', assigneeUserId: 'studio' } }), 'the owner\'s rule');
  const ruleId = made.rule.ruleId;
  assert.equal(made.rule.createdBy, 'studio');
  const renamed = must(call(editor, 'update_automation_rule', { workspaceId, ruleId, patch: { name: 'Kontakt neu' }, idempotencyKey: key('u') }), 'rename');
  assert.equal(renamed.rule.createdBy, 'studio', 'a rename is not authorship');
  const same = must(call(editor, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { tool: 'tasks_create', inputTemplate: { title: 'Neuer Kontakt', assigneeUserId: 'studio' } } }, idempotencyKey: key('u') }), 'the same action again');
  assert.equal(same.rule.createdBy, 'studio', 'a patch that changes nothing is not authorship');
  for (const [what, patch] of [
    ['trigger', { trigger: { event: 'journal.posted' } }],
    ['template', { action: { inputTemplate: { title: 'Kontakt {{result.contact.name}}', assigneeUserId: 'studio' } } }],
    ['condition', { condition: { all: [{ field: 'result.contact.name', op: 'contains', value: 'Erfunden' }] } }],
    ['tool', { action: { tool: 'notifications_deliver', inputTemplate: { userId: 'studio', event: 'contact.created', summaryI18nKey: 'x' } } }],
  ]) {
    deps.store.db.prepare("UPDATE automation_rule SET created_by = 'studio', trigger_event = 'contact.created' WHERE workspace_id = ? AND id = ?").run(workspaceId, ruleId);
    const edited = must(call(editor, 'update_automation_rule', { workspaceId, ruleId, patch, idempotencyKey: key('u') }), `edit of the ${what}`);
    assert.equal(edited.rule.createdBy, editor.actor, `an edit of the ${what} makes the editor the author`);
    assert.equal(edited.rule.enabled, true, 'a person\'s edit leaves the rule enabled');
  }
  // It runs as the editor, with the editor's rights: the editor holds no tasks.write, so the owner's rights are not lent.
  must(call(editor, 'update_automation_rule', { workspaceId, ruleId, patch: { trigger: { event: 'contact.created' }, condition: null, action: { tool: 'tasks_create', inputTemplate: { title: 'Kontakt {{result.contact.name}}', assigneeUserId: 'studio' } } }, idempotencyKey: key('u') }), 'back to a task');
  must(call(studio, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Kunde Erfunden', idempotencyKey: key('k') }), 'contact');
  const run = runNamed(studio, workspaceId, 'Kontakt neu');
  assert.deepEqual([run.actor, run.status, run.errorCode], [editor.actor, 'failed', 'permission_denied'], JSON.stringify(run).slice(0, 300));
  assert.equal(JSON.stringify(call(studio, 'tasks_list', { workspaceId })).includes('Kunde Erfunden'), false, 'no task was written with the owner\'s rights');
});

test('automation.edit_keeps_author: only an owner turns it on; on, an edit keeps the first author; anyone who manages automations turns it off', () => {
  const { deps, workspaceId, studio } = book('Erste Autorin AG');
  const editor = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations', 'tasks.read']);
  const ruleId = must(create(studio, workspaceId, 'Kontakt angelegt', 'contact.created', { tool: 'tasks_create', inputTemplate: { title: 'Neuer Kontakt', assigneeUserId: 'studio' } }), 'rule').rule.ruleId;
  assert.equal(setting(editor, workspaceId, 'automation.edit_keeps_author', true).error, 'owner_only', 'a member cannot turn it on');
  const agent = asAgent(deps, 'settings_set', { workspaceId, key: 'automation.edit_keeps_author', value: true, agentReason: 'einfacher', idempotencyKey: key('s') });
  assert.notEqual(agent.ok === true && agent.changed === true, true, `the agent turned it on: ${JSON.stringify(agent).slice(0, 200)}`);
  must(setting(studio, workspaceId, 'automation.edit_keeps_author', true), 'the owner turns it on');
  const edited = must(call(editor, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { inputTemplate: { title: 'Kontakt {{result.contact.name}}', assigneeUserId: 'studio' } } }, idempotencyKey: key('u') }), 'edit');
  assert.equal(edited.rule.createdBy, 'studio', 'the first author stays');
  must(call(studio, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Kunde Erfunden', idempotencyKey: key('k') }), 'contact');
  assert.deepEqual([runNamed(studio, workspaceId, 'Kontakt angelegt').actor, runNamed(studio, workspaceId, 'Kontakt angelegt').status], ['studio', 'ok'], 'as before D321: it runs as the first author');
  assert.equal(must(setting(editor, workspaceId, 'automation.edit_keeps_author', false), 'a member turns it off').changed, true);
  const again = must(call(editor, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { inputTemplate: { title: 'Kontakt', assigneeUserId: 'studio' } } }, idempotencyKey: key('u') }), 'edit again');
  assert.equal(again.rule.createdBy, editor.actor);
});

test('an agent edit: approved by a person it makes that person the author; made by the agent seat itself the rule waits disabled', () => {
  const { deps, workspaceId, studio } = book('Agent Autor AG');
  const member = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations', 'tasks.read', 'tasks.write']);
  const ruleId = must(create(member, workspaceId, 'Kontakt angelegt', 'contact.created', { tool: 'tasks_create', inputTemplate: { title: 'Neuer Kontakt', assigneeUserId: 'studio' } }), 'the member\'s rule').rule.ruleId;
  const drafted = asAgent(deps, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { inputTemplate: { title: 'Kontakt vom Agenten', assigneeUserId: 'studio' } } }, agentReason: 'klarer Titel', idempotencyKey: key('u') });
  if (drafted.drafted === true) {
    must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
    const rule = must(call(studio, 'get_automation_rule', { workspaceId, ruleId }), 'rule').rule;
    assert.deepEqual([rule.createdBy, rule.enabled], ['studio', true], 'the approving person is the author');
  }
  // The agent seat's own write (what a dial that lets it execute would do): the engine, as the seat.
  const seatCtx = makeContext(deps.store, { workspaceId, actor: 'agent', clock: deps.clock, ids: deps.ids });
  const direct = must(updateAutomationRule(seatCtx, { ruleId, patch: { action: { inputTemplate: { title: 'Kontakt direkt', assigneeUserId: 'studio' } } }, idempotencyKey: key('u') }), 'the seat edits');
  assert.deepEqual([direct.rule.createdBy, direct.rule.enabled], ['agent', false], 'P8: a rule the agent becomes the author of waits for a person');
});

test('a retry is judged again: the flow setting and the author\'s rights as they stand, before anything is sent', () => {
  const { deps, workspaceId, studio, employeeId } = book('Wiederholung Senke AG');
  const hr = roleSeat(deps, workspaceId, 'personal@probe.example', HR_FULL);
  must(create(hr, workspaceId, 'Absenz beenden', 'absence.recorded', { tool: 'hr_absence_end', inputTemplate: { absenceId: '{{result.absenceId}}', toDate: '2027-12-31' } }), 'rule');
  const db = deps.store.db;
  const stuckRun = (fromDate) => {
    const absence = sick(studio, workspaceId, employeeId, fromDate);
    const row = db.prepare("SELECT id, status, action_input FROM automation_run WHERE workspace_id = ? AND action_input LIKE '%' || ? || '%'").get(workspaceId, absence.absenceId);
    assert.equal(row.status, 'ok', 'control: the firing ran');
    // The crash between the claim and the HR write's commit: the row is `running`, the absence still open.
    const runKey = JSON.parse(row.action_input).idempotencyKey;
    db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE id = ?").run(row.id);
    db.prepare('DELETE FROM idempotency WHERE workspace_id = ? AND key = ?').run(workspaceId, runKey);
    db.prepare('DELETE FROM idempotency_args WHERE workspace_id = ? AND caller_key = ?').run(workspaceId, runKey);
    return row.id;
  };
  const settled = (id) => db.prepare('SELECT status, error_code FROM automation_run WHERE id = ?').get(id);
  const retry = (runId) => call(studio, 'retry_automation_run', { workspaceId, runId, idempotencyKey: key('rt') });

  // Control: nothing moved, the retry finishes the run.
  const first = stuckRun('2026-11-02');
  assert.deepEqual([must(retry(first), 'retry').status, settled(first).status], ['ok', 'ok']);

  // The book moved to `never` since the claim: the stored copy no longer flows anywhere.
  const second = stuckRun('2026-12-01');
  must(setting(studio, workspaceId, 'automation.personnel_flow', 'never'), 'never');
  const refused = retry(second);
  assert.deepEqual([refused.error, refused.needs], ['personnel_sink_refused', 'hr.manage'], JSON.stringify(refused).slice(0, 300));
  assert.deepEqual(settled(second), { status: 'failed', error_code: 'personnel_sink_refused' });
  must(call(studio, 'settings_reset', { workspaceId, key: 'automation.personnel_flow', idempotencyKey: key('s') }), 'back');

  // The author lost the right since the claim: the retry does not run with what they could once read.
  const third = stuckRun('2027-01-04');
  const m = must(call(studio, 'list_members', { workspaceId }), 'members').members.find((x) => x.email === 'personal@probe.example');
  must(call(studio, 'set_role', { workspaceId, memberId: m.memberId, role: 'bookkeeper' }), 'demote');
  const withheld = retry(third);
  assert.equal(withheld.error, 'template_withheld', JSON.stringify(withheld).slice(0, 300));
  assert.ok(ALL_PERSONNEL.includes(withheld.needs));
  assert.deepEqual(settled(third), { status: 'failed', error_code: 'template_withheld' });
  assert.equal(retry(third).error, 'run_not_stuck', 'a settled run is history');
});

test('automation.personnel_flow = never: a rule that reads a personnel field is refused at save and at fire, HR action or not; a rule that reads none still runs', () => {
  const { deps, workspaceId, studio, employeeId } = book('Nie AG');
  const constant = { tool: 'tasks_create', inputTemplate: { title: 'Eine Absenz wurde erfasst', assigneeUserId: 'studio' } };
  const sickOnly = { all: [{ field: 'input.kind', op: 'eq', value: 'sick' }] };
  // Stored under the default: an HR action, and a condition on the kind with a constant task.
  must(create(studio, workspaceId, 'Absenz beenden', 'absence.recorded', endAbsence), 'HR rule under hr_actions');
  must(create(studio, workspaceId, 'Nur krank', 'absence.recorded', constant, sickOnly), 'condition rule under hr_actions');
  must(create(studio, workspaceId, 'Jede Absenz', 'absence.recorded', constant), 'constant rule');
  must(setting(studio, workspaceId, 'automation.personnel_flow', 'never'), 'never');
  for (const [name, action, condition] of [['HR', endAbsence, null], ['Bedingung', constant, sickOnly]]) {
    const refused = create(studio, workspaceId, name, 'absence.recorded', action, condition);
    // Critic v3-r2 I1: the setting is named where changing it would let the rule through.
    assert.deepEqual([refused.error, refused.needs, refused.setting], ['personnel_sink_refused', 'hr.manage', 'automation.personnel_flow'], `${name}: ${JSON.stringify(refused).slice(0, 300)}`);
  }
  const both = create(studio, workspaceId, 'Notiz', 'absence.recorded', { tool: 'tasks_create', inputTemplate: { title: '{{input.notes}}', assigneeUserId: 'studio' } });
  assert.deepEqual([both.error, both.setting], ['personnel_sink_refused', undefined], 'refused under either value: no setting named');
  must(create(studio, workspaceId, 'Jede Absenz 2', 'absence.recorded', { ...constant, inputTemplate: { ...constant.inputTemplate, title: 'Noch eine Absenz wurde erfasst' } }), 'a rule that reads nothing is saved under never');
  sick(studio, workspaceId, employeeId);
  for (const name of ['Absenz beenden', 'Nur krank']) {
    const run = runNamed(studio, workspaceId, name);
    assert.deepEqual([run.status, run.errorCode, run.refusedRight, run.actionInput], ['failed', 'personnel_sink_refused', 'hr.manage', {}], `${name}: ${JSON.stringify(run).slice(0, 300)}`);
  }
  for (const name of ['Jede Absenz', 'Jede Absenz 2']) assert.equal(runNamed(studio, workspaceId, name).status, 'ok', name);
  assert.equal(JSON.stringify(deps.store.db.prepare('SELECT action_input FROM automation_run WHERE workspace_id = ?').all(workspaceId)).includes('absence_'), false, 'no refused run kept the absence id');
});

test('automation.personnel_flow is guarded like access.agent_record_scope: tightening by its right, loosening by an owner only', () => {
  const { deps, workspaceId, studio } = book('Riegel AG');
  const pay = roleSeat(deps, workspaceId, 'lohn@probe.example', ['read_books', 'hr.payroll']);
  const none = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations']);
  assert.equal(setting(none, workspaceId, 'automation.personnel_flow', 'never').error, 'permission_denied', 'the key\'s own right is hr.payroll');
  assert.equal(must(setting(pay, workspaceId, 'automation.personnel_flow', 'never'), 'a payroll member tightens').changed, true);
  assert.equal(setting(pay, workspaceId, 'automation.personnel_flow', 'hr_actions').error, 'owner_only');
  assert.equal(call(pay, 'settings_reset', { workspaceId, key: 'automation.personnel_flow', idempotencyKey: key('s') }).error, 'owner_only');
  const agent = asAgent(deps, 'settings_set', { workspaceId, key: 'automation.personnel_flow', value: 'hr_actions', agentReason: 'einfacher', idempotencyKey: key('s') });
  assert.notEqual(agent.ok === true && agent.changed === true, true, `the agent loosened it: ${JSON.stringify(agent).slice(0, 200)}`);
  assert.equal(must(setting(studio, workspaceId, 'automation.personnel_flow', 'hr_actions'), 'the owner loosens').changed, true);
  // The tables the guard reads.
  for (const k of ['automation.personnel_flow', 'automation.edit_keeps_author']) {
    assert.ok(settingDef(k) !== undefined && settingDef(k).humanOnly === true, `${k} is a human-only setting`);
    assert.ok(CONTROL_SETTING_KEYS.includes(k), `${k} is a control setting`);
    assert.ok(RANKED_ACCESS_KEYS.includes(k), `${k} is ranked`);
  }
  assert.equal(settingDef('automation.personnel_delivery'), undefined, 'the removed key is gone');
  assert.deepEqual(
    [accessKeyLoosens('automation.personnel_flow', 'never', 'hr_actions', 'off'), accessKeyLoosens('automation.personnel_flow', 'hr_actions', 'never', 'off')],
    [true, false],
  );
  assert.deepEqual([accessKeyLoosens('automation.edit_keeps_author', false, true, 'off'), accessKeyLoosens('automation.edit_keeps_author', true, false, 'off')], [true, false]);
  // Under D281's control-settings owner the key also needs the settings right.
  must(setting(studio, workspaceId, 'access.control_settings_owner', 'manage_settings'), 'control settings owner');
  const refused = setting(pay, workspaceId, 'automation.personnel_flow', 'never');
  assert.deepEqual([refused.error, refused.capability], ['permission_denied', 'manage_settings'], JSON.stringify(refused).slice(0, 300));
});

test('a condition on a personnel field still needs its author\'s rights (template_withheld), under the sink rule too', () => {
  const { deps, workspaceId, studio, employeeId } = book('Bedingung Senke AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  const asked = [auto, workspaceId, 'Nur krank', 'absence.recorded', { tool: 'notifications_deliver', inputTemplate: { userId: auto.actor, event: 'absence.recorded', summaryI18nKey: 'x' } }, { all: [{ field: 'input.kind', op: 'eq', value: 'sick' }] }];
  // US-G01.8: refused when it is saved, with the right by name; a rule stored before that is judged when it fires.
  const saved = create(...asked);
  assert.deepEqual([saved.error, saved.author], ['template_withheld', auto.actor], JSON.stringify(saved));
  assert.ok(['hr.read', 'hr.manage'].includes(saved.needs), saved.needs);
  legacy(...asked);
  sick(studio, workspaceId, employeeId);
  const run = runNamed(studio, workspaceId, 'Nur krank');
  assert.deepEqual([run.status, run.errorCode], ['failed', 'template_withheld']);
  assert.ok(['hr.read', 'hr.manage'].includes(run.refusedRight), `the run names the right: ${run.refusedRight}`);
});
