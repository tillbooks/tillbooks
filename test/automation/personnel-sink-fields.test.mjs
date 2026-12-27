// D321, per field (critic v3-r1 F1): THE SINK IS JUDGED BY WHO READS WHAT IT STORES, not by who may call it. A copy of
// personnel or Spesen data lands only in a field `SINK_FIELDS` lists; today those are ids that select an existing
// row. Everything else is refused, at save and at fire, also in a verb that requires the very right the copy needs.
//   1. GUARD: every automatable verb that can require a personnel or a Spesen right is in the list (an HR verb added
//      later takes no copy until somebody looked at its fields), and the list names no verb that is not there;
//   2. the sinks critic v3-r1 left untested: files_link, payroll_handoff_export, the Spesen verbs, set_field_value
//      on an absence and on a claim;
//   3. the two settings through a backup and a restore.
// SYNTHETIC BY CONSTRUCTION: an invented book and people, an invented illness note and expense line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { callTool } from '../../dist/api/mcp.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { SINK_FIELDS } from '../../dist/core/automation/disclosure.js';
import { isNotAutomatable } from '../../dist/core/automation/denylist.js';
import { registeredWriteActions } from '../../dist/core/automation/events.js';
import { CAPABILITY_FOR_ACTION, MAY_NEED_FOR_DYNAMIC, requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { storeLegacyRule } from '../agent/legacy-rule.mjs';

const call = (deps, verb, input) => JSON.parse(callTool(deps, verb, input).content[0].text);
let n = 0;
const key = (p) => `${p}-${++n}`;
function must(r, what) {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const ILLNESS = 'Grippe erfunden';
const GUARDED = (c) => c.startsWith('hr.') || c.startsWith('spesen.');

function book(name) {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps, name);
  const studio = { ...deps, actor: 'studio' };
  const emp = must(call(studio, 'hr_employee_upsert', { workspaceId, employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key('e') }), 'employee');
  return { deps, workspaceId, studio, employeeId: emp.employeeId };
}
const create = (who, workspaceId, name, event, action) => call(who, 'create_automation_rule', { workspaceId, name, trigger: { event }, condition: null, action, idempotencyKey: key('rule') });
const runNamed = (who, workspaceId, name) => must(call(who, 'list_automation_runs', { workspaceId }), 'runs').runs.find((r) => r.ruleName === name);

test('GUARD: every automatable verb that can require a personnel or Spesen right is in SINK_FIELDS, and the list names no stranger', () => {
  freshDeps(); // registers the write verbs
  const verbs = registeredWriteActions().filter((v) => !isNotAutomatable(v));
  assert.ok(verbs.length > 100, `the catalogue is read: ${verbs.length}`);
  const range = (verb) => (typeof CAPABILITY_FOR_ACTION[verb] === 'function' ? (MAY_NEED_FOR_DYNAMIC[verb] ?? ['hr.manage']) : requiredCapabilitiesFor(verb, {}));
  const owed = verbs.filter((v) => range(v).some(GUARDED));
  assert.ok(owed.includes('hr_absence_record') && owed.includes('expense_claim_create') && owed.includes('set_field_value'), 'the scan finds the known ones');
  assert.deepEqual(owed.filter((v) => !Object.hasOwn(SINK_FIELDS, v)), [], 'an HR or Spesen verb without a SINK_FIELDS entry: decide which of its fields may take a copy (none is the safe answer)');
  const known = new Set(Object.keys(CAPABILITY_FOR_ACTION));
  assert.deepEqual(Object.keys(SINK_FIELDS).filter((v) => !known.has(v)), [], 'SINK_FIELDS names a verb the A24 map does not know');
  // Today no field takes text: each entry is a lookup of an existing row, and a lookup is named as an id (critic
  // v3-r2 I2: a `note` marked lookup goes red here).
  for (const [verb, fields] of Object.entries(SINK_FIELDS)) {
    for (const [field, kind] of Object.entries(fields)) {
      assert.ok(kind === 'lookup' || kind === 'own_record', `${verb}.${field}`);
      assert.match(field, /Ids?$/, `${verb}.${field} is marked lookup and is not an id field`);
    }
  }
});

test('the untested sinks: an absence note lands in no file link, hand-off export, custom field or absence text, saved or fired', () => {
  const b = book('Senken AG');
  const { workspaceId, studio, employeeId } = b;
  for (const entityKind of ['employee', 'absence', 'expense_claim']) {
    must(call(studio, 'define_field', { workspaceId, entityKind, key: 'notiz', labelI18n: { 'de-CH': 'Notiz', en: 'Note' }, type: 'text', idempotencyKey: key('f') }), `field ${entityKind}`);
  }
  const NOTE = '{{input.notes}}';
  const sinks = {
    files_link: { tool: 'files_link', inputTemplate: { fileId: 'x', entityKind: 'employee', entityId: employeeId, overrideReason: NOTE } },
    files_link_id: { tool: 'files_link', inputTemplate: { fileId: 'x', entityKind: 'absence', entityId: '{{result.absenceId}}' } },
    handoff: { tool: 'payroll_handoff_export', inputTemplate: { format: 'json', month: NOTE } },
    feld_absenz_wert: { tool: 'set_field_value', inputTemplate: { entityKind: 'absence', entityId: 'x', fieldKey: 'notiz', value: NOTE } },
    feld_spesen: { tool: 'set_field_value', inputTemplate: { entityKind: 'expense_claim', entityId: 'x', fieldKey: 'notiz', value: NOTE } },
    spesen_titel: { tool: 'expense_claim_create', inputTemplate: { employeeId, title: NOTE } },
    spesen_zeile: { tool: 'expense_line_upsert', inputTemplate: { claimId: 'x', line: { expenseDate: '2026-06-16', category: 'meals', amountMinor: 100, description: NOTE } } },
    spesen_grund: { tool: 'expense_claim_return', inputTemplate: { claimId: 'x', reason: NOTE } },
  };
  for (const [name, action] of Object.entries(sinks)) {
    const saved = create(studio, workspaceId, name, 'absence.recorded', action);
    assert.deepEqual([saved.error, saved.needs], ['personnel_sink_refused', 'hr.manage'], `save ${name}: ${JSON.stringify(saved).slice(0, 200)}`);
    storeLegacyRule(studio, { workspaceId, name, trigger: { event: 'absence.recorded' }, action });
  }
  // An absence verb requires the right, and the person the absence is for reads its kind and note: refused there too.
  // (On `absence.cancelled`: recording on `absence.recorded` is a self-trigger, refused before this rule is asked.)
  for (const [name, fields] of Object.entries({ text: { kind: 'sick', notes: '{{result.absence.notes}}' }, art: { kind: '{{result.absence.kind}}' }, datum: { kind: 'sick', toDate: '{{result.absence.toDate}}' } })) {
    const saved = create(studio, workspaceId, name, 'absence.cancelled', { tool: 'hr_absence_record', inputTemplate: { employeeId, fromDate: '2027-01-04', ...fields } });
    assert.deepEqual([saved.error, saved.needs], ['personnel_sink_refused', 'hr.manage'], `save ${name}: ${JSON.stringify(saved).slice(0, 200)}`);
  }
  // A FIXED value on the event's own absence: the id selects the row (critic v3-r2 F2). On a contact it does not: that
  // verb requires no personnel right.
  must(create(studio, workspaceId, 'Feld', 'absence.recorded', { tool: 'set_field_value', inputTemplate: { entityKind: 'absence', entityId: '{{result.absenceId}}', fieldKey: 'notiz', value: 'fest' } }), 'a fixed value on the absence');
  assert.equal(create(studio, workspaceId, 'Kontaktfeld', 'absence.recorded', { tool: 'set_field_value', inputTemplate: { entityKind: 'contact', entityId: '{{result.absenceId}}', fieldKey: 'notiz', value: 'fest' } }).error, 'personnel_sink_refused');
  // Nor on the PERSON of the absence, whose fields every hr.read holder reads (critic v3-r3 F1): saved or fired.
  const person = { tool: 'set_field_value', inputTemplate: { entityKind: 'employee', entityId: '{{input.employeeId}}', fieldKey: 'notiz', value: 'fest' } };
  assert.equal(create(studio, workspaceId, 'Personenfeld', 'absence.recorded', person).error, 'personnel_sink_refused');
  storeLegacyRule(studio, { workspaceId, name: 'Personenfeld', trigger: { event: 'absence.recorded' }, action: person });
  // The ids stay usable: the person a new absence is for, the absence an HR verb acts on.
  must(create(studio, workspaceId, 'Folge', 'absence.recorded', { tool: 'hr_absence_end', inputTemplate: { absenceId: '{{result.absenceId}}', toDate: '2027-12-31' } }), 'the id into an HR verb');
  must(call(studio, 'hr_absence_record', { workspaceId, employeeId, kind: 'sick', fromDate: '2026-11-02', notes: ILLNESS, idempotencyKey: key('ab') }), 'absence');
  for (const name of Object.keys(sinks)) {
    const run = runNamed(studio, workspaceId, name);
    assert.deepEqual([run.status, run.errorCode, run.refusedRight, run.actionInput], ['failed', 'personnel_sink_refused', 'hr.manage', {}], `fire ${name}`);
  }
  assert.equal(runNamed(studio, workspaceId, 'Folge').status, 'ok');
  assert.equal(runNamed(studio, workspaceId, 'Feld').status, 'ok');
  assert.deepEqual([runNamed(studio, workspaceId, 'Personenfeld').status, runNamed(studio, workspaceId, 'Personenfeld').errorCode], ['failed', 'personnel_sink_refused']);
  const db = b.deps.store.db;
  for (const table of ['custom_field_value', 'expense_claim', 'expense_line']) {
    const rows = db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ?`).all(workspaceId);
    assert.equal(JSON.stringify(rows).includes(ILLNESS), false, `${table} holds the note`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM absence WHERE workspace_id = ? AND notes = ?').get(workspaceId, ILLNESS).c, 1, 'the note is stored once, in its own absence');
});

test('a Spesen verb as a sink: a claim text lands in no other claim, line or reason; the claim id selects the claim', () => {
  const { deps, workspaceId, studio, employeeId } = book('Spesen Felder AG');
  const TITLE = '{{result.claim.title}}';
  const sinks = {
    titel: { tool: 'expense_claim_create', inputTemplate: { employeeId, title: TITLE } },
    zeile: { tool: 'expense_line_upsert', inputTemplate: { claimId: '{{input.claimId}}', line: { expenseDate: '2026-06-16', category: 'meals', amountMinor: 100, description: TITLE } } },
    grund: { tool: 'expense_claim_return', inputTemplate: { claimId: '{{input.claimId}}', reason: TITLE } },
    absenz: { tool: 'hr_absence_record', inputTemplate: { employeeId, kind: 'other', fromDate: '2027-01-04', notes: TITLE } },
    feld: { tool: 'set_field_value', inputTemplate: { entityKind: 'expense_claim', entityId: '{{input.claimId}}', fieldKey: 'notiz', value: TITLE } },
  };
  for (const [name, action] of Object.entries(sinks)) {
    const saved = create(studio, workspaceId, name, 'expense_claim.submitted', action);
    assert.deepEqual([saved.error, saved.needs], ['personnel_sink_refused', 'spesen.submit'], `save ${name}: ${JSON.stringify(saved).slice(0, 200)}`);
  }
  must(create(studio, workspaceId, 'Kopie', 'expense_claim.submitted', { tool: 'expense_claim_duplicate', inputTemplate: { claimId: '{{input.claimId}}' } }), 'the id into a Spesen verb');
  // Critic v3-r2 F1: an id needs a right of the same family in the verb, not the very right of the event.
  for (const tool of ['expense_claim_approve', 'expense_claim_return', 'expense_claim_reject']) {
    must(create(studio, workspaceId, tool, 'expense_claim.submitted', { tool, inputTemplate: { claimId: '{{input.claimId}}', confirm: true, reason: 'fest' } }), tool);
  }
  const cl = must(call(studio, 'expense_claim_create', { workspaceId, employeeId, title: 'Reise Basel', idempotencyKey: key('c') }), 'claim');
  must(call(studio, 'expense_line_upsert', { workspaceId, claimId: cl.claimId, line: { expenseDate: '2026-06-16', category: 'meals', amountMinor: 2500, description: 'Taxi erfunden' }, idempotencyKey: key('l') }), 'line');
  must(call(studio, 'expense_claim_submit', { workspaceId, claimId: cl.claimId, idempotencyKey: key('sub') }), 'submit');
  for (const tool of ['expense_claim_approve', 'expense_claim_return', 'expense_claim_reject']) {
    const run = runNamed(studio, workspaceId, tool);
    assert.equal(['personnel_sink_refused', 'template_withheld'].includes(run.errorCode), false, `fire ${tool}: ${run.errorCode}`);
    assert.equal(run.actionInput.claimId, cl.claimId, `fire ${tool}: the id reached the verb`);
  }
  // The author's own rights are asked at save too: a member without a Spesen right selects no claim.
  const role = must(call(studio, 'define_role', { workspaceId, name: 'Nur Automationen', capabilities: ['read_books', 'manage_automations', 'read_automations', 'hr.read', 'hr.manage'], idempotencyKey: key('r') }), 'role');
  const inv = must(call(studio, 'invite_member', { workspaceId, email: 'auto@probe.example', role: role.roleId ?? role.role?.id ?? role.id, idempotencyKey: key('i') }), 'invite');
  const id = resolveServedActor(deps.store, 'auto@probe.example');
  must(call({ ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource }, 'accept_invite', { token: inv.token }), 'accept');
  const after = resolveServedActor(deps.store, 'auto@probe.example');
  const auto = { ...deps, actor: after.actor, subject: after.subject, identitySource: 'served_subject' };
  const noRight = create(auto, workspaceId, 'Ohne Recht', 'expense_claim.submitted', { tool: 'expense_claim_approve', inputTemplate: { claimId: '{{input.claimId}}', confirm: true } });
  assert.deepEqual([noRight.error, noRight.needs], ['personnel_sink_refused', 'spesen.submit'], JSON.stringify(noRight).slice(0, 300));
  // An absence verb requires hr.manage, not the Spesen right: the id of a claim is refused there too.
  assert.equal(create(studio, workspaceId, 'Quer', 'expense_claim.submitted', { tool: 'hr_absence_end', inputTemplate: { absenceId: '{{input.claimId}}', toDate: '2027-12-31' } }).error, 'personnel_sink_refused');
});

test('the two settings through a backup and a restore: the stricter one as it was, the one that widens the agent off and named (G04 item 18)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-sink-backup-'));
  try {
    const deps = { ...freshDeps(), backupDir: dir };
    const { workspaceId } = mintWorkspace(deps, 'Sicherung AG');
    const studio = { ...deps, actor: 'studio' };
    must(call(studio, 'settings_set', { workspaceId, key: 'automation.personnel_flow', value: 'never', idempotencyKey: key('s') }), 'never');
    must(call(studio, 'settings_set', { workspaceId, key: 'automation.edit_keeps_author', value: true, idempotencyKey: key('s') }), 'keeps');
    const backup = must(call(studio, 'create_backup', { workspaceId, idempotencyKey: key('b') }), 'backup');
    const restored = must(call(studio, 'restore_backup', { source: backup.artifactRef, newWorkspaceName: 'Sicherung Kopie AG', confirmed: true, idempotencyKey: key('r') }), 'restore');
    const copy = restored.workspaceId ?? restored.workspace?.id;
    assert.ok(typeof copy === 'string' && copy !== workspaceId, JSON.stringify(restored).slice(0, 300));
    const now = (k) => call(studio, 'settings_get', { workspaceId: copy, key: k }).setting.value;
    assert.deepEqual([now('automation.personnel_flow'), now('automation.edit_keeps_author')], ['never', false]);
    const waiting = must(call(studio, 'list_restored_agent_powers', { workspaceId: copy }), 'list').powers;
    assert.deepEqual(waiting.map((p) => [p.ref, p.was]), [['automation.edit_keeps_author', true]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
