// NON-AUTHOR CRITIC (v3-r3, 22.12.2026) of the id loosening (2976a8b00) and the develop merge (de1d5bdb7) on the
// drafts-payroll fix (A24 US-A24.15, D321, D319). A defect probe is marked `todo` with its finding id; every control in
// it passes before the last assertion. Report: docs/planning/critics/sec-drafts-payroll-v3-critic-r3.md.
// SYNTHETIC BY CONSTRUCTION: an invented book, people, payer, amounts and texts, the published SIX sample IBAN.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { makeContext } from '../../dist/core/context.js';
import { createContact } from '../../dist/core/sales/index.js';
import { createClaim, submitClaim, upsertEmployee, upsertLine } from '../../dist/core/hr/index.js';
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
const IBAN = 'CH9300762011623852957';
const DEBTOR_IBAN = 'CH5604835012345678009';
const NAME = 'Erfunden Probeperson';
const ALL_PERSONNEL = ['hr.read', 'hr.manage', 'hr.payroll', 'hr.sensitive'];
function payBook(name) {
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
function submittedClaim(deps, workspaceId, employeeId, title, description) {
  const claimant = makeContext(deps.store, { workspaceId, actor: 'claimant', clock: deps.clock, ids: deps.ids });
  const cl = must(createClaim(claimant, { employeeId, title, idempotencyKey: key('cl') }), 'claim');
  must(upsertLine(claimant, { claimId: cl.claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000, description }, idempotencyKey: key('ln') }), 'line');
  must(submitClaim(claimant, { claimId: cl.claimId, idempotencyKey: key('sub') }), 'submit');
  return cl.claimId;
}

/** Net pay with Spesen on, one approved claim and a payout profile: `payroll_net_pay` moves the claim approved > reimbursed. */
function netPayBook(name) {
  const b = payBook(name);
  const { deps, workspaceId, accId, studio, employeeId } = b;
  const bank = must(call(studio, 'create_bank_account', { workspaceId, name: 'Lohnkonto', iban: DEBTOR_IBAN, ledgerAccountId: accId('1020'), idempotencyKey: key('b') }), 'bank');
  for (const [k, v] of [['payroll.pay_net', 'on'], ['payroll.spesen_with_salary', 'on']]) must(call(studio, 'settings_set', { workspaceId, key: k, value: v, idempotencyKey: key('s') }), k);
  must(call(studio, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, idempotencyKey: key('pp') }), 'payout profile');
  const claimId = submittedClaim(deps, workspaceId, employeeId, 'Reise Bern', 'Zug Bern retour');
  must(call(studio, 'expense_claim_approve', { workspaceId, claimId, confirm: true, idempotencyKey: key('ap') }), 'approve claim');
  const pay = () => must(call(studio, 'payroll_net_pay', { workspaceId, runMonth: '2026-11', bankAccountId: bank.bankAccountId, lines: [{ employeeId, netMinor: 500000 }], confirm: true, idempotencyKey: key('np') }), 'net pay');
  return { ...b, pay };
}

const dump = (deps, needle) => {
  const out = {}; const db = deps.store.db;
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) { let rows = []; try { rows = db.prepare(`SELECT * FROM "${name}"`).all(); } catch { continue; }
    const c = rows.filter((r) => Object.values(r).some((v) => typeof v === 'string' && v.includes(needle))).length; if (c > 0) out[name] = c; }
  return out;
};
const PAYER = 'Zwirbelina Quastenfux';
const DOC = (n1) => ({ schema: 'till-settlement/v1', source: { system: 'Kurswerk', processor: 'Zahlfix' }, currency: 'CHF', generatedAt: '2026-10-05T06:00:00.000Z', events: [{ id: `kw:sale:${n1}`, kind: 'sale', day: '2026-07-03', currency: 'CHF', amount: '108.10', net: '100.00', description: `Kurs, gebucht von ${PAYER}`, counterparty: PAYER, refs: { counterpartyName: PAYER, orderId: `order-${n1}` } }] });
const REF = 'Betreibung Nr. 99-0001';
const mcp = (who, v, i) => call(who, v, i);
const rest = (who, v, i) => handleRest(v, i, who).body;

