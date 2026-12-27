/**
 * G00 US-G00.8 and US-G00.9, the answers: what is said about an own field, to whom, and what takes a change back. The
 * sisters of the critic's findings (`critic-own-fields-r1.test.mjs`), each over every verb or kind it could reach.
 * What must BITE: no answer tells of a field whose records the caller may not read, no number about records stands where
 * they may not read them all, and an undo moves only what its change moved. Invented names only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { handleRest } from '../../dist/api/rest.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { RECORD_LISTS } from '../../dist/core/access/recordReaders.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

let n = 0;
const key = () => `k${++n}`;
const say = (r) => JSON.stringify(r).slice(0, 600);

function book() {
  const deps = { ...freshDeps(), actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps, 'Muster Antworten AG');
  const run = (verb, input = {}, who = deps) => JSON.parse(callTool(who, verb, { workspaceId, ...input }).content[0].text);
  const must = (verb, input, who) => {
    const r = run(verb, input, who);
    assert.equal(r.ok, true, `${verb}: ${say(r)}`);
    return r;
  };
  const field = (entityKind, name, type = 'text', more = {}) => must('define_field', { entityKind, labelI18n: { 'de-CH': name }, type, idempotencyKey: key(), ...more }).fieldDef;
  const update = (f, change, who) => run('update_field', { fieldDefId: f.fieldDefId, ...change, idempotencyKey: key() }, who);
  const contact = (name) => must('create_contact', { type: 'company', partyRole: 'customer', name, address: { country: 'CH', city: 'Musterlingen' }, idempotencyKey: key() }).contact.id;
  const roleSeat = (email, capabilities) => {
    const role = must('define_role', { name: `Rolle ${email}`, capabilities, idempotencyKey: key() }).roleId;
    const inv = must('invite_member', { email, role, idempotencyKey: key() });
    const who = () => {
      const id = resolveServedActor(deps.store, email);
      return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
    };
    assert.equal(JSON.parse(callTool(who(), 'accept_invite', { token: inv.token }).content[0].text).ok, true);
    return who();
  };
  const agent = (verb, input) => handleRest(verb, { workspaceId, ...input }, { ...deps, actor: 'agent' }).body;
  const stored = (f) => deps.store.db.prepare('SELECT * FROM custom_field_def WHERE id = ?').get(f.fieldDefId);
  return { deps, workspaceId, run, must, field, update, contact, roleSeat, agent, stored };
}

test('F2, every write: who may not read the kind learns nothing of its fields, whatever the answer', () => {
  const b = book();
  const secret = ['Austrittsgrund', 'Kündigung erfunden', 'Pension'];
  const quiet = (r, what) => {
    for (const word of secret) assert.equal(JSON.stringify(r).includes(word), false, `${what}: ${say(r)}`);
    for (const k of ['fieldDef', 'labelI18n', 'archived', 'draft', 'restored', 'confirmed', 'changed', 'before', 'storedType', 'values', 'referencingViews']) assert.equal(r[k], undefined, `${what} says ${k}: ${say(r)}`);
  };
  const f = b.field('payroll_slip', secret[0], 'select', { options: secret.slice(1) });
  const who = b.roleSeat('felder@muster.example', ['read_master_data', 'manage_custom_fields']);
  const id = { fieldDefId: f.fieldDefId };

  // By its id: a change is answered like an id nobody has; the ways in and out are done and say nothing more.
  const nobodys = b.update({ fieldDefId: 'cfd_none' }, { required: true }, who);
  assert.deepEqual(b.update(f, { required: true }, who), { ...nobodys, fieldDefId: f.fieldDefId });
  assert.equal(b.update(f, {}, who).error, 'not_found');
  for (const [verb, archived] of [['confirm_field', 0], ['restore_field', 0], ['archive_field', 1], ['archive_field', 1], ['restore_field', 0]]) {
    const r = b.must(verb, { ...id, idempotencyKey: key() }, who);
    quiet(r, verb);
    assert.equal(r.withheld.capability, 'hr.payroll', say(r));
    assert.equal(b.stored(f).archived, archived, verb);
  }
  // A remembered answer is not a way around it: the owner's key, replayed by somebody who may not read the kind.
  for (const [verb, input] of [['restore_field', id], ['archive_field', id], ['define_field', { entityKind: 'payroll_slip', key: f.key, labelI18n: f.labelI18n, type: 'select', options: secret.slice(1) }]]) {
    const again = { ...input, idempotencyKey: key() };
    b.must(verb, again);
    quiet(b.run(verb, again, who), `${verb} again`);
  }
  b.must('restore_field', { ...id, idempotencyKey: key() });

  // By its name or its key: taken is said, by what is not.
  const define = (more) => b.run('define_field', { entityKind: 'payroll_slip', labelI18n: { 'de-CH': 'Anderes', en: 'Other' }, type: 'text', idempotencyKey: key(), ...more }, who);
  for (const [r, error] of [[define({ labelI18n: { 'de-CH': 'austrittsgrund' } }), 'field_name_taken'], [define({ key: f.key, newField: true }), 'field_key_taken']]) {
    assert.deepEqual([r.error, r.entityKind, r.fieldDefId], [error, 'payroll_slip', undefined], say(r));
    assert.deepEqual(r.withheld.capability, 'hr.payroll');
  }
  // A new one is told by its id alone, so it can be taken back; a patch says that it patched.
  const made = define({});
  assert.deepEqual([made.ok, made.created, typeof made.fieldDefId], [true, true, 'string'], say(made));
  quiet(made, 'define_field');
  const patched = define({ key: f.key, labelI18n: { 'de-CH': 'Grund', en: 'Reason' }, type: 'select', options: ['A'] });
  assert.deepEqual([patched.ok, patched.created, patched.fieldDefId], [true, false, undefined], say(patched));
  quiet(patched, 'define_field with a key');

  // Who may read them is told everything, as before.
  assert.equal(b.run('define_field', { entityKind: 'payroll_slip', labelI18n: { 'de-CH': 'grund' }, type: 'text', idempotencyKey: key() }).fieldDefId, f.fieldDefId);
});

test('F1, every kind: a number stands only for who reads all the records, and withheld is said, never 0', () => {
  const b = book();
  for (const kind of Object.keys(RECORD_LISTS)) b.deps.store.db.prepare("INSERT INTO custom_field_def (id, workspace_id, entity_kind, key, label_i18n, type, options, required, default_value, sort, archived, draft, created_at, updated_at) VALUES (?, ?, ?, 'probe', '{\"de-CH\":\"Probe\",\"en\":\"Probe\"}', 'select', '[\"A\"]', 0, NULL, 0, 0, 0, 'x', 'x')").run(`cfd_${kind}`, b.workspaceId, kind);
  const told = (kind, who) => {
    const r = b.run('list_field_defs', { entityKind: kind, withCounts: true }, who);
    if (!r.ok) return r.error;
    const d = r.fieldDefs[0];
    const numbers = [r.records, d.filled, d.held, d.optionCounts];
    if (r.withheld === undefined) {
      // The periods of the calendar are computed, and so is what is still open to pay: nobody is told «1 of 630».
      if (['vat_period', 'payable_item'].includes(kind)) assert.equal(numbers.shift(), undefined);
      assert.ok(numbers.every((x) => x !== undefined), `${kind}: ${say(r)}`);
      return 'told';
    }
    assert.deepEqual([numbers, r.withheld.fields], [[undefined, undefined, undefined, undefined], ['records', 'filled', 'held', 'optionCounts']], `${kind}: ${say(r)}`);
    return r.withheld.capability ?? 'nobody';
  };
  // The owner reads everybody's rows, except in what belongs to one person.
  const owner = Object.fromEntries(Object.keys(RECORD_LISTS).map((k) => [k, told(k)]));
  assert.deepEqual(Object.entries(owner).filter(([, v]) => v !== 'told'), [['migration_map_template', 'nobody'], ['inbox_item', 'nobody']]);
  // Who reads the domain but only their own rows is told which right is missing.
  const reader = b.roleSeat('liest@muster.example', ['read_master_data', 'hr.read', 'read_sales', 'read_automations']);
  assert.deepEqual(['contact', 'employee', 'absence', 'expense_claim', 'payment_batch', 'inbox_item', 'payroll_slip'].map((k) => told(k, reader)), ['told', 'told', 'hr.manage', 'hr.manage', 'read_books', 'nobody', 'permission_denied']);
  const approver = b.roleSeat('gibt.frei@muster.example', ['hr.read', 'spesen.approve']);
  assert.deepEqual(['absence', 'expense_claim'].map((k) => told(k, approver)), ['hr.manage', 'told']);
  // Asked for no count, nothing is said to be withheld.
  assert.equal(b.must('list_field_defs', { entityKind: 'absence' }, reader).withheld, undefined);
});

test('F1: why a type is fixed is said to everybody, how many values fix it only to who reads all the records', () => {
  const b = book();
  const employeeId = b.must('hr_employee_upsert', { employee: { firstName: 'Erfunden', lastName: 'Probeperson', employmentPct: 100, startsOn: '2026-01-01' }, idempotencyKey: key() }).employeeId;
  const r = b.must('hr_absence_record', { employeeId, kind: 'sick', fromDate: '2026-11-02', idempotencyKey: key() });
  const absenceId = r.absenceId ?? r.absence?.id;
  const f = b.field('absence', 'Ursache');
  b.must('set_field_value', { entityKind: 'absence', entityId: absenceId, fieldKey: f.key, value: 'erfunden', idempotencyKey: key() });
  const who = b.roleSeat('felder@muster.example', ['hr.read', 'manage_custom_fields']);
  assert.deepEqual([b.update(f, { type: 'date' }).error, b.update(f, { type: 'date' }).values], ['type_immutable', 1]);
  const refused = b.update(f, { type: 'date' }, who);
  assert.deepEqual([refused.error, refused.storedType, refused.values, refused.withheld], ['type_immutable', 'text', undefined, { fields: ['values'], capability: 'hr.manage' }]);

  // The value stands on the absence, so it is read like the absence: a colleague's is not there, one by one or in a list.
  assert.equal(b.must('list_field_values', { entityKind: 'absence', entityId: absenceId }).values.length, 1);
  assert.deepEqual(b.must('list_field_values', { entityKind: 'absence', entityId: absenceId }, who).values, []);
  assert.deepEqual(b.must('list_field_values', { entityKind: 'absence', entityIds: [absenceId] }, who).records, {});
  assert.deepEqual(Object.keys(b.must('list_field_values', { entityKind: 'absence', entityIds: [absenceId] }).records), [absenceId]);
});

test('F1: a kind that shares its table counts its own rows only', () => {
  const b = book();
  const contactId = b.contact('Muster Nord AG');
  const lines = [{ description: 'Erfundene Leistung', quantityMilli: 1000, unitPriceMinor: 10000 }];
  b.must('create_document', { type: 'invoice', contactId, currency: 'CHF', lines, idempotencyKey: key() });
  b.field('quote', 'Kampagne');
  const count = (entityKind) => b.must('list_field_defs', { entityKind, withCounts: true }).records;
  assert.deepEqual([count('document'), count('quote'), count('quote_line')], [1, 0, 0]);
  b.must('create_document', { type: 'quote', contactId, currency: 'CHF', lines: [...lines, ...lines], idempotencyKey: key() });
  assert.deepEqual([count('document'), count('quote'), count('quote_line')], [2, 1, 2]);
});

test('F3: a language that is no text is refused by every write, and one that is stored already is skipped everywhere', () => {
  const b = book();
  for (const bad of [null, 7, { x: 1 }, ['x']]) {
    assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Gebiet', en: 'Area', fr: bad }, type: 'text', idempotencyKey: key() }).error, 'invalid_label', JSON.stringify(bad));
  }
  const f = b.field('contact', 'Gebiet');
  for (const bad of [null, 7]) assert.equal(b.update(f, { labelI18n: { fr: bad } }).error, 'invalid_label');
  assert.equal(b.update(f, { labelI18n: { fr: 'x'.repeat(201) } }).error, 'label_too_long');
  b.deps.store.db.prepare('UPDATE custom_field_def SET label_i18n = ? WHERE id = ?').run('{"de-CH":"Gebiet","en":"Area","fr":null,"it":7}', f.fieldDefId);
  assert.deepEqual(b.must('list_field_defs', { entityKind: 'contact' }).fieldDefs[0].labelI18n, { 'de-CH': 'Gebiet', en: 'Area' });
  assert.equal(b.field('contact', 'Messe').key, 'messe');
  assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'gebiet' }, type: 'text', idempotencyKey: key() }).error, 'field_name_taken');
  assert.deepEqual(b.update(f, { required: true }).before, { required: false });
  // A blank name is no name: it is taken out, not stored.
  assert.deepEqual(b.update(f, { labelI18n: { fr: 'Région' } }).fieldDef.labelI18n, { 'de-CH': 'Gebiet', en: 'Area', fr: 'Région' });
  assert.deepEqual(b.update(f, { labelI18n: { fr: ' ' } }).fieldDef.labelI18n, { 'de-CH': 'Gebiet', en: 'Area' });
});

test('F4, F5: `before` takes back exactly what one change moved, for any change', () => {
  const b = book();
  // A small fixed generator: the same run every time.
  let seed = 20261224;
  const rnd = (m) => (seed = (seed * 1103515245 + 12345) % 2147483648) % m;
  const pick = (list) => list[rnd(list.length)];
  const f = b.field('contact', 'Name 0', 'select', { options: ['A', 'B', 'C'] });
  const state = () => {
    const d = b.must('list_field_defs', { entityKind: 'contact' }).fieldDefs[0];
    return { labelI18n: d.labelI18n, options: d.options, required: d.required, defaultValue: d.defaultValue, sort: d.sort };
  };
  const values = ['A', 'B', 'C', 'D', 'E', '1', '2'];
  let moved = 0;
  for (let i = 0; i < 250; i += 1) {
    const was = state();
    const change = {};
    if (rnd(2)) change.labelI18n = { ...(rnd(2) ? { 'de-CH': `Name ${rnd(4)}` } : {}), ...(rnd(3) ? {} : { en: pick(['', 'Name 1', 'Other']) }), ...(rnd(4) ? {} : { fr: pick(['', 'Nom']) }) };
    if (rnd(2)) change.addOptions = [pick(values), pick(values)];
    if (rnd(2)) change.dropOptions = [pick(values), pick(values)];
    if (!rnd(3)) change.optionOrder = [pick(values), pick(values), pick(values)].filter((v, at, all) => all.indexOf(v) === at);
    if (!rnd(4)) change.placeOptions = [{ option: pick(values), ...(rnd(2) ? { after: pick(values) } : {}) }];
    if (!rnd(4)) change.required = rnd(2) === 1;
    if (!rnd(4)) change.sort = rnd(3);
    if (!rnd(4)) change.defaultValue = rnd(2) ? null : pick(was.options);
    const r = b.update(f, change);
    if (!r.ok) {
      assert.deepEqual(state(), was, 'a refusal moves nothing');
      continue;
    }
    const is = state();
    assert.equal(r.changed, JSON.stringify(is) !== JSON.stringify(was), `${say(change)} ${say(r)}`);
    if (!r.changed) continue;
    moved += 1;
    const back = b.update(f, r.before);
    assert.equal(back.ok, true, `${say(was)} ${say(change)} ${say(r.before)} ${say(back)}`);
    assert.deepEqual(state(), was, `${say(change)} ${say(r.before)}`);
    if (rnd(2)) b.update(f, change);
  }
  assert.ok(moved > 80, `only ${moved} changes moved something`);
});

test('F4, F5: an undo leaves alone what somebody else changed in between', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B', 'C'] });
  // The English name followed: only the German one is taken back, and the one somebody gave meanwhile stays.
  const renamed = b.update(f, { labelI18n: { 'de-CH': 'Segment' } });
  assert.deepEqual(renamed.before, { labelI18n: { 'de-CH': 'Kundengruppe' } });
  b.update(f, { labelI18n: { en: 'Client segment', fr: 'Segment client' } });
  assert.deepEqual(b.update(f, renamed.before).fieldDef.labelI18n, { 'de-CH': 'Kundengruppe', en: 'Client segment', fr: 'Segment client' });
  // An English name of its own is taken away again, and follows a German name that moved meanwhile.
  const g = b.field('contact', 'Gebiet');
  const named = b.update(g, { labelI18n: { en: 'Area' } });
  b.update(g, { labelI18n: { 'de-CH': 'Region' } });
  assert.deepEqual(b.update(g, named.before).fieldDef.labelI18n, { 'de-CH': 'Region', en: 'Region' });
  // A value comes back beside its neighbour; the order and the value of somebody else stay.
  const dropped = b.update(f, { dropOptions: ['B'] });
  assert.deepEqual(dropped.before, { addOptions: ['B'], placeOptions: [{ option: 'B', after: 'A' }] });
  b.update(f, { addOptions: ['Person'], optionOrder: ['Person', 'C', 'A'] });
  assert.deepEqual(b.update(f, dropped.before).fieldDef.options, ['Person', 'C', 'A', 'B']);
  for (const bad of ['x', [{ after: 'A' }], [{ option: 'A', after: 1 }], [null]]) assert.equal(b.update(f, { placeOptions: bad }).ok, false, JSON.stringify(bad));
});

test('F6: a name in any language is looked up in all of them, on a new field and on a change', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'text', { labelI18n: { 'de-CH': 'Kundengruppe', en: 'Customer group', fr: 'Groupe' } });
  const other = b.field('contact', 'Segment');
  for (const labelI18n of [{ en: 'customer  GROUP' }, { fr: 'groupe' }, { it: 'Kundengruppe' }]) {
    const r = b.update(other, { labelI18n });
    assert.deepEqual([r.error, r.fieldDefId], ['field_name_taken', f.fieldDefId], JSON.stringify(labelI18n));
    assert.equal(b.run('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Neu', ...labelI18n }, type: 'text', idempotencyKey: key() }).error, 'field_name_taken');
  }
  assert.equal(b.update(other, { labelI18n: { en: 'VAT number' } }).error, 'field_name_builtin');
  // A field keeps its own names, in another language or in another case too.
  assert.equal(b.update(f, { labelI18n: { en: 'KUNDENGRUPPE' } }).ok, true);
});

test('F7, F11: a whole definition never writes over what it does not name, and a new field never over one that is there', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'text', { labelI18n: { 'de-CH': 'Kundengruppe', en: 'Customer group' } });
  const before = b.stored(f);
  const define = (more) => b.run('define_field', { entityKind: 'contact', key: f.key, type: 'text', idempotencyKey: key(), ...more });
  for (const labelI18n of [{ 'de-CH': 'Segment' }, { 'de-CH': 'Segment', en: '' }, { 'de-CH': 'Segment', en: null }]) assert.equal(define({ labelI18n }).error, 'invalid_label', JSON.stringify(labelI18n));
  const both = { 'de-CH': 'Segment', en: 'Segment' };
  const taken = define({ labelI18n: both, newField: true });
  assert.deepEqual([taken.error, taken.fieldDefId, taken.labelI18n, taken.archived, taken.draft], ['field_key_taken', f.fieldDefId, f.labelI18n, false, false]);
  assert.deepEqual(b.stored(f), before);
  assert.equal(define({ key: 'segment', labelI18n: { 'de-CH': 'kundengruppe' }, newField: true }).error, 'field_name_taken', 'the name is asked for as well');
  // The same call again is the same field, not a taken key.
  const once = { key: 'segment', labelI18n: { 'de-CH': 'Segment' }, newField: true, idempotencyKey: key() };
  assert.deepEqual([define(once).created, define(once).created], [true, true]);
  assert.equal(b.deps.store.db.prepare('SELECT COUNT(*) AS n FROM custom_field_def').get().n, 2);
  // Without it a key patches that field, as callers have it today.
  assert.deepEqual([define({ labelI18n: { 'de-CH': 'Gebiet', en: 'Area' } }).created, b.stored(f).label_i18n], [false, '{"de-CH":"Gebiet","en":"Area"}']);
});

test('F13: the card of a proposal names the field and what it is and would be, for who may read its kind', () => {
  const b = book();
  const f = b.field('contact', 'Kundengruppe', 'select', { options: ['A', 'B'] });
  const old = b.field('contact', 'Altes Feld');
  b.must('archive_field', { fieldDefId: old.fieldDefId, idempotencyKey: key() });
  const slip = b.field('payroll_slip', 'Austrittsgrund');
  const ask = (verb, input) => {
    const r = b.agent(verb, { ...input, agentReason: 'Probe', idempotencyKey: key() });
    assert.equal(r.drafted, true, say(r));
    return r.actionId;
  };
  const change = ask('update_field', { fieldDefId: f.fieldDefId, dropOptions: ['A'], labelI18n: { 'de-CH': 'Gruppe' } });
  const back = ask('restore_field', { fieldDefId: old.fieldDefId });
  const made = ask('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Messe' }, type: 'text' });
  const hidden = ask('update_field', { fieldDefId: slip.fieldDefId, required: true });
  const cards = (who) => Object.fromEntries(b.must('list_drafted_actions', {}, who).actions.map((a) => [a.actionId, a]));
  const all = cards();
  const c = all[change].fieldChange;
  assert.deepEqual([c.entityKind, c.before.labelI18n['de-CH'], c.before.options, c.after.labelI18n, c.after.options], ['contact', 'Kundengruppe', ['A', 'B'], { 'de-CH': 'Gruppe', en: 'Gruppe' }, ['B']]);
  assert.deepEqual([all[back].fieldChange.before.archived, all[back].fieldChange.after.archived, all[back].fieldChange.before.labelI18n['de-CH']], [true, false, 'Altes Feld']);
  assert.deepEqual([all[made].fieldChange.before, all[made].fieldChange.after.labelI18n], [null, { 'de-CH': 'Messe', en: 'Messe' }]);
  assert.equal(all[hidden].fieldChange.before.labelI18n['de-CH'], 'Austrittsgrund');
  const reader = cards(b.roleSeat('buch@muster.example', ['read_books', 'read_master_data']));
  assert.equal(reader[change].fieldChange.before.labelI18n['de-CH'], 'Kundengruppe');
  assert.equal(JSON.stringify(reader[hidden]).includes('Austrittsgrund'), false, say(reader[hidden]));
  assert.equal(reader[hidden].fieldChange, undefined);
  // Another name since the proposal: the card said the old one, so the approval asks again.
  b.update(f, { labelI18n: { 'de-CH': 'Segment' } });
  assert.equal(cards()[change].changedSinceProposal, true);
  assert.equal(b.run('approve_drafted_action', { actionId: change, idempotencyKey: key() }).ok, false);
  assert.equal(b.run('approve_drafted_action', { actionId: back, idempotencyKey: key() }).ok, true);
  assert.equal(b.stored(old).archived, 0);
});
