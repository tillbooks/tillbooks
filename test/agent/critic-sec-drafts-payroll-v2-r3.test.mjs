// Critic v2-r3 of the drafts-payroll record scope (A24 US-A24.15), on the forward fix 44dd22480..dabbf26e8 (`emittedBy`
// on every occurrence, the Spesen need, `automation.personnel_delivery` and `recipient_withheld`): probes by a
// non-author. Report: docs/planning/critics/sec-drafts-payroll-v2-critic-r3.md.
// A probe that shows a defect is a `todo` with its finding id, so the branch stays green; remove the `todo` once the
// fix lands and the probe must pass. Each defect probe fails on its LAST assertion, every control before it passing
// (checked with the `todo` removed). The other tests are controls and pass on dabbf26e8.
// REBUILD (D321, the builder, 22.12.2026): the four `todo` are removed and the probes pass. The owner replaced the
// recipient judgement by the sink rule ("only into HR actions"), so every control that asserted the removed recipient
// behaviour (`recipient_withheld`, `automation.personnel_delivery`, a notification that carries personnel data to a
// reader with the right) now asserts the new one, each with a comment; no leak assertion is weakened. Where the save
// path now refuses a probe's rule, the rule is stored as a row from before D321 (`legacy-rule.mjs`) and still fired.
// SYNTHETIC BY CONSTRUCTION: an invented book and people, the published SIX sample IBAN CH9300762011623852957 as the
// salary IBAN, a constructed debtor IBAN, invented amounts, an invented illness note and an invented expense line.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { makeContext } from '../../dist/core/context.js';
import { createContact } from '../../dist/core/sales/index.js';
import { upsertEmployee, createClaim, upsertLine, submitClaim } from '../../dist/core/hr/index.js';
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
const deliver = (userId, event, params) => ({ tool: 'notifications_deliver', inputTemplate: { userId, event, summaryI18nKey: 'x', summaryParams: params } });
function rule(who, workspaceId, name, event, action, condition = null) {
  return must(createRuleOrLegacy(call, who, { workspaceId, name, trigger: { event }, condition, action, idempotencyKey: key('rule') }), `rule ${name}`);
}
const inboxOf = (who, workspaceId) => JSON.stringify(call(who, 'notifications_list', { workspaceId, userId: who.actor }));
const runNamed = (who, workspaceId, name) => must(call(who, 'list_automation_runs', { workspaceId }), 'runs').runs.find((r) => r.ruleName === name);
const around = (s, needle) => s.slice(Math.max(0, s.indexOf(needle) - 200), s.indexOf(needle) + 40);

const IBAN = 'CH9300762011623852957';
const DEBTOR_IBAN = 'CH5604835012345678009';
const ILLNESS = 'Grippe erfunden';
const NAME = 'Erfunden Probeperson';
const ALL_PERSONNEL = ['hr.read', 'hr.manage', 'hr.payroll', 'hr.sensitive'];

/** A book with one person (a vendor contact linked, a claimant login), the owner seat and core contexts for setup. */
function book(name) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const ctx = makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids });
  const contact = createContact(ctx, { partyRole: 'vendor', name: NAME, idempotencyKey: key('c') });
  assert.equal(contact.ok, true, JSON.stringify(contact).slice(0, 200));
  const emp = must(
    upsertEmployee(ctx, { employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', contactId: contact.contact.id, actorRef: 'claimant' }, idempotencyKey: key('e') }),
    'employee',
  );
  return { deps, workspaceId, accId, studio, employeeId: emp.employeeId };
}

/** A submitted expense claim of the person, drafted by the claimant login (four-eyes holds for the owner's approval). */
function submittedClaim(deps, workspaceId, employeeId, title, description) {
  const claimant = makeContext(deps.store, { workspaceId, actor: 'claimant', clock: deps.clock, ids: deps.ids });
  const cl = must(createClaim(claimant, { employeeId, title, idempotencyKey: key('cl') }), 'claim');
  must(upsertLine(claimant, { claimId: cl.claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000, description }, idempotencyKey: key('ln') }), 'line');
  must(submitClaim(claimant, { claimId: cl.claimId, idempotencyKey: key('sub') }), 'submit');
  return cl.claimId;
}

