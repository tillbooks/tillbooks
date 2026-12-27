// Critic r2 of the drafts-payroll fix (A24 US-A24.15, fix 9cdcb8e03 plus 1e95e429e, 73fb53106): probes by a non-author.
// Report: docs/planning/critics/sec-drafts-payroll-critic-r2.md.
// A probe that shows a defect is a `todo` with its finding id, so the branch stays green; remove the `todo` once the
// fix lands and the probe must pass. The others are controls.
// SYNTHETIC: an invented book and people, the published SIX sample IBAN CH9300762011623852957, an invented AHV number
// with a valid check digit.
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
const GARNISHMENT_REF = 'Betreibung Nr. 55-0815';
const AHV = '756.1234.5678.97';

function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = studioOf(deps);
  const bk = memberOf(deps, seat(deps, workspaceId, 'buchhaltung@probe.example', 'bookkeeper'));
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'employee');
  return { deps, workspaceId, studio, bk, employeeId: emp.employeeId };
}

// R2-F1 (MEDIUM): explain_permission is in the essentials profile and its description tells the agent to pass the call's
// arguments as `input` ("May I make this call?"). It is ungated, so scopeAgentArgs finds no personnel right and the trace
// returns `input` whole: the salary IBAN and the garnishment the agent is about to draft, before it drafts them.
test('R2-F1: get_agent_session shows a bookkeeper no payroll argument the agent passed to explain_permission', () => {
  const { deps, workspaceId, bk, employeeId } = book('Erklär Probe AG');
  const input = { workspaceId, employeeId, iban: IBAN, garnishment: { payeeName: 'Betreibungsamt Erfunden', iban: IBAN, amountMinor: 80000, reference: GARNISHMENT_REF }, idempotencyKey: key('a') };
  const asked = asAgent(deps, 'explain_permission', { workspaceId, verb: 'payroll_payout_profile_set', input });
  assert.equal(asked.ok, true, JSON.stringify(asked).slice(0, 200));
  const calls = tracedCalls(deps, workspaceId, bk);
  const traced = calls.find((c) => c.verb === 'explain_permission');
  assert.ok(traced !== undefined, 'the read is traced');
  assert.equal(JSON.stringify(traced.args).includes(IBAN), false, `the salary IBAN: ${JSON.stringify(traced.args).slice(0, 300)}`);
  assert.equal(JSON.stringify(traced.args).includes(GARNISHMENT_REF), false, 'the Betreibung reference');
});

// R2-F1, the same through the dispatcher: call_tool is scoped by the verb it names, and that verb is explain_permission.
test('R2-F1b: call_tool wrapping explain_permission shows a bookkeeper no payroll argument', () => {
  const { deps, workspaceId, bk, employeeId } = book('Erklär Dispatcher AG');
  const input = { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('a') };
  const asked = asAgent(deps, 'call_tool', { workspaceId, name: 'explain_permission', args: { workspaceId, verb: 'payroll_payout_profile_set', input } });
  assert.equal(asked.ok, true, JSON.stringify(asked).slice(0, 200));
  const text = JSON.stringify(tracedCalls(deps, workspaceId, bk));
  assert.equal(text.includes(IBAN), false, 'the salary IBAN in the dispatcher row or the inner row');
});

