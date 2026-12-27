// Critic r3 of the drafts-payroll fix (A24 US-A24.15, fix 9cdcb8e03 plus 1e95e429e, 73fb53106, e1d8fc4fa): probes by a
// non-author. Report: docs/planning/critics/sec-drafts-payroll-critic-r3.md.
// A probe that shows a defect is a `todo` with its finding id, so the branch stays green; remove the `todo` once the
// fix lands and the probe must pass. The others are controls.
// SYNTHETIC: an invented book and people, the published SIX sample IBAN CH9300762011623852957, an invented AHV number
// with a valid check digit, an invented illness note.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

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
function tracedCalls(deps, workspaceId, who) {
  const studio = studioOf(deps);
  return must(call(studio, 'list_agent_sessions', { workspaceId }), 'sessions').sessions.flatMap((s) =>
    must(call(who, 'get_agent_session', { workspaceId, sessionId: s.sessionId }), 'session').turns.flatMap((t) => t.calls),
  );
}

const IBAN = 'CH9300762011623852957';
const AHV = '756.1234.5678.97';
const ILLNESS = 'Grippe erfunden';

function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'employee');
  return { deps, workspaceId, studio, bk, employeeId: emp.employeeId };
}

// R3-F1 (MEDIUM): the r2 F4 fix asks hr.sensitive for `book_readers`, but the key also opens every record gated on
// hr.manage: absences (their kind and notes can be health data, revDSG Art. 5, the reason ROSTER_READABLE leaves them out)
// and the provider wage file. A payroll member WITHOUT hr.manage (hr.payroll + hr.sensitive, which the refuse accepts)
// whose own hr_absence_list is self-scoped flips the key and reads every person's illness note in the trace.
test('R3-F1: a member without hr.manage cannot open other people\'s absences by switching access.agent_record_scope', () => {
  const { deps, workspaceId, employeeId } = book('Absenz Schlüssel AG');
  const pay = roleSeat(deps, workspaceId, 'lohn@probe.example', ['read_books', 'hr.read', 'hr.payroll', 'hr.sensitive']);
  const sick = asAgent(deps, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') });
  assert.equal(sick.ok, true, JSON.stringify(sick).slice(0, 200));
  // Controls: the member's own read is self-scoped (no linked person here), and the fix withholds it at by_right.
  const own = call(pay, 'hr_absence_list', { workspaceId });
  assert.equal(JSON.stringify(own).includes(ILLNESS), false, `control, the member's own read: ${JSON.stringify(own).slice(0, 200)}`);
  assert.equal(JSON.stringify(tracedCalls(deps, workspaceId, pay)).includes(ILLNESS), false, 'control: withheld at by_right');
  call(pay, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') });
  // Refused (the fix) or not: the member must still not read another person's illness note.
  const after = JSON.stringify(tracedCalls(deps, workspaceId, pay));
  assert.equal(after.includes(ILLNESS), false, `the illness note opened by a key the member owns: ${after.slice(after.indexOf('hr_absence_record'), after.indexOf('hr_absence_record') + 250)}`);
});

// R3-F2 (LOW): an `access.*` key is loosened only by an owner (US-A24.19, D278, verwaltung-build-plan point 3:
// "Loosening is owner-only for every access key", the rank table of `accessRank.ts`). `access.agent_record_scope` sits in that namespace and goes through the same
// access writer (`applyAccessChange`), but has no rank, so a member who is not the owner switches the whole book to
// `book_readers` and every read_books holder reads every personnel argument the agent ever drafted or traced.
test('R3-F2: only an owner loosens access.agent_record_scope to book_readers, as the ranked access keys', () => {
  const { deps, workspaceId } = book('Zugriff Rang AG');
  const hr = roleSeat(deps, workspaceId, 'personal@probe.example', ['read_books', 'hr.read', 'hr.manage', 'hr.payroll', 'hr.sensitive', 'manage_settings']);
  // Control: the same member is refused another access loosening as owner_only.
  const control = call(studioOf(deps), 'settings_set', { workspaceId, key: 'access.agent_setup', value: 'person_only', idempotencyKey: key('s') });
  assert.equal(control.ok, true, `control setup: ${JSON.stringify(control).slice(0, 200)}`);
  const otherKey = call(hr, 'settings_set', { workspaceId, key: 'access.agent_setup', value: 'as_today', idempotencyKey: key('s') });
  assert.equal(otherKey.ok, false, `control: another access key's loosening is refused: ${JSON.stringify(otherKey).slice(0, 200)}`);
  const flipped = call(hr, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') });
  assert.equal(flipped.ok, false, `a non-owner loosened the record scope: ${JSON.stringify(flipped).slice(0, 200)}`);
});

// R3-F3 (LOW): update_automation_rule without patch.action.tool is scoped by the rule's tool as it is NOW (storedName
// reads automation_rule at read time), not by the tool the update was made for. Once the rule is switched to another
// tool, the agent's earlier update, card and trace, is scoped as that tool and shows the AHV number it carried. The same
// class as r2 F3 (a rule read at read time instead of fixed when the record was made).
test('R3-F3: the agent\'s update of a rule stays withheld after the rule is switched to another tool', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Regelwechsel AG');
  const base = { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' } };
  const made = must(call(studio, 'create_automation_rule', { workspaceId, name: 'Stamm nachführen', trigger: { event: 'journal.posted' }, condition: null, action: { tool: 'hr_employee_upsert', inputTemplate: base }, idempotencyKey: key('rule') }), 'rule');
  const ruleId = made.ruleId ?? made.rule?.ruleId ?? made.rule?.id;
  assert.ok(typeof ruleId === 'string', JSON.stringify(made).slice(0, 200));
  const upd = asAgent(deps, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { inputTemplate: { ...base, employee: { ...base.employee, ahvNr: AHV } } } }, idempotencyKey: key('u') });
  assert.equal(upd.drafted, true, JSON.stringify(upd).slice(0, 300));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: upd.actionId }), 'approve');
  const shown = () =>
    JSON.stringify(must(call(bk, 'list_drafted_actions', { workspaceId, status: 'executed' }), 'executed').actions.filter((a) => a.actionTool === 'update_automation_rule')) +
    JSON.stringify(tracedCalls(deps, workspaceId, bk).filter((c) => c.verb === 'update_automation_rule'));
  assert.equal(shown().includes(AHV), false, 'control: withheld while the rule runs hr_employee_upsert');
  // The owner moves the rule to a harmless tool and a harmless template: the AHV number is nowhere in the rule now.
  must(call(studio, 'update_automation_rule', { workspaceId, ruleId, patch: { action: { tool: 'notifications_deliver', inputTemplate: { workspaceId, userId: 'studio', event: 'journal.posted', summaryI18nKey: 'x', idempotencyKey: 'k' } } }, idempotencyKey: key('u') }), 'switch tool');
  assert.equal(JSON.stringify(call(bk, 'list_automation_rules', { workspaceId })).includes(AHV), false, 'control: the rule no longer holds it');
  assert.equal(shown().includes(AHV), false, `the agent's earlier update, now scoped as the new tool: ${shown().slice(0, 300)}`);
});

