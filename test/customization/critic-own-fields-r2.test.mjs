// NON-AUTHOR CRITIC, round 2 (24.12.2026), of the own fields (G00 US-G00.8 and US-G00.9), head 382f5f6ee4.
// The open finding (L3) is `todo`, the repaired ones and the controls hold. Report: docs/planning/critics/ui87-own-fields-critic-2.md. Invented people, names and values only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `k${++n}`;
const say = (r) => JSON.stringify(r).slice(0, 500);

function book() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Muster Felder AG');
  const run = (verb, input = {}, who = deps) => JSON.parse(callTool(who, verb, { workspaceId, ...input }).content[0].text);
  const must = (verb, input, who) => {
    const r = run(verb, input, who);
    assert.equal(r.ok, true, `${verb}: ${say(r)}`);
    return r;
  };
  const field = (entityKind, name, type = 'text', more = {}) =>
    must('define_field', { entityKind, labelI18n: { 'de-CH': name }, type, idempotencyKey: key(), ...more }).fieldDef;
  const update = (f, change, who) => run('update_field', { fieldDefId: f.fieldDefId, ...change, idempotencyKey: key() }, who);
  const contact = (name) => must('create_contact', { type: 'company', partyRole: 'customer', name, address: { country: 'CH', city: 'Musterlingen' }, idempotencyKey: key() }).contact.id;
  const set = (entityKind, entityId, fieldKey, value) => must('set_field_value', { entityKind, entityId, fieldKey, value, idempotencyKey: key() });
  const seat = (email, role, kind) => {
    const inv = must('invite_member', { email, role, ...(kind ? { kind } : {}), idempotencyKey: key() });
    const who = () => {
      const id = resolveServedActor(deps.store, email);
      return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
    };
    const joined = JSON.parse(callTool(who(), 'accept_invite', { token: inv.token }).content[0].text);
    assert.equal(joined.ok, true, say(joined));
    return who();
  };
  const roleSeat = (email, capabilities) => seat(email, must('define_role', { name: `Rolle ${email}`, capabilities, idempotencyKey: key() }).roleId);
  const agent = (verb, input) => handleRest(verb, { workspaceId, ...input }, { ...deps, actor: 'agent' }).body;
  const stored = (f) => deps.store.db.prepare('SELECT * FROM custom_field_def WHERE id = ?').get(f.fieldDefId);
  return { deps, workspaceId, run, must, field, update, contact, set, seat, roleSeat, agent, stored };
}

// ---- M1: the stored answer of an approved proposal
/** Two fields of the pay slips and a proposal on each: one is changed, the archived one comes back; the owner approves both. */
function approvedSlipFields(b, who) {
  const slip = b.field('payroll_slip', 'Austrittsgrund', 'select', { options: ['Kündigung erfunden', 'Pension'] });
  const old = b.field('payroll_slip', 'Altgrund', 'select', { options: ['Geheim erfunden'] });
  b.must('archive_field', { fieldDefId: old.fieldDefId, idempotencyKey: key() });
  const rest = (verb, input) => handleRest(verb, { workspaceId: b.workspaceId, ...input }, who).body;
  return [['update_field', { fieldDefId: slip.fieldDefId, required: true }], ['restore_field', { fieldDefId: old.fieldDefId }]].map(([verb, input]) => {
    const call = { ...input, agentReason: 'Probe', idempotencyKey: key() };
    const asked = rest(verb, call);
    assert.equal(asked.drafted, true, say(asked));
    b.must('approve_drafted_action', { actionId: asked.actionId, idempotencyKey: key() });
    return { verb, call, actionId: asked.actionId, rest };
  });
}
const SECRET = /Austrittsgrund|Kündigung|Altgrund|Geheim/;

test('M1: an agent that may not read the pay slips learns nothing of their fields when it sends its approved call again', () => {
  const b = book();
  const agent = b.seat('agent@muster.example', b.must('define_role', { name: 'Agent Felder', capabilities: ['read_books', 'read_master_data', 'manage_custom_fields'], idempotencyKey: key() }).roleId, 'agent');
  assert.equal(b.run('list_field_defs', { entityKind: 'payroll_slip' }, agent).error, 'permission_denied', 'control');
  const told = approvedSlipFields(b, agent).map(({ verb, call, rest }) => rest(verb, call)).filter((r) => SECRET.test(JSON.stringify(r)));
  assert.deepEqual(told, [], say(told));
});

