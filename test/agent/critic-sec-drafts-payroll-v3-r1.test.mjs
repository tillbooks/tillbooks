// NON-AUTHOR CRITIC (v3-r1, 22.12.2026) of the drafts-payroll fix (A24 US-A24.15, D321): does ANY automation route still
// hand personnel or Spesen data to somebody without the right to read it? A defect probe is marked `todo` with its
// finding id, so the suite stays green while the finding is open; every control in it passes before the last assertion.
// Report: docs/planning/critics/sec-drafts-payroll-v3-critic-r1.md.
// SYNTHETIC BY CONSTRUCTION: an invented book, people, illness note and expense lines.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor, resolveServedRequest } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { storeLegacyRule } from './legacy-rule.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
const asAgent = (deps, verb, input) => handleRest(verb, input, { ...deps, actor: 'agent' }).body;
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 400)}`);
  return r;
}
const studioOf = (deps) => ({ ...deps, actor: 'studio' });
const memberOf = (deps, who) => ({ ...deps, actor: who.actor, subject: who.subject, identitySource: 'served_subject' });
function seat(deps, workspaceId, email, role) {
  const inv = must(call(studioOf(deps), 'invite_member', { workspaceId, email, role, idempotencyKey: key('inv') }), 'invite');
  const id = resolveServedActor(deps.store, email);
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, email);
  return memberOf(deps, { actor: after.actor, subject: after.subject });
}
function roleSeat(deps, workspaceId, email, capabilities) {
  const role = must(call(studioOf(deps), 'define_role', { workspaceId, name: `Rolle ${email}`, capabilities, idempotencyKey: key('r') }), 'role');
  return seat(deps, workspaceId, email, role.roleId ?? role.role?.id ?? role.id);
}
const create = (who, workspaceId, name, event, action, condition = null) =>
  call(who, 'create_automation_rule', { workspaceId, name, trigger: { event }, condition, action, idempotencyKey: key('rule') });
const runNamed = (who, workspaceId, name) => must(call(who, 'list_automation_runs', { workspaceId }), 'runs').runs.find((r) => r.ruleName === name);
const inboxOf = (who, workspaceId) => JSON.stringify(call(who, 'notifications_list', { workspaceId, userId: who.actor }));

const ILLNESS = 'Grippe erfunden';
const HR_AUTHOR = ['read_books', 'hr.read', 'hr.manage', 'manage_automations', 'read_automations'];

function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const emp = must(
    call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', createContact: true }, idempotencyKey: key('e') }),
    'employee',
  );
  return { deps, workspaceId, studio, employeeId: emp.employeeId };
}
const sick = ({ studio, workspaceId, employeeId }) =>
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');

const claimOf = (who, { workspaceId, employeeId }) => {
  const cl = must(call(who, 'expense_claim_create', { workspaceId, employeeId, title: 'Reise Basel', idempotencyKey: key('c') }), 'claim');
  must(call(who, 'expense_line_upsert', { workspaceId, claimId: cl.claimId, line: { expenseDate: '2026-06-16', category: 'meals', amountMinor: 2500, description: 'Taxi erfunden' }, idempotencyKey: key('l') }), 'line');
  must(call(who, 'expense_claim_submit', { workspaceId, claimId: cl.claimId, idempotencyKey: key('sub') }), 'submit');
  return cl.claimId;
};

// V3R1-F1 (MEDIUM). The sink check compares the copied data's right with the WRITE right of the action (`hr.manage`),
// and several `hr.manage` verbs store text that a much wider right READS. A rule by an HR member copies an illness note
// there, the run is `ok`, and a built-in bookkeeper, or a viewer with no personnel right at all, reads it in an
// ordinary list. Each control asserts the reader's own absence read is refused or empty.
const NOTE = '{{input.kind}} {{input.notes}}';
const person = { firstName: 'Notiz', lastName: NOTE, employmentPct: 100, startsOn: '2026-01-01' };
const WIDER_SINKS = [
  ['a contact name (read_master_data)', 'viewer', () => ({ tool: 'hr_employee_upsert', inputTemplate: { employee: { ...person, createContact: true } } }), (who, w) => call(who, 'list_contacts', { workspaceId: w })],
  ['a file name (read_master_data)', 'viewer', () => ({ tool: 'wage_file_upload', inputTemplate: { contentBase64: 'YWNjb3VudF9udW1iZXI=', filename: `${NOTE}.csv` } }), (who, w) => call(who, 'files_search', { workspaceId: w })],
  ['the roster (hr.read)', 'bookkeeper', () => ({ tool: 'hr_employee_upsert', inputTemplate: { employee: person } }), (who, w) => call(who, 'hr_employee_list', { workspaceId: w })],
  ['an expense category (hr.read)', 'bookkeeper', () => ({ tool: 'expense_category_upsert', inputTemplate: { category: { id: 'notiz', label: NOTE, accountNumber: '6500' } } }), (who, w) => call(who, 'expense_category_list', { workspaceId: w })],
  ['the AHV declaration note (hr.read)', 'bookkeeper', () => ({ tool: 'payroll_ahv_declared_set', inputTemplate: { year: 2026, amountRappen: 100, note: NOTE } }), (who, w) => call(who, 'payroll_year', { workspaceId: w, year: 2026 })],
  ['a custom field on the employee (hr.read)', 'bookkeeper', (b) => ({ tool: 'set_field_value', inputTemplate: { entityKind: 'employee', entityId: b.employeeId, fieldKey: 'notiz', value: NOTE } }), (who, w, b) => call(who, 'list_field_values', { workspaceId: w, entityKind: 'employee', entityId: b.employeeId })],
];
for (const [label, role, actionOf, read] of WIDER_SINKS) {
  test(`V3R1-F1: a ${role} does not read an illness note a rule copied into ${label}`, () => {
    const b = book('Senke Lesen AG');
    must(call(b.studio, 'define_field', { workspaceId: b.workspaceId, entityKind: 'employee', key: 'notiz', labelI18n: { 'de-CH': 'Notiz', en: 'Note' }, type: 'text', idempotencyKey: key('f') }), 'field');
    const reader = seat(b.deps, b.workspaceId, 'leser@probe.example', role);
    const hr = roleSeat(b.deps, b.workspaceId, 'personal@probe.example', HR_AUTHOR);
    create(hr, b.workspaceId, 'Senke', 'absence.recorded', actionOf(b)); // saved today; a fix may refuse it here or when it fires
    sick(b);
    const own = call(reader, 'hr_absence_list', { workspaceId: b.workspaceId });
    assert.ok(own.ok === false || (own.selfScoped === true && own.absences.length === 0), 'control: the reader may not read the absence');
    const seen = must(read(reader, b.workspaceId, b), 'the reader\'s own list');
    assert.equal(JSON.stringify(seen).includes(ILLNESS), false, `${role} reads the illness note in ${label}`);
  });
}

// V3R1-F2 (MEDIUM). The Spesen need of D320 is computed from the EMITTING verb (`approve_drafted_action`), and a
// Vorschlag's stored needs know the four HR rights only. So for `agent_action.executed` a claim needs nothing: an
// author with no Spesen and no HR right copies the whole answer of an approved Spesen Vorschlag into their own inbox.
test('V3R1-F2: an author without a Spesen right does not read a claim through a rule on agent_action.executed', () => {
  const b = book('Spesen Vorschlag AG');
  const { deps, workspaceId, studio } = b;
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  const submitter = roleSeat(deps, workspaceId, 'spesen@probe.example', ['read_books', 'spesen.submit', 'hr.read', 'hr.manage']);
  const deliver = (params) => ({ tool: 'notifications_deliver', inputTemplate: { userId: auto.actor, event: 'x', summaryI18nKey: 'x', summaryParams: params } });
  must(create(auto, workspaceId, 'Vorschlag', 'agent_action.executed', deliver({ d: '{{result.result.claim.employeeName}}: {{result.result.claim.title}}', all: '{{result}}' })), 'rule');
  storeLegacyRule(auto, { workspaceId, name: 'Direkt', trigger: { event: 'expense_claim.approved' }, action: deliver({ d: '{{result.claim.title}}' }) });
  const claimId = claimOf(submitter, b);
  const drafted = asAgent(deps, 'expense_claim_approve', { workspaceId, claimId, entryDate: '2026-06-30', confirm: true, confirmNotClaimant: true, agentReason: 'geprüft', idempotencyKey: key('d') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 300));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
  assert.equal(call(auto, 'expense_claim_get', { workspaceId, claimId }).error, 'permission_denied', 'control: no claim read');
  assert.equal(JSON.stringify(call(auto, 'list_drafted_actions', { workspaceId, status: 'executed' })).includes('Taxi erfunden'), false, 'control: the card does not carry the claim');
  assert.equal(runNamed(studio, workspaceId, 'Direkt').errorCode, 'template_withheld', 'control: the claim\'s own event is withheld');
  const seen = inboxOf(auto, workspaceId) + JSON.stringify(call(auto, 'list_automation_runs', { workspaceId }));
  assert.equal(/Reise Basel|Taxi erfunden|Probeperson/.test(seen), false, 'the inbox and the run log carry the claim');
});

// V3R1-F3 (LOW). `disclosure.ts` and D321 say a run without stored needs fails closed. For Spesen it does not:
// `eventMayCarryPersonnel` asks the HR table only, so an old run on `expense_claim.*` reads as carrying nothing.
test('V3R1-F3: a run stored before the needs column does not show or re-send a claim to somebody without a Spesen right', () => {
  const b = book('Alter Lauf AG');
  const { deps, workspaceId, studio } = b;
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations', 'tasks.read', 'tasks.write']);
  must(create(studio, workspaceId, 'Alt', 'expense_claim.submitted', { tool: 'tasks_create', inputTemplate: { title: 'Neue Abrechnung', assigneeUserId: auto.actor } }), 'rule');
  claimOf(studio, b);
  const db = deps.store.db;
  const row = db.prepare('SELECT id, action_input FROM automation_run WHERE workspace_id = ?').get(workspaceId);
  // The row as an older build left it: the claim in the input, no needs, stuck between the claim and the task's commit.
  const input = { ...JSON.parse(row.action_input), title: 'Erfunden Probeperson: Reise Basel' };
  db.prepare("UPDATE automation_run SET needs_json = NULL, action_input = ?, status = 'running', finished_at = NULL WHERE id = ?").run(JSON.stringify(input), row.id);
  db.prepare("DELETE FROM idempotency WHERE workspace_id = ? AND key LIKE '%' || ? || '%'").run(workspaceId, input.idempotencyKey);
  db.prepare('DELETE FROM idempotency_args WHERE workspace_id = ? AND caller_key = ?').run(workspaceId, input.idempotencyKey);
  const shown = JSON.stringify(must(call(auto, 'get_automation_run', { workspaceId, runId: row.id }), 'run'));
  const retried = call(auto, 'retry_automation_run', { workspaceId, runId: row.id, idempotencyKey: key('rt') });
  const tasks = JSON.stringify(call(auto, 'tasks_list', { workspaceId }));
  assert.deepEqual([shown.includes('Reise Basel'), retried.ok === true && retried.status === 'ok', tasks.includes('Reise Basel')], [false, false, false], '[the run log shows it, the retry sent it, the task carries it]');
});

test('control: every shape a template can read an absence in is refused into a task, and a chained HR action does not launder it', () => {
  const b = book('Formen AG');
  const { deps, workspaceId, studio } = b;
  const shapes = {
    feld: '{{input.notes}}', leer: '{{ input.notes }}', verkettet: 'a{{input.kind}}b{{input.notes}}', antwort: '{{result.absence.notes}}', objekt: '{{result.absence}}',
    ganz: '{{result}}', eingabe: '{{input}}', liste: ['x', ['{{input.notes}}']], tief: { a: { b: ['{{result.absence.kind}}'] } }, person: '{{input.employeeId}}',
  };
  for (const [name, value] of Object.entries(shapes)) {
    const action = { tool: 'notifications_deliver', inputTemplate: { userId: 'studio', event: 'x', summaryI18nKey: 'x', summaryParams: { v: value } } };
    assert.equal(create(studio, workspaceId, name, 'absence.recorded', action).error, 'personnel_sink_refused', `save: ${name}`);
    storeLegacyRule(studio, { workspaceId, name, trigger: { event: 'absence.recorded' }, action });
  }
  // One rule's HR action emits the next rule's event.
  must(create(studio, workspaceId, 'Stornieren', 'absence.recorded', { tool: 'hr_absence_cancel', inputTemplate: { absenceId: '{{result.absenceId}}' } }), 'HR rule');
  storeLegacyRule(studio, { workspaceId, name: 'Kette', trigger: { event: 'absence.cancelled' }, action: { tool: 'tasks_create', inputTemplate: { title: '{{result.absence.notes}}', assigneeUserId: 'studio' } } });
  sick(b);
  for (const name of [...Object.keys(shapes), 'Kette']) {
    const run = runNamed(studio, workspaceId, name);
    assert.deepEqual([run.status, run.errorCode, run.refusedRight, run.actionInput], ['failed', 'personnel_sink_refused', 'hr.manage', {}], `fire: ${name}`);
  }
  assert.equal(runNamed(studio, workspaceId, 'Stornieren').status, 'ok');
  assert.equal(JSON.stringify(deps.store.db.prepare('SELECT * FROM automation_run WHERE workspace_id = ?').all(workspaceId)).includes(ILLNESS), false, 'no column of a run row holds the note');
  assert.equal((inboxOf(studio, workspaceId) + JSON.stringify(call(studio, 'tasks_list', { workspaceId }))).includes(ILLNESS), false);
});

test('control: nobody but an owner in person loosens the two keys: a member with every right, a package, the agent, an owner\'s token', () => {
  const { deps, workspaceId, studio } = book('Riegel AG');
  const admin = roleSeat(deps, workspaceId, 'admin@probe.example', ['read_books', 'read_master_data', 'manage_settings', 'manage_automations', 'read_automations', 'hr.read', 'hr.manage', 'hr.payroll', 'hr.sensitive']);
  const owner = seat(deps, workspaceId, 'inhaberin@probe.example', 'owner');
  const minted = must(call(owner, 'mint_api_token', { workspaceId, label: 'Probe', idempotencyKey: key('m') }), 'token');
  const door = resolveServedRequest(deps.store, { authorization: `Bearer ${minted.token}` }, { enabled: true, headerName: 'till-authenticated-subject' });
  const token = { ...deps, actor: door.actor, subject: door.subject, identitySource: door.identitySource };
  const set = (who, k, value) => call(who, 'settings_set', { workspaceId, key: k, value, idempotencyKey: key('s') });
  must(set(studio, 'automation.personnel_flow', 'never'), 'never');
  for (const [k, value] of [['automation.personnel_flow', 'hr_actions'], ['automation.edit_keeps_author', true]]) {
    assert.equal(set(admin, k, value).error, 'owner_only', k);
    const pkg = { format: 'till.config', formatVersion: 1, layers: { settings: { [k]: value } } };
    const diff = must(call(admin, 'config_diff', { workspaceId, package: pkg }), 'diff');
    assert.deepEqual(diff.refusals.map((r) => r.code), ['owner_only'], `package: ${k}`);
    assert.equal(call(admin, 'config_apply', { workspaceId, package: pkg, expectPreviewSha256: diff.previewSha256, idempotencyKey: key('a') }).error, 'package_refused');
    assert.notEqual(set(token, k, value).changed, true, `token: ${k}`);
    assert.notEqual(asAgent(deps, 'settings_set', { workspaceId, key: k, value, agentReason: 'x', idempotencyKey: key('s') }).changed, true, `agent: ${k}`);
    // V3R1-I1: the prediction says `execute` where the write answers `owner_only`; it writes nothing.
    assert.equal(call(admin, 'explain_permission', { workspaceId, verb: 'settings_set', input: { workspaceId, key: k, value } }).verdict, 'execute');
  }
  assert.equal(call(admin, 'settings_reset', { workspaceId, key: 'automation.personnel_flow', idempotencyKey: key('s') }).error, 'owner_only');
  const now = (k) => call(studio, 'settings_get', { workspaceId, key: k }).setting.value;
  assert.deepEqual([now('automation.personnel_flow'), now('automation.edit_keeps_author')], ['never', false]);
});
