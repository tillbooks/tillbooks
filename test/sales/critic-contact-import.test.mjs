/**
 * C00 US-C00.10 defects 3 and 4: independent look at the resolutions of `contacts_import`, the setting
 * `contacts.import_duplicate` and the way back of an archived contact (docs/planning/critics/erp-open-contact-restore.md).
 * Through the real doors (registry and REST), counted on rows. SYNTHETIC BY CONSTRUCTION.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';

const must = (r) => {
  assert.equal(r?.ok, true, JSON.stringify(r));
  return r;
};
/** A company behind the real registry; `shared` puts a second one into the same store. */
function book({ shared, name = 'Musterwerk GmbH' } = {}) {
  const clock = shared?.deps.clock ?? { now: () => '2026-06-10T12:00:00.000Z' };
  const deps = shared?.deps ?? { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = must(getAction('create_workspace').run(deps, { name, idempotencyKey: `ws-${name}` })).workspaceId;
  let n = 0;
  return {
    deps, store: deps.store, workspaceId,
    call: (verb, input = {}) => getAction(verb).run(deps, { workspaceId, ...input }),
    act: (verb, input = {}) => getAction(verb).run(deps, { workspaceId, idempotencyKey: `k-${(n += 1)}`, ...input }),
  };
}

const row = (name, more = {}) => ({ partyRole: 'customer', name, ...more });
const OST = row('Ostwerk AG', { email: 'post@ostwerk.example' });
const YES = (...rows) => rows.map((r) => ({ row: r, action: 'import' }));

function world() {
  const w = book();
  let n = 0;
  const known = must(w.act('create_contact', OST)).contact.id;
  return {
    w,
    known,
    names: () => w.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId).map((r) => r.name),
    bring: (rows, more = {}) => w.call('contacts_import', { rows, idempotencyKey: `imp-${(n += 1)}`, ...more }),
    rest: (verb, input, actor = 'studio') => handleRest(verb, { workspaceId: w.workspaceId, ...input }, { ...w.deps, actor }).body,
  };
}

test('default: no resolutions, and an empty list answer the very same, with exactly the four old keys', () => {
  const answers = [{}, { resolutions: [] }].map((more) => {
    const x = world();
    const r = x.bring([OST, row('Neu'), OST], more);
    return [JSON.stringify(r), x.names()];
  });
  assert.deepEqual(answers[0], answers[1]);
  const r = JSON.parse(answers[0][0]);
  assert.deepEqual(Object.keys(r), ['created', 'createdIds', 'skipped', 'duplicates', 'ok']);
  assert.deepEqual([r.created, r.skipped, r.duplicates.map((d) => d.row)], [1, 2, [0, 2]]);
});

test('two equal rows in one file: the second is held; with import on it, both are made and the second names the first', () => {
  const twin = row('Paar GmbH', { email: 'paar@kunde.example' });
  const x = world();
  const held = x.bring([twin, twin]);
  assert.deepEqual([held.created, held.duplicates], [1, [{ row: 1, candidateIds: held.createdIds }]]);
  const y = world();
  const both = y.bring([twin, twin], { resolutions: YES(1) });
  assert.deepEqual([both.created, both.importedAnyway], [2, [{ row: 1, candidateIds: [both.createdIds[0]] }]]);
  const z = world();
  const second = z.bring([twin, twin], { resolutions: [{ row: 0, action: 'skip' }] });
  assert.deepEqual([second.created, second.skipped, second.duplicates], [1, 1, []], 'the left out row is no twin of the second');
  const n = world();
  const none = n.bring([twin], { resolutions: YES(0) });
  assert.deepEqual([none.created, 'importedAnyway' in none], [1, false], 'import on a row that looks new says nothing extra');
});

test('beside a merged, an archived and an erased contact', () => {
  const x = world();
  const west = must(x.w.act('create_contact', row('Westwerk AG', { email: 'post@westwerk.example' }))).contact.id;
  must(x.w.act('contacts_merge', { sourceId: x.known, targetId: west }));
  const merged = x.bring([OST], { resolutions: YES(0) });
  assert.deepEqual(merged.importedAnyway, [{ row: 0, candidateIds: [west] }], JSON.stringify(merged));
  must(x.w.call('archive_contact', { contactId: west }));
  assert.deepEqual(x.bring([row('Westwerk Filiale', { email: 'post@westwerk.example' })]).duplicates, [{ row: 0, candidateIds: [west] }]);
  const gone = must(x.w.act('create_contact', row('Person Beispiel', { kind: 'person', email: 'person@kunde.example' }))).contact.id;
  must(x.w.act('contacts_anonymise', { contactId: gone }));
  const anew = x.bring([row('Person Beispiel', { email: 'person@kunde.example' })]);
  assert.deepEqual([anew.created, anew.duplicates], [1, []], 'an erased person is not recognised');
});

