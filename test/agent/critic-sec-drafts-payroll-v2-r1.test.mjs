// Critic v2-r1 of the REBUILT drafts-payroll record scope (A24 US-A24.15, rebuild f29988f06 to 8bfc56e85): probes by a
// non-author. Report: docs/planning/critics/sec-drafts-payroll-v2-critic-r1.md.
// A probe that shows a defect is a `todo` with its finding id, so the branch stays green; remove the `todo` once the
// fix lands and the probe must pass. The others are controls and pass on the rebuild.
// SYNTHETIC: an invented book and people, the published SIX sample IBAN CH9300762011623852957, an invented AHV number
// with a valid check digit, an invented illness note.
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
  return must(call(studioOf(deps), 'list_agent_sessions', { workspaceId }), 'sessions').sessions.flatMap((s) =>
    must(call(who, 'get_agent_session', { workspaceId, sessionId: s.sessionId }), 'session').turns.flatMap((t) => t.calls),
  );
}
const cards = (who, workspaceId, status) => must(call(who, 'list_drafted_actions', { workspaceId, status }), `list ${status}`).actions;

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

// V2-F1 (MEDIUM): a G01 rule's template reads the EVENT payload ({ input, result } of the emitting verb), and the run
// log and the inbox item keep the resolved values. The disclosure gate judges the run only as the rule's own tool
// (`notifications_deliver`), so the payload of another verb rides through unjudged: for `agent_action.executed` that is
// the stored answer of the agent's Vorschlag (the salary IBAN `storedAnswer` withholds on a re-approve), for
// `absence.recorded` the absence's kind and note. A member who holds `manage_automations` and no personnel right writes
// the rule once and reads every later payout IBAN and illness note in their own run log and inbox.
test('V2-F1a: a member without hr.payroll does not read the salary IBAN of an approved Vorschlag through a rule on agent_action.executed', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Vorschlag AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  must(
    call(auto, 'create_automation_rule', {
      workspaceId,
      name: 'Vorschlag ausgeführt',
      trigger: { event: 'agent_action.executed' },
      condition: null,
      action: { tool: 'notifications_deliver', inputTemplate: { userId: auto.actor, event: 'agent_action.executed', summaryI18nKey: 'x', summaryParams: { detail: '{{result.result.profile.iban}}' } } },
      idempotencyKey: key('rule'),
    }),
    'rule',
  );
  const drafted = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId }), 'approve');
  // Controls: the member's own card of the same Vorschlag withholds the IBAN, and the member may not read a profile.
  assert.equal(JSON.stringify(cards(auto, workspaceId, 'executed')).includes(IBAN), false, 'control: the card withholds it');
  assert.equal(call(auto, 'payroll_payout_profile_get', { workspaceId, employeeId }).ok, false, 'control: no profile read');
  const seen = JSON.stringify(call(auto, 'list_automation_runs', { workspaceId })) + JSON.stringify(call(auto, 'notifications_list', { workspaceId, userId: auto.actor }));
  assert.equal(seen.includes(IBAN), false, `the run log and the inbox carry the Vorschlag's answer: ${seen.slice(Math.max(0, seen.indexOf(IBAN) - 160), seen.indexOf(IBAN) + 30)}`);
});

test('V2-F1b: a member without hr.manage does not read another person\'s illness note through a rule on absence.recorded', () => {
  const { deps, workspaceId, studio, employeeId } = book('Ereignis Absenz AG');
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  // D321: the save path now refuses this rule (`personnel_sink_refused`); the probe is about the fire path, so the
  // rule is stored as a row from before D321 (`legacy-rule.mjs`). The leak assertion below is unchanged.
  must(
    createRuleOrLegacy(call, auto, {
      workspaceId,
      name: 'Absenz melden',
      trigger: { event: 'absence.recorded' },
      condition: null,
      action: { tool: 'notifications_deliver', inputTemplate: { userId: auto.actor, event: 'absence.recorded', summaryI18nKey: 'x', summaryParams: { kind: '{{input.kind}}', note: '{{input.notes}}' } } },
      idempotencyKey: key('rule'),
    }),
    'rule',
  );
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  assert.equal(call(auto, 'hr_absence_list', { workspaceId }).ok, false, 'control: the member reads no absence');
  const seen = JSON.stringify(call(auto, 'list_automation_runs', { workspaceId })) + JSON.stringify(call(auto, 'notifications_list', { workspaceId, userId: auto.actor }));
  assert.equal(seen.includes(ILLNESS), false, `the run log and the inbox carry the illness note: ${seen.slice(Math.max(0, seen.indexOf(ILLNESS) - 160), seen.indexOf(ILLNESS) + 30)}`);
});

