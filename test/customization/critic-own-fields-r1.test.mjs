// NON-AUTHOR CRITIC, round 1 (24.12.2026), of the own fields (G00 US-G00.8 and US-G00.9), head b45c872320.
// The findings are repaired, so every probe is a plain test, named by its finding; the controls held from the start. Report: docs/planning/critics/ui87-own-fields-critic.md. Invented people, names and values only.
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

/** An invented employee with one sick leave, marked in an own field of the absence. */
function sickLeave(b) {
  const employeeId = b.must('hr_employee_upsert', { employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key() }).employeeId;
  const r = b.must('hr_absence_record', { employeeId, kind: 'sick', fromDate: '2026-11-02', idempotencyKey: key() });
  const absenceId = r.absenceId ?? r.absence?.id;
  const f = b.field('absence', 'Ursache', 'select', { options: ['Unfall erfunden', 'Erschöpfung erfunden'] });
  b.set('absence', absenceId, f.key, 'Erschöpfung erfunden');
  return { employeeId, absenceId, f };
}

// ---- F1: counts over records the caller's own list withholds
test('F1: a bookkeeper, who sees no absence of a colleague, is not told how many there are or what they say', () => {
  const b = book();
  const { f } = sickLeave(b);
  const reader = b.seat('buch@muster.example', 'bookkeeper');
  const own = b.must('hr_absence_list', {}, reader);
  assert.deepEqual([own.selfScoped, own.absences], [true, []], 'control: the reader\'s own list is empty');
  const r = b.run('list_field_defs', { entityKind: 'absence', withCounts: true }, reader);
  const d = r.fieldDefs?.find((x) => x.fieldDefId === f.fieldDefId);
  assert.deepEqual([r.records ?? 0, d?.filled ?? 0, d?.optionCounts?.['Erschöpfung erfunden'] ?? 0], [0, 0, 0], say(r));
});

// ---- F2: a refusal and a write name the field of a kind the caller may not read
test('F2: who changes fields but may not read the pay slips learns no field of them from a refusal or from an empty change', () => {
  const b = book();
  const f = b.field('payroll_slip', 'Austrittsgrund', 'select', { options: ['Kündigung erfunden', 'Pension'] });
  const who = b.roleSeat('felder@muster.example', ['read_master_data', 'manage_custom_fields']);
  assert.equal(b.run('list_field_defs', { entityKind: 'payroll_slip' }, who).error, 'permission_denied', 'control');
  assert.equal(b.must('list_field_kinds', {}, who).kinds.some((k) => k.entityKind === 'payroll_slip'), false, 'control');
  const refused = b.run('define_field', { entityKind: 'payroll_slip', labelI18n: { 'de-CH': 'austrittsgrund' }, type: 'text', idempotencyKey: key() }, who);
  const told = refused.fieldDefId === undefined ? {} : b.update({ fieldDefId: refused.fieldDefId }, {}, who);
  assert.deepEqual([refused.fieldDefId, refused.labelI18n, told.fieldDef?.options], [undefined, undefined, undefined], `${say(refused)} ${say(told)}`);
});

test('control: every write needs the right, whoever asks; the answer to a reader without it changes nothing', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B'] });
  const old = b.field('contact', 'Altes Feld');
  b.must('archive_field', { fieldDefId: old.fieldDefId, idempotencyKey: key() });
  const before = [b.stored(f), b.stored(old)];
  for (const role of ['viewer', 'bookkeeper', 'treuhaender']) {
    const who = b.seat(`${role}@muster.example`, role);
    assert.equal(b.update(f, { required: true }, who).error, 'permission_denied', role);
    assert.equal(b.run('restore_field', { fieldDefId: old.fieldDefId, idempotencyKey: key() }, who).error, 'permission_denied', role);
    assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Kundengruppe' }, type: 'text', idempotencyKey: key() }, who).error, 'permission_denied', role);
  }
  assert.deepEqual([b.stored(f), b.stored(old)], before);
  const other = mintWorkspace(b.deps, 'Muster Zwei AG', 'ws-2').workspaceId;
  for (const verb of ['update_field', 'restore_field']) assert.equal(b.run(verb, { workspaceId: other, fieldDefId: f.fieldDefId, idempotencyKey: key() }).error, 'not_found');
});