test('refused as promised, nothing written, and the key is still free', () => {
  const x = world();
  const before = x.names();
  for (const resolutions of ['import', { row: 0, action: 'import' }, [{ row: 1, action: 'import' }], [{ row: 0.5, action: 'import' }], [{ row: '0', action: 'import' }], [{ row: 0 }], [{ action: 'skip' }], [{ row: 0, action: 'merge_later' }], [...YES(0), ...YES(0)], [null], [[0, 'import']]]) {
    const r = x.rest('contacts_import', { rows: [OST], resolutions, idempotencyKey: 'one' });
    assert.deepEqual([r.ok, r.error], [false, 'invalid_input'], JSON.stringify([resolutions, r]));
  }
  assert.deepEqual(x.names(), before);
  assert.equal(x.rest('contacts_import', { rows: [OST], resolutions: YES(0), idempotencyKey: 'one' }).created, 1);
});

test('a bad row refuses the whole file, also after a row that was made anyway', () => {
  const x = world();
  const before = x.names();
  for (const bad of [row('Schlecht', { defaultCurrency: 'XXX' }), row(''), row('Schlecht', { partyRole: 'niemand' }), null]) {
    const r = x.bring([OST, row('Gut'), bad], { resolutions: YES(0) });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.deepEqual(x.names(), before);
  }
});

test('the same key: the same call makes nothing, other resolutions are refused and not answered with the old result', () => {
  const x = world();
  const call = { rows: [OST], idempotencyKey: 'k' };
  const first = x.rest('contacts_import', { ...call, resolutions: YES(0) });
  assert.equal(first.created, 1);
  const n = x.names().length;
  must(x.w.act('settings_set', { key: 'contacts.import_duplicate', value: 'import', reason: 'Testfall' }));
  assert.deepEqual(x.rest('contacts_import', { ...call, resolutions: YES(0) }).createdIds, first.createdIds);
  assert.equal(x.rest('contacts_import', { ...call, resolutions: [{ row: 0, action: 'skip' }] }).error, 'idempotency_key_conflict');
  assert.equal(x.rest('contacts_import', call).error, 'idempotency_key_conflict');
  assert.equal(x.names().length, n);
});

test('the setting: everything known is made, one row is still left out; another company neither sees nor gives candidates', () => {
  const x = world();
  must(x.w.act('settings_set', { key: 'contacts.import_duplicate', value: 'import', reason: 'Testfall' }));
  const r = x.bring([OST, OST, OST], { resolutions: [{ row: 1, action: 'skip' }] });
  assert.deepEqual([r.created, r.skipped, r.duplicates, r.importedAnyway.map((d) => d.row)], [2, 1, [], [0, 2]]);
  const other = book({ shared: x.w, name: 'Nachbar GmbH' });
  const there = other.act('contacts_import', { rows: [OST, OST] });
  assert.deepEqual([there.created, there.duplicates], [1, [{ row: 1, candidateIds: there.createdIds }]], 'its own default, its own rows');
  assert.equal(x.w.call('settings_set', { key: 'contacts.import_duplicate', value: 'skip', idempotencyKey: 'bad' }).ok, false);
});

test('an agent brings contacts as it makes them: at once, under no dial, and the way back is named', () => {
  const x = world();
  const made = must(x.rest('contacts_import', { rows: [OST], resolutions: YES(0), idempotencyKey: 'a' }, 'agent'));
  assert.deepEqual([made.created, made.importedAnyway.length, made.actionId], [1, 1, undefined]);
  const one = must(x.rest('create_contact', { ...OST, idempotencyKey: 'b' }, 'agent'));
  assert.equal(one.actionId, undefined, 'create_contact asks nobody either');
});

