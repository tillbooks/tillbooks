// Critic v2-r2 of the drafts-payroll record scope (A24 US-A24.15), on the forward fix 8bfc56e85..44dd22480 (the G01
// event judged at fire time, `automation_run.needs_json`): probes by a non-author. Report:
// docs/planning/critics/sec-drafts-payroll-v2-critic-r2.md.
// A probe that shows a defect is a `todo` with its finding id, so the branch stays green; remove the `todo` once the
// fix lands and the probe must pass. The others are controls and pass on 44dd22480.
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
// D321: where the save path refuses a probe's rule by the sink rule, the rule is stored as a row from before D321
// (`legacy-rule.mjs`), so the probe still fires it: the fire path is what these probes are about.
function rule(who, workspaceId, name, event, action, condition = null) {
  return must(createRuleOrLegacy(call, who, { workspaceId, name, trigger: { event }, condition, action, idempotencyKey: key('rule') }), `rule ${name}`);
}
const seenBy = (who, workspaceId) =>
  JSON.stringify(call(who, 'list_automation_runs', { workspaceId })) + JSON.stringify(call(who, 'notifications_list', { workspaceId, userId: who.actor }));
const around = (s, needle) => s.slice(Math.max(0, s.indexOf(needle) - 200), s.indexOf(needle) + 40);

const IBAN = 'CH9300762011623852957';
const DEBTOR_IBAN = 'CH5604835012345678009';
const ILLNESS = 'Grippe erfunden';
const NAME = 'Erfunden Probeperson';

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