test('control: an agent under the default dial changes nothing with update_field or restore_field; both wait for a person', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B'] });
  const old = b.field('contact', 'Altes Feld');
  b.must('archive_field', { fieldDefId: old.fieldDefId, idempotencyKey: key() });
  const before = [b.stored(f), b.stored(old)];
  const asked = [
    b.agent('update_field', { fieldDefId: f.fieldDefId, required: true, addOptions: ['C'], labelI18n: { 'de-CH': 'Gruppe' }, agentReason: 'Probe', idempotencyKey: key() }),
    b.agent('restore_field', { fieldDefId: old.fieldDefId, agentReason: 'Probe', idempotencyKey: key() }),
  ];
  assert.deepEqual(asked.map((r) => r.drafted), [true, true], say(asked));
  assert.deepEqual([b.stored(f), b.stored(old)], before);
  // A person changes something else meanwhile; the approval moves only what the card names.
  assert.equal(b.update(f, { addOptions: ['Person'] }).ok, true);
  const done = b.run('approve_drafted_action', { actionId: asked[0].actionId, idempotencyKey: key() });
  const now = b.must('list_field_defs', { entityKind: 'contact' }).fieldDefs.find((d) => d.fieldDefId === f.fieldDefId);
  assert.deepEqual([done.ok, now.options, now.required, now.labelI18n['de-CH'], now.draft], [true, ['A', 'B', 'Person', 'C'], true, 'Gruppe', false], say(done));
});

// ---- F3: a locale that is no text
test('F3: a field stored with a third language that is no text does not stop every later field of that kind', () => {
  const b = book();
  const first = b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Gebiet', en: 'Area', fr: null }, type: 'text', idempotencyKey: key() });
  if (!first.ok) return; // refusing it is a repair as well
  let r;
  try {
    r = b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Messe' }, type: 'text', idempotencyKey: key() });
  } catch (e) {
    r = { thrown: String(e) };
  }
  assert.equal(r.ok, true, say(r));
});

// ---- F4: the undo
test('F4: taking a German rename back keeps the English name somebody else gave meanwhile', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'text', { labelI18n: { 'de-CH': 'Kundengruppe', en: 'Customer group' } });
  const renamed = b.update(f, { labelI18n: { 'de-CH': 'Segment' } });
  assert.equal(b.update(f, { labelI18n: { en: 'Client segment' } }).ok, true);
  const back = b.update(f, renamed.before);
  assert.deepEqual(back.fieldDef.labelI18n, { 'de-CH': 'Kundengruppe', en: 'Client segment' });
});

test('F5: `before` takes back a value added together with a new order', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B'] });
  const r = b.update(f, { addOptions: ['C'], optionOrder: ['C', 'B', 'A'] });
  assert.deepEqual(r.fieldDef.options, ['C', 'B', 'A'], 'control');
  assert.deepEqual(b.update(f, r.before).fieldDef.options, ['A', 'B'], say(r.before));
});

// ---- F6: the English name
test('F6: an English name another field has is refused on a change as it is on a new field', () => {
  const b = book();
  b.field('contact', 'Kundengruppe', 'text', { labelI18n: { 'de-CH': 'Kundengruppe', en: 'Customer group' } });
  assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Segment', en: 'customer group' }, type: 'text', idempotencyKey: key() }).error, 'field_name_taken', 'control');
  const other = b.field('contact', 'Segment');
  assert.equal(b.update(other, { labelI18n: { en: 'Customer group' } }).error, 'field_name_taken');
});

test('F7: define_field with a key and no English name does not wipe the English name that is stored', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'text', { labelI18n: { 'de-CH': 'Kundengruppe', en: 'Customer group' } });
  const r = b.run('define_field', { entityKind: 'contact', key: f.key, labelI18n: { 'de-CH': 'Segment' }, type: 'text', idempotencyKey: key() });
  // On develop 1544ea2e73 this call was refused (invalid_label).
  assert.equal(JSON.parse(b.stored(f).label_i18n).en, 'Customer group', say(r));
});