// V2-F2 (LOW): the field table is a list of paths to HIDE inside an opaque object (`employee: OBJ`). A value the table
// does not name is shown: the AHV number under `employee.ahv_nr` (the spelling the verb's own description uses; the
// engine ignores the key; refused by default since `mcp.unknown_nested_fields`, taken under `warn`), or a whole `employee` sent as a JSON string (refused
// invalid_input, still traced). A member with hr.manage but without hr.sensitive reads the AHV number in the trace.
test('V2-F2: an AHV number the agent sends in a shape the field table does not walk is still withheld from a member without hr.sensitive', () => {
  const { deps, workspaceId, employeeId } = book('Form Probe AG');
  const hrm = roleSeat(deps, workspaceId, 'hr@probe.example', ['read_books', 'hr.read', 'hr.manage']);
  const base = { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' };
  // Control: the spelling the table names is withheld.
  asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: { ...base, ahvNr: AHV }, idempotencyKey: key('u') });
  assert.equal(JSON.stringify(tracedCalls(deps, workspaceId, hrm)).includes(AHV), false, 'control: employee.ahvNr is withheld');
  // By default the misspelt name is refused (`mcp.unknown_nested_fields`), and the refused call is traced too.
  const refused = asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: { ...base, ahv_nr: AHV }, idempotencyKey: key('u') });
  assert.equal(refused.error, 'unknown_field', JSON.stringify(refused).slice(0, 200));
  assert.equal(JSON.stringify(refused).includes(AHV), false, 'the refusal never repeats the value');
  // A book that only wants to be warned: the engine takes the call, as before.
  must(call(studioOf(deps), 'settings_set', { workspaceId, key: 'mcp.unknown_nested_fields', value: 'warn', idempotencyKey: key('s') }), 'warn');
  const snake = asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: { ...base, ahv_nr: AHV }, idempotencyKey: key('u') });
  assert.equal(snake.ok, true, `the engine takes the call: ${JSON.stringify(snake).slice(0, 200)}`);
  asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: JSON.stringify({ ...base, ahvNr: AHV }), idempotencyKey: key('u') });
  const seen = JSON.stringify(tracedCalls(deps, workspaceId, hrm));
  assert.equal(seen.includes(AHV), false, `the trace: ${seen.slice(Math.max(0, seen.indexOf(AHV) - 200), seen.indexOf(AHV) + 30)}`);
});

// V2-F3 (LOW): `RECORD_TEXT_VERBS` withholds a decision call's texts about a withheld Vorschlag (`ownerWord`, `text`,
// `reason`), but not the agent's own sentence on that call: `agentReason` is withheld only when something ELSE of the
// call is, and an approve without ownerWord or text withholds nothing. Refused or not, the call is traced.
test('V2-F3: the agent\'s sentence on its approve call about a withheld payout Vorschlag is withheld from a bookkeeper', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Begruendung Probe AG');
  const drafted = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'settings_set', { workspaceId, key: 'agent.decide_proposals', value: 'decide', idempotencyKey: key('s') }), 'grant');
  asAgent(deps, 'approve_drafted_action', { workspaceId, actionId: drafted.actionId, agentReason: `Die Lohn-IBAN ${IBAN} ist geprüft` });
  assert.equal(JSON.stringify(cards(bk, workspaceId, 'pending')).includes(IBAN), false, 'control: the card withholds it');
  const seen = JSON.stringify(tracedCalls(deps, workspaceId, bk).filter((c) => c.verb === 'approve_drafted_action'));
  assert.ok(seen.length > 2, 'the approve call is traced');
  assert.equal(seen.includes(IBAN), false, `the approve call: ${seen.slice(0, 300)}`);
});

