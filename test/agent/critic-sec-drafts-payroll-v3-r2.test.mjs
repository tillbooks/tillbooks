// NON-AUTHOR CRITIC (v3-r2, 22.12.2026) of the per-field sink rule (A24 US-A24.15, D321, 3ba4c327f..9a2de2214): do the
// fixes of V3R1-F1 to F3 hold, and did one of them open or close something it should not? A defect probe is marked
// `todo` with its finding id; every control in it passes before the last assertion.
// Report: docs/planning/critics/sec-drafts-payroll-v3-critic-r2.md.
// SYNTHETIC BY CONSTRUCTION: an invented book, people, illness note and expense lines.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import * as EV from '../../dist/core/automation/events.js';
import { SINK_FIELDS, eventNeeds, runWithheldCapability } from '../../dist/core/automation/disclosure.js';
import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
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


const AUTOMATION_EVENTS = Object.values(EV).find((v) => Array.isArray(v) && v[0]?.event);
const ctxOf = (deps, workspaceId) => makeContext(deps.store, { workspaceId, actor: 'studio', clock: deps.clock, ids: deps.ids, ...ledgerPorts({ store: deps.store, workspaceId, ids: deps.ids }) });
const dump = (deps, needle) => {
  const db = deps.store.db;
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    let rows = []; try { rows = db.prepare(`SELECT * FROM "${name}"`).all(); } catch { continue; }
    const c = rows.filter((r) => Object.values(r).some((v) => typeof v === 'string' && v.includes(needle))).length;
    if (c > 0) out[name] = c;
  }
  return out;
};
const lookups = Object.entries(SINK_FIELDS).flatMap(([tool, fields]) => Object.keys(fields).map((field) => [tool, field]));
const FILL = { hr_absence_record: { kind: 'other', fromDate: '2027-01-04' }, hr_absence_end: { toDate: '2027-01-04' }, payroll_absence_detail_set: { incapacityPct: 50 }, expense_claim_create: { employeeId: 'emp_1', title: 'fest' }, expense_claim_reject: { reason: 'fest' }, expense_claim_return: { reason: 'fest' }, expense_line_upsert: { line: { expenseDate: '2026-06-16', category: 'meals', amountMinor: 100 } }, expense_line_split: { splitAmountMinor: 100 }, expense_advance_pay: { employeeId: 'emp_1', amountMinor: 100, confirm: true }, expense_claim_approve: { confirm: true, confirmNotClaimant: true }, expense_claim_reimburse: { confirm: true } };

// The question "can an id field carry text": yes, a template may put a note there. This asks what then happens to it.
test('control: a note or a claim title in every SINK_FIELDS id field is refused by the verb and stored nowhere but in the withheld run row', () => {
  const ABSENCE_RULE = (tool) => requiredCapabilitiesFor(tool, {}).includes('hr.manage');
  const play = (rules) => {
    const b = book('Kennung AG');
    const { deps, workspaceId, studio } = b;
    const submitter = roleSeat(deps, workspaceId, 'spesen@probe.example', ['read_books', 'spesen.submit', 'hr.read', 'hr.manage']);
    const readers = [seat(deps, workspaceId, 'v@probe.example', 'viewer'), seat(deps, workspaceId, 'b@probe.example', 'bookkeeper')];
    must(call(studio, 'settings_set', { workspaceId, key: 'payroll.absence_pay', value: 'on', idempotencyKey: key('s') }), 'setting');
    if (rules) {
      for (const [tool, field] of lookups) {
        const submit = requiredCapabilitiesFor(tool, {}).includes('spesen.submit');
        const event = ABSENCE_RULE(tool) ? (tool === 'hr_absence_record' ? 'absence.cancelled' : 'absence.recorded') : submit ? 'expense_claim.submitted' : tool === 'expense_claim_approve' ? 'expense_claim.returned' : 'expense_claim.approved';
        const text = ABSENCE_RULE(tool) ? (tool === 'hr_absence_record' ? '{{result.absence.notes}}' : '{{input.notes}}') : '{{result.claim.title}}';
        storeLegacyRule(studio, { workspaceId, name: `${tool}.${field}`, trigger: { event }, action: { tool, inputTemplate: { ...(FILL[tool] ?? {}), ...(field === 'lineId' ? { claimId: '{{result.claimId}}' } : {}), [field]: text } } });
      }
    }
    const a = sick(b);
    must(call(studio, 'hr_absence_cancel', { workspaceId, absenceId: a.absenceId, idempotencyKey: key('c') }), 'cancel');
    const claimId = claimOf(submitter, b);
    must(call(studio, 'expense_claim_return', { workspaceId, claimId, reason: 'fest', idempotencyKey: key('rt') }), 'return');
    const second = claimOf(submitter, b);
    must(call(studio, 'expense_claim_approve', { workspaceId, claimId: second, confirm: true, confirmNotClaimant: true, idempotencyKey: key('ap') }), 'approve');
    return { deps, workspaceId, studio, readers, tables: [dump(deps, ILLNESS), dump(deps, 'Reise Basel')] };
  };
  const before = play(false).tables;
  const w = play(true);
  const runs = must(call(w.studio, 'list_automation_runs', { workspaceId: w.workspaceId, limit: 200 }), 'runs').runs;
  for (const [tool, field] of lookups) {
    const mine = runs.filter((r) => r.ruleName === `${tool}.${field}`);
    assert.ok(mine.length > 0, `${tool}.${field} fired`);
    for (const r of mine) assert.equal(r.status, 'failed', `${tool}.${field}: ${JSON.stringify(r).slice(0, 300)}`);
  }
  for (const t of w.tables) delete t.automation_run;
  assert.deepEqual(w.tables, before, 'no table holds the text that did not hold it without the rules');
  for (const who of w.readers) {
    const seen = JSON.stringify([call(who, 'list_automation_runs', { workspaceId: w.workspaceId, limit: 200 }), call(who, 'notifications_list', { workspaceId: w.workspaceId, userId: who.actor })]);
    assert.equal(/Grippe erfunden|Reise Basel/.test(seen), false, 'the run row is withheld from a reader without the right');
  }
});