const BASE = ['read_books', 'manage_automations', 'read_automations'];
const APPROVE = { tool: 'expense_claim_approve', inputTemplate: { claimId: '{{input.claimId}}', confirm: true, confirmNotClaimant: true } };
const FIELD = { tool: 'set_field_value', inputTemplate: { entityKind: 'expense_claim', entityId: '{{input.claimId}}', fieldKey: 'kontrolle', value: 'ja' } };
const fieldOn = (who, workspaceId, entityKind) =>
  must(call(who, 'define_field', { workspaceId, entityKind, key: 'kontrolle', labelI18n: { 'de-CH': 'Kontrolle', en: 'Check' }, type: 'text', idempotencyKey: key('f') }), 'field');

test('control: the same-family id needs both rights of its author, at save, at fire and at a retry, and gives set_field_value no more than a direct call', () => {
  const b = book('Familie AG');
  const { deps, workspaceId, studio } = b;
  // The same rule stands here once per author on purpose: what differs is the author's right (G01 §2e).
  must(call(studio, 'settings_set', { workspaceId, key: 'automation.same_rule', value: 'allow', idempotencyKey: key('s') }), 'same rule');
  fieldOn(studio, workspaceId, 'expense_claim');
  const seats = {
    approver: roleSeat(deps, workspaceId, 'ap@probe.example', [...BASE, 'spesen.approve', 'post']),
    submitter: roleSeat(deps, workspaceId, 'sub@probe.example', [...BASE, 'spesen.submit']),
    neither: roleSeat(deps, workspaceId, 'none@probe.example', BASE),
  };
  // [saved, what the stored rule does when it fires]
  const expected = {
    'approver approve': ['personnel_sink_refused', 'template_withheld'], 'approver field': ['personnel_sink_refused', 'template_withheld'],
    'submitter approve': ['ok', 'permission_denied'], 'submitter field': ['ok', 'entity_not_found'],
    'neither approve': ['personnel_sink_refused', 'template_withheld'], 'neither field': ['personnel_sink_refused', 'template_withheld'],
  };
  const saved = {};
  for (const [who, deal] of Object.entries(seats)) for (const [what, action] of [['approve', APPROVE], ['field', FIELD]]) {
    saved[`${who} ${what}`] = create(deal, workspaceId, `gespeichert ${who} ${what}`, 'expense_claim.submitted', action).error ?? 'ok';
    storeLegacyRule(deal, { workspaceId, name: `${who} ${what}`, trigger: { event: 'expense_claim.submitted' }, action });
  }
  const person = roleSeat(deps, workspaceId, 'spesen@probe.example', ['read_books', 'spesen.submit', 'hr.read', 'hr.manage']);
  const claimId = claimOf(person, b);
  const got = Object.fromEntries(Object.keys(expected).map((k) => { const r = runNamed(studio, workspaceId, k); return [k, [saved[k], r.status === 'ok' ? 'ok' : r.errorCode]]; }));
  assert.deepEqual(got, expected);
  // The claim is a colleague's: the submitter's list does not show it, so neither their rule nor they themselves write a field on it.
  const direct = (who) => call(who, 'set_field_value', { workspaceId, entityKind: 'expense_claim', entityId: claimId, fieldKey: 'kontrolle', value: 'direkt' }).error ?? 'ok';
  assert.deepEqual(Object.values(seats).map(direct), ['permission_denied', 'entity_not_found', 'permission_denied']);
  assert.equal(deps.store.db.prepare('SELECT COUNT(*) FROM custom_field_value WHERE workspace_id = ?').pluck().get(workspaceId), 0);
  // A retry asks again: the same stuck run, its author without the right the event needs.
  const db = deps.store.db;
  const run = db.prepare("SELECT r.id FROM automation_run r JOIN automation_rule a ON a.id = r.rule_id WHERE r.workspace_id = ? AND a.name = 'submitter field'").get(workspaceId);
  db.prepare("UPDATE automation_run SET status = 'running', actor = ? WHERE id = ?").run(seats.approver.actor, run.id);
  assert.equal(call(studio, 'retry_automation_run', { workspaceId, runId: run.id, idempotencyKey: key('rt') }).error, 'template_withheld');
});