// ---- Controls that pass on the rebuild.

test('control: stored needs that do not read (garbage, an unknown version, a malformed need) fail closed; the owner still reads', () => {
  const { deps, workspaceId, studio, bk, employeeId } = book('Lesbar Probe AG');
  const drafted = asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: AHV }, idempotencyKey: key('u') });
  assert.equal(drafted.ok, true, JSON.stringify(drafted).slice(0, 200));
  const roster = roleSeat(deps, workspaceId, 'roster@probe.example', ['read_books', 'hr.read']);
  for (const raw of ['nonsense', JSON.stringify({ v: 2, needs: [] }), JSON.stringify({ v: 1, needs: [{ path: 3, rights: [] }] })]) {
    deps.store.db.prepare('UPDATE agent_call SET needs_json = ? WHERE workspace_id = ?').run(raw, workspaceId);
    const seen = JSON.stringify(tracedCalls(deps, workspaceId, roster)) + JSON.stringify(tracedCalls(deps, workspaceId, bk));
    assert.equal(seen.includes(AHV) || seen.includes('Probeperson'), false, `needs ${raw}: ${seen.slice(0, 200)}`);
  }
  assert.equal(JSON.stringify(tracedCalls(deps, workspaceId, studio)).includes(AHV), true, 'positive control: the owner reads it');
});

test('control: no over-hiding on a non-personnel Vorschlag (payload, the agent\'s sentence, the reject reason) and on a non-personnel rule', () => {
  const { deps, workspaceId, studio, bk } = book('Normal Probe AG');
  const drafted = asAgent(deps, 'settings_set', { workspaceId, key: 'payroll.line_text', value: 'entry_description', agentReason: 'Zeilentexte für die Abstimmung', idempotencyKey: key('s') });
  assert.equal(drafted.drafted, true, JSON.stringify(drafted).slice(0, 200));
  must(call(studio, 'reject_drafted_action', { workspaceId, actionId: drafted.actionId, reason: 'Nicht jetzt, erst nach dem Abschluss' }), 'reject');
  const card = cards(bk, workspaceId, 'rejected').find((a) => a.actionId === drafted.actionId);
  assert.equal(card.withheld, undefined, JSON.stringify(card).slice(0, 300));
  assert.equal(card.payload.value, 'entry_description');
  assert.equal(card.agentReason, 'Zeilentexte für die Abstimmung');
  assert.equal(card.rejectReason, 'Nicht jetzt, erst nach dem Abschluss');
  const traced = tracedCalls(deps, workspaceId, bk).find((c) => c.agentActionId === drafted.actionId);
  assert.equal(traced.rejectReason, 'Nicht jetzt, erst nach dem Abschluss');
  assert.equal(traced.textsWithheld, undefined);
  // A rule whose template carries no personnel field is shown whole to a reader who could have sent it.
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  must(call(studio, 'create_automation_rule', { workspaceId, name: 'Hinweis', trigger: { event: 'journal.posted' }, condition: null, action: { tool: 'notifications_deliver', inputTemplate: { userId: 'studio', event: 'journal.posted', summaryI18nKey: 'x', summaryParams: { note: 'Monatsabschluss prüfen' } } }, idempotencyKey: key('rule') }), 'rule');
  const rule = must(call(auto, 'list_automation_rules', { workspaceId }), 'rules').rules.find((r) => r.name === 'Hinweis');
  assert.equal(rule.withheld, null, JSON.stringify(rule).slice(0, 300));
  assert.equal(rule.action.inputTemplate.summaryParams.note, 'Monatsabschluss prüfen');
});

