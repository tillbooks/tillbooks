/**
 * G00 US-G00.8 and US-G00.9: an own field needs a name and a type. What must BITE: a field made by name never changes one
 * that is there; nothing a record holds is lost; a count is told only to whoever may read the records, and only of this
 * company; the same call again writes no row. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { keyFromName, sameName } from '../../dist/core/customization/fieldNames.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `k${++n}`;

function book() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  const run = (verb, input = {}, who = deps) => getAction(verb).run(who, { workspaceId, ...input });
  const must = (verb, input, who) => {
    const r = run(verb, input, who);
    assert.equal(r.ok, true, `${verb} ${JSON.stringify(input)} ${JSON.stringify(r)}`);
    return r;
  };
  const field = (name, type = 'text', more = {}) => must('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': name }, type, idempotencyKey: key(), ...more }).fieldDef;
  const contact = (name) => must('create_contact', { type: 'company', partyRole: 'customer', name, address: { country: 'CH', town: 'Musterlingen' }, idempotencyKey: key() }).contact.id;
  const set = (entityId, fieldKey, value) => must('set_field_value', { entityKind: 'contact', entityId, fieldKey, value, idempotencyKey: key() });
  const defs = (more = {}) => must('list_field_defs', { entityKind: 'contact', includeArchived: true, includeDrafts: true, withCounts: true, ...more });
  const rows = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { deps, workspaceId, run, must, field, contact, set, defs, rows };
}
const named = (r, id) => r.fieldDefs.find((d) => d.fieldDefId === id);

test('the key is made from the name: spelling, first sign, length, and never one that is taken', () => {
  assert.equal(keyFromName('Kundengruppe', new Set(), 64), 'kundengruppe');
  assert.equal(keyFromName('Grösse der Tür (cm)', new Set(), 64), 'groesse_der_tuer_cm');
  assert.equal(keyFromName('u\u0308ber Nacht', new Set(), 64), 'ueber_nacht', 'a decomposed umlaut is the same letter');
  assert.equal(keyFromName('3. Mahnung', new Set(), 64), 'feld_3_mahnung');
  assert.equal(keyFromName('Группа', new Set(), 64), 'feld');
  assert.equal(keyFromName('A B', new Set(['a_b', 'a_b_2']), 64), 'a_b_3');
  for (const name of ['x'.repeat(200), `${'x'.repeat(63)} y`]) assert.match(keyFromName(name, new Set([keyFromName(name, new Set(), 64)]), 64), /^[a-z][a-z0-9_]{0,63}$/);
  // A name is another question than a key: case and white space do not count, every sign a person sees does.
  for (const name of ['kunden gruppe', ' KUNDEN  GRUPPE ', 'Kunden\u00a0Gruppe', 'Kunden Grup\u00adpe']) assert.equal(sameName(name), 'kunden gruppe');
  assert.equal(sameName('Gro\u0308sse'), sameName('GRÖSSE'), 'a decomposed umlaut is the same letter');
  assert.equal(new Set(['m²', 'm³', 'm2', 'A+', 'A-', 'A', 'Группа 1', 'Размер 1', 'Kundengruppe', 'Kunden-Gruppe'].map(sameName)).size, 10);
});

test('a name and a type are enough; the English name follows the German one until it has its own', () => {
  const b = book();
  const f = b.field('Kundengruppe', 'select', { options: ['Grosskunde', 'Stammkunde'] });
  assert.deepEqual([f.key, f.labelI18n], ['kundengruppe', { 'de-CH': 'Kundengruppe', en: 'Kundengruppe' }]);
  const renamed = b.must('update_field', { fieldDefId: f.fieldDefId, labelI18n: { 'de-CH': 'Gruppe' }, idempotencyKey: key() });
  assert.deepEqual(renamed.fieldDef.labelI18n, { 'de-CH': 'Gruppe', en: 'Gruppe' });
  assert.equal(renamed.fieldDef.key, 'kundengruppe', 'the key stays: values, views and rules name it');
  b.must('update_field', { fieldDefId: f.fieldDefId, labelI18n: { en: 'Customer group' }, idempotencyKey: key() });
  const again = b.must('update_field', { fieldDefId: f.fieldDefId, labelI18n: { 'de-CH': 'Kundengruppe' }, idempotencyKey: key() });
  assert.deepEqual(again.fieldDef.labelI18n, { 'de-CH': 'Kundengruppe', en: 'Customer group' });

  b.must('settings_set', { key: 'customization.field_label_en', value: 'own', idempotencyKey: key() });
  assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Region' }, type: 'text', idempotencyKey: key() }).error, 'invalid_label');
  assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Region', en: 'Region' }, type: 'text', idempotencyKey: key() }).ok, true);
});

test('a field made by name never touches one that is there, whatever its state', () => {
  const b = book();
  const f = b.field('Kundengruppe');
  const before = b.deps.store.db.prepare('SELECT * FROM custom_field_def').all();
  const make = (name, more = {}) => b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': name }, type: 'number', idempotencyKey: key(), ...more });
  for (const name of ['Kundengruppe', 'kundengruppe', ' KUNDENGRUPPE ']) {
    const r = make(name);
    assert.deepEqual([r.error, r.fieldDefId, r.archived, r.draft], ['field_name_taken', f.fieldDefId, false, false], name);
  }
  assert.deepEqual(b.deps.store.db.prepare('SELECT * FROM custom_field_def').all(), before);
  b.must('archive_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() });
  assert.deepEqual([make('Kundengruppe').error, make('Kundengruppe').archived], ['field_name_taken', true]);
  // A name TILL itself uses on this record is said, not stored beside it.
  for (const name of ['Name', 'E-Mail', 'Zahlungsfrist', 'mwst-nummer', 'Payment  terms']) assert.equal(make(name).error, 'field_name_builtin', name);
  // Renaming asks the same question, and a field may always keep its own name.
  const other = b.field('Region');
  assert.equal(b.run('update_field', { fieldDefId: other.fieldDefId, labelI18n: { 'de-CH': 'KUNDENGRUPPE' }, idempotencyKey: key() }).error, 'field_name_taken');
  assert.equal(b.run('update_field', { fieldDefId: other.fieldDefId, labelI18n: { 'de-CH': 'region' }, idempotencyKey: key() }).ok, true);
  // Another kind of record has its own names.
  assert.equal(b.run('define_field', { entityKind: 'item', labelI18n: { 'de-CH': 'Kundengruppe' }, type: 'text', idempotencyKey: key() }).ok, true);
  // Naming the key keeps what callers have today: it patches that field.
  assert.equal(b.must('define_field', { entityKind: 'contact', key: 'region', labelI18n: { 'de-CH': 'Gebiet', en: 'Area' }, type: 'text', idempotencyKey: key() }).created, false);
});

test('counts: how many records hold a value, how many values are kept, a retired one included', () => {
  const b = book();
  const f = b.field('Kundengruppe', 'select', { options: ['Gross', 'Stamm', 'Lauf'] });
  const m = b.field('Messe', 'multiselect', { options: ['Halle 1', 'Halle 2'] });
  const people = ['Muster Nord AG', 'Muster Süd AG', 'Muster West AG', 'Muster Ost AG'].map(b.contact);
  for (const [i, v] of ['Gross', 'Gross', 'Stamm'].entries()) b.set(people[i], f.key, v);
  b.set(people[0], m.key, ['Halle 1', 'Halle 2']);
  b.set(people[1], m.key, ['Halle 2']);
  const base = b.defs();
  const total = base.records;
  assert.deepEqual([named(base, f.fieldDefId).filled, named(base, f.fieldDefId).optionCounts], [3, { Gross: 2, Stamm: 1, Lauf: 0 }]);
  assert.deepEqual([named(base, m.fieldDefId).filled, named(base, m.fieldDefId).optionCounts], [2, { 'Halle 1': 1, 'Halle 2': 2 }]);
  assert.equal(b.must('list_field_defs', { entityKind: 'contact' }).records, undefined, 'asked for, or not told');

  const dropped = b.must('update_field', { fieldDefId: f.fieldDefId, dropOptions: ['Gross', 'Lauf'], idempotencyKey: key() });
  assert.deepEqual([dropped.fieldDef.options, dropped.fieldDef.retiredOptions], [['Stamm'], ['Gross']], 'a used value is kept, an unused one goes');
  assert.deepEqual(named(b.defs(), f.fieldDefId).optionCounts, { Stamm: 1, Gross: 2 });
  const back = b.must('update_field', { fieldDefId: f.fieldDefId, ...dropped.before, idempotencyKey: key() });
  assert.deepEqual([back.fieldDef.options, back.fieldDef.retiredOptions], [['Gross', 'Stamm', 'Lauf'], undefined], 'in the order they had');

  b.must('archive_contact', { contactId: people[0], idempotencyKey: key() });
  const after = b.defs();
  // The archived record is not one of the records, and its value still fixes the type and keeps «Gross» from going.
  assert.deepEqual([after.records, named(after, f.fieldDefId).filled, named(after, f.fieldDefId).held, named(after, f.fieldDefId).optionCounts.Gross], [total - 1, 2, 3, 2]);
});

test('one change leaves alone what somebody else changed meanwhile, and the same again writes nothing', () => {
  const b = book();
  const f = b.field('Kundengruppe', 'select', { options: ['A', 'B'] });
  b.must('update_field', { fieldDefId: f.fieldDefId, addOptions: ['C'], idempotencyKey: key() });
  b.must('update_field', { fieldDefId: f.fieldDefId, required: true, idempotencyKey: key() });
  const d = b.must('update_field', { fieldDefId: f.fieldDefId, dropOptions: ['A'], idempotencyKey: key() });
  assert.deepEqual([d.fieldDef.options, d.fieldDef.required], [['B', 'C'], true]);
  const log = b.rows('config_change');
  const same = b.must('update_field', { fieldDefId: f.fieldDefId, dropOptions: ['A'], required: true, addOptions: ['B'], idempotencyKey: key() });
  assert.deepEqual([same.changed, same.before, b.rows('config_change')], [false, {}, log]);
  const once = key();
  for (const _ of [1, 2]) b.must('update_field', { fieldDefId: f.fieldDefId, addOptions: ['D'], idempotencyKey: once });
  assert.equal(b.rows('config_change'), log + 1);
  assert.equal(b.run('update_field', { fieldDefId: f.fieldDefId, dropOptions: ['B', 'C', 'D'], idempotencyKey: key() }).error, 'options_required');
  for (const bad of [{ addOptions: 'x' }, { addOptions: [' '] }, { required: 'yes' }, { sort: 1.5 }, { labelI18n: { 'de-CH': '' } }, { labelI18n: null }]) {
    assert.equal(b.run('update_field', { fieldDefId: f.fieldDefId, ...bad, idempotencyKey: key() }).ok, false, JSON.stringify(bad));
  }
  assert.equal(b.rows('config_change'), log + 1);
});

test('the type moves while no record holds a value, and is fixed after', () => {
  const b = book();
  const f = b.field('Lieferfenster');
  const r = b.must('update_field', { fieldDefId: f.fieldDefId, type: 'select', addOptions: ['Morgen'], idempotencyKey: key() });
  assert.deepEqual([r.fieldDef.type, r.fieldDef.options, r.before], ['select', ['Morgen'], { type: 'text' }]);
  assert.equal(b.must('update_field', { fieldDefId: f.fieldDefId, ...r.before, idempotencyKey: key() }).fieldDef.type, 'text');
  b.set(b.contact('Muster Nord AG'), f.key, 'Morgen');
  assert.equal(b.run('update_field', { fieldDefId: f.fieldDefId, type: 'date', idempotencyKey: key() }).error, 'type_immutable');
});

test('put away and brought back: every value is there, a draft comes back as a draft', () => {
  const b = book();
  const f = b.field('Kundengruppe');
  const c = b.contact('Muster Nord AG');
  b.set(c, f.key, 'gross');
  b.must('archive_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() });
  assert.equal(b.run('update_field', { fieldDefId: f.fieldDefId, required: true, idempotencyKey: key() }).error, 'field_archived');
  assert.deepEqual([b.must('restore_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() }).restored, b.must('restore_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() }).restored], [true, false]);
  assert.equal(b.must('list_field_values', { entityKind: 'contact', entityId: c }).values[0].value, 'gross');
  b.deps.store.db.prepare('UPDATE custom_field_def SET draft = 1 WHERE id = ?').run(f.fieldDefId);
  b.must('archive_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() });
  assert.equal(b.must('restore_field', { fieldDefId: f.fieldDefId, idempotencyKey: key() }).fieldDef.draft, true);
});

test('one company (§H-TENANT): names, counts, kinds and ids of another one do not exist here', () => {
  const b = book();
  const f = b.field('Kundengruppe');
  b.set(b.contact('Muster Nord AG'), f.key, 'gross');
  const other = mintWorkspace(b.deps, 'Muster Zwei AG', 'ws-2').workspaceId;
  const there = (verb, input = {}) => getAction(verb).run(b.deps, { workspaceId: other, ...input });
  const own = there('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Kundengruppe' }, type: 'text', idempotencyKey: key() });
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.equal(own.fieldDef.key, 'kundengruppe');
  for (const verb of ['update_field', 'restore_field', 'archive_field']) assert.equal(there(verb, { fieldDefId: f.fieldDefId, required: true, idempotencyKey: key() }).error, 'not_found', verb);
  const list = there('list_field_defs', { entityKind: 'contact', withCounts: true });
  assert.deepEqual([list.records, list.fieldDefs.map((d) => d.filled)], [0, [0]]);
});

test('who may read the records is told their counts, and only the kinds they may read', () => {
  const b = book();
  b.field('Kundengruppe');
  b.must('define_field', { entityKind: 'document', labelI18n: { 'de-CH': 'Kampagne' }, type: 'text', idempotencyKey: key() });
  const roleId = b.must('define_role', { name: 'Nur Stammdaten', capabilities: ['read_master_data', 'manage_custom_fields'], idempotencyKey: key() }).roleId;
  const inv = b.must('invite_member', { email: 'rita@muster.example', role: roleId, idempotencyKey: key() });
  const who = () => {
    const id = resolveServedActor(b.deps.store, 'rita@muster.example');
    return { ...b.deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  assert.equal(getAction('accept_invite').run(who(), { token: inv.token }).ok, true);
  const all = b.must('list_field_kinds').kinds;
  const seen = b.must('list_field_kinds', {}, who()).kinds;
  assert.deepEqual([all.find((k) => k.entityKind === 'contact').fields, all.find((k) => k.entityKind === 'document').fields], [1, 1]);
  assert.equal(seen.find((k) => k.entityKind === 'contact').fields, 1);
  assert.equal(seen.find((k) => k.entityKind === 'document'), undefined);
  assert.equal(b.run('list_field_defs', { entityKind: 'document', withCounts: true }, who()).error, 'permission_denied');
});