test('control: a net-pay file put into the id field of an hr.manage verb is refused at save and at the firing, and read by nobody without hr.payroll', () => {
  const { deps, workspaceId, studio, pay } = netPayBook('Netto AG');
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', [...BASE, 'hr.read', 'hr.manage']);
  const action = { tool: 'hr_absence_end', inputTemplate: { absenceId: '{{result.xmlBase64}}', toDate: '2027-01-01' } };
  // Since 24.12.2026 (G01 `contentNeeds`) a file is copied nowhere; before, the family rule let it into the id field and the verb refused it.
  assert.equal(create(studio, workspaceId, 'Inhaber', 'payroll.net_pay_prepared', action).error, 'personnel_sink_refused', 'the owner too');
  storeLegacyRule(studio, { workspaceId, name: 'Inhaber', trigger: { event: 'payroll.net_pay_prepared' }, action });
  storeLegacyRule({ ...deps, actor: 'agent' }, { workspaceId, name: 'Agent', trigger: { event: 'payroll.net_pay_prepared' }, action });
  assert.equal(create(hr, workspaceId, 'HR', 'payroll.net_pay_prepared', action).error, 'personnel_sink_refused', 'an author without hr.payroll');
  const needle = pay().xmlBase64.slice(100, 160);
  for (const name of ['Inhaber', 'Agent']) assert.equal(runNamed(studio, workspaceId, name).errorCode, 'personnel_sink_refused');
  assert.deepEqual(Object.keys(dump(deps, needle)).sort(), ['idempotency'], 'no run, Vorschlag, trace or audit row keeps it');
  let answered = 0;
  for (const a of ACTIONS) {
    if (a.kind !== 'read' || (a.inputSchema?.required ?? []).some((k) => k !== 'workspaceId')) continue;
    const o = call(hr, a.name, { workspaceId });
    if (o.ok === true) answered += 1;
    assert.equal(JSON.stringify(o).includes(needle), false, a.name);
  }
  assert.ok(answered > 30, `${answered} reads answered`);
});