test('M1: who may decide proposals but not read the pay slips learns nothing of their fields from an approval that ran already', () => {
  const b = book();
  const decides = b.roleSeat('entscheidet@muster.example', ['read_books', 'manage_agent_dial']);
  const told = approvedSlipFields(b, { ...b.deps, actor: 'agent' }).map(({ actionId }) => b.run('approve_drafted_action', { actionId, idempotencyKey: key() }, decides)).filter((r) => SECRET.test(JSON.stringify(r)));
  assert.deepEqual(told, [], say(told));
});

// ---- L1: what the answer says it withholds
test('L1: the answer names what it leaves out, not «withheld»', () => {
  const b = book();
  const f = b.field('payroll_slip', 'Austrittsgrund');
  const who = b.roleSeat('felder@muster.example', ['read_master_data', 'manage_custom_fields']);
  for (const verb of ['archive_field', 'restore_field', 'confirm_field']) {
    const r = b.must(verb, { fieldDefId: f.fieldDefId, idempotencyKey: key() }, who);
    assert.equal(r.withheld.fields.includes('withheld'), false, `${verb}: ${say(r)}`);
  }
});

// ---- L2: the card of a change the engine refuses
test('L2: the card shows no «after» for a change the engine would refuse as things stand', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B'] });
  b.set('contact', b.contact('Muster Nord AG'), f.key, 'A');
  const shown = [{ type: 'date' }, { type: 'kaputt' }, { dropOptions: ['A', 'B'] }].filter((change) => {
    assert.equal(b.update(f, change).ok, false, 'control: refused');
    const { actionId } = b.agent('update_field', { fieldDefId: f.fieldDefId, ...change, agentReason: 'Probe', idempotencyKey: key() });
    return b.must('list_drafted_actions').actions.find((a) => a.actionId === actionId).fieldChange.after !== null;
  });
  assert.deepEqual(shown, []);
});

// ---- L3: the undo over a later change of the same thing
test('L3: taking a change back does not undo what somebody else did to the same name or value since', { todo: 'open' }, () => {
  const b = book();
  const f = b.field('contact', 'Eins', 'select', { options: ['A', 'B'] });
  const renamed = b.update(f, { labelI18n: { 'de-CH': 'Zwei' } });
  b.update(f, { labelI18n: { 'de-CH': 'Drei' } });
  b.update(f, renamed.before);
  const added = b.update(f, { addOptions: ['X'] });
  b.update(f, { defaultValue: 'X' });
  b.update(f, added.before);
  const now = b.stored(f);
  assert.deepEqual([JSON.parse(now.label_i18n)['de-CH'], now.default_value], ['Drei', '"X"']);
});

// ---- controls
test('control: a period of the MWST has its values for who reads the MWST, no number of records, and no other company\'s', () => {
  const b = book();
  const f = b.field('vat_period', 'Stufe', 'select', { options: ['A', 'B'] });
  const id = `${b.workspaceId}:2026-Q3`;
  b.set('vat_period', id, f.key, 'A');
  const other = mintWorkspace(b.deps, 'Muster Zwei AG', 'ws-2').workspaceId;
  assert.equal(b.run('set_field_value', { entityKind: 'vat_period', entityId: `${other}:2026-Q3`, fieldKey: f.key, value: 'A', idempotencyKey: key() }).error, 'entity_not_found');
  const reads = b.roleSeat('mwst@muster.example', ['read_vat']);
  const r = b.must('list_field_defs', { entityKind: 'vat_period', withCounts: true }, reads);
  assert.deepEqual([r.records, r.withheld, r.fieldDefs[0].filled, r.fieldDefs[0].held, r.fieldDefs[0].optionCounts], [undefined, undefined, 1, 1, { A: 1, B: 0 }]);
  assert.equal(b.run('set_field_value', { entityKind: 'vat_period', entityId: id, fieldKey: f.key, value: 'B', idempotencyKey: key() }, reads).error, 'permission_denied');
  const books = b.roleSeat('buch@muster.example', ['read_master_data', 'read_books', 'read_sales']);
  assert.equal(b.run('list_field_defs', { entityKind: 'vat_period', withCounts: true }, books).error, 'permission_denied');
  assert.equal(b.must('list_field_kinds', {}, books).kinds.some((k) => k.entityKind === 'vat_period'), false);
});