// R2-F2 (LOW): create_automation_rule carries another verb's input (action.inputTemplate). G01's own disclosure gate
// withholds it from a reader who could not run action.tool (`automation/disclosure.ts`), but the agent's Vorschlag and
// its trace are scoped by create_automation_rule (manage_automations), so the template comes back whole: here an
// employee write with an AHV number, read by a bookkeeper who holds neither hr.manage nor hr.sensitive.
test('R2-F2: an automation rule the agent proposed shows a bookkeeper no AHV number in its template, on the card or in the trace', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Regel Probe AG');
  const made = asAgent(deps, 'create_automation_rule', {
    workspaceId,
    name: 'AHV nachtragen',
    trigger: { event: 'journal.posted' },
    condition: null,
    action: { tool: 'hr_employee_upsert', inputTemplate: { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: AHV } } },
    idempotencyKey: key('rule'),
  });
  assert.equal(made.drafted, true, JSON.stringify(made).slice(0, 300));
  const pending = must(call(bk, 'list_drafted_actions', { workspaceId }), 'list').actions.find((a) => a.actionId === made.actionId);
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: made.actionId }), 'approve');
  // The control: G01's own read withholds the template from the bookkeeper (who could not run hr_employee_upsert).
  const rules = must(call(bk, 'list_automation_rules', { workspaceId }), 'rules');
  assert.ok(JSON.stringify(rules).includes('AHV nachtragen'), 'the rule is listed');
  assert.equal(JSON.stringify(rules).includes(AHV), false, `control, the rule store: ${JSON.stringify(rules).slice(0, 300)}`);
  assert.ok(JSON.stringify(call(studio, 'list_automation_rules', { workspaceId })).includes(AHV), 'positive control: the owner reads it');
  const traced = tracedCalls(deps, workspaceId, bk).filter((c) => c.verb === 'create_automation_rule');
  assert.equal(JSON.stringify(pending).includes(AHV), false, `the pending card: ${JSON.stringify(pending.payload).slice(0, 300)}`);
  assert.equal(JSON.stringify(traced).includes(AHV), false, 'the trace');
});

// R2-F3 (MEDIUM): the summary rules read payroll.gl_detail NOW. A wage journal drafted and posted under summary kept every
// person's line out of the ledger for good (the entry is immutable, one line per account). When the setting goes back to
// per_person, the executed card and the trace show those lines to every read_books holder, although no read path ever
// shows them the posted month (the payroll reads keep the summary-era texts withheld unconditionally, fieldMap.ts).
test('R2-F3: a wage journal posted under summary keeps its per-person lines from a bookkeeper after the switch back to per_person', () => {
  const { deps, workspaceId, studio, bk } = book('Umschalt Probe AG');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('s') }), 'summary');
  const drafted = asAgent(deps, 'wage_journal_post', {
    workspaceId,
    entryDate: '2026-11-25',
    description: 'Lohn November',
    confirm: true,
    lines: [
      { accountNumber: '5000', debitMinor: 731500, description: 'Lohn Anna Erfunden' },
      { accountNumber: '5000', debitMinor: 412000, description: 'Lohn Beat Erfunden' },
      { accountNumber: '1020', creditMinor: 1143500, description: 'Auszahlung' },
    ],
    idempotencyKey: key('w'),
  });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
  const executedCard = () => must(call(bk, 'list_drafted_actions', { workspaceId, status: 'executed' }), 'executed').actions.find((a) => a.actionTool === 'wage_journal_post');
  // The control under summary: the fix withholds the lines.
  assert.equal(JSON.stringify(executedCard().payload).includes('Anna Erfunden'), false, 'control: withheld under summary');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.gl_detail', value: 'per_person', idempotencyKey: key('s') }), 'back to per_person');
  // The ledger still shows the bookkeeper the summary entry only.
  const journal = must(call(bk, 'list_journal', { workspaceId }), 'journal');
  const entryIds = JSON.stringify(journal).match(/entry_\d+/g) ?? [];
  const ledger = JSON.stringify(journal) + entryIds.map((entryId) => JSON.stringify(call(bk, 'get_entry', { workspaceId, entryId }))).join('');
  assert.equal(ledger.includes('Anna Erfunden') || ledger.includes('731500'), false, 'control: the posted month stays a summary');
  const shown = JSON.stringify(executedCard().payload) + JSON.stringify(tracedCalls(deps, workspaceId, bk).filter((c) => c.verb === 'wage_journal_post'));
  assert.equal(shown.includes('Anna Erfunden'), false, `a person's line of a summary month: ${shown.slice(0, 300)}`);
  assert.equal(shown.includes('731500'), false, "a person's gross pay of a summary month");
});