test('a member without the right: neither imports nor restores, whatever the resolutions say', () => {
  const x = world();
  must(x.w.call('archive_contact', { contactId: x.known }));
  const invited = must(x.w.act('invite_member', { email: 'leser@kunde.example', role: 'viewer' }));
  const reader = x.w.store.db.prepare('SELECT actor_id AS a FROM user WHERE email = ?').get('leser@kunde.example').a;
  must(getAction('accept_invite').run({ ...x.w.deps, actor: reader }, { token: invited.token }));
  for (const [verb, input] of [['contacts_import', { rows: [OST], resolutions: YES(0), idempotencyKey: 's' }], ['unarchive_contact', { contactId: x.known }]]) {
    const r = x.rest(verb, input, reader);
    assert.deepEqual([r.ok, r.error, r.capability], [false, 'permission_denied', 'manage_master_data'], verb);
  }
  assert.equal(x.names().length, 1);
});

test('restore: only the flag moves; a merged contact stays out of the list; another company is not_found', () => {
  const x = world();
  const all = () => x.w.store.db.prepare('SELECT * FROM contact WHERE workspace_id = ? AND id = ?').get(x.w.workspaceId, x.known);
  const list = (more = {}) => must(x.w.call('list_contacts', more)).contacts.map((c) => c.id);
  const was = all();
  must(x.w.call('archive_contact', { contactId: x.known }));
  assert.deepEqual([list(), list({ includeArchived: true })], [[], [x.known]]);
  must(x.w.call('unarchive_contact', { contactId: x.known }));
  assert.deepEqual([all(), list()], [was, [x.known]]);
  const other = book({ shared: x.w, name: 'Nachbar GmbH' });
  assert.equal(other.call('unarchive_contact', { contactId: x.known }).error, 'not_found');
  const west = must(x.w.act('create_contact', row('Westwerk AG'))).contact.id;
  must(x.w.call('archive_contact', { contactId: x.known }));
  must(x.w.act('contacts_merge', { sourceId: x.known, targetId: west }));
  x.w.call('unarchive_contact', { contactId: x.known });
  assert.deepEqual([list({ includeArchived: true }), list()], [[west], [west]], 'no button and no way back into the list');
});

test('an erased contact is put away, never brought back, and has no name', () => {
  const x = world();
  must(x.w.act('contacts_anonymise', { contactId: x.known }));
  must(x.w.call('archive_contact', { contactId: x.known }));
  const r = x.w.call('unarchive_contact', { contactId: x.known });
  const c = x.w.store.db.prepare('SELECT * FROM contact WHERE id = ?').get(x.known);
  assert.equal(JSON.stringify(c).includes('stwerk'), false);
  assert.deepEqual([r.ok, r.error, c.archived], [false, 'contact_erased', 1]);
});

test('the setting stands once in the list', () => {
  const x = world();
  assert.equal(must(x.w.call('settings_list')).settings.filter((s) => s.key === 'contacts.import_duplicate').length, 1);
  assert.ok(getAction('contacts_import').inputSchema.properties.resolutions);
});

/** A plan with one contacts step over a file, as the Studio makes it. */
function takeover(x, csv) {
  const file = must(x.w.act('files_upload', { title: 'Kontakte', filename: 'k.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64') })).file.id;
  const { planId } = must(x.w.act('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01', localePack: 'ch' }));
  must(x.w.call('migration_discover_source', { fileIds: [file], planId }));
  const { stepId } = must(x.w.act('migration_set_scope', { planId, classes: [{ dataClass: 'contacts', include: true }] })).steps[0];
  return { planId, stepId };
}

test('a data takeover follows the setting too: a known address under another name is left out by default, and made with import', () => {
  const made = ['review', 'import'].map((value) => {
    const x = world();
    must(x.w.act('settings_set', { key: 'contacts.import_duplicate', value, reason: 'Testfall' }));
    const same = takeover(x, 'name,email\nOstwerk AG,post@ostwerk.example\n');
    must(x.w.act('migration_trial_load_step', same));
    assert.equal(x.w.act('migration_commit_step', same).error, 'unresolved_conflicts', 'the very same name stops the step either way');
    const step = takeover(x, 'name,email\nOstwerk Filiale,post@ostwerk.example\nNeu AG,neu@kunde.example\n');
    must(x.w.act('migration_trial_load_step', step));
    must(x.w.act('migration_commit_step', step));
    return x.names();
  });
  assert.deepEqual(made, [['Ostwerk AG', 'Neu AG'], ['Ostwerk AG', 'Ostwerk Filiale', 'Neu AG']]);
});