test('control (merge): the record scope and the payer view both apply, per reader, seat and face', () => {
  const { deps, workspaceId, studio, employeeId } = book('Zusammen AG');
  const agent = { ...deps, actor: 'agent' };
  const bookkeeper = seat(deps, workspaceId, 'b@probe.example', 'bookkeeper');
  const draft = asAgent(deps, 'payroll_payout_profile_set', { workspaceId, employeeId, iban: IBAN, garnishment: { payeeName: 'Amt Erfunden', iban: IBAN, amountMinor: 80000, reference: REF }, agentReason: 'Pfändung erfunden', idempotencyKey: key('a') });
  assert.equal(draft.drafted, true);
  // A payer without any pay: the traced import (this book has no template, so it is refused, and its call stays).
  assert.equal(asAgent(deps, 'import_settlement', { workspaceId, settlement: DOC(1), idempotencyKey: key('a') }).error, 'settlement_template_missing');
  // One record under both rules: a settlement document beside the payroll arguments, in the Vorschlag and in the trace.
  const db = deps.store.db;
  for (const [table, col, where] of [['agent_action', 'payload_json', 'id'], ['agent_call', 'args_json', 'agent_action_id']]) {
    const row = db.prepare(`SELECT ${col} AS j FROM ${table} WHERE ${where} = ?`).get(draft.actionId);
    db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${where} = ?`).run(JSON.stringify({ ...JSON.parse(row.j), beilage: DOC(2) }), draft.actionId);
  }
  const sessionId = must(call(studio, 'list_agent_sessions', { workspaceId }), 'sessions').sessions[0].sessionId;
  const marks = (o) => {
    const t = JSON.stringify(must(o, 'read')).replaceAll('"Quastenfux"', '').replaceAll('"99-0001"', '');
    return `${t.includes(IBAN) || t.includes('99-0001') ? 'lohn' : '-'} ${t.includes('Quastenfux') ? 'zahler' : '-'}`;
  };
  const seen = (who) => {
    const faces = [mcp, rest].map((face) => [
      marks(face(who, 'list_drafted_actions', { workspaceId })), marks(face(who, 'get_agent_session', { workspaceId, sessionId })),
      ...['Quastenfux', '99-0001'].map((q) => marks(face(who, 'search_global', { workspaceId, q }))),
      must(face(who, 'search_global', { workspaceId, q: 'Pfändung' }), 'search').results.filter((r) => r.entityKind === 'vorschlag').length,
    ]);
    assert.deepEqual(faces[0], faces[1], 'the MCP verb and its REST twin answer alike');
    return faces[0];
  };
  const set = (k, value) => must(call(studio, 'settings_set', { workspaceId, key: k, value, reason: 'Probe', idempotencyKey: key('s') }), k);
  assert.deepEqual(seen(studio), ['lohn zahler', 'lohn zahler', '- -', '- -', 1], 'the owner reads both');
  assert.deepEqual(seen(agent), ['lohn -', 'lohn -', '- -', '- -', 1], 'the agent as owner: pay yes, payers no');
  const person = seen(bookkeeper);
  assert.deepEqual([person[0].startsWith('-'), person[1], person[4]], [true, '- zahler', 0], 'a person without hr.payroll: payers yes, pay no');
  const member = must(call(studio, 'list_members', { workspaceId }), 'members').members.find((m) => m.actorId === 'agent');
  must(call(studio, 'set_role', { workspaceId, memberId: member.memberId, role: 'agent' }), 'role');
  assert.deepEqual(seen(agent), ['- -', '- -', '- -', '- -', 0], 'the agent role: neither');
  set('settlement.agent_sees_email', 'shown');
  const shown = seen(agent);
  assert.deepEqual([shown[0].startsWith('-'), shown[1], shown[4]], [true, '- zahler', 0], 'payers opened: pay stays closed');
  set('settlement.agent_sees_email', 'masked');
  set('access.agent_record_scope', 'book_readers');
  assert.deepEqual(seen(agent), ['lohn -', 'lohn -', '- -', '- -', 1], 'the record scope opened: payers stay closed');
});

// V3R3-F1 (LOW). D321 allows the entityId of set_field_value for "a FIXED value on the event's own record". The code
// takes any personnel record: `employeeId` of an absence event selects the PERSON, whose custom fields read under
// `hr.read`. With a condition on the kind the fixed value says what the absence was. 9a2de2214 refused this rule.
test('V3R3-F1: a bookkeeper does not read from a custom field on the person that the person is sick', () => {
  const b = book('Fester Wert AG');
  const { deps, workspaceId, studio, employeeId } = b;
  fieldOn(studio, workspaceId, 'employee');
  const reader = seat(deps, workspaceId, 'b@probe.example', 'bookkeeper');
  const hr = roleSeat(deps, workspaceId, 'hr@probe.example', [...BASE, 'hr.read', 'hr.manage']);
  create(hr, workspaceId, 'Marke', 'absence.recorded', { tool: 'set_field_value', inputTemplate: { entityKind: 'employee', entityId: '{{input.employeeId}}', fieldKey: 'kontrolle', value: 'krank gemeldet' } }, { all: [{ field: 'input.kind', op: 'eq', value: 'sick' }] });
  sick(b);
  const own = call(reader, 'hr_absence_list', { workspaceId });
  assert.ok(own.ok === false || own.absences.length === 0, 'control: the reader may not read the absence');
  const values = must(call(reader, 'list_field_values', { workspaceId, entityKind: 'employee', entityId: employeeId }), 'values');
  assert.equal(JSON.stringify(values).includes('krank gemeldet'), false, 'the person\'s record says it to every hr.read holder');
});