// V2R2-F1 (MEDIUM): `document.status_changed` carries the emitting verb's { input, result } (statusEvents.ts), but
// `dispatchStatusChanges` builds the occurrence WITHOUT `emittedBy`, so `eventNeeds` (disclosure.ts) finds no need and
// the fire-time judgement passes every template. `payroll_net_pay` (hr.payroll) settles each approved Spesen claim
// through `reimburseClaim` INSIDE its own frame (payout.ts, under payroll.spesen_with_salary = on), so the door's
// `approved > reimbursed` move is heard with the net-pay run's answer as `result`: every person's net pay, name and
// salary IBAN, and the pain.001. Measured on 44dd22480: the run is `ok`, `withheld: null`, and the member without
// hr.payroll reads `{"iban":"CH9300762011623852957","net":"Lohn 500000 Erfunden Probeperson"}` in list_automation_runs
// and in the inbox, while list_payroll_net_pay_runs refuses them `permission_denied` (hr.payroll).
test('V2R2-F1: a member without hr.payroll does not read a net-pay run (salary IBAN, net pay) through a rule on document.status_changed', () => {
  const { deps, workspaceId, accId, studio, employeeId } = book('Statuswechsel Lohn AG');
  const bank = must(call(studio, 'create_bank_account', { workspaceId, name: 'Lohnkonto', iban: DEBTOR_IBAN, ledgerAccountId: accId('1020'), idempotencyKey: key('b') }), 'bank');
  for (const [k, v] of [['payroll.pay_net', 'on'], ['payroll.spesen_with_salary', 'on']]) must(call(studio, 'settings_set', { workspaceId, key: k, value: v, idempotencyKey: key('s') }), k);
  must(call(studio, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') }), 'payout profile');
  const claimId = submittedClaim(deps, workspaceId, employeeId, 'Reise Bern', 'Zug Bern retour');
  must(call(studio, 'expense_claim_approve', { workspaceId, claimId, confirm: true, idempotencyKey: key('ap') }), 'approve claim');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  rule(auto, workspaceId, 'Status', 'document.status_changed', deliver(auto.actor, 'document.status_changed', { iban: '{{result.run.transfers.0.creditorIban}}', net: 'Lohn {{result.run.persons.0.netMinor}} {{result.run.persons.0.employeeName}}' }));
  must(call(studio, 'payroll_net_pay', { workspaceId, runMonth: '2026-11', bankAccountId: bank.bankAccountId, lines: [{ employeeId, netMinor: 500000 }], confirm: true, idempotencyKey: key('np') }), 'net pay');
  assert.equal(call(auto, 'list_payroll_net_pay_runs', { workspaceId }).error, 'permission_denied', 'control: the member reads no net-pay run');
  assert.equal(call(auto, 'payroll_payout_profile_get', { workspaceId, employeeId }).ok, false, 'control: the member reads no payout profile');
  const seen = seenBy(auto, workspaceId);
  assert.ok(seen.includes('document.status_changed'), 'the rule fired on the move');
  assert.equal(seen.includes(IBAN), false, `the run log and the inbox carry the salary IBAN: ${around(seen, IBAN)}`);
  assert.equal(seen.includes('500000'), false, 'the run log and the inbox carry the net pay');
});

// V2R2-F2 (LOW): the run is judged as its AUTHOR, but `notifications_deliver` writes the resolved copy into ANOTHER
// person's inbox, and that reader is never judged. An HR member (hr.read, hr.manage) writes "tell the bookkeeper when
// an absence is recorded, with kind and note"; the run fires, the bookkeeper's run log withholds the input
// (`withheld: hr.read`, the stored needs work), and the same bookkeeper reads the illness note in their inbox. The same
// holds for a rule the agent drafts and the owner approves: the card shows only `{{input.notes}}`, the rule runs as
// the owner, and every later illness note lands in the bookkeeper's inbox. Measured on 44dd22480: both inbox items
// carry "sick" and the note; the bookkeeper's hr_absence_list answers only their own (none, `selfScoped: true`).
test('V2R2-F2: a bookkeeper does not read an illness note in their inbox that a rule copied from absence.recorded', () => {
  const { deps, workspaceId, studio, employeeId } = book('Empfänger Absenz AG');
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage', 'manage_automations', 'read_automations']);
  rule(hr, workspaceId, 'Absenz an Buchhaltung', 'absence.recorded', deliver(bk.actor, 'absence.recorded', { kind: '{{input.kind}}', note: '{{input.notes}}' }));
  // The agent drafts the same rule; the owner approves the card, which shows the placeholders only.
  const drafted = asAgent(deps, 'create_automation_rule', { workspaceId, name: 'Absenz an Buchhaltung (Agent)', trigger: { event: 'absence.recorded' }, condition: null, action: deliver(bk.actor, 'absence.recorded', { agentNote: 'Agent: {{input.notes}}' }), idempotencyKey: key('ar') });
  if (drafted.drafted === true) {
    // D321 changed this control: the owner's approval runs `create_automation_rule`, which the save path now refuses
    // (the card's rule copies the note into a notification), so no agent rule exists to fire.
    const approved = call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId });
    assert.ok(approved.ok === true || JSON.stringify(approved).includes('personnel_sink_refused'), `approve the drafted rule: ${JSON.stringify(approved).slice(0, 300)}`);
    const created = must(call(studio, 'list_automation_rules', { workspaceId }), 'rules').rules.find((r) => r.name === 'Absenz an Buchhaltung (Agent)');
    if (created !== undefined && created.enabled !== true) must(call(studio, 'enable_automation_rule', { workspaceId, ruleId: created.ruleId, idempotencyKey: key('en') }), 'enable');
  }
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  const own = must(call(bk, 'hr_absence_list', { workspaceId }), 'absences');
  assert.equal(own.selfScoped, true, 'control: the bookkeeper reads only their own absences');
  assert.equal(JSON.stringify(own).includes(ILLNESS), false, 'control: the bookkeeper reads no one else\'s absence');
  const runs = must(call(bk, 'list_automation_runs', { workspaceId }), 'runs').runs;
  const hrRun = runs.find((r) => r.ruleName === 'Absenz an Buchhaltung');
  // FIX, rebuilt by D321 (these three controls asserted the removed recipient judgement): a notification requires no
  // personnel right, so the note is delivered to nobody and the run says why (`personnel_sink_refused`, the right).
  // The refused run stores no input, for the owner either.
  assert.deepEqual([hrRun.status, hrRun.errorCode], ['failed', 'personnel_sink_refused']);
  assert.equal(hrRun.actionInput, null, 'control: the bookkeeper\'s run log withholds the run');
  const owner = must(call(studio, 'list_automation_runs', { workspaceId }), 'owner runs').runs.find((r) => r.ruleName === 'Absenz an Buchhaltung');
  assert.deepEqual([owner.actionInput, owner.refusedRight], [{}, 'hr.manage'], 'control: the refused run keeps no copy and names the right');
  const inbox = JSON.stringify(call(bk, 'notifications_list', { workspaceId, userId: bk.actor }));
  assert.equal(inbox.includes(ILLNESS), false, `the bookkeeper's inbox carries the illness note: ${around(inbox, ILLNESS)}`);
});