test('control: a Vorschlag event asks the Spesen right for verbs whose rights depend on the payload, executed or rejected, and for a carried verb', () => {
  const b = book('Vorschlag AG');
  const { deps, workspaceId, studio } = b;
  const auto = roleSeat(deps, workspaceId, 'auto@probe.example', ['read_books', 'manage_automations', 'read_automations']);
  const deliver = (v) => ({ tool: 'notifications_deliver', inputTemplate: { userId: auto.actor, event: 'x', summaryI18nKey: 'x', summaryParams: { v } } });
  must(create(auto, workspaceId, 'executed', 'agent_action.executed', deliver('{{result.result}}')), 'rule');
  must(create(auto, workspaceId, 'rejected', 'agent_action.rejected', deliver('{{input.reason}} {{result.reason}}')), 'rule');
  storeLegacyRule(auto, { workspaceId, name: 'status', trigger: { event: 'document.status_changed' }, action: deliver('{{result}} {{input}}') });
  const submitter = roleSeat(deps, workspaceId, 'spesen@probe.example', ['read_books', 'spesen.submit', 'hr.read', 'hr.manage']);
  const claimId = claimOf(submitter, b);
  const file = must(call(studio, 'files_upload', { workspaceId, title: 'Beleg erfunden', filename: 'b.csv', mime: 'text/csv', contentBase64: 'YWJj', idempotencyKey: key('u') }), 'file').file.id;
  const drafts = {
    files_link: { fileId: file, entityKind: 'expense_claim', entityId: claimId },
    create_automation_rule: { name: 'R', trigger: { event: 'contact.created' }, condition: null, action: { tool: 'expense_claim_create', inputTemplate: { employeeId: b.employeeId, title: 'Titel erfunden' } } },
    expense_claim_approve: { claimId, confirm: true, confirmNotClaimant: true },
  };
  let last;
  for (const [verb, input] of Object.entries(drafts)) {
    for (const how of ['rejected', 'executed']) {
      const d = asAgent(deps, verb, { workspaceId, ...input, agentReason: 'geprüft', idempotencyKey: key('d') });
      assert.equal(d.drafted, true, `${verb}: ${JSON.stringify(d).slice(0, 200)}`);
      must(how === 'executed' ? call(studio, 'approve_drafted_action', { workspaceId, actionId: d.actionId }) : call(studio, 'reject_drafted_action', { workspaceId, actionId: d.actionId, reason: 'Reise Basel nein' }), how);
      const run = call(studio, 'list_automation_runs', { workspaceId, limit: 100 }).runs.find((r) => r.ruleName === how && r.eventRef.split(':').includes(d.actionId));
      assert.deepEqual([run?.status, run?.errorCode], ['failed', 'template_withheld'], `${verb} ${how}: ${JSON.stringify(run).slice(0, 200)}`);
      last = d.actionId;
    }
  }
  for (const r of call(studio, 'list_automation_runs', { workspaceId, limit: 100 }).runs.filter((x) => x.ruleName === 'status')) assert.equal(r.errorCode, 'template_withheld', 'the status event of an approved Vorschlag');
  assert.equal(/Reise Basel|Taxi|erfunden/.test(inboxOf(auto, workspaceId)), false);
  // The payload decides for an input-keyed verb the default dial does not draft; an unreadable payload needs every Spesen right.
  const ctx = ctxOf(deps, workspaceId);
  const spesenOf = (tool, payload) => {
    deps.store.db.prepare('UPDATE agent_action SET action_tool = ?, payload_json = ? WHERE id = ?').run(tool, payload, last);
    return eventNeeds(ctx, { emittedBy: 'approve_drafted_action', entityKind: 'agent_action', entityId: last, payload: { input: { actionId: last }, result: { result: {} } } }).flatMap((x) => x.rights).filter((c) => c.startsWith('spesen.')).sort();
  };
  const J = JSON.stringify;
  assert.deepEqual(spesenOf('set_field_value', J({ entityKind: 'expense_claim' })), ['spesen.submit']);
  assert.deepEqual(spesenOf('set_field_value', J({ entityKind: 'contact' })), []);
  assert.deepEqual(spesenOf('call_tool', J({ name: 'call_tool', args: { name: 'expense_claim_return', args: {} } })), ['spesen.approve']);
  for (const broken of ['{', 'null', '[]']) assert.ok(spesenOf('tasks_create', broken).length >= 2, `unreadable payload ${broken}`);
});