// R3-F4 (LOW): the r2 F5 rule withholds the agent's own sentence on a withheld card, because free text next to a
// withheld field may name what the field holds. The decider's sentence on the same card is not withheld: a rejected
// payout Vorschlag shows its rejectReason on the card (list_drafted_actions, status rejected) and on the drafting call
// in the trace to every read_books holder, while the payload beside it is withheld whole. Same for the owner's quoted
// word (history decided_on_owner_word, decidedOnOwnerWord on the call), which the agent supplies.
test('R3-F4: a bookkeeper does not read the salary IBAN in the reject reason of a withheld payout card', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Ablehnung Probe AG');
  const drafted = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'reject_drafted_action', { workspaceId, actionId: drafted.actionId, reason: `Falsch, die Lohn-IBAN bleibt ${IBAN}` }), 'reject');
  const card = must(call(bk, 'list_drafted_actions', { workspaceId, status: 'rejected' }), 'rejected').actions.find((a) => a.actionId === drafted.actionId);
  assert.equal(JSON.stringify(card.payload).includes(IBAN), false, 'control: the payload is withheld');
  const traced = tracedCalls(deps, workspaceId, bk).filter((c) => c.verb === 'payroll_payout_profile_set');
  assert.equal(JSON.stringify(card).includes(IBAN), false, `the card: rejectReason ${card.rejectReason}`);
  assert.equal(JSON.stringify(traced).includes(IBAN), false, 'the trace');
});