// V2R2-F3 (LOW, needs a product answer): an expense claim is read under hr.read (`expense_claim_get`,
// `expense_claim_list`), but its writes need only `spesen.*`, so the decider gives `expense_claim_*` no need and
// `eventNeeds` none either. A member without hr.read or any spesen right writes a rule on expense_claim.submitted and
// reads the person's name, the claim title and the line text. Measured on 44dd22480: run `ok`, `withheld: null`,
// `{"who":"Erfunden Probeperson","what":"Reise Basel: Taxi zum Arzt erfunden"}`; expense_claim_list refuses them.
// The owner's answer (22.12.2026, D320): Spesen rights suffice, so the line is the Spesen right of the emitting verb.
test('V2R2-F3: a member without any Spesen right does not read an expense claim (person, title, line text) through a rule on expense_claim.submitted', () => {
  const { deps, workspaceId, studio, employeeId } = book('Spesen Ereignis AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  rule(auto, workspaceId, 'Spesen', 'expense_claim.submitted', deliver(auto.actor, 'expense_claim.submitted', { who: '{{result.claim.employeeName}}', what: '{{result.claim.title}}: {{result.claim.lines.0.description}}' }));
  // Through the one door, so the verb emits its event.
  const cl = must(call(studio, 'expense_claim_create', { workspaceId, employeeId, title: 'Reise Basel', idempotencyKey: key('c2') }), 'claim');
  must(call(studio, 'expense_line_upsert', { workspaceId, claimId: cl.claimId, line: { expenseDate: '2026-06-16', category: 'travel', amountMinor: 2500, description: 'Taxi zum Arzt erfunden' }, idempotencyKey: key('l2') }), 'line');
  must(call(studio, 'expense_claim_submit', { workspaceId, claimId: cl.claimId, idempotencyKey: key('s2') }), 'submit');
  assert.equal(call(auto, 'expense_claim_list', { workspaceId }).ok, false, 'control: the member reads no expense claim');
  const seen = seenBy(auto, workspaceId);
  assert.ok(seen.includes('expense_claim.submitted'), `the rule fired: ${seen.slice(0, 300)}`);
  assert.equal(seen.includes('Taxi zum Arzt erfunden'), false, `the run log and the inbox carry the claim: ${around(seen, 'Taxi zum Arzt')}`);
});

// Control: no over-withholding of a G01 run about a non-personnel Vorschlag. A bookkeeper's rule on
// agent_action.executed that reads the Vorschlag's answer fires, and the bookkeeper reads the run in full.
test('control: a bookkeeper\'s rule on agent_action.executed for a non-personnel Vorschlag fires and its run is shown', () => {
  const { deps, workspaceId, studio } = book('Ohne Lohn AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'read_master_data', 'manage_automations', 'read_automations']);
  rule(auto, workspaceId, 'Ausgeführt', 'agent_action.executed', deliver(auto.actor, 'agent_action.executed', { status: 'Vorschlag {{input.actionId}} {{result.status}}' }));
  const drafted = asAgent(deps, 'settings_set', { workspaceId, key: 'payroll.line_text', value: 'entry_description', agentReason: 'Zeilentexte für die Abstimmung', idempotencyKey: key('s') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
  const run = must(call(auto, 'list_automation_runs', { workspaceId }), 'runs').runs.find((r) => r.ruleName === 'Ausgeführt');
  assert.ok(run !== undefined, 'the rule fired');
  assert.equal(run.status, 'ok', JSON.stringify(run).slice(0, 300));
  assert.equal(run.withheld, null, JSON.stringify(run).slice(0, 300));
  assert.ok(String(run.actionInput.summaryParams.status).includes(drafted.actionId));
});

// Control: the fire-time judgement holds against the condition too, and a rule that reads nothing of a personnel
// event still runs (the member learns only that an absence was recorded, the event itself).
test('control: a condition on a withheld field fails the run template_withheld; a rule that reads nothing still runs', () => {
  const { deps, workspaceId, studio, employeeId } = book('Bedingung AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  rule(auto, workspaceId, 'Nur krank', 'absence.recorded', deliver(auto.actor, 'absence.recorded', { text: 'Absenz' }), { all: [{ field: 'input.kind', op: 'eq', value: 'sick' }] });
  rule(auto, workspaceId, 'Jede Absenz', 'absence.recorded', deliver(auto.actor, 'absence.recorded', { text: 'Absenz' }));
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  const runs = must(call(auto, 'list_automation_runs', { workspaceId }), 'runs').runs;
  const cond = runs.find((r) => r.ruleName === 'Nur krank');
  assert.equal(cond.status, 'failed');
  assert.equal(cond.errorCode, 'template_withheld');
  const plain = runs.find((r) => r.ruleName === 'Jede Absenz');
  assert.equal(plain.status, 'ok');
  assert.equal(plain.withheld, null);
  assert.equal(JSON.stringify(runs).includes(ILLNESS) || JSON.stringify(runs).includes('sick'), false);
});

// FIX controls, rewritten for D321 (both asserted the removed recipient judgement and its key
// `automation.personnel_delivery`): the recipient no longer decides anything. The removed key is gone, and no setting
// lets a notification carry the note.
test('FIX (D321): the removed delivery key is unknown, and the HR rule delivers no note to the bookkeeper', () => {
  const { deps, workspaceId, studio, employeeId } = book('Autorenrechte Absenz AG');
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage', 'manage_automations', 'read_automations']);
  assert.equal(call(studio, 'settings_set', { workspaceId, key: 'automation.personnel_delivery', value: 'author_rights', idempotencyKey: key('pd') }).ok, false, 'the removed key is not a setting');
  rule(hr, workspaceId, 'Absenz an Buchhaltung', 'absence.recorded', deliver(bk.actor, 'absence.recorded', { note: '{{input.notes}}' }));
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-03', notes: ILLNESS, idempotencyKey: key('ab2') }), 'absence');
  const run = must(call(studio, 'list_automation_runs', { workspaceId }), 'runs').runs.find((r) => r.ruleName === 'Absenz an Buchhaltung');
  assert.deepEqual([run.status, run.errorCode], ['failed', 'personnel_sink_refused'], JSON.stringify(run).slice(0, 300));
  assert.equal(JSON.stringify(call(bk, 'notifications_list', { workspaceId, userId: bk.actor })).includes(ILLNESS), false);
});

// A recipient who holds the rights is not served by a notification either: the sink is judged, not the recipient.
test('FIX (D321): an HR recipient receives no note in a notification either', () => {
  const { deps, workspaceId, studio, employeeId } = book('Empfängerin HR AG');
  const hr2 = roleSeat(deps, workspaceId, 'hr2@probe.example', ['read_books', 'hr.read', 'hr.manage', 'read_automations']);
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage', 'manage_automations', 'read_automations']);
  rule(hr, workspaceId, 'Absenz an HR', 'absence.recorded', deliver(hr2.actor, 'absence.recorded', { note: '{{input.notes}}' }));
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-04', notes: ILLNESS, idempotencyKey: key('ab3') }), 'absence');
  const run = must(call(studio, 'list_automation_runs', { workspaceId }), 'runs').runs.find((r) => r.ruleName === 'Absenz an HR');
  assert.deepEqual([run.status, run.errorCode], ['failed', 'personnel_sink_refused'], JSON.stringify(run).slice(0, 300));
  assert.equal(JSON.stringify(call(hr2, 'notifications_list', { workspaceId, userId: hr2.actor })).includes(ILLNESS), false);
});