test('control: a payroll holder without hr.sensitive reads the payout card and decides it; the AHV number stays withheld from them', () => {
  const { deps, workspaceId, employeeId } = book('Lohnrolle Probe AG');
  const pay = roleSeat(deps, workspaceId, 'lohn@probe.example', ['read_books', 'hr.read', 'hr.manage', 'hr.payroll', 'manage_agent_dial']);
  const payout = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, agentReason: `IBAN ${IBAN} laut Formular`, idempotencyKey: key('pp') });
  const ahv = asAgent(deps, 'hr_employee_upsert', { workspaceId, employee: { id: employeeId, firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01', ahvNr: AHV }, idempotencyKey: key('u') });
  assert.equal(payout.drafted, true, JSON.stringify(payout).slice(0, 200));
  const card = cards(pay, workspaceId, 'pending').find((a) => a.actionId === payout.actionId);
  assert.equal(card.payload.iban, IBAN, JSON.stringify(card).slice(0, 300));
  assert.equal(card.agentReason.includes(IBAN), true);
  const approved = must(call(pay, 'approve_drafted_action', { workspaceId, actionId: payout.actionId }), 'approve');
  assert.equal(JSON.stringify(approved).includes(IBAN), true, 'the decider reads the answer of their own approval');
  const again = call(pay, 'approve_drafted_action', { workspaceId, actionId: payout.actionId });
  assert.equal(again.resultWithheld, undefined, `the replay to a holder: ${JSON.stringify(again).slice(0, 200)}`);
  const seen = JSON.stringify(cards(pay, workspaceId, 'pending')) + JSON.stringify(tracedCalls(deps, workspaceId, pay).filter((c) => c.verb === 'hr_employee_upsert'));
  assert.equal(seen.includes(AHV), false, `the AHV number (${ahv.drafted ? 'drafted' : 'run'}): ${seen.slice(0, 200)}`);
  assert.equal(seen.includes('Probeperson'), true, 'the rest of the employee card is shown');
});

test('control: the read path stays linear on 3000 Vorschläge, stored needs and legacy rows alike', () => {
  const { deps, workspaceId, studio, bk } = book('Menge Probe AG');
  must(call(studio, 'settings_set', { workspaceId, key: 'payroll.gl_detail', value: 'summary', idempotencyKey: key('s') }), 'summary');
  const wage = asAgent(deps, 'wage_journal_post', {
    workspaceId,
    entryDate: '2026-11-25',
    confirm: true,
    lines: [
      { accountNumber: '5000', debitMinor: 731500, description: 'Lohn Anna Erfunden' },
      { accountNumber: '1020', creditMinor: 731500, description: 'Auszahlung' },
    ],
    idempotencyKey: key('w'),
  });
  assert.equal(wage.drafted, true, JSON.stringify(wage).slice(0, 200));
  const db = deps.store.db;
  const row = db.prepare('SELECT * FROM agent_action WHERE workspace_id = ? AND id = ?').get(workspaceId, wage.actionId);
  const cols = Object.keys(row);
  const insert = db.prepare(`INSERT INTO agent_action (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
  const N = 3000;
  for (const legacy of [false, true]) {
    db.prepare("DELETE FROM agent_action WHERE workspace_id = ? AND id LIKE 'probe_%'").run(workspaceId);
    for (let i = 0; i < N; i += 1) insert.run(...cols.map((c) => (c === 'id' ? `probe_${i}` : c === 'idempotency_key' ? `probek_${i}` : c === 'needs_json' && legacy ? null : row[c])));
    let t0 = Date.now();
    const listed = cards(bk, workspaceId, 'pending');
    const bkMs = Date.now() - t0;
    t0 = Date.now();
    cards(studio, workspaceId, 'pending');
    const ownerMs = Date.now() - t0;
    t0 = Date.now();
    const found = must(call(bk, 'search_global', { workspaceId, q: 'Erfunden' }), 'search');
    const searchMs = Date.now() - t0;
    assert.equal(listed.length, N + 1);
    assert.equal(JSON.stringify(listed).includes('Anna Erfunden'), false);
    assert.equal(JSON.stringify(found).includes('Anna Erfunden'), false, 'the search index does not match a withheld line');
    console.log(`${legacy ? 'legacy' : 'stored'} needs, ${N + 1} rows: bookkeeper ${bkMs} ms, owner ${ownerMs} ms, search ${searchMs} ms`);
    assert.ok(bkMs < 20_000, `bookkeeper list took ${bkMs} ms`);
  }
});