// R2-F4 (MEDIUM): access.agent_record_scope is owned by hr.payroll, yet `book_readers` also opens the hr.sensitive fields
// (the AHV number, the sensitive profile fields). A member with hr.payroll but without hr.sensitive switches it and then
// reads the AHV numbers their own hr_employee_get masks: the setting is a one-step way from one right to the other.
test('R2-F4: a member with hr.payroll but without hr.sensitive cannot read an AHV number by switching access.agent_record_scope', () => {
  const { deps, workspaceId, employeeId } = book('Schlüssel Probe AG');
  const pay = roleSeat(deps, workspaceId, 'lohn@probe.example', ['read_books', 'hr.read', 'hr.manage', 'hr.payroll']);
  const written = asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: AHV }, idempotencyKey: key('h') });
  assert.equal(written.ok, true, JSON.stringify(written).slice(0, 200));
  const own = must(call(pay, 'hr_employee_get', { workspaceId, employeeId, includeSensitive: true }), 'own read');
  assert.equal(own.employee.ahvRestricted, true, 'control: the member\'s own read masks the AHV number');
  assert.equal(JSON.stringify(tracedCalls(deps, workspaceId, pay)).includes(AHV), false, 'control: the fix withholds it at by_right');
  const flipped = call(pay, 'settings_set', { workspaceId, key: 'access.agent_record_scope', value: 'book_readers', idempotencyKey: key('s') });
  if (flipped.ok !== true) return; // refused: the defect is closed
  assert.equal(JSON.stringify(tracedCalls(deps, workspaceId, pay)).includes(AHV), false, 'the member opened the AHV number with a key they own');
});

// R2-F5 (LOW): a payload withheld in PART keeps the agent's own sentence (agentReason) on the card and in the search
// index. Under summary the per-person lines are withheld, but the agent's reason that names the person and the pay is
// shown and found, the very text D296 moved out of the ledger.
test('R2-F5: under summary a bookkeeper neither reads nor finds a person named in the agent\'s reason on a wage journal card', () => {
  const { deps, workspaceId, studio, bk } = book('Begruendung Probe AG');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('s') }), 'summary');
  const drafted = asAgent(deps, 'wage_journal_post', {
    workspaceId,
    entryDate: '2026-11-25',
    confirm: true,
    lines: [
      { accountNumber: '5000', debitMinor: 731500, description: 'Lohn Anna Erfunden' },
      { accountNumber: '1020', creditMinor: 731500, description: 'Auszahlung' },
    ],
    agentReason: 'Lohn Anna Erfunden November, brutto 7315.00',
    idempotencyKey: key('w'),
  });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  const card = must(call(bk, 'list_drafted_actions', { workspaceId }), 'list').actions.find((a) => a.actionId === drafted.actionId);
  assert.deepEqual(card.payload.lines, { withheld: 'hr.payroll' }, 'control: the lines are withheld');
  assert.equal(JSON.stringify(card).includes('Anna Erfunden'), false, `the agent's reason: ${card.agentReason}`);
  const hits = (must(call(bk, 'search_global', { workspaceId, q: 'Anna Erfunden', limit: 50 }), 'search').results ?? []).filter((r) => r.entityKind === 'vorschlag');
  assert.deepEqual(hits, []);
});

// Controls that pass on the fix: the roster reader rule (critic r1 F7) opens no pay or absence data, and a flip of the
// wage file gate back to hr.manage opens only what files_get_content opens too.
test('control: a roster reader (hr.read) sees a drafted employee card but no payout profile, profile or absence', () => {
  const { deps, workspaceId, employeeId } = book('Roster Probe AG');
  const roster = roleSeat(deps, workspaceId, 'team@probe.example', ['read_books', 'hr.read']);
  asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 80, startsOn: '2026-01-01', ahvNr: AHV }, idempotencyKey: key('h') });
  asAgent(deps, 'payroll_profile_set', { workspaceId, employeeId, profile: { birthDate: '1980-05-17', workplace: 'Filiale Erfunden' }, idempotencyKey: key('p') });
  asAgent(deps, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: 'Grippe erfunden', idempotencyKey: key('ab') });
  asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  const calls = tracedCalls(deps, workspaceId, roster);
  const text = JSON.stringify(calls);
  for (const secret of [AHV, '1980-05-17', 'Filiale Erfunden', 'Grippe erfunden', IBAN]) assert.equal(text.includes(secret), false, secret);
  const emp = calls.find((c) => c.verb === 'hr_employee_upsert');
  assert.equal(emp.args.employee.lastName, 'Probeperson', 'the roster card stays readable');
});