// ---- F8: names that are not the same
test('F8: two names a person tells apart are two names', () => {
  const b = book();
  b.field('contact', 'Verbrauch m²', 'number');
  assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Verbrauch m³' }, type: 'number', idempotencyKey: key() }).ok, true);
  b.field('contact', 'Группа 1');
  assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Размер 1' }, type: 'text', idempotencyKey: key() }).ok, true);
});

// ---- F9: an archived record still holds a value
test('F9: the page can tell that a value only archived records hold is kept, and why the type is fixed', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B'] });
  const c = b.contact('Muster Nord AG');
  b.set('contact', c, f.key, 'A');
  b.must('archive_contact', { contactId: c, idempotencyKey: key() });
  const d = b.must('list_field_defs', { entityKind: 'contact', withCounts: true }).fieldDefs[0];
  assert.equal(b.update(f, { type: 'text' }).error, 'type_immutable', 'control');
  assert.deepEqual(b.update(f, { dropOptions: ['A'] }).fieldDef.retiredOptions, ['A'], 'control: kept');
  assert.notDeepEqual([d.filled, d.optionCounts.A], [0, 0], 'the answer says nobody holds a value');
});

// ---- values
test('control: a value is never lost: drop, type, archive and restore, and the default that goes with its option', () => {
  const b = book();
  const f = b.field('contact', 'Messe', 'multiselect', { options: ['Halle 1', 'Halle 2', 'Halle 3'], defaultValue: ['Halle 1', 'Halle 2'] });
  const c = b.contact('Muster Nord AG');
  b.set('contact', c, f.key, ['Halle 1', 'Halle 3']);
  const values = () => b.must('list_field_values', { entityKind: 'contact', entityId: c }).values[0].value;
  const dropped = b.update(f, { dropOptions: ['Halle 1', 'Halle 2'] });
  assert.deepEqual([dropped.fieldDef.options, dropped.fieldDef.retiredOptions, dropped.fieldDef.defaultValue], [['Halle 3'], ['Halle 1'], null]);
  assert.equal(b.update(f, { type: 'select' }).error, 'type_immutable');
  assert.equal(b.update(f, { defaultValue: ['Halle 1'] }).error, 'invalid_default', 'a retired value is no default');
  assert.equal(b.update(f, { defaultValue: 'Halle 3' }).error, 'invalid_default');
  assert.deepEqual(b.update(f, { type: 'text' }).error, 'type_immutable');
  const back = b.update(f, dropped.before);
  assert.deepEqual([back.fieldDef.options, back.fieldDef.retiredOptions, back.fieldDef.defaultValue], [['Halle 1', 'Halle 2', 'Halle 3'], undefined, ['Halle 1', 'Halle 2']]);
  b.must('archive_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() });
  b.must('restore_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() });
  assert.deepEqual(values(), ['Halle 1', 'Halle 3']);
});

test('control: the same key is answered once, on rows, for a new field, a change and a restore', () => {
  const b = book();
  const rows = (t) => b.deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const k = key();
  const make = () => b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Gebiet' }, type: 'text', idempotencyKey: k });
  const [one, two] = [make(), make()];
  assert.deepEqual([one.ok, two.ok, one.fieldDef.fieldDefId === two.fieldDef.fieldDefId, rows('custom_field_def')], [true, true, true, 1]);
  const f = one.fieldDef;
  const log = rows('config_change');
  const r = key();
  for (let i = 0; i < 2; i += 1) b.must('update_field', { fieldDefId: f.fieldDefId, required: true, idempotencyKey: r });
  assert.equal(rows('config_change'), log + 1);
  b.must('archive_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() });
  const s = key();
  for (let i = 0; i < 2; i += 1) b.must('restore_field', { fieldDefId: f.fieldDefId, idempotencyKey: s });
  assert.equal(rows('config_change'), log + 3);
});

test('control: somebody without a seat is told no kind of record at all', () => {
  const b = book();
  b.field('contact', 'Kundengruppe');
  b.seat('buch@muster.example', 'bookkeeper');
  const stranger = { ...b.deps, actor: 'treuhand:muster' };
  assert.deepEqual(b.run('list_field_kinds', {}, stranger).kinds, []);
  assert.equal(b.run('list_field_defs', { entityKind: 'contact', withCounts: true }, stranger).error, 'permission_denied');
});