// R3-F5 (LOW, design): two policy points answer the same question differently. A member with hr.manage but without
// hr.sensitive (the r2 F4 role) is withheld the AHV number on the agent's create_automation_rule card (FIELD_RIGHTS),
// but once the rule exists G01's own disclosure gate (`automation/disclosure.ts`, "could you have sent it yourself",
// verb level only) shows them the template with the AHV number in list_automation_rules.
test('R3-F5: a member without hr.sensitive reads no AHV number in an automation rule the agent proposed and the owner approved', () => {
  const { deps, workspaceId, studio, employeeId } = book('Zwei Tore AG');
  const hrm = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage', 'read_automations']);
  const made = asAgent(deps, 'create_automation_rule', {
    workspaceId,
    name: 'AHV nachtragen',
    trigger: { event: 'journal.posted' },
    condition: null,
    action: { tool: 'hr_employee_upsert', inputTemplate: { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: AHV } } },
    idempotencyKey: key('rule'),
  });
  assert.equal(made.drafted, true, JSON.stringify(made).slice(0, 300));
  const pending = must(call(hrm, 'list_drafted_actions', { workspaceId }), 'list').actions.find((a) => a.actionId === made.actionId);
  assert.equal(JSON.stringify(pending).includes(AHV), false, 'control: the agent card withholds it from this member');
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: made.actionId }), 'approve');
  const own = must(call(hrm, 'hr_employee_get', { workspaceId, employeeId, includeSensitive: true }), 'own read');
  assert.equal(JSON.stringify(own).includes(AHV), false, 'control: the member\'s own employee read masks it');
  const rules = call(hrm, 'list_automation_rules', { workspaceId });
  assert.equal(JSON.stringify(rules).includes(AHV), false, `G01's rule read: ${JSON.stringify(rules).slice(0, 300)}`);
});

// Controls that pass on the fix.
test('control: book_readers is refused on every write path for a member without hr.sensitive (settings_set, a Vorschlag, settings_reset back)', () => {
  const { deps, workspaceId, studio } = book('Pfade Probe AG');
  const pay = roleSeat(deps, workspaceId, 'lohn2@probe.example', ['read_books', 'hr.read', 'hr.manage', 'hr.payroll', 'manage_settings']);
  const direct = call(pay, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') });
  assert.equal(direct.ok, false, JSON.stringify(direct).slice(0, 200));
  // The agent may not even draft it (humanOnly).
  const drafted = asAgent(deps, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') });
  assert.notEqual(drafted.ok === true && drafted.drafted !== true, true, `the agent set it: ${JSON.stringify(drafted).slice(0, 200)}`);
  // The owner sets it; the member may take it back (a tightening needs nothing more).
  must(call(studio, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') }), 'owner');
  must(call(pay, 'settings_reset', { workspaceId, key: 'access.agent_record_scope', idempotencyKey: key('s') }), 'reset back');
});

test('control: the summary rule survives a reset of payroll.gl_detail (summary to the default by settings_reset)', () => {
  const { deps, workspaceId, studio, bk } = book('Reset Probe AG');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('s') }), 'summary');
  const drafted = asAgent(deps, 'wage_journal_post', {
    workspaceId,
    entryDate: '2026-11-25',
    confirm: true,
    lines: [
      { accountNumber: '5000', debitMinor: 731500, description: 'Lohn Anna Erfunden' },
      { accountNumber: '1020', creditMinor: 731500, description: 'Auszahlung' },
    ],
    idempotencyKey: key('w'),
  });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
  must(call(studio, 'settings_reset', { workspaceId, key: 'payroll.gl_detail', idempotencyKey: key('s') }), 'reset');
  const card = must(call(bk, 'list_drafted_actions', { workspaceId, status: 'executed' }), 'executed').actions.find((a) => a.actionId === drafted.actionId);
  assert.equal(JSON.stringify(card).includes('Anna Erfunden'), false, JSON.stringify(card.payload).slice(0, 200));
});

test('control: nested carriers (call_tool in call_tool, refused but traced; explain_permission of call_tool) stay scoped as the payout verb', () => {
  const { deps, workspaceId, bk, employeeId } = book('Verschachtelt Probe AG');
  const inner = { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('a') };
  asAgent(deps, 'call_tool', { workspaceId, name: 'call_tool', args: { workspaceId, name: 'explain_permission', args: { workspaceId, verb: 'payroll_payout_profile_set', input: inner } } });
  const asked = asAgent(deps, 'explain_permission', { workspaceId, verb: 'call_tool', input: { workspaceId, name: 'payroll_payout_profile_set', args: inner } });
  assert.equal(asked.ok, true, JSON.stringify(asked).slice(0, 200));
  const calls = tracedCalls(deps, workspaceId, bk);
  assert.ok(calls.length >= 2, `both calls are traced: ${calls.map((c) => c.verb)}`);
  assert.equal(JSON.stringify(calls).includes(IBAN), false);
});