test('control: an old run without stored needs is closed for every event that can need a right, and open for the rest', () => {
  const { deps, workspaceId } = book('Alte Läufe AG');
  const ctx = ctxOf(deps, workspaceId);
  const nobody = { ...ctx, capabilities: { assert: (c) => ({ ok: false, error: 'permission_denied', capability: c }) } };
  const inputs = [{}, { target: { kind: 'expense_claims' } }, { kind: 'expense', target: 'expense' }, { template: { standardId: 'x', asks: {} } }];
  const closed = AUTOMATION_EVENTS.filter((e) => runWithheldCapability(nobody, e.event, null) !== undefined).map((e) => e.event);
  const needy = AUTOMATION_EVENTS.filter((e) => inputs.some((input) => eventNeeds(ctx, { emittedBy: e.emittedBy, entityKind: e.entityKind, entityId: 'x', payload: { input, result: { a: 1 } } }).length > 0)).map((e) => e.event);
  assert.deepEqual(needy.filter((e) => !closed.includes(e)), [], 'an event with a need whose old run reads as carrying nothing');
  assert.ok(closed.includes('capture.committed') && closed.includes('document.status_changed') && closed.length < 25, `${closed.length} closed`);
});

test('control: rules without personnel data still save and run: a contact into a new employee, an absence without a copied field into a task', () => {
  const b = book('Harmlos AG');
  const { workspaceId, studio } = b;
  must(create(studio, workspaceId, 'Neu', 'contact.created', { tool: 'hr_employee_upsert', inputTemplate: { employee: { firstName: 'Neu', lastName: '{{input.name}}', employmentPct: 100, startsOn: '2026-01-01' } } }), 'a non-HR event into an HR action');
  must(create(studio, workspaceId, 'Hinweis', 'absence.recorded', { tool: 'tasks_create', inputTemplate: { title: 'Eine Absenz wurde erfasst', assigneeUserId: 'studio' } }), 'no copied field');
  must(create(studio, workspaceId, 'Zahlen', 'expense_claim.approved', { tool: 'expense_claim_reimburse', inputTemplate: { claimId: '{{input.claimId}}' } }), 'approved to paid');
  sick(b);
  assert.equal(runNamed(studio, workspaceId, 'Hinweis').status, 'ok');
});

// V3R2-F1 (LOW). The setting's text names "the claim to approve" as what a rule may still do, and SINK_FIELDS lists
// `expense_claim_approve.claimId`. The need of a submitted claim is `spesen.submit`, the approval requires
// `spesen.approve` and not `spesen.submit`, so the one event a claim is approved after can never reach it, the owner's
// rule included. (A returned claim into a duplicate fails the other way round.)
test('V3R2-F1: a rule approves the claim that was just submitted, as the setting text says', () => {
  const { workspaceId, studio } = book('Freigabe AG');
  const saved = create(studio, workspaceId, 'Freigeben', 'expense_claim.submitted', { tool: 'expense_claim_approve', inputTemplate: { claimId: '{{input.claimId}}', confirm: true } });
  assert.equal(saved.ok, true, JSON.stringify(saved).slice(0, 300));
});

// V3R2-F2 (LOW). An id that only selects a row is refused in the verbs whose entry is empty, though the same field name
// is a lookup elsewhere and these rules saved before this change.
test('V3R2-F2: an id that only selects an existing row is accepted in a bulk approval and in a custom field of the claim', () => {
  const { workspaceId, studio } = book('Kennungen AG');
  must(call(studio, 'define_field', { workspaceId, entityKind: 'expense_claim', key: 'kontrolle', labelI18n: { 'de-CH': 'Geprüft', en: 'Checked' }, type: 'text', idempotencyKey: key('f') }), 'field');
  const got = [
    create(studio, workspaceId, 'Viele', 'expense_claim.returned', { tool: 'expense_claim_approve_many', inputTemplate: { claimIds: ['{{input.claimId}}'] } }),
    create(studio, workspaceId, 'Feld', 'expense_claim.submitted', { tool: 'set_field_value', inputTemplate: { entityKind: 'expense_claim', entityId: '{{input.claimId}}', fieldKey: 'kontrolle', value: 'ja' } }),
  ];
  assert.deepEqual(got.map((r) => r.error ?? 'ok'), ['ok', 'ok']);
});