/** Net pay with Spesen on, one approved claim and a payout profile: `payroll_net_pay` moves the claim approved > reimbursed. */
function netPayBook(name) {
  const b = book(name);
  const { deps, workspaceId, accId, studio, employeeId } = b;
  const bank = must(call(studio, 'create_bank_account', { workspaceId, name: 'Lohnkonto', iban: DEBTOR_IBAN, ledgerAccountId: accId('1020'), idempotencyKey: key('b') }), 'bank');
  for (const [k, v] of [['payroll.pay_net', 'on'], ['payroll.spesen_with_salary', 'on']]) must(call(studio, 'settings_set', { workspaceId, key: k, value: v, idempotencyKey: key('s') }), k);
  must(call(studio, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') }), 'payout profile');
  const claimId = submittedClaim(deps, workspaceId, employeeId, 'Reise Bern', 'Zug Bern retour');
  must(call(studio, 'expense_claim_approve', { workspaceId, claimId, confirm: true, idempotencyKey: key('ap') }), 'approve claim');
  const pay = () => must(call(studio, 'payroll_net_pay', { workspaceId, runMonth: '2026-11', bankAccountId: bank.bankAccountId, lines: [{ employeeId, netMinor: 500000 }], confirm: true, idempotencyKey: key('np') }), 'net pay');
  return { ...b, pay };
}

const ibanTemplate = (to) => deliver(to, 'document.status_changed', { iban: '{{result.run.transfers.0.creditorIban}}', net: 'Lohn {{result.run.persons.0.netMinor}}' });

// V2R3-F1 (MEDIUM): `update_automation_rule` (manage_automations) rewrites ANOTHER author's rule and leaves
// `created_by` as it was (`rules.ts` `updateAutomationRule`, the UPDATE sets name, trigger, condition, tool and
// template only), and `evaluateAndFire` judges the event and runs the action as `rule.created_by` (`fire.ts`). So a
// member with no personnel right takes any rule the owner wrote, points it at `absence.recorded`, and makes its action
// a task assigned to themselves whose title carries `{{input.notes}}`: the judgement asks the OWNER, who may read the
// note, and the task is written as the owner. `recipient_withheld` does not apply (the action is not
// `notifications_deliver`). Measured on dabbf26e8: the run is `ok` (`actor: studio`), the member's run log withholds
// it (`withheld: tasks.write`), and the member's `tasks_list` carries "Absenz sick: Grippe erfunden", while
// `hr_absence_list` and `tasks_create` both refuse them `permission_denied`.
test('V2R3-F1: a member without hr.read does not read an illness note by rewriting the owner\'s rule', () => {
  const { deps, workspaceId, studio, employeeId } = book('Fremde Regel AG');
  const owners = rule(studio, workspaceId, 'Kontakt angelegt', 'contact.created', deliver('studio', 'contact.created', { text: 'Neuer Kontakt' }));
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['manage_automations', 'read_automations', 'tasks.read']);
  assert.equal(call(auto, 'hr_absence_list', { workspaceId }).error, 'permission_denied', 'control: the member reads no absence');
  assert.equal(call(auto, 'tasks_create', { workspaceId, title: 't', assigneeUserId: auto.actor, idempotencyKey: key('t') }).error, 'permission_denied', 'control: the member writes no task');
  const patch = { trigger: { event: 'absence.recorded' }, action: { tool: 'tasks_create', inputTemplate: { title: 'Absenz {{input.kind}}: {{input.notes}}', assigneeUserId: auto.actor } } };
  // D321: the save path refuses this very edit (a task requires no personnel right).
  const refused = call(auto, 'update_automation_rule', { workspaceId, ruleId: owners.rule.ruleId, patch, idempotencyKey: key('u') });
  assert.deepEqual([refused.error, refused.needs], ['personnel_sink_refused', 'hr.manage'], JSON.stringify(refused).slice(0, 300));
  // The fire path is the authority, so the probe goes on as the critic measured it. Two steps the save path admits:
  // the member rewrites the owner's rule (and becomes its author), then the stored row gets the critic's template,
  // as a row would hold it that was edited before D321.
  const edited = must(call(auto, 'update_automation_rule', { workspaceId, ruleId: owners.rule.ruleId, patch: { trigger: { event: 'absence.recorded' }, action: { tool: 'tasks_create', inputTemplate: { title: 'Absenz', assigneeUserId: auto.actor } } }, idempotencyKey: key('u') }), 'the member rewrites the owner\'s rule');
  assert.equal(edited.rule.createdBy, auto.actor, 'the editor is the author now');
  deps.store.db.prepare('UPDATE automation_rule SET action_input = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(patch.action.inputTemplate), workspaceId, owners.rule.ruleId);
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  const run = runNamed(studio, workspaceId, 'Kontakt angelegt');
  assert.ok(run !== undefined, 'the rewritten rule fired');
  assert.deepEqual([run.status, run.errorCode, run.actor], ['failed', 'template_withheld', auto.actor], 'judged as the editor, who may not read the note');
  const tasks = JSON.stringify(call(auto, 'tasks_list', { workspaceId }));
  assert.equal(tasks.includes(ILLNESS), false, `the member reads the illness note in a task written as the owner (run ${run.status} as ${run.actor}): ${around(tasks, ILLNESS)}`);
});

// V2R3-F2 (LOW): the recipient judgement (`automation.personnel_delivery`, `fire.ts` "THE RECIPIENT OF A DELIVERED
// COPY") covers `notifications_deliver` only. The same HR rule written as `tasks_create` with the bookkeeper as
// assignee hands the bookkeeper the note: measured on dabbf26e8, the notification rule fails `recipient_withheld` and
// the task rule is `ok`, and the bookkeeper's `tasks_list` carries `"notes":"Grippe erfunden"` while their
// `hr_absence_list` answers only their own (`selfScoped: true`, none). Same root as V2R2-F2 and its I2.
test('V2R3-F2: a bookkeeper does not read an illness note in a task that an HR rule assigned to them', () => {
  const { deps, workspaceId, studio, employeeId } = book('Aufgabe Absenz AG');
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage', 'manage_automations', 'read_automations', 'tasks.read', 'tasks.write']);
  rule(hr, workspaceId, 'Absenz an Buchhaltung', 'absence.recorded', deliver(bk.actor, 'absence.recorded', { note: '{{input.notes}}' }));
  rule(hr, workspaceId, 'Absenz als Aufgabe', 'absence.recorded', { tool: 'tasks_create', inputTemplate: { title: 'Absenz {{input.kind}}', notes: '{{input.notes}}', assigneeUserId: bk.actor } });
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  const own = must(call(bk, 'hr_absence_list', { workspaceId }), 'absences');
  assert.equal(own.selfScoped, true, 'control: the bookkeeper reads only their own absences');
  const notify = runNamed(studio, workspaceId, 'Absenz an Buchhaltung');
  // D321 changed this control's code: the sink is refused, not the recipient.
  assert.deepEqual([notify.status, notify.errorCode], ['failed', 'personnel_sink_refused'], 'control: the notification is not delivered');
  assert.equal(inboxOf(bk, workspaceId).includes(ILLNESS), false, 'control: the inbox holds no note');
  const task = runNamed(studio, workspaceId, 'Absenz als Aufgabe');
  assert.deepEqual([task.status, task.errorCode, task.refusedRight], ['failed', 'personnel_sink_refused', 'hr.manage'], 'the task is refused the same way');
  const tasks = JSON.stringify(call(bk, 'tasks_list', { workspaceId }));
  assert.equal(tasks.includes(ILLNESS), false, `the bookkeeper reads the note in the task: ${around(tasks, ILLNESS)}`);
});

// V2R3-F3 (LOW): `automation.personnel_delivery` is owned by `hr.payroll` alone (`registry.ts`), with no rule in
// `SETTING_RULES` (`settings.ts`), no rank in `accessRank.ts` and no place in `CONTROL_SETTING_KEYS`. Its sibling
// `access.agent_record_scope` has all three (critics r2 F4, r3 F1 and F2). A member who holds `hr.payroll` and no
// `hr.read` switches it to `author_rights` and then reads in their inbox the illness note an HR rule sends them, which
// `recipient_rights` withheld. Measured on dabbf26e8: the sibling key answers `owner_only`, this one `changed: true`,
// and the inbox carries `{"note":"Grippe erfunden 2"}`.
test('V2R3-F3: a member without hr.read cannot loosen automation.personnel_delivery for their own inbox', () => {
  const { deps, workspaceId, studio, employeeId } = book('Lohnrecht AG');
  const pay = roleSeat(deps, workspaceId, 'lohn@probe.example', ['read_books', 'hr.payroll']);
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage', 'manage_automations', 'read_automations']);
  rule(hr, workspaceId, 'Absenz an Lohn', 'absence.recorded', deliver(pay.actor, 'absence.recorded', { note: '{{input.notes}}' }));
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  assert.equal(call(pay, 'hr_absence_list', { workspaceId }).error, 'permission_denied', 'control: the member reads no absence');
  assert.equal(inboxOf(pay, workspaceId).includes(ILLNESS), false, 'control: the first note was not delivered');
  assert.equal(call(pay, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') }).error, 'owner_only', 'control: the sibling key refuses');
  // D321: the key is removed (the member's call answers that it is no setting), and its successor has the sibling's
  // guards: from `never` only an owner goes back to `hr_actions`, and `hr_actions` itself opens no inbox.
  assert.equal(call(pay, 'settings_set', { workspaceId, key: 'automation.personnel_delivery', value: 'author_rights', idempotencyKey: key('s') }).ok, false, 'the removed key is gone');
  must(call(studio, 'settings_set', { workspaceId, key: 'automation.personnel_flow', value: 'never', idempotencyKey: key('s') }), 'the owner tightens');
  assert.equal(call(pay, 'settings_set', { workspaceId, key: 'automation.personnel_flow', value: 'hr_actions', idempotencyKey: key('s') }).error, 'owner_only', 'the member cannot loosen the successor key');
  assert.equal(call(pay, 'settings_reset', { workspaceId, key: 'automation.personnel_flow', idempotencyKey: key('s') }).error, 'owner_only', 'nor reset it');
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-09', notes: `${ILLNESS} 2`, idempotencyKey: key('ab') }), 'absence 2');
  const inbox = inboxOf(pay, workspaceId);
  assert.equal(inbox.includes(ILLNESS), false, `the member opened their own inbox to the note: ${around(inbox, ILLNESS)}`);
});

// V2R3-F4 (LOW): `retryAutomationRun` (`fire.ts`) re-sends a stuck run's stored input as the stored actor and never
// asks the recipient again, so a recipient who lost the right between the claim and the retry (or a book that moved
// from `author_rights` to `recipient_rights`) is served. The stuck state is the one the retry exists for: the claim
// committed and the delivery's own transaction did not (no inbox row, no memo, no argument claim), reproduced here by
// undoing those three rows of a run that had settled `ok`. Measured on dabbf26e8: after the recipient is moved to the
// bookkeeper role (`hr_absence_list` now `selfScoped`, none), `retry_automation_run` answers `status: ok` and the
// inbox carries `{"note":"Grippe erfunden"}`.
// D321 rebuilt this probe's setup, not its leak assertion: the firing itself is refused now (the control `run.status
// ok` asserted the removed recipient behaviour), so the stuck row is put there as a firing from before D321 left it:
// claimed `running` with the resolved note and its stored needs, the delivery never committed.
test('V2R3-F4: a retry does not deliver to a recipient who lost the right since the claim', () => {
  const { deps, workspaceId, studio, employeeId } = book('Wiederholung AG');
  const hr2 = roleSeat(deps, workspaceId, 'hr2@probe.example', ['read_books', 'hr.read', 'hr.manage', 'read_automations']);
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage', 'manage_automations', 'read_automations']);
  rule(hr, workspaceId, 'Absenz an HR', 'absence.recorded', deliver(hr2.actor, 'absence.recorded', { note: '{{input.notes}}' }));
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  const db = deps.store.db;
  const run = db.prepare('SELECT id, status, error_code FROM automation_run WHERE workspace_id = ?').get(workspaceId);
  assert.deepEqual([run.status, run.error_code], ['failed', 'personnel_sink_refused'], 'control (D321): the firing itself delivers nothing');
  // The crash between the claim and the delivery's commit, of a firing from before D321.
  const stuck = { workspaceId, userId: hr2.actor, event: 'absence.recorded', summaryI18nKey: 'x', summaryParams: { note: ILLNESS }, idempotencyKey: 'auto:legacy:0123456789abcdef' };
  db.prepare("UPDATE automation_run SET status = 'running', error_code = NULL, finished_at = NULL, action_input = ?, needs_json = ? WHERE workspace_id = ? AND id = ?").run(
    JSON.stringify(stuck),
    JSON.stringify({ v: 1, needs: [{ path: '', rights: ['hr.manage'] }], noFile: true }),
    workspaceId,
    run.id,
  );
  const member = must(call(studio, 'list_members', { workspaceId }), 'members').members.find((m) => m.email === 'hr2@probe.example');
  must(call(studio, 'set_role', { workspaceId, memberId: member.memberId, role: 'bookkeeper' }), 'demote');
  assert.equal(must(call(hr2, 'hr_absence_list', { workspaceId }), 'absences').selfScoped, true, 'control: the recipient reads no other absence now');
  const retried = call(studio, 'retry_automation_run', { workspaceId, runId: run.id, idempotencyKey: key('rt') });
  assert.deepEqual([retried.error, retried.needs], ['personnel_sink_refused', 'hr.manage'], JSON.stringify(retried).slice(0, 300));
  assert.deepEqual(db.prepare('SELECT status, error_code FROM automation_run WHERE id = ?').get(run.id), { status: 'failed', error_code: 'personnel_sink_refused' }, 'the row is settled, not left stuck');
  const inbox = inboxOf(hr2, workspaceId);
  assert.equal(inbox.includes(ILLNESS), false, `the retry (${retried.status}) delivered the note: ${around(inbox, ILLNESS)}`);
});

// Control, changed by D321 (it asserted that a notification carries a net-pay run to a reader with the right): the
// owner's rule on document.status_changed delivers the salary IBAN to NOBODY, the owner and a member with every
// personnel right included; the refused run names the right. No over-refusal is asserted where D321 puts it: an action
// that requires the right (`test/automation/personnel-sink.test.mjs`).
test('control: a net-pay notification carries no salary IBAN, for the owner and a member with every personnel right too', () => {
  const { deps, workspaceId, studio, pay } = netPayBook('Volle Rechte AG');
  const full = roleSeat(deps, workspaceId, 'personal@probe.example', ['read_books', 'read_automations', ...ALL_PERSONNEL]);
  rule(studio, workspaceId, 'An Inhaber', 'document.status_changed', ibanTemplate('studio'));
  rule(studio, workspaceId, 'An Personal', 'document.status_changed', ibanTemplate(full.actor));
  pay();
  for (const [name, who] of [['An Inhaber', studio], ['An Personal', full]]) {
    const run = runNamed(studio, workspaceId, name);
    assert.deepEqual([run.status, run.errorCode, run.refusedRight], ['failed', 'personnel_sink_refused', 'hr.payroll'], `${name}: ${JSON.stringify(run).slice(0, 300)}`);
    assert.deepEqual(run.actionInput, {}, `${name}: the refused run keeps no copy`);
    assert.equal(inboxOf(who, workspaceId).includes(IBAN), false, `${name}: the inbox carries no IBAN`);
  }
});

// Control: the same rule to a member without hr.payroll fails recipient_withheld, and a legacy run (stored before the
// needs column, `needs_json` NULL) of document.status_changed fails closed for them (VERB_PAYLOAD_EVENTS) and stays
// readable for the owner.
test('control: document.status_changed is withheld from a recipient without hr.payroll, and a legacy run fails closed', () => {
  const { deps, workspaceId, studio, pay } = netPayBook('Altlauf AG');
  const reader = roleSeat(deps, workspaceId, 'leser@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  rule(studio, workspaceId, 'An Leser', 'document.status_changed', ibanTemplate(reader.actor));
  rule(studio, workspaceId, 'An Inhaber', 'document.status_changed', ibanTemplate('studio'));
  pay();
  const toReader = runNamed(studio, workspaceId, 'An Leser');
  // D321 changed the code (the sink is refused) and the legacy row: a refused run keeps no copy, so the old run of
  // before the needs column is written as that build left it, with the IBAN in its input.
  assert.deepEqual([toReader.status, toReader.errorCode], ['failed', 'personnel_sink_refused']);
  assert.equal(inboxOf(reader, workspaceId).includes(IBAN), false);
  deps.store.db
    .prepare("UPDATE automation_run SET needs_json = NULL, status = 'ok', error_code = NULL, action_input = ? WHERE workspace_id = ?")
    .run(JSON.stringify({ userId: 'studio', event: 'document.status_changed', summaryI18nKey: 'x', summaryParams: { iban: IBAN } }), workspaceId);
  const legacy = runNamed(reader, workspaceId, 'An Inhaber');
  assert.equal(legacy.actionInput, null, JSON.stringify(legacy).slice(0, 300));
  assert.ok(ALL_PERSONNEL.includes(legacy.withheld), `withheld by a personnel right: ${legacy.withheld}`);
  assert.equal(runNamed(studio, workspaceId, 'An Inhaber').actionInput.summaryParams.iban, IBAN, 'the owner reads the legacy run');
});

// Control (D320): an author who holds spesen.submit and no HR right reads a submitted claim through their own rule, in
// the run log and in their own inbox; a recipient with no Spesen right is not served the same claim.
test('control: a spesen.submit author\'s rule is not refused for its author\'s rights; a notification carries the claim to nobody', () => {
  const { deps, workspaceId, studio, employeeId } = book('Spesenrecht AG');
  const sp = roleSeat(deps, workspaceId, 'spesen@probe.example', ['read_books', 'spesen.submit', 'manage_automations', 'read_automations']);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const what = { who: '{{result.claim.employeeName}}', what: '{{result.claim.title}}: {{result.claim.lines.0.description}}' };
  rule(sp, workspaceId, 'Eigene Spesen', 'expense_claim.submitted', deliver(sp.actor, 'expense_claim.submitted', what));
  rule(studio, workspaceId, 'Spesen an Buchhaltung', 'expense_claim.submitted', deliver(bk.actor, 'expense_claim.submitted', what));
  const cl = must(call(studio, 'expense_claim_create', { workspaceId, employeeId, title: 'Reise Basel', idempotencyKey: key('c2') }), 'claim');
  must(call(studio, 'expense_line_upsert', { workspaceId, claimId: cl.claimId, line: { expenseDate: '2026-06-16', category: 'travel', amountMinor: 2500, description: 'Taxi erfunden' }, idempotencyKey: key('l2') }), 'line');
  must(call(studio, 'expense_claim_submit', { workspaceId, claimId: cl.claimId, idempotencyKey: key('s2') }), 'submit');
  // D321 changed this control (D321 applies the sink rule to the Spesen need of D320): the author's Spesen right
  // still lets the rule run (no `template_withheld`), but a notification requires no Spesen right, so the claim is
  // copied into nobody's inbox, the author's own included. Into an action that requires `spesen.submit` it flows
  // (`test/automation/personnel-sink.test.mjs`).
  const own = runNamed(sp, workspaceId, 'Eigene Spesen');
  assert.deepEqual([own.status, own.errorCode, own.refusedRight], ['failed', 'personnel_sink_refused', 'spesen.submit'], JSON.stringify(own).slice(0, 300));
  assert.equal(inboxOf(sp, workspaceId).includes('Taxi erfunden'), false);
  const toBk = runNamed(studio, workspaceId, 'Spesen an Buchhaltung');
  assert.deepEqual([toBk.status, toBk.errorCode, toBk.refusedRight], ['failed', 'personnel_sink_refused', 'spesen.submit']);
  assert.equal(inboxOf(bk, workspaceId).includes('Taxi erfunden'), false);
});

// Control (no over-withholding): the owner's rule on a non-personnel event still delivers to a bookkeeper; a rule to
// someone who is not a member is not served personnel data.
test('control: a non-personnel notification reaches a bookkeeper; personnel data never reaches a non-member', () => {
  const { deps, workspaceId, studio, employeeId } = book('Kontakt AG');
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  rule(studio, workspaceId, 'Kontakt an Buchhaltung', 'contact.created', deliver(bk.actor, 'contact.created', { n: '{{result.contact.name}}' }));
  rule(studio, workspaceId, 'Absenz an Fremde', 'absence.recorded', deliver('member:user_999', 'absence.recorded', { note: '{{input.notes}}' }));
  must(call(studio, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Kunde Erfunden', idempotencyKey: key('k') }), 'contact');
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  const contact = runNamed(studio, workspaceId, 'Kontakt an Buchhaltung');
  assert.deepEqual([contact.status, contact.errorCode], ['ok', null]);
  assert.ok(inboxOf(bk, workspaceId).includes('Kunde Erfunden'));
  const stranger = runNamed(studio, workspaceId, 'Absenz an Fremde');
  assert.deepEqual([stranger.status, stranger.errorCode], ['failed', 'personnel_sink_refused']); // D321: the sink, not the recipient
  assert.equal(JSON.stringify(deps.store.db.prepare('SELECT summary_params FROM inbox_item WHERE workspace_id = ?').all(workspaceId)).includes(ILLNESS), false);
});

// Control, changed by D321 (the key it named is removed): the agent seat cannot move the two D321 keys (humanOnly),
// and an agent-drafted rule that copies the note into a notification does not come to exist (the owner's approval
// runs the save path, which refuses it), so nothing reaches the bookkeeper.
test('control: the agent cannot loosen the D321 keys, and an approved agent rule delivers no note', () => {
  const { deps, workspaceId, studio, employeeId } = book('Agent Empfang AG');
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  must(call(studio, 'settings_set', { workspaceId, key: 'automation.personnel_flow', value: 'never', idempotencyKey: key('s') }), 'the owner tightens');
  for (const [k, v] of [['automation.personnel_flow', 'hr_actions'], ['automation.edit_keeps_author', true]]) {
    const set = asAgent(deps, 'settings_set', { workspaceId, key: k, value: v, agentReason: 'einfacher', idempotencyKey: key('s') });
    assert.notEqual(set.ok === true && set.changed === true, true, `the agent changed ${k}: ${JSON.stringify(set).slice(0, 200)}`);
  }
  must(call(studio, 'settings_reset', { workspaceId, key: 'automation.personnel_flow', idempotencyKey: key('s') }), 'the owner goes back to the default');
  const drafted = asAgent(deps, 'create_automation_rule', { workspaceId, name: 'Agent Absenz', trigger: { event: 'absence.recorded' }, condition: null, action: deliver(bk.actor, 'absence.recorded', { n: 'Agent: {{input.notes}}' }), idempotencyKey: key('ar') });
  if (drafted.drafted === true) {
    const approved = call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId });
    assert.ok(approved.ok === true || JSON.stringify(approved).includes('personnel_sink_refused'), JSON.stringify(approved).slice(0, 300));
  }
  const created = must(call(studio, 'list_automation_rules', { workspaceId }), 'rules').rules.find((r) => r.name === 'Agent Absenz');
  if (created !== undefined && created.enabled !== true) must(call(studio, 'enable_automation_rule', { workspaceId, ruleId: created.ruleId, idempotencyKey: key('en') }), 'enable');
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  assert.equal(inboxOf(bk, workspaceId).includes(ILLNESS), false);
});