test('control: a claim\'s own field is read and written like the claim, and a colleague\'s answers like one nobody has', () => {
  const b = book();
  const f = b.field('expense_claim', 'Anlass', 'select', { options: ['Reise', 'Anderes'] });
  const who = b.roleSeat('spesen@muster.example', ['hr.read', 'spesen.submit']);
  const db = b.deps.store.db;
  const claim = (id, first) => {
    const employeeId = b.must('hr_employee_upsert', { employee: { firstName: first, lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key() }).employeeId;
    const row = Object.fromEntries(db.prepare('PRAGMA table_info(expense_claim)').all().filter((c) => c.pk || (c.notnull && c.dflt_value === null)).map((c) => [c.name, c.type.includes('INT') ? 0 : 'x']));
    Object.assign(row, { id, workspace_id: b.workspaceId, employee_id: employeeId }, 'status' in row ? { status: 'draft' } : {});
    const names = Object.keys(row);
    db.prepare(`INSERT INTO expense_claim (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
    return employeeId;
  };
  db.prepare('UPDATE employee SET actor_ref = ? WHERE id = ?').run(who.actor, claim('cl_own', 'Eigen'));
  claim('cl_other', 'Fremd');
  b.set('expense_claim', 'cl_other', f.key, 'Anderes');
  const write = (entityId, value) => b.run('set_field_value', { entityKind: 'expense_claim', entityId, fieldKey: f.key, value, idempotencyKey: key() }, who);
  assert.equal(write('cl_own', 'Reise').ok, true);
  assert.deepEqual({ ...write('cl_other', 'Reise'), entityId: '' }, { ...write('cl_none', 'Reise'), entityId: '' });
  assert.equal(write('cl_other', null).error, 'entity_not_found');
  assert.deepEqual(b.must('list_field_values', { entityKind: 'expense_claim', entityIds: ['cl_own', 'cl_other', 'cl_none'] }, who).records, { cl_own: { [f.key]: 'Reise' } });
});

test('control: the same change is one row, sent again after somebody undid it too; the same key with another change is refused', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B'] });
  const rows = () => b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM config_change').get().n;
  const start = rows();
  const call = { fieldDefId: f.fieldDefId, addOptions: ['C'], idempotencyKey: key() };
  const first = b.must('update_field', call);
  assert.equal(b.update(f, first.before).ok, true);
  assert.deepEqual(b.must('update_field', call), first);
  assert.deepEqual([rows() - start, b.stored(f).options], [2, '["A","B"]']);
  assert.equal(b.run('update_field', { ...call, addOptions: ['D'] }).error, 'idempotency_key_conflict');
});

test('control: the kinds and the counts of one company say nothing of another one', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A'] });
  b.set('contact', b.contact('Muster Nord AG'), f.key, 'A');
  const workspaceId = mintWorkspace(b.deps, 'Muster Zwei AG', 'ws-2').workspaceId;
  const g = b.field('contact', 'Kundengruppe', 'select', { options: ['A'], workspaceId });
  assert.deepEqual(b.must('list_field_kinds', { workspaceId }).kinds.find((k) => k.entityKind === 'contact'), { entityKind: 'contact', fields: 1, drafts: 0, archived: 0 });
  const r = b.must('list_field_defs', { workspaceId, entityKind: 'contact', withCounts: true });
  assert.deepEqual([r.records, r.fieldDefs.map((d) => [d.fieldDefId, d.filled, d.held, d.optionCounts])], [0, [[g.fieldDefId, 0, 0, { A: 0 }]]]);
});
